// The ride protocol (docs/ride-protocol.md), no-model profile, as synchronous code over a Durable Object's SQLite
// storage. It is the reference host's logic (../reference-host/serve.mjs) made synchronous: every call here runs
// inside one `ctx.storage.transactionSync`, so a request's events, its lease change and its idempotency record
// commit together or not at all, and the object's single thread is the one writer. Waiting (long-poll, streams)
// is the object's job (index.js), outside any transaction.
import { SCHEMA } from '../../reference-host/schema.mjs';

export const PROTOCOL = 'sophia.vehicle-ride.v2';
export const PAGE = 500;
const ID = /^[A-Za-z0-9-]{1,128}$/;
const OPS = ['prompt', 'follow_up', 'steer', 'abort', 'cancel', 'shutdown', 'fork', 'clone', 'set_room_policy', 'accept_chime', 'reject_chime'];

export class RideError extends Error {
  constructor(status, code, message, details) { super(message); Object.assign(this, { status, code, details }); }
}
export const no = (status, code, message, details) => { throw new RideError(status, code, message || code, details); };
export const frame = (status, type, value, requestId) => ({ status, body: { protocol: PROTOCOL, type, ...(requestId ? { requestId } : {}), value } });
export const errorBody = (e) => ({ protocol: PROTOCOL, type: 'error', code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) });
const isRid = (v) => typeof v === 'string' && v.length > 0 && new TextEncoder().encode(v).length <= 256 && !/[\r\n]/.test(v);
const need = (cond, message) => { if (!cond) no(400, 'invalid_request', message); };
const normTitle = (t) => (t == null ? null : String(t).replace(/\s+/g, ' ').trim().slice(0, 200) || null);

export class RideCore {
  /** `sql`: ctx.storage.sql. `onAppend(sessionId, event)`: told of every append (the object tells subscribers after commit). */
  constructor(sql, onAppend, { failAfterAppends = 0 } = {}) {
    this.sql = sql;
    this.onAppend = onAppend;
    this.failAfterAppends = failAfterAppends;
    this.appends = 0;
    sql.exec(SCHEMA);
  }

  // ---- the store (the same interface as reference-host/store.mjs, synchronous)
  q(query, ...b) { return this.sql.exec(query, ...b).toArray(); }
  getSession(id) {
    const r = this.q('SELECT meta FROM sessions WHERE session_id = ? AND deleted = 0', id)[0];
    return r ? JSON.parse(r.meta) : null;
  }
  listSessions(principal, graphId) {
    return this.q('SELECT meta FROM sessions WHERE principal = ? AND graph_id = ? AND deleted = 0', principal, graphId).map((r) => JSON.parse(r.meta));
  }
  append(id, type, payload) {
    const ts = new Date().toISOString();
    const { seq } = this.sql.exec('INSERT INTO events (session_id, seq, ts, type, payload) SELECT ?1, coalesce(max(seq), 0) + 1, ?2, ?3, ?4 FROM events WHERE session_id = ?1 RETURNING seq', id, ts, type, JSON.stringify(payload)).one();
    const event = { seq, ts, type, payload };
    this.onAppend(id, event);
    // A test hook: fail the request inside its transaction after the Nth append (the runtime has no in-process kill).
    if (this.failAfterAppends && ++this.appends === this.failAfterAppends) throw new Error(`test hook: failing after append ${this.appends}`);
    return event;
  }
  readAfter(id, after, limit = PAGE) {
    return this.q('SELECT seq, ts, type, payload FROM events WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?', id, Math.max(0, after), limit)
      .map((r) => ({ seq: r.seq, ts: r.ts, type: r.type, payload: JSON.parse(r.payload) }));
  }
  lastSeq(id) { return this.q('SELECT coalesce(max(seq), 0) AS seq FROM events WHERE session_id = ?', id)[0].seq; }
  getLease(id) {
    const r = this.q('SELECT version, lease FROM leases WHERE session_id = ?', id)[0];
    return r ? { version: r.version, lease: r.lease === null ? null : JSON.parse(r.lease) } : { version: 0, lease: null };
  }
  casLease(id, version, lease) {
    const cursor = this.sql.exec('UPDATE leases SET version = version + 1, lease = ? WHERE session_id = ? AND version = ?', lease === null ? null : JSON.stringify(lease), id, version);
    cursor.toArray();
    return cursor.rowsWritten === 1;
  }

  // ---- derived state
  fold(sid) {
    let roomPolicy = 'suggest';
    const chimes = new Map();
    for (const e of this.readAfter(sid, 0, -1)) {
      if (e.type === 'room.policy') roomPolicy = e.payload.policy;
      if (e.type === 'chime.received') chimes.set(e.payload.chime.chimeId, e.payload.chime);
      if (e.type === 'chime.resolved') chimes.delete(e.payload.chimeId);
    }
    return { roomPolicy, pending: [...chimes.values()] };
  }
  leaseView(l) { return l ? { clientId: l.clientId, claimedAt: l.claimedAt, expiresAt: l.expiresAt } : null; }
  currentLease(sid) {
    const { version, lease } = this.getLease(sid);
    if (lease && Date.parse(lease.expiresAt) <= Date.now()) {
      if (this.casLease(sid, version, null)) this.append(sid, 'lease.expired', { clientId: lease.clientId });
      return this.currentLease(sid);
    }
    return { version, lease };
  }
  setLease(sid, version, lease, type, extra = {}) {
    if (!this.casLease(sid, version, lease)) no(409, 'lease_held', 'the lease changed under this request');
    this.append(sid, type, { ...(lease ? { clientId: lease.clientId, principal: lease.principal, claimedAt: lease.claimedAt, expiresAt: Date.parse(lease.expiresAt) } : {}), ...extra });
  }
  newLease(ctx, ttlMs) {
    const now = Date.now();
    return { principal: ctx.principal, clientId: ctx.clientId, claimedAt: new Date(now).toISOString(), expiresAt: new Date(now + ttlMs).toISOString(), ttlMs };
  }
  holds(lease, ctx) { return lease && lease.principal === ctx.principal && lease.clientId === ctx.clientId; }
  heldError(lease, ctx) { no(409, 'lease_held', `the lease is held by ${lease.clientId}`, { holder: this.leaseView(lease), canTakeOver: lease.principal === ctx.principal }); }
  summary(meta) {
    const { lease } = this.currentLease(meta.sessionId);
    return {
      sessionId: meta.sessionId, graphId: meta.graphId, profile: meta.profile, access: meta.access, model: meta.model,
      createdAt: meta.createdAt, updatedAt: meta.updatedAt, status: 'dormant', cursor: this.lastSeq(meta.sessionId),
      budget: meta.budget, lease: this.leaseView(lease), roomPolicy: this.fold(meta.sessionId).roomPolicy, ...(meta.title ? { title: meta.title } : {}),
    };
  }

  // ---- idempotency (the canonical body is kept as is: equality is all the check needs)
  idempotent(scope, requestId, verb, body, fn) {
    const bodyHash = `${verb}\0${JSON.stringify(body)}`;
    const seen = this.q('SELECT body_hash, frame FROM idem WHERE scope = ? AND key = ?', scope, requestId)[0];
    if (seen) {
      if (seen.body_hash !== bodyHash) no(409, 'request_id_conflict', `requestId ${requestId} was used with another body`);
      const replay = JSON.parse(seen.frame);
      if (verb === 'create') replay.body.value = { ...replay.body.value, replayed: true };
      else replay.body.replayed = true;
      if (replay.status === 201) replay.status = 200;
      return replay;
    }
    const answer = fn();
    this.sql.exec('INSERT INTO idem (scope, key, body_hash, frame) VALUES (?, ?, ?, ?)', scope, requestId, bodyHash, JSON.stringify(answer));
    return answer;
  }

  ownSession(ctx, sid) {
    const meta = ID.test(sid) ? this.getSession(sid) : null;
    if (!meta || meta.principal !== ctx.principal || (ctx.graphId && meta.graphId !== ctx.graphId)) no(404, 'not_found', `no session ${sid}`);
    return meta;
  }

  // ---- verbs
  list(ctx, graphId) {
    const rows = this.listSessions(ctx.principal, graphId).map((m) => this.summary(m));
    rows.sort((x, y) => y.updatedAt.localeCompare(x.updatedAt));
    return rows;
  }

  create(ctx, body) {
    need(isRid(body.requestId), 'requestId is required');
    if (body.graphId !== undefined && body.graphId !== ctx.graphId) no(400, 'graph_mismatch', `this path is bound to ${ctx.graphId}`);
    need(body.claim === undefined || typeof body.claim === 'boolean', 'claim must be a boolean');
    need(body.title === undefined || (typeof body.title === 'string' && body.title.length <= 200), 'title must be a string of at most 200');
    need(body.model === undefined || (typeof body.model === 'string' && /^[^/]+\/.+$/.test(body.model)), 'model is provider/model');
    need(body.profile === undefined || ['chat', 'agent'].includes(body.profile), 'profile is chat or agent');
    return this.idempotent(`create:${ctx.principal}`, body.requestId, 'create', body, () => {
      if (body.profile === 'agent') no(503, 'isolation_unavailable', 'this host runs no bodies');
      if (body.model !== undefined && body.model !== 'none/none') no(400, 'model_unavailable', `model ${body.model} is not available on this host`);
      const now = new Date().toISOString();
      const meta = {
        sessionId: crypto.randomUUID(), principal: ctx.principal, graphId: ctx.graphId, profile: 'chat', access: 'write', model: 'none/none',
        createdAt: now, updatedAt: now, title: normTitle(body.title), budget: { maxTurns: body.budget?.maxTurns ?? 12, maxCostUsd: body.budget?.maxCostUsd ?? 0.25 },
      };
      const sid = meta.sessionId;
      this.sql.exec('INSERT INTO sessions (session_id, principal, graph_id, meta) VALUES (?, ?, ?, ?)', sid, meta.principal, meta.graphId, JSON.stringify(meta));
      this.sql.exec('INSERT INTO leases (session_id, version, lease) VALUES (?, 0, NULL)', sid);
      this.append(sid, 'session.created', { sessionId: sid, graphId: meta.graphId, profile: meta.profile, access: meta.access, model: meta.model, budget: meta.budget });
      if (body.claim !== false) this.setLease(sid, 0, this.newLease(ctx, 1_800_000), 'lease.claimed');
      return frame(201, 'session.created', { session: this.summary(meta) }, body.requestId);
    });
  }

  snapshot(meta) {
    const session = this.summary(meta);
    return frame(200, 'session.snapshot', { cursor: session.cursor, session, commands: [], queue: [], chimes: this.fold(meta.sessionId).pending, transcript: [], tools: null, stats: {}, mirror: { state: 'off', reason: 'this host has no mirror' } });
  }

  rename(ctx, meta, b) {
    need(b.title === null || typeof b.title === 'string', 'title is a string or null');
    const title = normTitle(b.title);
    const next = { ...meta, title, updatedAt: new Date().toISOString() };
    this.sql.exec('UPDATE sessions SET meta = ? WHERE session_id = ?', JSON.stringify(next), meta.sessionId);
    this.append(meta.sessionId, 'session.renamed', { title, by: ctx.clientId });
    return frame(200, 'session.renamed', { session: this.summary(next) }, b.requestId);
  }

  remove(ctx, meta) {
    this.append(meta.sessionId, 'session.deleted', { trashedAs: null, by: ctx.clientId });
    this.sql.exec('UPDATE sessions SET deleted = 1 WHERE session_id = ?', meta.sessionId);
    return frame(200, 'session.deleted', { sessionId: meta.sessionId, trashedAs: null });
  }

  claim(ctx, meta, body) {
    need(isRid(body.requestId), 'requestId is required');
    const ttlMs = body.ttlMs ?? 1_800_000;
    need(Number.isInteger(ttlMs) && ttlMs >= 1000 && ttlMs <= 86_400_000, 'ttlMs is an integer from 1000 to 86400000');
    need(body.takeover === undefined || typeof body.takeover === 'boolean', 'takeover must be a boolean');
    const sid = meta.sessionId;
    return this.idempotent(`session:${sid}`, body.requestId, 'claim', body, () => {
      const { version, lease } = this.currentLease(sid);
      let tookOverFrom, v = version;
      if (lease && !this.holds(lease, ctx)) {
        if (!(body.takeover && lease.principal === ctx.principal)) this.heldError(lease, ctx);
        this.setLease(sid, v++, null, 'lease.revoked', { clientId: lease.clientId, by: ctx.clientId, reason: 'takeover' });
        tookOverFrom = this.leaseView(lease);
      }
      const next = this.newLease(ctx, ttlMs);
      this.setLease(sid, v, next, 'lease.claimed');
      return frame(200, 'driver.claimed', { lease: this.leaseView(next), ...(tookOverFrom ? { tookOverFrom } : {}) }, body.requestId);
    });
  }

  release(ctx, meta, body) {
    need(isRid(body.requestId), 'requestId is required');
    const sid = meta.sessionId;
    return this.idempotent(`session:${sid}`, body.requestId, 'release', body, () => {
      const { version, lease } = this.currentLease(sid);
      if (!this.holds(lease, ctx)) no(409, 'lease_not_held', 'this client does not hold the lease');
      this.setLease(sid, version, null, 'lease.released', { clientId: lease.clientId });
      return frame(200, 'driver.released', { lease: null }, body.requestId);
    });
  }

  command(ctx, meta, body) {
    need(isRid(body.requestId), 'requestId is required');
    need(OPS.includes(body.op), `unknown op ${body.op}`);
    const { op } = body;
    if (['prompt', 'follow_up', 'steer'].includes(op)) need(typeof body.text === 'string' && body.text.length > 0 && body.text.length <= 65536, 'text is required');
    if (op === 'cancel') need(typeof body.commandId === 'string', 'commandId is required');
    if (op === 'set_room_policy') need(['observe', 'suggest', 'co-drive', 'mute'].includes(body.policy), 'policy is observe, suggest, co-drive or mute');
    if (op === 'accept_chime' || op === 'reject_chime') need(typeof body.chimeId === 'string' && body.chimeId, 'chimeId is required');
    const sid = meta.sessionId;
    return this.idempotent(`session:${sid}`, body.requestId, 'command', body, () => {
      if (op === 'fork' || op === 'clone') no(409, 'nothing_to_fork', 'this host keeps no transcript to branch from');
      const { version, lease } = this.currentLease(sid);
      if (!lease) no(409, 'lease_required', 'claim the lease first');
      if (!this.holds(lease, ctx)) this.heldError(lease, ctx);
      if (Date.parse(lease.expiresAt) - Date.now() < lease.ttlMs / 2) this.setLease(sid, version, this.newLease(ctx, lease.ttlMs), 'lease.renewed');
      const commandId = body.commandId || body.requestId;
      const ok = (type, value) => frame(200, type, value, body.requestId);
      switch (op) {
        case 'set_room_policy':
          this.append(sid, 'room.policy', { policy: body.policy, by: ctx.clientId });
          return ok('room.policy', { policy: body.policy });
        case 'accept_chime':
        case 'reject_chime': {
          if (!this.fold(sid).pending.some((c) => c.chimeId === body.chimeId)) no(409, 'chime_not_pending', `${body.chimeId} is not pending`);
          if (op === 'accept_chime') no(503, 'model_unavailable', 'this host has no model to run an accepted chime');
          this.append(sid, 'chime.resolved', { chimeId: body.chimeId, status: 'rejected', by: ctx.clientId });
          return ok('chime.rejected', { chimeId: body.chimeId });
        }
        case 'abort':
          this.append(sid, 'command.accepted', { commandId, op });
          this.append(sid, 'command.completed', { commandId, op });
          return ok('command.accepted', { command: { commandId, requestId: body.requestId, op, status: 'completed', result: { abortedRun: false } } });
        case 'cancel': return no(409, 'not_cancellable', `${body.commandId} is not queued`);
        case 'shutdown': {
          this.setLease(sid, this.getLease(sid).version, null, 'lease.released', { clientId: lease.clientId });
          this.append(sid, 'session.shutdown', { by: ctx.clientId });
          return ok('closed', { sessionId: sid });
        }
        default: return no(503, 'model_unavailable', 'this host has no model');
      }
    });
  }

  chime(ctx, sid, body) {
    const meta = ID.test(sid) ? this.getSession(sid) : null;
    if (!meta || (ctx.graphId && meta.graphId !== ctx.graphId)) no(404, 'not_found', `no session ${sid}`);
    need(isRid(body.requestId), 'requestId is required');
    need(typeof body.author === 'string' && /^[A-Za-z0-9 _.-]{1,64}$/.test(body.author), 'author is 1 to 64 of letters, digits, space, _ . -');
    need(typeof body.text === 'string' && body.text.length > 0 && body.text.length <= 16000, 'text is 1 to 16000 characters');
    const delivery = body.delivery ?? 'follow_up';
    need(['prompt', 'follow_up', 'steer'].includes(delivery), 'delivery is prompt, follow_up or steer');
    return this.idempotent(`chime:${sid}:${ctx.principal}`, body.requestId, 'chime', body, () => {
      const policy = this.fold(sid).roomPolicy;
      if (policy === 'observe' || policy === 'mute') return frame(200, 'chime.rejected', { disposition: 'rejected', policy }, body.requestId);
      const chimeId = `chime-${this.lastSeq(sid) + 1}`;
      const c = { chimeId, author: body.author, text: body.text, delivery, principal: ctx.principal, clientId: ctx.clientId, status: 'pending', receivedAt: new Date().toISOString() };
      this.append(sid, 'chime.received', { chime: c });
      return frame(200, 'chime.accepted', { disposition: 'pending', chimeId, policy, ...(policy === 'co-drive' ? { message: 'this host has no model: held for the driver' } : {}) }, body.requestId);
    });
  }

  capsule(meta) {
    const s = this.summary(meta);
    return frame(200, 'session.capsule', {
      schema: 'sophia.vehicle-session-capsule.v2', sessionId: meta.sessionId, graphId: s.graphId, profile: s.profile, access: s.access, model: s.model,
      status: s.status, cursor: s.cursor, lease: s.lease, budget: s.budget, commandSummary: { counts: {}, recent: [] },
      milestones: [], omittedMilestones: 0, transcript: [], omittedTranscriptItems: 0, authority: { mode: 'read', mutations: false },
    });
  }
}
