// The ride host's storage: the one interface the HTTP layer (serve.mjs) talks to, and an in-memory implementation.
//
// The host is the single writer per session: serve.mjs runs every mutating request of one session through one
// queue, so an implementation needs atomicity per call, not cross-call locking. A SQL implementation would map
//   sessions(id pk, principal, graph_id, meta json, deleted_at), events(session_id, seq, ts, type, payload,
//   pk(session_id, seq)), leases(session_id pk, version, lease json), idem(scope, key, body_hash, frame, pk(scope, key)).
//
// Interface (every method may return a promise; callers always await):
//
//   createSession(meta)                    -> meta
//       meta = {sessionId, principal, graphId, ...}. Fails if the id exists. Does not append an event.
//   getSession(sessionId)                  -> meta | null
//       null for unknown and for deleted sessions.
//   listSessions(principal, graphId|null)  -> meta[]
//       The principal's live sessions; on one graph, or on every graph when graphId is null. Any order.
//   updateSession(sessionId, patch)        -> meta
//       Shallow merge into meta (title, updatedAt). Meta is a cache of the log, never the only record of a fact.
//   deleteSession(sessionId)               -> void
//       From now on getSession is null and listSessions omits it; its events stay readable (the trash).
//   append(sessionId, type, payload)       -> event {seq, ts, type, payload}
//       INVARIANT: seq = previous last seq + 1, starting at 1; assigned once, atomically with the write (in SQL:
//       insert ... select coalesce(max(seq),0)+1 under the session's single writer, pk(session_id, seq) as the guard).
//       After it is durable, every subscriber of the session is called with the event.
//   readAfter(sessionId, after, limit)     -> event[]
//       Events with seq > after, ascending, at most limit. Never a gap: if seq k is returned, every j in
//       (after, k) is returned before it.
//   lastSeq(sessionId)                     -> int (0 when none)
//   subscribe(sessionId, fn(event))        -> unsubscribe()
//       Called after each append. In SQL: LISTEN/NOTIFY, or a poll of lastSeq; a missed wakeup must only delay.
//   getLease(sessionId)                    -> {version, lease}  (lease null or {principal, clientId, claimedAt, expiresAt, ttlMs})
//   casLease(sessionId, version, lease)    -> boolean
//       Writes lease and version+1 only if the stored version is still `version`. False means: re-read, decide again.
//   getIdem(scope, key)                    -> {bodyHash, status, frame} | null
//   putIdem(scope, key, record)            -> boolean
//       Insert-if-absent: false if (scope, key) already has a record (the first answer wins). Records are kept for
//       the session's life here; a real store keeps them for a window.

export class MemoryStore {
  #sessions = new Map(); // id -> meta (with deleted flag)
  #events = new Map(); // id -> event[]
  #subs = new Map(); // id -> Set<fn>
  #leases = new Map(); // id -> {version, lease}
  #idem = new Map(); // `${scope}\0${key}` -> record

  createSession(meta) {
    if (this.#sessions.has(meta.sessionId)) throw new Error(`session ${meta.sessionId} exists`);
    this.#sessions.set(meta.sessionId, { ...meta });
    this.#events.set(meta.sessionId, []);
    this.#leases.set(meta.sessionId, { version: 0, lease: null });
    return { ...meta };
  }
  getSession(id) {
    const m = this.#sessions.get(id);
    return m && !m.deleted ? { ...m } : null;
  }
  listSessions(principal, graphId) {
    return [...this.#sessions.values()]
      .filter((m) => !m.deleted && m.principal === principal && (graphId === null || m.graphId === graphId))
      .map((m) => ({ ...m }));
  }
  updateSession(id, patch) {
    const m = this.#sessions.get(id);
    Object.assign(m, patch);
    return { ...m };
  }
  deleteSession(id) { this.#sessions.get(id).deleted = true; }

  append(id, type, payload) {
    const log = this.#events.get(id);
    const event = { seq: log.length + 1, ts: new Date().toISOString(), type, payload };
    log.push(event);
    for (const fn of this.#subs.get(id) || []) fn(event);
    return event;
  }
  readAfter(id, after, limit) {
    const log = this.#events.get(id) || [];
    return log.slice(Math.max(0, after), Math.max(0, after) + limit);
  }
  lastSeq(id) { return (this.#events.get(id) || []).length; }
  subscribe(id, fn) {
    if (!this.#subs.has(id)) this.#subs.set(id, new Set());
    this.#subs.get(id).add(fn);
    return () => this.#subs.get(id)?.delete(fn);
  }

  getLease(id) { return { ...this.#leases.get(id) }; }
  casLease(id, version, lease) {
    const cur = this.#leases.get(id);
    if (!cur || cur.version !== version) return false;
    this.#leases.set(id, { version: version + 1, lease });
    return true;
  }

  getIdem(scope, key) { return this.#idem.get(`${scope}\0${key}`) || null; }
  putIdem(scope, key, record) {
    const k = `${scope}\0${key}`;
    if (this.#idem.has(k)) return false;
    this.#idem.set(k, record);
    return true;
  }
}
