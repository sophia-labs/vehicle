// The ride host's storage interface (store.mjs) on SQLite, with Node's built-in `node:sqlite` (Node 22.5 and
// later; no flag from 22.13, an ExperimentalWarning only). One file per host. The schema and the invariant each
// constraint enforces are in docs/ride-protocol.md, "For a second host".
//
// One writer: SQLite has one writer per file, and this host has one connection. serve.mjs runs every request
// that can write through `atomic(fn)`: one request at a time for the whole host, each in its own transaction
// (BEGIN IMMEDIATE ... COMMIT), so a request's events, its lease change and its idempotency record land
// together or not at all. A refusal (a RideError) is an answer: what it wrote (a `lease.expired` noticed on the
// way) is committed. Any other exception rolls the request back. Subscribers hear an event only after its
// transaction commits, and readers outside a transaction (the events route) see committed events only.
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA } from './schema.mjs';

export { SCHEMA };

export class SqliteStore {
  #db;
  #subs = new Map(); // session id -> Set<fn>
  #pending = []; // events appended in the open transaction, told to subscribers at commit
  #committed = new Map(); // session id -> last committed seq
  #inTx = false;
  #queue = Promise.resolve();
  #s;

  constructor(path) {
    this.#db = new DatabaseSync(path);
    // WAL with synchronous=FULL: a committed transaction survives the process being killed (and a power cut).
    this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    this.#db.exec(SCHEMA);
    const p = (sql) => this.#db.prepare(sql);
    this.#s = {
      insertSession: p('INSERT INTO sessions (session_id, principal, graph_id, meta) VALUES (?, ?, ?, ?)'),
      insertLease: p('INSERT INTO leases (session_id, version, lease) VALUES (?, 0, NULL)'),
      getSession: p('SELECT meta FROM sessions WHERE session_id = ? AND deleted = 0'),
      listAll: p('SELECT meta FROM sessions WHERE principal = ? AND deleted = 0'),
      listGraph: p('SELECT meta FROM sessions WHERE principal = ? AND graph_id = ? AND deleted = 0'),
      setMeta: p('UPDATE sessions SET meta = ? WHERE session_id = ?'),
      deleteSession: p('UPDATE sessions SET deleted = 1 WHERE session_id = ?'),
      append: p(`INSERT INTO events (session_id, seq, ts, type, payload)
                 SELECT ?1, coalesce(max(seq), 0) + 1, ?2, ?3, ?4 FROM events WHERE session_id = ?1 RETURNING seq`),
      readAfter: p('SELECT seq, ts, type, payload FROM events WHERE session_id = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT ?'),
      lastSeq: p('SELECT coalesce(max(seq), 0) AS seq FROM events WHERE session_id = ?'),
      getLease: p('SELECT version, lease FROM leases WHERE session_id = ?'),
      casLease: p('UPDATE leases SET version = version + 1, lease = ? WHERE session_id = ? AND version = ?'),
      getIdem: p('SELECT body_hash, frame FROM idem WHERE scope = ? AND key = ?'),
      putIdem: p('INSERT INTO idem (scope, key, body_hash, frame) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING'),
    };
    // A test hook: SIGKILL this process right after the Nth append, inside its transaction (before COMMIT).
    this.killAfterAppends = Number(process.env.RIDE_HOST_KILL_AFTER_APPENDS || 0);
    this.appends = 0;
  }

  /** Run `fn` as one transaction, one at a time for the whole host. `isAnswer(e)`: commit despite the throw. */
  atomic(fn, isAnswer = () => false) {
    const run = this.#queue.then(async () => {
      this.#db.exec('BEGIN IMMEDIATE');
      this.#inTx = true;
      try {
        const out = await fn();
        this.#commit();
        return out;
      } catch (e) {
        if (isAnswer(e)) this.#commit();
        else this.#rollback();
        throw e;
      }
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  #commit() {
    this.#db.exec('COMMIT');
    this.#inTx = false;
    const told = this.#pending;
    this.#pending = [];
    for (const [id, event] of told) {
      this.#committed.set(id, Math.max(this.#committed.get(id) ?? 0, event.seq));
      for (const fn of this.#subs.get(id) || []) fn(event);
    }
  }

  #rollback() {
    this.#db.exec('ROLLBACK');
    this.#inTx = false;
    this.#pending = [];
  }

  #committedSeq(id) {
    if (!this.#committed.has(id) && !this.#inTx) this.#committed.set(id, this.#s.lastSeq.get(id).seq);
    if (!this.#committed.has(id)) {
      // Inside a transaction the table may hold this transaction's own rows: count those out.
      const own = this.#pending.filter(([sid]) => sid === id).length;
      return this.#s.lastSeq.get(id).seq - own;
    }
    return this.#committed.get(id);
  }

  createSession(meta) {
    this.#s.insertSession.run(meta.sessionId, meta.principal, meta.graphId, JSON.stringify(meta));
    this.#s.insertLease.run(meta.sessionId);
    return { ...meta };
  }
  getSession(id) {
    const row = this.#s.getSession.get(id);
    return row ? JSON.parse(row.meta) : null;
  }
  listSessions(principal, graphId) {
    const rows = graphId === null ? this.#s.listAll.all(principal) : this.#s.listGraph.all(principal, graphId);
    return rows.map((r) => JSON.parse(r.meta));
  }
  updateSession(id, patch) {
    const meta = { ...this.getSession(id), ...patch };
    this.#s.setMeta.run(JSON.stringify(meta), id);
    return meta;
  }
  deleteSession(id) { this.#s.deleteSession.run(id); }

  append(id, type, payload) {
    const ts = new Date().toISOString();
    const { seq } = this.#s.append.get(id, ts, type, JSON.stringify(payload));
    const event = { seq, ts, type, payload };
    if (this.#inTx) this.#pending.push([id, event]);
    else {
      this.#committed.set(id, seq);
      for (const fn of this.#subs.get(id) || []) fn(event);
    }
    if (this.killAfterAppends && ++this.appends === this.killAfterAppends) process.kill(process.pid, 'SIGKILL');
    return event;
  }
  /** `committed: true` (the events route): only events whose transaction has committed. */
  readAfter(id, after, limit, { committed = false } = {}) {
    const upTo = committed ? this.#committedSeq(id) : Number.MAX_SAFE_INTEGER;
    const n = Number.isFinite(limit) ? limit : -1;
    return this.#s.readAfter.all(id, Math.max(0, after), upTo, n).map((r) => ({ seq: r.seq, ts: r.ts, type: r.type, payload: JSON.parse(r.payload) }));
  }
  lastSeq(id) { return this.#s.lastSeq.get(id).seq; }
  subscribe(id, fn) {
    if (!this.#subs.has(id)) this.#subs.set(id, new Set());
    this.#subs.get(id).add(fn);
    return () => this.#subs.get(id)?.delete(fn);
  }

  getLease(id) {
    const row = this.#s.getLease.get(id);
    return row ? { version: row.version, lease: row.lease === null ? null : JSON.parse(row.lease) } : { version: 0, lease: null };
  }
  casLease(id, version, lease) {
    return this.#s.casLease.run(lease === null ? null : JSON.stringify(lease), id, version).changes === 1;
  }

  getIdem(scope, key) {
    const row = this.#s.getIdem.get(scope, key);
    return row ? { bodyHash: row.body_hash, frame: JSON.parse(row.frame) } : null;
  }
  putIdem(scope, key, record) {
    return this.#s.putIdem.run(scope, key, record.bodyHash, JSON.stringify(record.frame)).changes === 1;
  }

  close() { this.#db.close(); }
}
