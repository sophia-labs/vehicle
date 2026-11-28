#!/usr/bin/env node
// A reference ride host (`sophia.vehicle-ride.v2`), written from docs/ride-protocol.md and protocol/ride-v2.md
// alone, then corrected against the suite. It is a host in the no-model profile (docs/ride-protocol.md, "Hosts
// without a model"): no model, no body; text commands answer 503 model_unavailable.
//
//   node serve.mjs --port <p> --token <t> [--token2 <t2>] [--store memory | sqlite:<path>]
//
// --store sqlite:<path> keeps everything in one SQLite file (store-sqlite.mjs): sessions, the log, leases and the
// idempotency records survive a restart, and each request that can write is one transaction.
//
// Routes at http://127.0.0.1:<p>/services/vehicle[/g/<graph>]/... ; each token is its own principal.
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { MemoryStore } from './store.mjs';
import { SqliteStore } from './store-sqlite.mjs';

const PROTOCOL = 'sophia.vehicle-ride.v2';
const MAX_BODY = 256 * 1024;
const PAGE = 500;
const argv = process.argv.slice(2);
const arg = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const port = Number(arg('port'));
const principals = new Map([[arg('token'), 'token:1'], [arg('token2'), 'token:2']].filter(([t]) => t));
if (!Number.isInteger(port) || !arg('token')) { console.error('usage: serve.mjs --port <p> --token <t> [--token2 <t2>]'); process.exit(2); }

const storeArg = arg('store') ?? 'memory';
if (storeArg !== 'memory' && !storeArg.startsWith('sqlite:')) { console.error('--store is memory or sqlite:<path>'); process.exit(2); }
const store = storeArg === 'memory' ? new MemoryStore() : new SqliteStore(storeArg.slice('sqlite:'.length));

// ---- frames and errors
class RideError extends Error {
  constructor(status, code, message, details) { super(message); Object.assign(this, { status, code, details }); }
}
const no = (status, code, message, details) => { throw new RideError(status, code, message || code, details); };
const frame = (status, type, value, requestId) => ({ status, body: { protocol: PROTOCOL, type, ...(requestId ? { requestId } : {}), value } });
function send(res, { status, body }) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

// ---- validation
const ID = /^[A-Za-z0-9-]{1,128}$/;
const GRAPH = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/;
const isRid = (v) => typeof v === 'string' && v.length > 0 && Buffer.byteLength(v) <= 256 && !/[\r\n]/.test(v);
const need = (cond, message) => { if (!cond) no(400, 'invalid_request', message); };
const optInt = (v, name) => {
  if (v === null || v === undefined || v === '') return undefined;
  need(/^-?\d+$/.test(v), `${name} must be an integer`);
  return Number(v);
};
const normTitle = (t) => (t == null ? null : String(t).replace(/\s+/g, ' ').trim().slice(0, 200) || null);

// ---- per-session single writer: every mutation of one session runs through one queue
const queues = new Map();
function serial(key, fn) {
  const prev = queues.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  queues.set(key, next.catch(() => {}));
  return next;
}

// ---- derived state: room policy and pending chimes are folded from the log, never kept beside it
async function fold(sid) {
  const events = await store.readAfter(sid, 0, Infinity);
  let roomPolicy = 'suggest';
  const chimes = new Map();
  for (const e of events) {
    if (e.type === 'room.policy') roomPolicy = e.payload.policy;
    if (e.type === 'chime.received') chimes.set(e.payload.chime.chimeId, e.payload.chime);
    if (e.type === 'chime.resolved') chimes.delete(e.payload.chimeId);
  }
  return { roomPolicy, pending: [...chimes.values()] };
}

// ---- the lease (store CAS; expiry noticed lazily, as the document describes)
const leaseView = (l) => (l ? { clientId: l.clientId, claimedAt: l.claimedAt, expiresAt: l.expiresAt } : null);
async function currentLease(sid) {
  const { version, lease } = await store.getLease(sid);
  if (lease && Date.parse(lease.expiresAt) <= Date.now()) {
    if (await store.casLease(sid, version, null)) await store.append(sid, 'lease.expired', { clientId: lease.clientId });
    return currentLease(sid);
  }
  return { version, lease };
}
const leaseEvent = (l) => ({ clientId: l.clientId, principal: l.principal, claimedAt: l.claimedAt, expiresAt: Date.parse(l.expiresAt) });
async function setLease(sid, version, lease, type, extra = {}) {
  if (!(await store.casLease(sid, version, lease))) no(409, 'lease_held', 'the lease changed under this request');
  await store.append(sid, type, { ...(lease ? leaseEvent(lease) : {}), ...extra });
}
const newLease = (ctx, ttlMs) => {
  const now = Date.now();
  return { principal: ctx.principal, clientId: ctx.clientId, claimedAt: new Date(now).toISOString(), expiresAt: new Date(now + ttlMs).toISOString(), ttlMs };
};
const holds = (lease, ctx) => lease && lease.principal === ctx.principal && lease.clientId === ctx.clientId;
const heldError = (lease, ctx) => no(409, 'lease_held', `the lease is held by ${lease.clientId}`, { holder: leaseView(lease), canTakeOver: lease.principal === ctx.principal });

async function summary(meta) {
  const { lease } = await currentLease(meta.sessionId);
  const { roomPolicy } = await fold(meta.sessionId);
  return {
    sessionId: meta.sessionId, graphId: meta.graphId, profile: meta.profile, access: meta.access, model: meta.model,
    createdAt: meta.createdAt, updatedAt: meta.updatedAt, status: 'dormant', cursor: await store.lastSeq(meta.sessionId),
    budget: meta.budget, lease: leaseView(lease), roomPolicy, ...(meta.title ? { title: meta.title } : {}),
  };
}

// ---- idempotency: the same key and body replays the first answer; another body conflicts
async function idempotent(scope, requestId, verb, body, fn) {
  const bodyHash = createHash('sha256').update(`${verb}\0${JSON.stringify(body)}`).digest('hex');
  const seen = await store.getIdem(scope, requestId);
  if (seen) {
    if (seen.bodyHash !== bodyHash) no(409, 'request_id_conflict', `requestId ${requestId} was used with another body`);
    const replay = structuredClone(seen.frame);
    if (verb === 'create') replay.body.value = { ...replay.body.value, replayed: true };
    else replay.body.replayed = true;
    if (replay.status === 201) replay.status = 200;
    return replay;
  }
  const answer = await fn();
  await store.putIdem(scope, requestId, { bodyHash, frame: answer });
  return answer;
}

// ---- routes
async function ownSession(ctx, sid) {
  const meta = ID.test(sid) ? await store.getSession(sid) : null;
  if (!meta || meta.principal !== ctx.principal || (ctx.graphId && meta.graphId !== ctx.graphId)) no(404, 'not_found', `no session ${sid}`);
  return meta;
}

async function createSession(ctx, body) {
  need(isRid(body.requestId), 'requestId is required');
  if (!ctx.graphId) no(400, 'graph_required', 'create a session through /g/<graph>/sessions');
  if (body.graphId !== undefined && body.graphId !== ctx.graphId) no(400, 'graph_mismatch', `this path is bound to ${ctx.graphId}`);
  need(body.claim === undefined || typeof body.claim === 'boolean', 'claim must be a boolean');
  need(body.title === undefined || (typeof body.title === 'string' && body.title.length <= 200), 'title must be a string of at most 200');
  need(body.model === undefined || (typeof body.model === 'string' && /^[^/]+\/.+$/.test(body.model)), 'model is provider/model');
  need(body.profile === undefined || ['chat', 'agent'].includes(body.profile), 'profile is chat or agent');
  return idempotent(`create:${ctx.principal}`, body.requestId, 'create', body, async () => {
    if (body.profile === 'agent') no(503, 'isolation_unavailable', 'this host runs no bodies');
    if (body.model !== undefined && body.model !== 'none/none') no(400, 'model_unavailable', `model ${body.model} is not available on this host`);
    const now = new Date().toISOString();
    const meta = await store.createSession({
      sessionId: randomUUID(), principal: ctx.principal, graphId: ctx.graphId, profile: 'chat', access: 'write',
      model: 'none/none', createdAt: now, updatedAt: now, title: normTitle(body.title),
      budget: { maxTurns: body.budget?.maxTurns ?? 12, maxCostUsd: body.budget?.maxCostUsd ?? 0.25 },
    });
    const sid = meta.sessionId;
    await serial(sid, async () => {
      await store.append(sid, 'session.created', { sessionId: sid, graphId: meta.graphId, profile: meta.profile, access: meta.access, model: meta.model, budget: meta.budget });
      if (body.claim !== false) await setLease(sid, 0, newLease(ctx, 1_800_000), 'lease.claimed');
    });
    return frame(201, 'session.created', { session: await summary(meta) }, body.requestId);
  });
}

async function claim(ctx, meta, body) {
  need(isRid(body.requestId), 'requestId is required');
  const ttlMs = body.ttlMs ?? 1_800_000;
  need(Number.isInteger(ttlMs) && ttlMs >= 1000 && ttlMs <= 86_400_000, 'ttlMs is an integer from 1000 to 86400000');
  need(body.takeover === undefined || typeof body.takeover === 'boolean', 'takeover must be a boolean');
  const sid = meta.sessionId;
  return idempotent(`session:${sid}`, body.requestId, 'claim', body, async () => {
    const { version, lease } = await currentLease(sid);
    let tookOverFrom, v = version;
    if (lease && !holds(lease, ctx)) {
      if (!(body.takeover && lease.principal === ctx.principal)) heldError(lease, ctx);
      await setLease(sid, v++, null, 'lease.revoked', { clientId: lease.clientId, by: ctx.clientId, reason: 'takeover' });
      tookOverFrom = leaseView(lease);
    }
    const next = newLease(ctx, ttlMs);
    await setLease(sid, v, next, 'lease.claimed');
    return frame(200, 'driver.claimed', { lease: leaseView(next), ...(tookOverFrom ? { tookOverFrom } : {}) }, body.requestId);
  });
}

async function release(ctx, meta, body) {
  need(isRid(body.requestId), 'requestId is required');
  const sid = meta.sessionId;
  return idempotent(`session:${sid}`, body.requestId, 'release', body, async () => {
    const { version, lease } = await currentLease(sid);
    if (!holds(lease, ctx)) no(409, 'lease_not_held', 'this client does not hold the lease');
    await setLease(sid, version, null, 'lease.released', { clientId: lease.clientId });
    return frame(200, 'driver.released', { lease: null }, body.requestId);
  });
}

const OPS = ['prompt', 'follow_up', 'steer', 'abort', 'cancel', 'shutdown', 'fork', 'clone', 'set_room_policy', 'accept_chime', 'reject_chime'];
async function command(ctx, meta, body) {
  need(isRid(body.requestId), 'requestId is required');
  need(OPS.includes(body.op), `unknown op ${body.op}`);
  const { op } = body;
  if (['prompt', 'follow_up', 'steer'].includes(op)) need(typeof body.text === 'string' && body.text.length > 0 && body.text.length <= 65536, 'text is required');
  if (op === 'cancel') need(typeof body.commandId === 'string', 'commandId is required');
  if (op === 'set_room_policy') need(['observe', 'suggest', 'co-drive', 'mute'].includes(body.policy), 'policy is observe, suggest, co-drive or mute');
  if (op === 'accept_chime' || op === 'reject_chime') need(typeof body.chimeId === 'string' && body.chimeId, 'chimeId is required');
  const sid = meta.sessionId;
  return idempotent(`session:${sid}`, body.requestId, 'command', body, async () => {
    if (op === 'fork' || op === 'clone') no(409, 'nothing_to_fork', 'this host keeps no transcript to branch from');
    const { version, lease } = await currentLease(sid);
    if (!lease) no(409, 'lease_required', 'claim the lease first');
    if (!holds(lease, ctx)) heldError(lease, ctx);
    if (Date.parse(lease.expiresAt) - Date.now() < lease.ttlMs / 2) await setLease(sid, version, newLease(ctx, lease.ttlMs), 'lease.renewed');
    const commandId = body.commandId || body.requestId;
    const ok = (type, value) => frame(200, type, value, body.requestId);
    switch (op) {
      case 'set_room_policy':
        await store.append(sid, 'room.policy', { policy: body.policy, by: ctx.clientId });
        return ok('room.policy', { policy: body.policy });
      case 'accept_chime':
      case 'reject_chime': {
        const { pending } = await fold(sid);
        if (!pending.some((c) => c.chimeId === body.chimeId)) no(409, 'chime_not_pending', `${body.chimeId} is not pending`);
        if (op === 'accept_chime') no(503, 'model_unavailable', 'this host has no model to run an accepted chime');
        await store.append(sid, 'chime.resolved', { chimeId: body.chimeId, status: 'rejected', by: ctx.clientId });
        return ok('chime.rejected', { chimeId: body.chimeId });
      }
      case 'abort':
        await store.append(sid, 'command.accepted', { commandId, op });
        await store.append(sid, 'command.completed', { commandId, op });
        return ok('command.accepted', { command: { commandId, requestId: body.requestId, op, status: 'completed', result: { abortedRun: false } } });
      case 'cancel': return no(409, 'not_cancellable', `${body.commandId} is not queued`);
      case 'shutdown': {
        await setLease(sid, (await store.getLease(sid)).version, null, 'lease.released', { clientId: lease.clientId });
        await store.append(sid, 'session.shutdown', { by: ctx.clientId });
        return ok('closed', { sessionId: sid });
      }
      default: return no(503, 'model_unavailable', 'this host has no model');
    }
  });
}

async function chime(ctx, sid, body) {
  // A chime does not need the owner (docs/ride-protocol.md "Who may chime"), only the session's graph.
  const meta = ID.test(sid) ? await store.getSession(sid) : null;
  if (!meta || (ctx.graphId && meta.graphId !== ctx.graphId)) no(404, 'not_found', `no session ${sid}`);
  need(isRid(body.requestId), 'requestId is required');
  need(typeof body.author === 'string' && /^[A-Za-z0-9 _.-]{1,64}$/.test(body.author), 'author is 1 to 64 of letters, digits, space, _ . -');
  need(typeof body.text === 'string' && body.text.length > 0 && body.text.length <= 16000, 'text is 1 to 16000 characters');
  const delivery = body.delivery ?? 'follow_up';
  need(['prompt', 'follow_up', 'steer'].includes(delivery), 'delivery is prompt, follow_up or steer');
  return serial(sid, () => idempotent(`chime:${sid}:${ctx.principal}`, body.requestId, 'chime', body, async () => {
    const { roomPolicy: policy } = await fold(sid);
    if (policy === 'observe' || policy === 'mute') return frame(200, 'chime.rejected', { disposition: 'rejected', policy }, body.requestId);
    // co-drive on a host without a model: nothing can be submitted, so the chime is held as under suggest.
    const chimeId = `chime-${(await store.lastSeq(sid)) + 1}`; // the seq its chime.received is about to take
    const c = { chimeId, author: body.author, text: body.text, delivery, principal: ctx.principal, clientId: ctx.clientId, status: 'pending', receivedAt: new Date().toISOString() };
    await store.append(sid, 'chime.received', { chime: c });
    return frame(200, 'chime.accepted', { disposition: 'pending', chimeId, policy, ...(policy === 'co-drive' ? { message: 'this host has no model: held for the driver' } : {}) }, body.requestId);
  }));
}

async function events(ctx, meta, url, req, res) {
  const sid = meta.sessionId;
  const sse = (req.headers.accept || '').includes('text/event-stream');
  let since = optInt(url.searchParams.get('since'), 'since');
  if (since === undefined && sse) since = optInt(req.headers['last-event-id'], 'Last-Event-ID');
  since = Math.max(0, since ?? 0);
  const waitMs = optInt(url.searchParams.get('waitMs'), 'waitMs') ?? 0;
  need(waitMs >= 0 && waitMs <= 30_000, 'waitMs is 0 to 30000');
  if (sse) return stream(sid, since, req, res);
  let page = await store.readAfter(sid, since, PAGE, { committed: true });
  if (page.length === 0 && waitMs > 0) {
    await new Promise((resolve) => {
      const timer = setTimeout(done, waitMs);
      const off = store.subscribe(sid, done);
      req.on('close', done);
      function done() { clearTimeout(timer); off(); resolve(); }
    });
    page = await store.readAfter(sid, since, PAGE, { committed: true });
  }
  return frame(200, 'watch.completed', { events: page, cursor: page.at(-1)?.seq ?? since, count: page.length, more: page.length === PAGE });
}

async function stream(sid, since, req, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  res.flushHeaders();
  let cursor = since, ended = false;
  const write = (e) => {
    if (ended || e.seq <= cursor) return;
    cursor = e.seq;
    res.write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify({ protocol: PROTOCOL, type: 'event', cursor: e.seq, event: e })}\n\n`);
    if (e.type === 'session.deleted') end();
  };
  const backlog = [];
  let replaying = true;
  const off = store.subscribe(sid, (e) => (replaying ? backlog.push(e) : write(e)));
  const beat = setInterval(() => res.write(`: keep-alive ${cursor}\n\n`), 15_000);
  function end() { if (ended) return; ended = true; off(); clearInterval(beat); res.end(); }
  req.on('close', end);
  for (let page; (page = await store.readAfter(sid, cursor, PAGE, { committed: true })).length && !ended;) page.forEach(write);
  replaying = false;
  backlog.forEach(write);
  return null;
}

async function route(req, res, url, body) {
  const m = url.pathname.match(/^\/services\/vehicle(?:\/g\/([^/]+))?(\/.*)?$/);
  if (!m) no(404, 'not_found', 'no such route');
  const rest = m[2] || '/';
  if (rest === '/health' && req.method === 'GET') return { status: 200, body: { protocol: PROTOCOL, ok: true } };
  const token = (req.headers.authorization || '').match(/^Bearer (.+)$/)?.[1];
  const principal = principals.get(token);
  if (!principal) no(401, 'unauthorized', 'a known bearer token is required');
  const clientId = req.headers['x-vehicle-client-id'] ?? principal;
  if (!isRid(clientId)) no(400, 'invalid_request', 'x-vehicle-client-id is one line of at most 256 bytes');
  if (m[1] !== undefined && !GRAPH.test(m[1])) no(400, 'invalid_request', 'bad graph id');
  const ctx = { principal, clientId, graphId: m[1] ?? null };
  const at = (method) => { if (req.method !== method) no(405, 'method_not_allowed', `${req.method} ${rest}`); };
  const seg = rest.split('/').filter(Boolean);

  if (seg[0] === 'account' && seg.length === 1) { at('GET'); return frame(200, 'account', { kind: 'member', principal }); }
  if (seg[0] === 'account' && seg[1] === 'grants' && seg.length === 2) { at('POST'); no(403, 'not_public', 'public sessions are off on this host'); }
  if (seg[0] !== 'sessions' || seg.length > 3) no(404, 'not_found', 'no such route');
  if (seg.length === 1) {
    if (req.method === 'POST') return createSession(ctx, body());
    at('GET');
    const metas = await store.listSessions(principal, ctx.graphId);
    const rows = await Promise.all(metas.map(summary));
    rows.sort((x, y) => y.updatedAt.localeCompare(x.updatedAt));
    return frame(200, 'session.list', { sessions: rows });
  }
  const sid = seg[1];
  if (seg[2] === 'chimes') { at('POST'); return chime(ctx, sid, body()); }
  const meta = await ownSession(ctx, sid);
  if (seg[2] === 'events') { at('GET'); return events(ctx, meta, url, req, res); }
  return serial(sid, async () => {
    switch (seg[2] ?? '') {
      case '':
        if (req.method === 'GET') {
          const session = await summary(meta);
          const { pending } = await fold(sid);
          return frame(200, 'session.snapshot', { cursor: session.cursor, session, commands: [], queue: [], chimes: pending, transcript: [], tools: null, stats: {}, mirror: { state: 'off', reason: 'this host has no mirror' } });
        }
        if (req.method === 'PATCH') {
          const b = body();
          need(b.title === null || typeof b.title === 'string', 'title is a string or null');
          const title = normTitle(b.title);
          await store.updateSession(sid, { title, updatedAt: new Date().toISOString() });
          await store.append(sid, 'session.renamed', { title, by: ctx.clientId });
          return frame(200, 'session.renamed', { session: await summary(await store.getSession(sid)) }, b.requestId);
        }
        at('DELETE');
        await store.append(sid, 'session.deleted', { trashedAs: null, by: ctx.clientId });
        await store.deleteSession(sid);
        return frame(200, 'session.deleted', { sessionId: sid, trashedAs: null });
      case 'claim': at('POST'); return claim(ctx, meta, body());
      case 'release': at('POST'); return release(ctx, meta, body());
      case 'commands': at('POST'); return command(ctx, meta, body());
      case 'capsule': {
        at('GET');
        const s = await summary(meta);
        return frame(200, 'session.capsule', {
          schema: 'sophia.vehicle-session-capsule.v2', sessionId: sid, graphId: s.graphId, profile: s.profile, access: s.access, model: s.model,
          status: s.status, cursor: s.cursor, lease: s.lease, budget: s.budget, commandSummary: { counts: {}, recent: [] },
          milestones: [], omittedMilestones: 0, transcript: [], omittedTranscriptItems: 0, authority: { mode: 'read', mutations: false },
        });
      }
      default: return no(404, 'not_found', 'no such route');
    }
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://host');
    const chunks = [];
    let size = 0;
    for await (const c of req) { size += c.length; if (size <= MAX_BODY) chunks.push(c); }
    if (size > MAX_BODY) no(413, 'body_too_large', `bodies are at most ${MAX_BODY} bytes`);
    const body = () => {
      let v;
      try { v = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { no(400, 'invalid_json', 'the body is not JSON'); }
      need(v && typeof v === 'object' && !Array.isArray(v), 'the body is a JSON object');
      return v;
    };
    // A store with transactions runs every request that can write as one (the events route only reads).
    const reads = req.method === 'GET' && /\/events$/.test(url.pathname);
    const answer = store.atomic && !reads
      ? await store.atomic(() => route(req, res, url, body), (e) => e instanceof RideError)
      : await route(req, res, url, body);
    if (answer) send(res, answer);
  } catch (e) {
    if (res.headersSent) return res.end();
    if (e instanceof RideError) send(res, { status: e.status, body: { protocol: PROTOCOL, type: 'error', code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } });
    else { console.error(e); send(res, { status: 500, body: { protocol: PROTOCOL, type: 'error', code: 'internal_error', message: 'internal error' } }); }
  }
});
server.listen(port, '127.0.0.1', () => console.log(`ride host on http://127.0.0.1:${port}/services/vehicle/g/<graph> (store ${storeArg})`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
