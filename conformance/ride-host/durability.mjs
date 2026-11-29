#!/usr/bin/env node
// Durability of a ride host's store: kill the host (SIGKILL) and start it again on the same state, at three
// points, and check what docs/ride-protocol.md ("Durability") says survives.
//
//   node conformance/ride-host/durability.mjs [--host reference | --host worker --worker-dir <dir>] [--json out.jsonl] [--loops 20]
//
// --host reference (the default) runs reference-host/serve.mjs with --store sqlite:<a temporary file>.
// --host worker runs the Durable Object host under the local Workers runtime (`wrangler dev`) with a temporary
// persisted state directory (see worker-host/README in the report). Node 22, no dependencies.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Suite, ensure, fail, isRed, parseArgs, printMatrix } from './runner.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const a = parseArgs(process.argv.slice(2));
const hostKind = a.host || 'reference';
const PROTOCOL = 'sophia.vehicle-ride.v2';
const TOKEN = 'dur-one', TOKEN2 = 'dur-two', GRAPH = 'notes';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ride-durability-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

// ---- the host under test: start on a state location, kill with SIGKILL
class Host {
  constructor(name) { this.name = name; this.state = path.join(root, name); this.pids = []; }
  async start(env = {}) {
    this.port = await freePort();
    let cmd, args, cwd;
    if (hostKind === 'reference') {
      cmd = process.execPath;
      args = [path.join(here, 'reference-host/serve.mjs'), '--port', String(this.port), '--token', TOKEN, '--token2', TOKEN2, '--store', `sqlite:${this.state}.db`];
    } else {
      const dir = path.resolve(a['worker-dir'] || path.join(here, 'worker-host'));
      cmd = path.join(dir, 'node_modules/.bin/wrangler');
      args = ['dev', '--local', '--port', String(this.port), '--ip', '127.0.0.1', '--persist-to', this.state, '--var', `RIDE_TOKENS:${TOKEN}=token:1,${TOKEN2}=token:2`, '--show-interactive-dev-session=false', '--log-level', 'warn'];
      // The runtime has no in-process kill: the hook fails the request inside its transaction instead.
      if (env.RIDE_HOST_KILL_AFTER_APPENDS) args.push('--var', `RIDE_FAIL_AFTER_APPENDS:${env.RIDE_HOST_KILL_AFTER_APPENDS}`);
      env = { ...env, WRANGLER_SEND_METRICS: 'false' };
      delete env.RIDE_HOST_KILL_AFTER_APPENDS;
      cwd = dir;
    }
    const log = fs.openSync(path.join(root, `${this.name}.log`), 'a');
    // detached: the host leads its own process group, so a SIGKILL to the group takes every process it started.
    this.child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', log, log], detached: true });
    fs.closeSync(log);
    this.pids.push(this.child.pid);
    this.exited = new Promise((resolve) => this.child.on('exit', (code, signal) => resolve({ code, signal })));
    this.base = `http://127.0.0.1:${this.port}/services/vehicle/g/${GRAPH}`;
    const t0 = Date.now();
    for (;;) {
      try { if ((await fetch(`http://127.0.0.1:${this.port}/services/vehicle/health`)).ok) break; } catch {}
      if (Date.now() - t0 > 60_000) throw new Error(`${this.name}: the host did not start (see ${root}/${this.name}.log)`);
      await sleep(100);
    }
    return this;
  }
  /** SIGKILL the whole process group (wrangler starts a node child and workerd children), then wait until no
   *  process of the group is left, so nothing of this host outlives the call. */
  async kill() {
    const group = -this.child.pid;
    try { process.kill(group, 'SIGKILL'); } catch {}
    const exit = await this.exited;
    for (let i = 0; i < 100; i++) {
      try { process.kill(group, 0); } catch { return exit; } // ESRCH: the group is empty
      try { process.kill(group, 'SIGKILL'); } catch {}
      await sleep(100);
    }
    throw new Error(`${this.name}: processes of group ${this.child.pid} outlived SIGKILL for 10 s`);
  }
}

async function call(host, method, p, { token = TOKEN, client = 'dur-a', body, query = '', accept = 'application/json' } = {}) {
  const headers = { accept, authorization: `Bearer ${token}`, 'x-vehicle-client-id': client };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(`${host.base}${p}${query}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, body: json };
}
const show = (r) => `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`;
const ok = (r, status, type) => { ensure(r.status === status && r.body?.type === type, () => `expected ${status} ${type}, got ${show(r)}`); return r.body; };
async function log(host, sid) {
  const out = []; let since = 0;
  for (;;) {
    const f = ok(await call(host, 'GET', `/sessions/${sid}/events`, { query: `?since=${since}` }), 200, 'watch.completed');
    out.push(...f.value.events); since = f.value.cursor;
    if (!f.value.more) return out;
  }
}
function contiguous(events) {
  for (let i = 0; i < events.length; i++) if (events[i].seq !== i + 1) return `seq ${events[i].seq} at position ${i} (seqs ${events.map((e) => e.seq).join(',')})`;
  return '';
}
/** Read an event stream with Last-Event-ID until `untilSeq`, or `ms`. */
async function streamFrom(host, sid, lastEventId, untilSeq, ms = 5000) {
  const ac = new AbortController();
  const r = await fetch(`${host.base}/sessions/${sid}/events`, { headers: { accept: 'text/event-stream', authorization: `Bearer ${TOKEN}`, 'last-event-id': String(lastEventId) }, signal: ac.signal });
  ensure(r.status === 200, `stream: ${r.status}`);
  const seqs = [];
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const reader = r.body.getReader(); let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
      for (const m of buf.matchAll(/^id: (\d+)$/gm)) if (!seqs.includes(Number(m[1]))) seqs.push(Number(m[1]));
      if (seqs.includes(untilSeq)) break;
    }
  } catch {}
  clearTimeout(timer); ac.abort();
  return seqs;
}
const policy = (host, requestId, value = 'suggest', client = 'dur-a') => call(host, 'POST', `/sessions/${host.sid}/commands`, { client, body: { requestId, op: 'set_room_policy', policy: value } });
const abort = (host, requestId) => call(host, 'POST', `/sessions/${host.sid}/commands`, { body: { requestId, op: 'abort', commandId: requestId } });

/** What must hold after any restart: listed, the log as before (a prefix of it, no gap, no repeat), reconnects. */
async function afterRestart(host, before, t) {
  await t('the-session-still-lists', async () => {
    const list = ok(await call(host, 'GET', '/sessions'), 200, 'session.list');
    ensure(list.value.sessions.some((s) => s.sessionId === host.sid), 'not listed after the restart');
  });
  const events = await log(host, host.sid);
  await t('the-log-is-intact-with-no-gap-and-no-repeat', async () => {
    const gap = contiguous(events); ensure(!gap, gap);
    ensure(events.length >= before.length, `${before.length} events before the kill, ${events.length} after`);
    ensure(JSON.stringify(events.slice(0, before.length)) === JSON.stringify(before), 'the events seen before the kill changed');
    return `${before.length} events before, ${events.length} after`;
  });
  const n = Math.max(1, Math.floor(events.length / 2));
  await t('since-n-after-the-restart-misses-nothing-and-replays-nothing', async () => {
    const f = ok(await call(host, 'GET', `/sessions/${host.sid}/events`, { query: `?since=${n}` }), 200, 'watch.completed');
    ensure(JSON.stringify(f.value.events) === JSON.stringify(events.filter((e) => e.seq > n)), `since=${n}: ${f.value.events.map((e) => e.seq).join(',')}`);
  });
  await t('last-event-id-after-the-restart-misses-nothing-and-replays-nothing', async () => {
    const last = events.at(-1).seq;
    const seqs = await streamFrom(host, host.sid, n, last);
    ensure(JSON.stringify(seqs) === JSON.stringify(events.filter((e) => e.seq > n).map((e) => e.seq)), `Last-Event-ID ${n}: ${seqs.join(',')}`);
    return `Last-Event-ID ${n} -> ${seqs[0]}..${seqs.at(-1)}`;
  });
  return events;
}

const suite = new Suite(`durability-${hostKind}`);
const check = (name, body) => suite.check(name, body);
const hosts = [];
let started = 0;

try {
  // ---- 1. Killed while idle
  {
    const h = await new Host('idle').start(); hosts.push(h);
    const t = (name, body) => check(`idle: ${name}`, body);
    const create = { requestId: `c-${randomUUID()}`, claim: true, title: 'durability' };
    const created = ok(await call(h, 'POST', '/sessions', { body: create }), 201, 'session.created');
    h.sid = created.value.session.sessionId;
    for (let i = 0; i < 3; i++) ok(await policy(h, `p${i}-${h.sid}`), 200, 'room.policy');
    const chime = ok(await call(h, 'POST', `/sessions/${h.sid}/chimes`, { token: TOKEN2, client: 'dur-b', body: { requestId: `ch-${h.sid}`, author: 'Codex', text: 'before the kill' } }), 200, 'chime.accepted');
    const claimBody = { requestId: `k-${h.sid}` };
    const claimed = ok(await call(h, 'POST', `/sessions/${h.sid}/claim`, { body: claimBody }), 200, 'driver.claimed');
    const before = await log(h, h.sid);
    const leaseBefore = ok(await call(h, 'GET', `/sessions/${h.sid}`), 200, 'session.snapshot').value.session.lease;
    const sigkill = await h.kill();
    await t('the-host-died-of-sigkill', async () => { ensure(sigkill.signal === 'SIGKILL', JSON.stringify(sigkill)); });
    await h.start();
    started++;
    await afterRestart(h, before, t);
    await t('an-idempotent-request-retried-across-the-restart-gets-its-recorded-answer', async () => {
      const again = ok(await call(h, 'POST', `/sessions/${h.sid}/claim`, { body: claimBody }), 200, 'driver.claimed');
      ensure(again.replayed === true && again.value.replayed === undefined, `claim replay: ${JSON.stringify(again).slice(0, 200)}`);
      ensure(JSON.stringify(again.value) === JSON.stringify(claimed.value), 'the replayed answer differs from the recorded one');
      const recreated = ok(await call(h, 'POST', '/sessions', { body: create }), 200, 'session.created');
      ensure(recreated.value.replayed === true && recreated.replayed === undefined && recreated.value.session.sessionId === h.sid, `create replay: ${JSON.stringify(recreated).slice(0, 200)}`);
      const rechime = ok(await call(h, 'POST', `/sessions/${h.sid}/chimes`, { token: TOKEN2, client: 'dur-b', body: { requestId: `ch-${h.sid}`, author: 'Codex', text: 'before the kill' } }), 200, 'chime.accepted');
      ensure(rechime.replayed === true && rechime.value.chimeId === chime.value.chimeId, `chime replay: ${JSON.stringify(rechime).slice(0, 200)}`);
      const events = await log(h, h.sid);
      ensure(events.length === before.length, `the replays appended ${events.length - before.length} event(s)`);
    });
    await t('the-lease-survives-the-restart-unchanged', async () => {
      const lease = ok(await call(h, 'GET', `/sessions/${h.sid}`), 200, 'session.snapshot').value.session.lease;
      ensure(JSON.stringify(lease) === JSON.stringify(leaseBefore), `before ${JSON.stringify(leaseBefore)}, after ${JSON.stringify(lease)}`);
      ok(await policy(h, `after-${h.sid}`), 200, 'room.policy');
      const held = await policy(h, `other-${h.sid}`, 'suggest', 'dur-c');
      ensure(held.status === 409 && held.body.code === 'lease_held', `another client after the restart: ${show(held)}`);
      return `holder ${lease.clientId}, expires ${lease.expiresAt}`;
    });
    await t('a-pending-chime-survives-the-restart', async () => {
      const snap = ok(await call(h, 'GET', `/sessions/${h.sid}`), 200, 'session.snapshot');
      ensure(snap.value.chimes.some((c) => c.chimeId === chime.value.chimeId), `pending chimes: ${JSON.stringify(snap.value.chimes)}`);
    });
    await h.kill();
  }

  // ---- 2. Killed in the middle of a write: a hook kills the host inside a transaction
  for (const [what, appendsBefore, request] of [
    // create appends 2 (session.created, lease.claimed); the abort appends 2 more; kill after the 3rd append.
    ['abort', 3, (h, id) => abort(h, id)],
    // create 2, then a takeover by another client of the same principal appends 2 (lease.revoked, lease.claimed).
    ['takeover', 3, (h, id) => call(h, 'POST', `/sessions/${h.sid}/claim`, { client: 'dur-b2', body: { requestId: id, takeover: true } })],
  ]) {
    const h = new Host(`mid-${what}`); hosts.push(h);
    await h.start({ RIDE_HOST_KILL_AFTER_APPENDS: String(appendsBefore) });
    const t = (name, body) => check(`mid-write (${what}): ${name}`, body);
    const created = ok(await call(h, 'POST', '/sessions', { body: { requestId: `c-${randomUUID()}`, claim: true } }), 201, 'session.created');
    h.sid = created.value.session.sessionId;
    const before = await log(h, h.sid);
    const id = `${what}-${h.sid}`;
    let answered;
    try { answered = await request(h, id); } catch (e) { answered = { error: e.cause?.code || e.message }; }
    if (hostKind === 'reference') {
      const died = await Promise.race([h.exited, sleep(5000).then(() => null)]);
      await t('the-kill-landed-inside-the-write', async () => {
        ensure(died?.signal === 'SIGKILL', `the hook did not fire: ${JSON.stringify(died)}`);
        ensure(answered.error, `the request was answered before the kill: ${JSON.stringify(answered).slice(0, 160)}`);
        return `the client saw: ${answered.error}`;
      });
    } else {
      // The Workers runtime: the hook threw inside the transaction (a failure, not a kill); then a real SIGKILL.
      await t('the-failure-landed-inside-the-write', async () => {
        ensure(answered.status === 500 && answered.body?.code === 'internal_error', `expected the hook's 500, got ${show(answered)}`);
        return `the client saw: ${answered.status} ${answered.body.message}`;
      });
      await h.kill();
    }
    await h.start();
    started++;
    const events = await afterRestart(h, before, t);
    await t('a-write-killed-midway-left-nothing-behind', async () => {
      ensure(events.length === before.length, `a half-done ${what} left ${JSON.stringify(events.slice(before.length).map((e) => e.type))}`);
    });
    await t('its-retry-runs-once', async () => {
      const r = await request(h, id);
      ensure(r.status === 200 && r.body.replayed === undefined, `retry: ${show(r)}`);
      const after = await log(h, h.sid);
      const added = after.slice(before.length).map((e) => e.type);
      const expected = what === 'abort' ? ['command.accepted', 'command.completed'] : ['lease.revoked', 'lease.claimed'];
      ensure(JSON.stringify(added) === JSON.stringify(expected), `the retry added ${JSON.stringify(added)}`);
      const replay = await request(h, id);
      ensure(replay.body.replayed === true && (await log(h, h.sid)).length === after.length, `a second retry: ${show(replay)}`);
      if (what === 'takeover') {
        const lease = ok(await call(h, 'GET', `/sessions/${h.sid}`), 200, 'session.snapshot').value.session.lease;
        ensure(lease?.clientId === 'dur-b2', `the lease after the retried takeover: ${JSON.stringify(lease)}`);
      }
    });
    await h.kill();
  }

  // ---- 2b. Killed from outside during a tight loop of writes (statistical)
  {
    const loops = Number(a.loops || 10);
    const t = (name, body) => check(`mid-write (loop): ${name}`, body);
    let inFlightTotal = 0, landedUnanswered = 0, answeredTotal = 0, hits = 0;
    const problems = [];
    for (let round = 0; round < loops; round++) {
      const h = new Host(`loop-${round}`); hosts.push(h);
      await h.start();
      h.sid = ok(await call(h, 'POST', '/sessions', { body: { requestId: `c-${randomUUID()}`, claim: true } }), 201, 'session.created').value.session.sessionId;
      const ids = []; const answers = new Map();
      let stop = false;
      const writers = Array.from({ length: 4 }, async (_, w) => {
        for (let i = 0; !stop; i++) {
          const id = `w${w}-${i}-${h.sid}`; ids.push(id);
          try { const r = await abort(h, id); answers.set(id, r.status); } catch { answers.set(id, 'reset'); }
        }
      });
      await sleep(150 + Math.floor(Math.random() * 150));
      stop = true; // no request starts after this: what is unanswered was in flight at the kill
      await h.kill();
      await Promise.all(writers);
      await h.start();
      started++;
      const events = await log(h, h.sid);
      const gap = contiguous(events); if (gap) problems.push(`round ${round}: ${gap}`);
      const accepted = new Map();
      for (const e of events) if (e.type === 'command.accepted') accepted.set(e.payload.commandId, (accepted.get(e.payload.commandId) || 0) + 1);
      const inFlight = ids.filter((id) => answers.get(id) !== 200);
      const answered = ids.filter((id) => answers.get(id) === 200);
      answeredTotal += answered.length; inFlightTotal += inFlight.length;
      if (inFlight.length) hits++;
      for (const id of answered) if (accepted.get(id) !== 1) problems.push(`round ${round}: answered ${id} is in the log ${accepted.get(id) || 0} times`);
      for (const id of inFlight) {
        if (accepted.get(id)) landedUnanswered++;
        const r = await abort(h, id);
        if (r.status !== 200) problems.push(`round ${round}: retry of ${id}: ${show(r)}`);
        else if (Boolean(accepted.get(id)) !== (r.body.replayed === true)) problems.push(`round ${round}: ${id} ${accepted.get(id) ? 'had landed but was not replayed' : 'had not landed but was replayed'}`);
      }
      const after = await log(h, h.sid);
      const counts = new Map();
      for (const e of after) if (e.type === 'command.accepted') counts.set(e.payload.commandId, (counts.get(e.payload.commandId) || 0) + 1);
      for (const id of ids) if (counts.get(id) !== 1) problems.push(`round ${round}: ${id} in the log ${counts.get(id) || 0} times after the retries`);
      if (contiguous(after)) problems.push(`round ${round}: ${contiguous(after)}`);
      await h.kill();
    }
    await t('every-request-lands-exactly-once-after-retry', async () => {
      ensure(problems.length === 0, problems.slice(0, 5).join('; '));
      return `${loops} kills; a request was in flight at ${hits} of them; ${answeredTotal} answered before the kills, ${inFlightTotal} in flight (${landedUnanswered} had committed without the client hearing, replayed on retry; the rest ran on retry)`;
    });
  }

  // ---- 3. Killed with a long-poll and a stream waiting
  {
    const h = await new Host('waiting').start(); hosts.push(h);
    const t = (name, body) => check(`waiting: ${name}`, body);
    h.sid = ok(await call(h, 'POST', '/sessions', { body: { requestId: `c-${randomUUID()}`, claim: true } }), 201, 'session.created').value.session.sessionId;
    ok(await policy(h, `p-${h.sid}`), 200, 'room.policy');
    const before = await log(h, h.sid);
    const cursor = before.at(-1).seq;
    const t0 = Date.now();
    const waiting = call(h, 'GET', `/sessions/${h.sid}/events`, { query: `?since=${cursor}&waitMs=20000` }).then((r) => ({ r }), (e) => ({ e: e.cause?.code || e.message }));
    const streaming = streamFrom(h, h.sid, cursor, cursor + 1, 20000);
    await sleep(500);
    await h.kill();
    const lp = await waiting;
    const st = await streaming;
    await t('the-waiting-long-poll-ends-at-the-kill', async () => {
      ensure(lp.e && Date.now() - t0 < 10000, `the long-poll answered ${JSON.stringify(lp.r)?.slice(0, 160)} after ${Date.now() - t0} ms`);
      ensure(st.length === 0, `the stream saw ${st.join(',')}`);
      return `the client saw ${lp.e} after ${Date.now() - t0} ms; the stream got nothing`;
    });
    await h.start();
    started++;
    await afterRestart(h, before, t);
    await t('a-reconnected-long-poll-gets-the-next-event-and-nothing-invented', async () => {
      const idle = ok(await call(h, 'GET', `/sessions/${h.sid}/events`, { query: `?since=${cursor}&waitMs=1000` }), 200, 'watch.completed');
      ensure(idle.value.events.length === 0, `after the restart, since=${cursor} returned ${JSON.stringify(idle.value.events.map((e) => e.type))}`);
      const again = call(h, 'GET', `/sessions/${h.sid}/events`, { query: `?since=${cursor}&waitMs=10000` });
      await sleep(300);
      ok(await policy(h, `q-${h.sid}`), 200, 'room.policy');
      const woke = ok(await again, 200, 'watch.completed');
      ensure(woke.value.events[0]?.seq === cursor + 1, `woke with ${JSON.stringify(woke.value.events.map((e) => e.seq))}`);
    });
    await h.kill();
  }
} catch (e) {
  await check('harness', () => { throw e; });
} finally {
  for (const h of hosts) await h.kill().catch(() => {});
}

console.log(`durability of the ${hostKind} host (state under ${root})`);
printMatrix(suite.records);
console.log(`host pids started: ${hosts.flatMap((h) => h.pids).join(' ')}`);
if (a.json && a.json !== true) fs.writeFileSync(a.json, suite.records.map((r) => JSON.stringify(r)).join('\n') + '\n');
if (!a.keep) fs.rmSync(root, { recursive: true, force: true });
process.exit(suite.records.some(isRed) ? 1 : 0);
