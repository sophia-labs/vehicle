#!/usr/bin/env node
// The ride host suite: does a host speak `sophia.vehicle-ride.v2` as docs/ride-protocol.md says?
//
//   node conformance/ride-host/run.mjs --base <url> --token <t> [--token2 <t2>] [--graph <g>] [--json out.jsonl]
//
// --base ends where `/sessions` begins and must be bound to a graph (a session is created there), e.g.
//   http://127.0.0.1:7674/services/vehicle/g/notes
//   http://127.0.0.1:7674/o/user:owner/g/notes/services/vehicle/g/notes
// --token is sent as `Authorization: Bearer <t>`; --token2, another principal's, enables the isolation checks.
// --graph, when given, is the graph id the host must report on the session it creates.
//
// HTTP only (Node 22, no dependencies), no model call: the commands it sends are `set_room_policy`,
// `reject_chime` and lease verbs. It creates one session and deletes it at the end; a host that keeps deleted
// sessions in a trash keeps this one there. Exit 1 when any check is red.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Suite, ensure, fail, isRed, parseArgs, printMatrix, skip } from './runner.mjs';

const PROTOCOL = 'sophia.vehicle-ride.v2';
const a = parseArgs(process.argv.slice(2));
if (!a.base || !a.token || a.base === true || a.token === true) {
  console.error('usage: node conformance/ride-host/run.mjs --base <url ending where /sessions begins> --token <t> [--token2 <t2>] [--graph <g>] [--json out.jsonl]');
  process.exit(2);
}
const base = String(a.base).replace(/\/+$/, '');
const run = randomUUID().slice(0, 8);
const clientA = `ride-host-a-${run}`;
const clientB = `ride-host-b-${run}`;
let ids = 0;
const rid = (what) => `rh-${run}-${what}-${++ids}`;

/** One request: `{ status, body, ms }`; `body` is the parsed JSON (or the text when it is not JSON). */
async function call(method, path, { token = a.token, client = clientA, body, query = '' } = {}) {
  const headers = { accept: 'application/json', 'x-vehicle-client-id': client };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const t0 = performance.now();
  const response = await fetch(`${base}${path}${query}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(45_000) });
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, ms: Math.round(performance.now() - t0) };
}

const show = (r) => `${r.status} ${JSON.stringify(r.body).slice(0, 220)}`;

/** A frame: the envelope every ride answer carries. */
function frameOf(r, status, type) {
  ensure(r.status === status, () => `expected ${status} ${type}, got ${show(r)}`);
  ensure(r.body && typeof r.body === 'object', () => `not a JSON frame: ${show(r)}`);
  ensure(r.body.protocol === PROTOCOL, () => `protocol is ${JSON.stringify(r.body.protocol)}, not ${PROTOCOL}`);
  ensure(r.body.type === type, () => `type is ${JSON.stringify(r.body.type)}, not ${type}: ${show(r)}`);
  return r.body;
}

/** An error frame with this status and code. */
function refusal(r, status, code) {
  ensure(r.status === status && r.body?.type === 'error' && r.body?.code === code, () => `expected ${status} ${code}, got ${show(r)}`);
  ensure(r.body.protocol === PROTOCOL, () => `error frame without protocol: ${show(r)}`);
  return r.body;
}

/** Every event after `since`, by long-poll pages of at most 500. */
async function eventsSince(sid, since) {
  const all = [];
  let cursor = since;
  for (let page = 0; page < 100; page++) {
    const r = await call('GET', `/sessions/${sid}/events`, { query: `?since=${cursor}&waitMs=0` });
    const frame = frameOf(r, 200, 'watch.completed');
    all.push(...frame.value.events);
    cursor = frame.value.cursor;
    if (!frame.value.more) return { events: all, cursor };
  }
  fail('more than 100 pages of events');
}

/** Ascending, from `first`, no gap, no repeat. */
function contiguous(events, first) {
  for (let i = 0; i < events.length; i++) {
    if (events[i].seq !== first + i) return `seq ${events[i].seq} at position ${i}, expected ${first + i} (seqs: ${events.map((e) => e.seq).join(',')})`;
  }
  return '';
}

/**
 * Open an event stream from `since` (or with `Last-Event-ID`). `next(pred, ms)` resolves with the first event
 * frame that matches, or rejects after `ms`. Every `id:` line is checked against the frame's `cursor`.
 */
async function openStream(sid, { since, lastEventId } = {}) {
  const abort = new AbortController();
  const headers = { accept: 'text/event-stream', authorization: `Bearer ${a.token}`, 'x-vehicle-client-id': clientA };
  if (lastEventId !== undefined) headers['last-event-id'] = String(lastEventId);
  const query = since === undefined ? '' : `?since=${since}`;
  const response = await fetch(`${base}/sessions/${sid}/events${query}`, { headers, signal: abort.signal });
  const type = response.headers.get('content-type') || '';
  if (response.status !== 200 || !type.startsWith('text/event-stream')) {
    abort.abort();
    fail(`the event stream did not open: ${response.status} ${type} ${(await response.text().catch(() => '')).slice(0, 200)}`);
  }
  const frames = [];
  const waiters = new Set();
  const problems = [];
  let closed = false;
  (async () => {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut;
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const fields = {};
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) continue;
            const at = line.indexOf(':');
            if (at < 0) continue;
            const key = line.slice(0, at);
            const val = line.slice(at + 1).replace(/^ /, '');
            fields[key] = fields[key] === undefined ? val : `${fields[key]}\n${val}`;
          }
          if (fields.data === undefined) continue;
          let data;
          try { data = JSON.parse(fields.data); } catch { problems.push(`data is not JSON: ${fields.data.slice(0, 80)}`); continue; }
          if (data.ephemeral) continue;
          if (fields.id !== undefined && Number(fields.id) !== data.cursor) problems.push(`id: ${fields.id} but cursor ${data.cursor}`);
          frames.push(data);
          for (const w of waiters) w();
        }
      }
    } catch { /* aborted */ }
    closed = true;
    for (const w of waiters) w();
  })();
  const next = (pred, ms) => new Promise((resolve, reject) => {
    const look = () => {
      const hit = frames.find((f) => pred(f.event));
      if (hit) { done(); resolve(hit); } else if (closed) { done(); reject(new Fail('the event stream closed')); }
    };
    const timer = setTimeout(() => { done(); reject(new Fail(`no matching event within ${ms} ms (saw seqs ${frames.map((f) => f.event?.seq).join(',') || 'none'})`)); }, ms);
    const done = () => { clearTimeout(timer); waiters.delete(look); };
    waiters.add(look);
    look();
  });
  return { frames, problems, next, close: () => abort.abort() };
}

const suite = new Suite('ride-host');
const check = (name, body) => suite.check(name, body);
const state = { sid: undefined, created: undefined, leased: false, cursorAtStart: 0 };
const needSession = () => { if (!state.sid) skip('no session (create failed)'); return state.sid; };
const policy = (value, client = clientA) => call('POST', `/sessions/${state.sid}/commands`, { client, body: { requestId: rid('policy'), op: 'set_room_policy', policy: value } });

const createBody = { requestId: rid('create'), claim: false, title: `ride-host conformance ${run}` };

await check('create-returns-session-and-id', async () => {
  const r = await call('POST', '/sessions', { body: createBody });
  const frame = frameOf(r, 201, 'session.created');
  ensure(frame.requestId === createBody.requestId, `requestId not echoed: ${show(r)}`);
  const session = frame.value?.session;
  ensure(typeof session?.sessionId === 'string' && session.sessionId.length > 0, `no value.session.sessionId: ${show(r)}`);
  ensure(session.lease === null, `created with claim:false, but lease is ${JSON.stringify(session.lease)}`);
  if (a.graph) ensure(session.graphId === a.graph, `graphId ${session.graphId}, expected ${a.graph}`);
  ensure(Number.isInteger(session.cursor), `no integer cursor on the summary: ${JSON.stringify(session).slice(0, 200)}`);
  state.sid = session.sessionId;
  state.created = session;
  return `session ${session.sessionId} on graph ${session.graphId}, cursor ${session.cursor}`;
});

await check('create-replays-the-same-request-id', async () => {
  needSession();
  const r = await call('POST', '/sessions', { body: createBody });
  const frame = frameOf(r, 200, 'session.created');
  ensure(frame.value?.replayed === true, `no value.replayed: true on a repeated requestId: ${show(r)}`);
  ensure(frame.value?.session?.sessionId === state.sid, `a repeated requestId made another session: ${frame.value?.session?.sessionId}`);
});

await check('request-id-reused-with-another-body-conflicts', async () => {
  needSession();
  const r = await call('POST', '/sessions', { body: { ...createBody, title: 'something else' } });
  refusal(r, 409, 'request_id_conflict');
});

await check('list-shows-the-created-session', async () => {
  const sid = needSession();
  const frame = frameOf(await call('GET', '/sessions'), 200, 'session.list');
  ensure(Array.isArray(frame.value?.sessions), 'value.sessions is not an array');
  ensure(frame.value.sessions.some((s) => s.sessionId === sid), `session ${sid} is not listed`);
});

await check('another-principal-does-not-list-it', async () => {
  const sid = needSession();
  if (!a.token2) skip('one token given (pass --token2 for another principal)');
  const frame = frameOf(await call('GET', '/sessions', { token: a.token2, client: clientB }), 200, 'session.list');
  ensure(!frame.value.sessions.some((s) => s.sessionId === sid), 'another principal lists this session');
});

await check('another-principal-cannot-read-it', async () => {
  const sid = needSession();
  if (!a.token2) skip('one token given (pass --token2 for another principal)');
  refusal(await call('GET', `/sessions/${sid}`, { token: a.token2, client: clientB }), 404, 'not_found');
  refusal(await call('GET', `/sessions/${sid}/events`, { token: a.token2, client: clientB, query: '?since=0' }), 404, 'not_found');
});

await check('a-command-without-the-lease-is-lease-required', async () => {
  needSession();
  refusal(await policy('suggest'), 409, 'lease_required');
});

await check('claim-then-command-is-accepted', async () => {
  const sid = needSession();
  const claimed = frameOf(await call('POST', `/sessions/${sid}/claim`, { body: { requestId: rid('claim') } }), 200, 'driver.claimed');
  ensure(claimed.value?.lease?.clientId === clientA, `lease is ${JSON.stringify(claimed.value?.lease)}, expected clientId ${clientA}`);
  ensure(typeof claimed.value.lease.expiresAt === 'string' && Date.parse(claimed.value.lease.expiresAt) > Date.now(), `lease.expiresAt is not a future time: ${claimed.value.lease.expiresAt}`);
  state.leased = true;
  const accepted = frameOf(await policy('suggest'), 200, 'room.policy');
  ensure(accepted.value?.policy === 'suggest', `room.policy value ${JSON.stringify(accepted.value)}`);
  return `lease expires ${claimed.value.lease.expiresAt}`;
});

await check('a-command-from-another-client-is-lease-held', async () => {
  needSession();
  if (!state.leased) skip('no lease (claim failed)');
  const error = refusal(await policy('suggest', clientB), 409, 'lease_held');
  ensure(error.details?.holder?.clientId === clientA, `details.holder is ${JSON.stringify(error.details?.holder)}`);
  ensure(error.details?.canTakeOver === true, `same principal, another client: canTakeOver is ${error.details?.canTakeOver}`);
});

await check('events-from-zero-arrive-in-order-with-no-gaps', async () => {
  const sid = needSession();
  const { events, cursor } = await eventsSince(sid, 0);
  ensure(events.length > 0, 'no events at all after create, claim and a command');
  const gap = contiguous(events, 1);
  ensure(!gap, gap);
  ensure(cursor === events.at(-1).seq, `cursor ${cursor} is not the last seq ${events.at(-1).seq}`);
  for (const e of events) ensure(typeof e.type === 'string' && typeof e.ts === 'string' && e.payload && typeof e.payload === 'object', `event ${e.seq} lacks type/ts/payload`);
  for (const t of ['lease.claimed', 'room.policy']) ensure(events.some((e) => e.type === t), `no ${t} event (types: ${[...new Set(events.map((e) => e.type))].join(',')})`);
  const snapshot = frameOf(await call('GET', `/sessions/${sid}`), 200, 'session.snapshot');
  ensure(snapshot.value.cursor === cursor, `snapshot cursor ${snapshot.value.cursor}, events cursor ${cursor}`);
  return `${events.length} events, seq 1..${cursor}: ${events.map((e) => e.type).join(' ')}`;
});

await check('since-n-replays-nothing-before-n-and-misses-nothing-after', async () => {
  const sid = needSession();
  const full = await eventsSince(sid, 0);
  if (full.events.length < 2) skip('fewer than two events');
  const n = full.events[Math.floor(full.events.length / 2) - 1].seq;
  const tail = await eventsSince(sid, n);
  ensure(tail.events.every((e) => e.seq > n), `since=${n} returned seq ${tail.events.map((e) => e.seq).join(',')}`);
  const gap = contiguous(tail.events, n + 1);
  ensure(!gap, `since=${n}: ${gap}`);
  ensure(JSON.stringify(tail.events) === JSON.stringify(full.events.filter((e) => e.seq > n)), `since=${n} differs from the same events read from 0`);
  const empty = await eventsSince(sid, full.cursor);
  ensure(empty.events.length === 0 && empty.cursor === full.cursor, `since=cursor returned ${empty.events.length} events, cursor ${empty.cursor}`);
  return `since=${n}: seq ${n + 1}..${full.cursor}`;
});

await check('long-poll-returns-at-wait-ms-when-idle', async () => {
  const sid = needSession();
  const { cursor } = await eventsSince(sid, 0);
  const r = await call('GET', `/sessions/${sid}/events`, { query: `?since=${cursor}&waitMs=1500` });
  const frame = frameOf(r, 200, 'watch.completed');
  ensure(frame.value.events.length === 0, `an idle session returned ${frame.value.events.length} events`);
  ensure(frame.value.cursor === cursor, `idle cursor ${frame.value.cursor}, expected ${cursor}`);
  ensure(r.ms >= 1300 && r.ms <= 4500, `waitMs=1500 answered after ${r.ms} ms`);
  return `${r.ms} ms`;
});

await check('long-poll-returns-early-when-an-event-lands', async () => {
  const sid = needSession();
  if (!state.leased) skip('no lease (claim failed)');
  const { cursor } = await eventsSince(sid, 0);
  const waiting = call('GET', `/sessions/${sid}/events`, { query: `?since=${cursor}&waitMs=20000` });
  await new Promise((resolve) => setTimeout(resolve, 400));
  frameOf(await policy('suggest'), 200, 'room.policy');
  const r = await waiting;
  const frame = frameOf(r, 200, 'watch.completed');
  ensure(frame.value.events.length > 0 && frame.value.events[0].seq === cursor + 1, `woke with ${JSON.stringify(frame.value.events.map((e) => e.seq))}, expected seq ${cursor + 1} first`);
  ensure(r.ms < 5000, `waitMs=20000 with an event at 400 ms answered after ${r.ms} ms`);
  return `${r.ms} ms, woke on ${frame.value.events[0].type}`;
});

await check('event-stream-delivers-an-event-sent-after-it-opened', async () => {
  const sid = needSession();
  if (!state.leased) skip('no lease (claim failed)');
  const { cursor } = await eventsSince(sid, 0);
  const stream = await openStream(sid, { since: cursor });
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    ensure(stream.frames.length === 0, `since=${cursor} replayed ${stream.frames.length} old events`);
    frameOf(await policy('suggest'), 200, 'room.policy');
    const got = await stream.next((e) => e.seq > cursor, 5000);
    ensure(got.protocol === PROTOCOL && got.type === 'event', `stream frame envelope: ${JSON.stringify(got).slice(0, 160)}`);
    ensure(got.event.seq === cursor + 1 && got.event.type === 'room.policy', `first live event seq ${got.event.seq} ${got.event.type}, expected ${cursor + 1} room.policy`);
    ensure(stream.problems.length === 0, stream.problems.join('; '));
    return `live seq ${got.event.seq}`;
  } finally { stream.close(); }
});

await check('event-stream-resumes-after-last-event-id', async () => {
  const sid = needSession();
  const full = await eventsSince(sid, 0);
  if (full.events.length < 2) skip('fewer than two events');
  const n = full.events.at(-2).seq;
  const stream = await openStream(sid, { lastEventId: n });
  try {
    const got = await stream.next((e) => e.seq === full.cursor, 5000);
    const seqs = stream.frames.map((f) => f.event.seq);
    ensure(seqs[0] === n + 1, `Last-Event-ID ${n}: first seq ${seqs[0]}`);
    ensure(!contiguous(stream.frames.map((f) => f.event), n + 1), `Last-Event-ID ${n}: seqs ${seqs.join(',')}`);
    ensure(stream.problems.length === 0, stream.problems.join('; '));
    return `Last-Event-ID ${n} -> ${seqs.join(',')} (${got.event.type})`;
  } finally { stream.close(); }
});

let chimeId;
await check('a-chime-lands-pending-under-suggest', async () => {
  const sid = needSession();
  const token = a.token2 || a.token;
  const r = await call('POST', `/sessions/${sid}/chimes`, { token, client: clientB, body: { requestId: rid('chime'), author: 'ride-host', delivery: 'follow_up', text: 'a chime from the ride host suite' } });
  const frame = frameOf(r, 200, 'chime.accepted');
  ensure(frame.value?.disposition === 'pending' && typeof frame.value.chimeId === 'string', `value ${JSON.stringify(frame.value)}`);
  chimeId = frame.value.chimeId;
  const snapshot = frameOf(await call('GET', `/sessions/${sid}`), 200, 'session.snapshot');
  const pending = (snapshot.value.chimes || []).find((c) => c.chimeId === chimeId);
  ensure(pending?.status === 'pending', `the snapshot's chimes do not hold ${chimeId} as pending: ${JSON.stringify(snapshot.value.chimes)}`);
  const { events } = await eventsSince(sid, 0);
  ensure(events.some((e) => e.type === 'chime.received' && e.payload?.chime?.chimeId === chimeId), `no chime.received event for ${chimeId}`);
  return `${chimeId} by ${a.token2 ? 'another principal' : 'the same principal'}`;
});

await check('the-driver-resolves-a-pending-chime', async () => {
  const sid = needSession();
  if (!chimeId || !state.leased) skip('no pending chime or no lease');
  frameOf(await call('POST', `/sessions/${sid}/commands`, { body: { requestId: rid('reject'), op: 'reject_chime', chimeId } }), 200, 'chime.rejected');
  const snapshot = frameOf(await call('GET', `/sessions/${sid}`), 200, 'session.snapshot');
  ensure(!(snapshot.value.chimes || []).some((c) => c.chimeId === chimeId), `${chimeId} still pending after reject_chime`);
  refusal(await call('POST', `/sessions/${sid}/commands`, { body: { requestId: rid('reject'), op: 'reject_chime', chimeId } }), 409, 'chime_not_pending');
  const { events } = await eventsSince(sid, 0);
  ensure(events.some((e) => e.type === 'chime.resolved' && e.payload?.chimeId === chimeId && e.payload?.status === 'rejected'), 'no chime.resolved rejected event');
});

await check('a-chime-is-refused-while-the-room-observes', async () => {
  const sid = needSession();
  if (!state.leased) skip('no lease (claim failed)');
  frameOf(await policy('observe'), 200, 'room.policy');
  try {
    const r = await call('POST', `/sessions/${sid}/chimes`, { token: a.token2 || a.token, client: clientB, body: { requestId: rid('chime'), author: 'ride-host', text: 'refused' } });
    const frame = frameOf(r, 200, 'chime.rejected');
    ensure(frame.value?.disposition === 'rejected' && frame.value?.policy === 'observe', `value ${JSON.stringify(frame.value)}`);
  } finally {
    await policy('suggest');
  }
});

await check('release-frees-the-lease', async () => {
  const sid = needSession();
  if (!state.leased) skip('no lease (claim failed)');
  frameOf(await call('POST', `/sessions/${sid}/release`, { body: { requestId: rid('release') } }), 200, 'driver.released');
  state.leased = false;
  const snapshot = frameOf(await call('GET', `/sessions/${sid}`), 200, 'session.snapshot');
  ensure(snapshot.value.session.lease === null, `lease after release: ${JSON.stringify(snapshot.value.session.lease)}`);
  frameOf(await call('POST', `/sessions/${sid}/claim`, { client: clientB, body: { requestId: rid('claim') } }), 200, 'driver.claimed');
  frameOf(await call('POST', `/sessions/${sid}/release`, { client: clientB, body: { requestId: rid('release') } }), 200, 'driver.released');
});

await check('release-by-a-non-holder-is-lease-not-held', async () => {
  const sid = needSession();
  refusal(await call('POST', `/sessions/${sid}/release`, { body: { requestId: rid('release') } }), 409, 'lease_not_held');
});

await check('an-unknown-session-is-not-found', async () => {
  const unknown = randomUUID();
  refusal(await call('GET', `/sessions/${unknown}`), 404, 'not_found');
  refusal(await call('GET', `/sessions/${unknown}/events`, { query: '?since=0' }), 404, 'not_found');
  refusal(await call('POST', `/sessions/${unknown}/claim`, { body: { requestId: rid('claim') } }), 404, 'not_found');
});

await check('delete-removes-the-session', async () => {
  const sid = needSession();
  const stream = await openStream(sid, { since: 0 });
  try {
    frameOf(await call('DELETE', `/sessions/${sid}`), 200, 'session.deleted');
    state.sid = undefined;
    const last = await stream.next((e) => e.type === 'session.deleted', 5000);
    refusal(await call('GET', `/sessions/${sid}`), 404, 'not_found');
    const list = frameOf(await call('GET', '/sessions'), 200, 'session.list');
    ensure(!list.value.sessions.some((s) => s.sessionId === sid), 'still listed after delete');
    return `the stream's last event: seq ${last.event.seq} session.deleted`;
  } finally { stream.close(); }
});

// Leave the host as found: whatever a failed check left behind.
if (state.sid) {
  if (state.leased) await call('POST', `/sessions/${state.sid}/release`, { body: { requestId: rid('release') } }).catch(() => {});
  await call('DELETE', `/sessions/${state.sid}`).catch(() => {});
}

console.log(`ride host ${base}`);
printMatrix(suite.records);
if (a.json && a.json !== true) {
  const lines = suite.records.map((r) => JSON.stringify(r));
  lines.push(JSON.stringify({ type: 'summary', base, at: new Date().toISOString(), red: suite.records.filter(isRed).length, total: suite.records.length }));
  fs.writeFileSync(a.json, `${lines.join('\n')}\n`);
}
process.exit(suite.records.some(isRed) ? 1 : 0);
