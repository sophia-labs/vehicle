// A storage-only ride host (docs/ride-protocol.md, the no-model profile) as a Worker and Durable Objects, for the
// local Workers runtime (`wrangler dev --local`). Nothing here is meant for a deployment: tokens come from a
// local variable and there is no real authentication.
//
// The Worker authenticates (RIDE_TOKENS: "token=principal,..."), takes the graph from the path and routes:
//   /services/vehicle/g/<graph>/...   -> the graph's RideGraph object (one per graph: all its sessions)
//   /services/vehicle/sessions        -> Directory (which graphs a principal has sessions on), then each graph
//   /services/vehicle/sessions/<id>/  -> Directory (the session's graph), then that graph, unbound
// One object per graph is the one writer for every session of that graph: each request runs in one
// transactionSync on the object's single thread.
import { DurableObject } from 'cloudflare:workers';
import { PAGE, PROTOCOL, RideCore, RideError, errorBody, frame, no } from './core.js';

const GRAPH = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/;
const json = ({ status, body }) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const asResponse = (e) => {
  if (e instanceof RideError) return json({ status: e.status, body: errorBody(e) });
  console.error(e);
  return json({ status: 500, body: { protocol: PROTOCOL, type: 'error', code: 'internal_error', message: String(e?.message || e) } });
};

export class RideGraph extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.subs = new Map(); // session id -> Set<fn(event)>
    this.pending = [];
    this.core = new RideCore(ctx.storage.sql, (sid, e) => this.pending.push([sid, e]), { failAfterAppends: Number(env.RIDE_FAIL_AFTER_APPENDS || 0) });
  }

  /** One request's storage work, atomically; subscribers hear its events only after it commits. */
  atomic(fn) {
    this.pending = [];
    let out, refusal;
    try {
      out = this.ctx.storage.transactionSync(() => {
        try { return fn(); } catch (e) {
          // A refusal is an answer: what it wrote on the way (an expired lease noticed) commits.
          if (e instanceof RideError) { refusal = e; return undefined; }
          throw e;
        }
      });
    } catch (e) { this.pending = []; throw e; }
    const told = this.pending; this.pending = [];
    for (const [sid, e] of told) for (const f of this.subs.get(sid) || []) f(e);
    if (refusal) throw refusal;
    return out;
  }

  subscribe(sid, f) {
    if (!this.subs.has(sid)) this.subs.set(sid, new Set());
    this.subs.get(sid).add(f);
    return () => this.subs.get(sid)?.delete(f);
  }

  async fetch(request) {
    try {
      const url = new URL(request.url);
      const ctx = { principal: request.headers.get('x-ride-principal'), clientId: request.headers.get('x-ride-client'), graphId: request.headers.get('x-ride-graph') || null };
      const graph = request.headers.get('x-ride-home-graph');
      const seg = url.pathname.split('/').filter(Boolean); // sessions[/id[/action]]
      const body = async () => {
        const text = await request.text();
        let v; try { v = JSON.parse(text || 'null'); } catch { no(400, 'invalid_json', 'the body is not JSON'); }
        if (!v || typeof v !== 'object' || Array.isArray(v)) no(400, 'invalid_request', 'the body is a JSON object');
        return v;
      };
      if (seg.length === 1) {
        if (request.method === 'POST') { const b = await body(); return json(this.atomic(() => this.core.create(ctx, b))); }
        if (request.method !== 'GET') no(405, 'method_not_allowed', request.method);
        return json(frame(200, 'session.list', { sessions: this.atomic(() => this.core.list(ctx, graph)) }));
      }
      const sid = seg[1], action = seg[2] ?? '';
      if (action === 'chimes') {
        if (request.method !== 'POST') no(405, 'method_not_allowed', request.method);
        const b = await body();
        return json(this.atomic(() => this.core.chime(ctx, sid, b)));
      }
      if (action === 'events') {
        if (request.method !== 'GET') no(405, 'method_not_allowed', request.method);
        this.core.ownSession(ctx, sid);
        return this.events(sid, url, request);
      }
      const b = request.method === 'POST' || request.method === 'PATCH' ? await body() : undefined;
      return json(this.atomic(() => {
        const meta = this.core.ownSession(ctx, sid);
        switch (action) {
          case '':
            if (request.method === 'GET') return this.core.snapshot(meta);
            if (request.method === 'PATCH') return this.core.rename(ctx, meta, b);
            if (request.method === 'DELETE') return this.core.remove(ctx, meta);
            return no(405, 'method_not_allowed', request.method);
          case 'claim': return this.core.claim(ctx, meta, b);
          case 'release': return this.core.release(ctx, meta, b);
          case 'commands': return this.core.command(ctx, meta, b);
          case 'capsule': return this.core.capsule(meta);
          default: return no(404, 'not_found', 'no such route');
        }
      }));
    } catch (e) { return asResponse(e); }
  }

  async events(sid, url, request) {
    const int = (v, name) => {
      if (v === null || v === undefined || v === '') return undefined;
      if (!/^-?\d+$/.test(v)) no(400, 'invalid_request', `${name} must be an integer`);
      return Number(v);
    };
    const sse = (request.headers.get('accept') || '').includes('text/event-stream');
    let since = int(url.searchParams.get('since'), 'since');
    if (since === undefined && sse) since = int(request.headers.get('last-event-id'), 'Last-Event-ID');
    since = Math.max(0, since ?? 0);
    const waitMs = int(url.searchParams.get('waitMs'), 'waitMs') ?? 0;
    if (waitMs < 0 || waitMs > 30_000) no(400, 'invalid_request', 'waitMs is 0 to 30000');
    if (sse) return this.stream(sid, since, request);
    let page = this.core.readAfter(sid, since, PAGE);
    if (page.length === 0 && waitMs > 0) {
      // Held in memory while it waits: the object stays alive (a pending request keeps it from being evicted).
      await new Promise((resolve) => {
        const timer = setTimeout(done, waitMs);
        const off = this.subscribe(sid, done);
        request.signal?.addEventListener?.('abort', done);
        function done() { clearTimeout(timer); off(); resolve(); }
      });
      page = this.core.readAfter(sid, since, PAGE);
    }
    return json(frame(200, 'watch.completed', { events: page, cursor: page.at(-1)?.seq ?? since, count: page.length, more: page.length === PAGE }));
  }

  /** An event stream: a TransformStream this object writes to; open while the client holds it. */
  stream(sid, since, request) {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const enc = new TextEncoder();
    let cursor = since, ended = false, off = () => {}, beat;
    const end = () => { if (ended) return; ended = true; off(); clearInterval(beat); writer.close().catch(() => {}); };
    const put = (text) => writer.write(enc.encode(text)).catch(end);
    const write = (e) => {
      if (ended || e.seq <= cursor) return;
      cursor = e.seq;
      put(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify({ protocol: PROTOCOL, type: 'event', cursor: e.seq, event: e })}\n\n`);
      if (e.type === 'session.deleted') end();
    };
    // Synchronous from here to the subscription: nothing can be appended in between (one thread).
    for (let page; !ended && (page = this.core.readAfter(sid, cursor, PAGE)).length;) page.forEach(write);
    off = this.subscribe(sid, write);
    beat = setInterval(() => put(`: keep-alive ${cursor}\n\n`), 15_000);
    request.signal?.addEventListener?.('abort', end);
    put(': open\n\n'); // send the headers and a first byte now
    return new Response(readable, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
  }
}

/** Which graph each session is on, and which graphs a principal has sessions on: for the unbound routes. */
export class Directory extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS placed (session_id TEXT PRIMARY KEY, principal TEXT NOT NULL, graph_id TEXT NOT NULL) STRICT');
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/place') {
      const { sessionId, principal, graphId } = await request.json();
      this.sql.exec('INSERT INTO placed VALUES (?, ?, ?) ON CONFLICT DO NOTHING', sessionId, principal, graphId);
      return new Response('ok');
    }
    if (url.pathname === '/graphs') {
      return Response.json(this.sql.exec('SELECT DISTINCT graph_id FROM placed WHERE principal = ?', url.searchParams.get('principal')).toArray().map((r) => r.graph_id));
    }
    if (url.pathname === '/graph-of') {
      return Response.json(this.sql.exec('SELECT graph_id FROM placed WHERE session_id = ?', url.searchParams.get('session')).toArray()[0]?.graph_id ?? null);
    }
    return new Response('?', { status: 404 });
  }
}

function principals(env) {
  const map = new Map();
  for (const pair of String(env.RIDE_TOKENS || '').split(',')) {
    const at = pair.indexOf('=');
    if (at > 0) map.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
  return map;
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const m = url.pathname.match(/^\/services\/vehicle(?:\/g\/([^/]+))?(\/.*)?$/);
      if (!m) no(404, 'not_found', 'no such route');
      const rest = m[2] || '/';
      if (rest === '/health' && request.method === 'GET') return Response.json({ protocol: PROTOCOL, ok: true });
      const token = (request.headers.get('authorization') || '').match(/^Bearer (.+)$/)?.[1];
      const principal = principals(env).get(token);
      if (!principal) no(401, 'unauthorized', 'a known bearer token is required');
      const clientId = request.headers.get('x-vehicle-client-id') ?? principal;
      if (!(clientId.length > 0 && new TextEncoder().encode(clientId).length <= 256 && !/[\r\n]/.test(clientId))) no(400, 'invalid_request', 'x-vehicle-client-id is one line of at most 256 bytes');
      let graph = m[1];
      if (graph !== undefined && !GRAPH.test(graph)) no(400, 'invalid_request', 'bad graph id');
      const seg = rest.split('/').filter(Boolean);
      if (seg[0] === 'account' && seg.length === 1) return json(frame(200, 'account', { kind: 'member', principal }));
      if (seg[0] === 'account' && seg[1] === 'grants') no(403, 'not_public', 'public sessions are off on this host');
      if (seg[0] !== 'sessions' || seg.length > 3) no(404, 'not_found', 'no such route');
      const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName('directory'));
      const forward = (g, bound) => {
        const headers = new Headers(request.headers);
        headers.set('x-ride-principal', principal);
        headers.set('x-ride-client', clientId);
        headers.set('x-ride-home-graph', g);
        if (bound) headers.set('x-ride-graph', g); else headers.delete('x-ride-graph');
        const inner = new URL(request.url);
        inner.pathname = `/${seg.join('/')}`;
        return env.GRAPH.get(env.GRAPH.idFromName(`graph:${g}`)).fetch(new Request(inner, { method: request.method, headers, body: request.body, signal: request.signal }));
      };
      if (graph === undefined) {
        if (seg.length === 1 && request.method === 'POST') no(400, 'graph_required', 'create a session through /g/<graph>/sessions');
        if (seg.length === 1) {
          const graphs = await (await directory.fetch(`https://directory/graphs?principal=${encodeURIComponent(principal)}`)).json();
          const rows = [];
          for (const g of graphs) rows.push(...(await (await forward(g, false)).json()).value.sessions);
          rows.sort((x, y) => y.updatedAt.localeCompare(x.updatedAt));
          return json(frame(200, 'session.list', { sessions: rows }));
        }
        graph = await (await directory.fetch(`https://directory/graph-of?session=${encodeURIComponent(seg[1])}`)).json();
        if (!graph) no(404, 'not_found', `no session ${seg[1]}`);
        return forward(graph, false);
      }
      const answer = await forward(graph, true);
      if (seg.length === 1 && request.method === 'POST' && answer.status === 201) {
        // Place the new session in the directory (for the unbound routes). Not atomic with the create: a crash in
        // between leaves the session reachable on its graph's path only.
        const created = await answer.clone().json();
        await directory.fetch('https://directory/place', { method: 'POST', body: JSON.stringify({ sessionId: created.value.session.sessionId, principal, graphId: graph }) });
      }
      return answer;
    } catch (e) { return asResponse(e); }
  },
};
