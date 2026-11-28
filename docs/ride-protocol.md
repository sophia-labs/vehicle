# What a ride host must do (`sophia.vehicle-ride.v2`)

This is the contract between a ride client (`vehicle`, Sophia's chat panel, an agent) and a **ride host**: the
service that keeps conversations ("sessions"), runs their turns and lets clients drive and watch them. It is
written from the code of the host we ship, `ts/packages/vehicle-host` (`src/server.ts`, `src/session.ts`,
`src/host.ts`, `src/logs.ts`, `src/protocol.ts`), from what it was observed to do behind gardend (0.1.4, the r3
build) and behind the tests' gardend-shaped front, and from a second host built from this document alone
(`conformance/ride-host/reference-host/`). Where the code, `protocol/ride-v2.md` (the design spec: bodies, the
mirror, the capsule, public sessions) and the schemas in `protocol/schemas/` disagreed, the shipped host decided
and the others were corrected. What looks accidental is listed under **Open questions** instead of written as a
rule.

Every claim a host must meet names the check that proves it, in brackets: `[create-returns-session-and-id]` is a
row of `node conformance/ride-host/run.mjs` (see "The suite"). **Contract** is what every host must do;
**gardend's way** is how the shipped host meets it, which a host elsewhere need not copy.

## Where a host lives

A client is given one **base** address and appends the routes below to it. Seen so far:

| base | what answers |
|---|---|
| `http://127.0.0.1:<port>/services/vehicle/g/<graph>` | gardend, bound to `<graph>` by the path |
| `http://127.0.0.1:<port>/services/vehicle` | gardend, unbound (lists every graph; cannot create) |
| `http://127.0.0.1:<port>/o/<owner>/g/<graph>/services/vehicle/g/<graph>` | gardend's door; refused today (403) until the engine lets service routes under the door; works through a stand-in proxy |
| `http://127.0.0.1:<port>/services/vehicle/g/<graph>` | the reference host, reached directly |

## Authentication, principals and the graph

**Contract.** For a host reached directly (no front), these are the rules; a front may meet them for the host.

- **The credential.** A client sends `Authorization: Bearer <token>`. A missing, malformed or unknown token is
  refused with **401** before anything else is looked at; when the host itself refuses, the body is a ride error
  frame with code `unauthorized` `[a-bad-token-is-refused]`. A front's own refusal (gardend's
  `{"ok":false,"error":"..."}`) is also 401 but not a ride frame: a client tells them apart by the absence of
  `protocol`. Nothing else a client sends about who it is is believed.
- **The principal.** Each credential maps to exactly one **principal**: a stable, opaque, single-line string
  (at most 256 bytes) that owns sessions. Two credentials of the same person may be one principal or two; the
  host decides and must keep it stable. Everything is keyed on the principal: listing, reading, driving.
- **The role.** Each request also carries a role on the bound graph: `owner`, `editor`, `contributor` or
  `viewer`. A session records `access` from the role it was created with (`viewer` gives `read`, any other
  `write`); a host without roles treats every principal as `owner` and every session as `write`.
- **The client.** `x-vehicle-client-id` names one terminal, tab or agent: the unit that holds the lease. It is
  optional (the principal when absent), one line, at most 256 bytes; anything longer is 400 `invalid_request`
  `[an-overlong-client-id-is-refused]`. It carries no authority: the lease binds the principal too.
- **The graph.** The graph comes from the path, never from a body: a base ending in `/g/<graph>` binds it, with
  `<graph>` matching `^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$` (otherwise 400). An unbound base lists every graph and
  cannot create: 400 `graph_required` `[create-without-a-graph-is-graph-required]`. A body naming another graph is
  400 `graph_mismatch`. A session is found only through its own graph's path
  `[another-graphs-path-does-not-find-it]`.

**gardend's way.** gardend checks the credential and the graph ACL, strips `/services/vehicle` and `/g/<graph>`,
drops every identity header the caller sent, and forwards with headers it mints: `x-internal-service` (a
per-spawn secret; without it the host answers 401 `unauthorized`, which a client never sees), `x-user-id` (the
principal: `owner` for the profile key, `token:<id>` for a client token), `x-sophia-caller-role`, and on a
graph-bound path `x-graph-id` and `x-sophia-graph-role`. A malformed minted header is 400 `invalid_identity`
(gardend's bug, never a client's). `x-vehicle-client-id` passes through. Observed through gardend 0.1.4:

| credential | list | read own | create | chime into another's session |
|---|---|---|---|---|
| profile key (`owner`) | yes | yes | yes | yes |
| `member` token | its own | its own | yes | yes, held pending |
| `session-all` token | its own (another principal than the key) | its own | yes | yes, held pending |
| `read-only` token | 403 at gardend: `missing required scope services.proxy` | 403 | 403 | 403 |

**The reference host's way.** A fixed table from token to principal (`--token`, `--token2`), every principal an
owner, the graph parsed from `/services/vehicle(/g/<graph>)?`.

## The envelope

Every answer of the host is one JSON **frame**:

```json
{"protocol":"sophia.vehicle-ride.v2","type":"driver.claimed","requestId":"r-7","value":{...}}
{"protocol":"sophia.vehicle-ride.v2","type":"error","code":"lease_held","message":"...","details":{...}}
```

- `protocol` is always `sophia.vehicle-ride.v2` `[create-returns-session-and-id]`, also on errors.
- `requestId` echoes the request's own when the verb takes one; error frames over HTTP carry none.
- Ids: a session id is `[A-Za-z0-9-]{1,128}` (the host makes UUIDs); a `requestId` is any non-empty single-line
  string of at most 256 bytes.

**Idempotency.** A request repeated with the same `requestId` and the same body does nothing and is answered with
the first answer, marked replayed; with another body it is 409 `request_id_conflict`
`[request-id-reused-with-another-body-conflicts]`. The key's scope:

| verb | key | replay marker |
|---|---|---|
| `POST /sessions` | (principal, requestId) | `value.replayed: true`, status 200 instead of 201 `[create-replays-the-same-request-id]` |
| claim, release, commands | (session, requestId), one space for all three: a claim's id reused for a command conflicts | `replayed: true` beside `type`, at the top level |
| chimes | (session, principal, requestId) | `replayed: true` at the top level |
| rename (`PATCH`) | none: `requestId` is only echoed | none |

The marker is in that one place and only there, and a first answer carries none
`[the-replay-flag-is-where-documented-and-only-there]`. A replay is answered **before** any state check: the
first answer comes back even if the lease has since changed. A refused request is not remembered; the same id may
be retried. Records are kept for the session's life (open question 8).

## Routes

Bodies are JSON objects (at most 256 KiB; otherwise 400 `invalid_json` / `invalid_request`, 413
`body_too_large`). Paths are relative to the base.

| method and path | body | success frame | notes |
|---|---|---|---|
| `POST /sessions` | `requestId`; optional `claim` (default true), `title`, `model`, `profile` (`chat`/`agent`), `budget`, `graphId` (only the bound one) | 201 `session.created`, `value.session` | |
| `GET /sessions` | | 200 `session.list`, `value.sessions[]` | the caller's own, on the bound graph (every graph when unbound), newest activity first `[list-shows-the-created-session]` |
| `GET /sessions/:id` | | 200 `session.snapshot` | `value`: `cursor`, `session`, `commands`, `queue`, `chimes` (pending only), `transcript`, `tools`, `stats`, `mirror` |
| `PATCH /sessions/:id` | `title` (string or null clears it); optional `requestId` | 200 `session.renamed`, `value.session` (the summary) `[rename-answers-the-summary]` | no lease; event `session.renamed` `{title, by}` |
| `DELETE /sessions/:id` | | 200 `session.deleted`, `value = {sessionId, trashedAs}` | 409 `session_running` while a run or unsettled command is open; `trashedAs` is the trash entry, or null on a host without a trash |
| `POST /sessions/:id/claim` | `requestId`; optional `ttlMs` (1000 to 86 400 000, default 1 800 000), `takeover` | 200 `driver.claimed`, `value.lease` | see The lease |
| `POST /sessions/:id/release` | `requestId` | 200 `driver.released`, `value.lease: null` | |
| `POST /sessions/:id/commands` | `requestId`, `op`, op fields | 200, by op (below) | needs the lease |
| `POST /sessions/:id/chimes` | `requestId`, `author`, `text`; optional `delivery` | 200 `chime.accepted` or `chime.rejected` | no lease; see Chimes |
| `GET /sessions/:id/events` | query `since`, `waitMs` | 200 `watch.completed`, or an event stream | see Events |
| `GET /sessions/:id/capsule` | | 200 `session.capsule` | a bounded hand-over summary (`protocol/ride-v2.md`) |
| `GET /account` | | 200 `account` | the caller's limits; public mode and credit (`protocol/ride-v2.md`) |
| `POST /account/grants` | | 200 | the owner's; 403 `not_public` where public sessions are off |
| `GET /health` | | `{"protocol":...,"ok":true}` | no auth; not a frame |

**The session summary** (`value.session`, list rows) carries `sessionId`, `graphId`, `profile`, `access`
(`read`/`write`), `model` (`provider/model`; the host's default when the request names none), `createdAt`,
`updatedAt`, `status`, `cursor`, `budget` (`{maxTurns, maxCostUsd}`; default 12 turns, 0.25 USD), `lease` (null or
`{clientId, claimedAt, expiresAt}`, ISO times), `roomPolicy`, and `title`/`preview` when there are any
`[create-returns-session-and-id]`. `status` is `running` (a turn under way), `idle` (a body is up, no turn) or
`dormant` (no body: a session that never ran, or one whose body was put away). A session created with
`claim: false` has `lease: null`.

**Commands** (`op`): `prompt`, `follow_up`, `steer` (`text`, optional `commandId`, `contextRefs`) answer
`command.accepted` with `value = {command, session}`; `abort` `command.accepted` with `value.command` (it is
accepted with nothing running: `command.result.abortedRun: false`); `cancel` `command.cancelled`; `shutdown`
`closed`; `set_room_policy` (`policy`) `room.policy` with `value.policy` `[claim-then-command-is-accepted]`;
`accept_chime` `command.accepted`; `reject_chime` (`chimeId`) `chime.rejected` with `value.chimeId`
`[the-driver-resolves-a-pending-chime]`; `fork`/`clone` `session.forked`/`session.cloned` (ownership only, no
lease). An unknown `op` is 400 `invalid_request`.

**Isolation.** A session is visible only to the principal that created it, and only through its own graph's path:
another principal, or the owner through another graph, gets 404 `not_found` on read, events, rename, delete,
claim, release and commands `[another-principal-does-not-list-it]` `[another-principal-cannot-read-it]`
`[another-graphs-path-does-not-find-it]`. An unknown id is the same 404 `[an-unknown-session-is-not-found]`.
Another principal never reaches a lease check (so `not_session_owner`, 403, is not seen over HTTP). **Chimes are
the exception** (see Chimes).

## Events

Every session has an append-only **event log**. Each durable event is
`{"seq": <int>, "ts": "<ISO 8601>", "type": "<name>", "payload": {...}}`.

- `seq` starts at 1 and increases by exactly 1 per event; no gaps, no repeats
  `[events-from-zero-arrive-in-order-with-no-gaps]`. The session's `cursor` (summary and snapshot) is the last
  `seq`. A claim appends `lease.claimed`; a `set_room_policy` appends `room.policy` whether or not it changed.
- The log is durable: the host rebuilds the lease, the room policy and pending chimes from it after a restart.
- Event types are listed in `protocol/ride-v2.md` ("Watch"). A client ignores types and fields it does not know.

Payloads a host must write as shown (other fields may be added):

| type | payload |
|---|---|
| `session.created` | `{sessionId, graphId, profile, access, model, budget}` |
| `lease.claimed`, `lease.renewed` | `{clientId, principal, claimedAt, expiresAt}`: `claimedAt` ISO, **`expiresAt` epoch milliseconds** (frames give it as ISO) `[lease-events-carry-the-documented-payloads]` |
| `lease.released`, `lease.expired` | `{clientId}` |
| `lease.revoked` | `{clientId, by, reason: "takeover"}` (`clientId` the old holder, `by` the new) `[a-second-client-of-the-same-principal-takes-over]` |
| `room.policy` | `{policy, by}` |
| `chime.received` | `{chime: {chimeId, author, principal, delivery, text, status: "pending"}}` `[a-chime-lands-pending-under-suggest]` |
| `chime.resolved` | `{chimeId, status}`, status `rejected`, `accepted` or `submitted` `[the-driver-resolves-a-pending-chime]` |
| `session.renamed` | `{title, by}` `[rename-answers-the-summary]` |
| `session.deleted` | `{by, trashedAs}` (`trashedAs` a string, or null) |

**Long-poll.** `GET /sessions/:id/events?since=N&waitMs=W` answers `watch.completed` with
`value = {events, cursor, count, more}`: the events with `seq > N`, at most 500, ascending; `cursor` is the last
returned `seq`, or `N` when none `[since-n-replays-nothing-before-n-and-misses-nothing-after]`. `waitMs` defaults to
0: without it the answer comes at once `[a-long-poll-without-wait-ms-returns-at-once]`. With nothing after `N`
and `W > 0` (at most 30 000) it waits: it answers as soon as an event lands
`[long-poll-returns-early-when-an-event-lands]`, else after about `W` ms with no events and `cursor = N`
`[long-poll-returns-at-wait-ms-when-idle]`. `more: true` means exactly 500 came back: ask again from `cursor`.
`since` and `waitMs` must be integers (400 `invalid_request`); `since` below 0 reads as 0. A long-poll waiting when
the session is deleted returns with `session.deleted` among its events; one started after the delete is 404
`[delete-removes-the-session]`.

**Event stream.** The same route with `Accept: text/event-stream` answers 200 `text/event-stream` and sends the
headers at once. It replays every event after `since` (or after `Last-Event-ID` when `since` is absent)
`[event-stream-resumes-after-last-event-id]`, then follows live
`[event-stream-delivers-an-event-sent-after-it-opened]`. Each durable event is

```
id: <seq>
event: <type>
data: {"protocol":"sophia.vehicle-ride.v2","type":"event","cursor":<seq>,"event":{...}}
```

and `id` always equals `cursor`. Text deltas (`message.delta`) come as
`data: {"protocol":...,"type":"event","ephemeral":true,"event":{...}}` with no `id`: never logged, never
replayed. A `: keep-alive <cursor>` comment comes every 15 s. After `session.deleted` the stream ends
`[delete-removes-the-session]`. A refusal on this route (401, 404) is a JSON error frame, not an event-stream body
`[an-unknown-session-is-not-found]`.

**After a reconnect** with `since=N` (either form) a client receives every durable event with `seq > N`, in order,
each once, and none with `seq <= N` `[since-n-replays-nothing-before-n-and-misses-nothing-after]`
`[event-stream-resumes-after-last-event-id]`. Deltas missed while away are gone; `message.completed` carries the
whole message.

## The lease

One **driver** at a time: the lease names one `(principal, clientId)`.

- `claim` gives it to the calling client for `ttlMs` (`expiresAt = now + ttlMs`) `[claim-then-command-is-accepted]`.
  `POST /sessions` claims for the creating client unless `claim: false`. The holder may claim again (a new TTL).
- Every command except `fork`/`clone` needs the exact lease. No lease: 409 `lease_required`
  `[a-command-without-the-lease-is-lease-required]`. Another client holds it: 409 `lease_held` with
  `details.holder = {clientId, claimedAt, expiresAt}` and `details.canTakeOver` (true only for the same principal)
  `[a-command-from-another-client-is-lease-held]`.
- **Takeover.** `claim` with `takeover: true` from another client of the **same** principal revokes the holder's
  lease (`lease.revoked`, then `lease.claimed`) and answers `value.tookOverFrom = {clientId, claimedAt}`; the old
  holder's next command is `lease_held` `[a-second-client-of-the-same-principal-takes-over]`. Another principal's
  lease is never taken over (`lease_held`, `canTakeOver: false`).
- `release` by the holder frees it (`lease.released`; the summary's `lease` is null) and any client of the owner
  may claim it `[release-frees-the-lease]`; `release` by anyone else is 409 `lease_not_held`
  `[release-by-a-non-holder-is-lease-not-held]`.
- **Expiry.** A lease is gone once `expiresAt` has passed: a command then gets `lease_required`, and a
  `lease.expired` event is appended by the first request that looks at the lease, a read included
  `[a-short-lease-expires-and-a-command-then-needs-one]` (open question 3). **Renewal:** a command by the holder
  renews the lease to a full `ttlMs` (`lease.renewed`) only once less than half of the TTL is left; a command
  earlier changes nothing. `shutdown` also ends the lease. Reading needs no lease.

## Chimes

A **chime** is an attributed message from someone in the room; the room's policy (`roomPolicy`, default
`suggest`, set by the driver with `set_room_policy`) decides what becomes of it:

- `suggest`: held **pending**: `chime.accepted` with `value = {disposition: "pending", chimeId, policy}`, a
  `chime.received` event, and an entry with `status: "pending"` in the snapshot's `chimes` until the driver sends
  `accept_chime` (it becomes a command whose text the model sees as `[<author> collaborator]\n<text>`) or
  `reject_chime` (`chime.resolved`; it leaves the pending list; a second resolution is 409 `chime_not_pending`)
  `[a-chime-lands-pending-under-suggest]` `[the-driver-resolves-a-pending-chime]`;
- `observe`, `mute`: refused as a 200 `chime.rejected` with `value = {disposition: "rejected", policy, message}`;
  a refused chime gets **no id and no event** `[a-chime-is-refused-while-the-room-observes]`;
- `co-drive`: submitted at once under the current driver's lease (`disposition: "submitted"`, `chime.resolved`
  `submitted`), or pending when nobody holds the lease.

`author` is 1 to 64 of letters, digits, space, `_ . -`; `text` at most 16 000 characters; `delivery` is `prompt`,
`follow_up` (default) or `steer`. A chime id is `chime-<n>`, where `n` is the `seq` its own `chime.received` takes:
the host allocates it under the session's single writer, just before that append (open question 2).

**Who may chime.** Unlike every other per-session route, a chime does not require the session's owner: on a
graph-bound request any authenticated caller may chime into any session of that graph, and on an unbound request
(`/services/vehicle/sessions/:id/chimes`, which `vehicle chime` uses) into any session by id (observed: a `member`
token chimed into the owner's session it could not read). The suite's chime checks use `--token2` when given.

## Hosts without a model

A host may run no model at all (a storage-only host, a test double). It meets the contract in the **no-model
profile**, which the suite checks with `--no-model` `[a-no-model-host-refuses-text-as-model-unavailable]`:

- its sessions report `model: "none/none"`; a create naming any other model is 400 `model_unavailable` (what the
  shipped host answers for a model it does not have), `profile: "agent"` is 503 `isolation_unavailable`;
- `prompt`, `follow_up`, `steer` and `accept_chime` are 503 `model_unavailable`, and append nothing (an accepted
  chime stays pending);
- `fork`, `clone` are 409 `nothing_to_fork`; `cancel` is 409 `not_cancellable`; `abort` is accepted
  (`command.accepted`, `value.command.status: "completed"`, `result.abortedRun: false`);
- a `co-drive` chime is held pending, as under `suggest`, with a `message` saying why;
- `status` is always `dormant`; the snapshot's `transcript`, `commands` and `queue` are empty.

Everything else (sessions, the log, the lease, chimes, rename, delete) is the full contract. The reference host
is in this profile.

## Errors

An error frame is `{protocol, type: "error", code, message, details?}` with the HTTP status:

| status | code | when |
|---|---|---|
| 400 | `invalid_request`, `invalid_json`, `graph_required`, `graph_mismatch`, `invalid_identity` (a front's minted identity), `model_unavailable` (a create) | the request |
| 401 | `unauthorized` (a bad credential, or behind gardend a missing service secret), `identity_required` | |
| 402 | `model_key_required`, `out_of_credit`, `email_unverified` | public sessions |
| 403 | `not_session_owner`, `access_reduced`, `forbidden_profile`, `chimes_closed`, `not_public`, `forbidden` | |
| 404 | `not_found` | no such session, not the caller's, or no such route |
| 405 | `method_not_allowed` | |
| 409 | `lease_required`, `lease_held`, `lease_not_held`, `request_id_conflict`, `command_exists`, `not_cancellable`, `chime_not_pending`, `nothing_to_fork`, `session_running`, `delegation_required`, `body_tampered` | state |
| 413 | `body_too_large` | |
| 429 | `daily_turn_limit`, `session_turn_limit` | public sessions |
| 500 | `internal_error`, `fork_failed` | |
| 503 | `model_unavailable` (a command), `isolation_unavailable`, `credit_pool_exhausted` | |

## Durability

What a host keeps across a crash and a restart (a process killed with SIGKILL and started again on the same
state). Each rule names its row of `node conformance/ride-host/durability.mjs` as `{durability: <row>}`; that
script kills the host idle, in the middle of a write, and with a long-poll and a stream waiting.

- **What was answered is kept.** A request whose answer reached the client is durable: its events, its lease
  change and its idempotency record ({durability: the-log-is-intact-with-no-gap-and-no-repeat}).
- **A request is all or nothing.** A crash in the middle of a request leaves none of its writes
  ({durability: a-write-killed-midway-left-nothing-behind}). A client that saw no answer cannot tell whether it
  landed, so it retries with the same `requestId`: the host replays the recorded answer if it landed, runs it
  otherwise, and either way its effect is in the log exactly once ({durability: its-retry-runs-once},
  {durability: every-request-lands-exactly-once-after-retry}). A recorded answer replays across a restart with
  the marker in its one place ({durability: an-idempotent-request-retried-across-the-restart-gets-its-recorded-answer}).
- **The log** comes back as it was: same events, same `seq`, no gap, no repeat. A reconnect with `since=N` or
  `Last-Event-ID: N` gets every event after `N` exactly once
  ({durability: since-n-after-the-restart-misses-nothing-and-replays-nothing},
  {durability: last-event-id-after-the-restart-misses-nothing-and-replays-nothing}).
- **The lease survives the restart unchanged** (a rule written in round 6; before it the document only said the
  lease is rebuilt from the log): the same holder, the same `expiresAt`, and the TTL keeps running by the wall
  clock while the host is down. The holder may go on commanding without claiming again; another client still gets
  `lease_held`; a lease whose `expiresAt` passed during the outage is expired at the first request after it
  ({durability: the-lease-survives-the-restart-unchanged}). Pending chimes and the room policy survive too
  ({durability: a-pending-chime-survives-the-restart}).
- **Waiting requests end.** A long-poll or a stream open at the crash ends with a connection error, never with an
  invented answer; the client reconnects with its cursor
  ({durability: the-waiting-long-poll-ends-at-the-kill},
  {durability: a-reconnected-long-poll-gets-the-next-event-and-nothing-invented}).
- **Subscribers hear only what committed**: an event goes to a stream or a waiting long-poll only once its
  request's writes are durable, so a client never sees an event a crash then takes back.

## For a second host

The routes are the easy part. A host must also provide:

1. **A durable event log per session** with a monotonic `seq` from 1, no gaps, assigned once, replayable from any
   `N` in order. The lease, the room policy and pending chimes are state carried by events.
2. **Long-poll and stream from the same log**: an answer as soon as an event lands, and an SSE stream whose `id`
   is the `seq`, honouring `Last-Event-ID`, with headers sent before the first event.
3. **At-least-once delivery to a reconnecting client, deduplicated by `seq`**: a client resumes with
   `since=<last seq>` and gets every later event exactly once from its point of view.
4. **A lease with expiry** keyed on `(principal, clientId)`, checked on every command, renewed past half its TTL.
5. **Idempotency by `requestId`** in the scopes above, with the replay marker in its one place.
6. **Isolation by principal and graph**: a session not the caller's is indistinguishable from none (404).
7. **Authentication**: 401 for a bad credential, one stable principal per credential.

Start from `conformance/ride-host/reference-host/`: `store.mjs` is the storage interface, `store-sqlite.mjs` its
SQLite implementation (`serve.mjs --store sqlite:<path>`), and `conformance/ride-host/worker-host/` the same schema
in a Durable Object.

**A worked SQL schema** (`reference-host/schema.mjs`, used by both), with the invariant each constraint enforces:

| constraint | invariant |
|---|---|
| `sessions.session_id PRIMARY KEY` | a session id is assigned once |
| `sessions.principal`, `graph_id NOT NULL`; index `(principal, graph_id) WHERE deleted = 0` | every session has an owner and a graph; listing is the owner's live sessions on one graph |
| `sessions.deleted IN (0, 1)` | delete is a flag: the session stops listing and reading, its log stays (a trash) |
| `events PRIMARY KEY (session_id, seq)` | no repeat: one event per `seq` per session |
| `events.seq >= 1` and trigger `events_no_gap` (`NEW.seq` must be the session's last `seq` + 1) | no gap, from 1 |
| triggers `events_no_update`, `events_no_delete` | append-only: an event is never changed or removed |
| `events.payload`, `sessions.meta`, `leases.lease`, `idem.frame` `json_valid` | what is stored is JSON a reader can parse |
| `events.session_id REFERENCES sessions` | no event without its session |
| `leases.session_id PRIMARY KEY`, `version >= 0` | one lease row per session; a compare-and-set on `version` changes it, so two writers cannot both take it |
| `idem PRIMARY KEY (scope, key)` | one recorded answer per idempotency key (the scopes in "The envelope") |

The append is one statement, `INSERT INTO events ... SELECT ?, coalesce(max(seq), 0) + 1, ... RETURNING seq`, so
the `seq` is chosen and written together. Each request that can write is one transaction (`BEGIN IMMEDIATE` ...
`COMMIT` in Node; `transactionSync` in a Durable Object, whose SQL API refuses `BEGIN`), its idempotency record
written last inside it; a refusal commits what it noticed on the way (an expired lease), any other failure rolls
back. On a laptop the SQLite file has one writer, so the host runs one writing request at a time (and the events
route, which only reads, outside them, seeing committed events only). The suite runs its checks in this order, which is also the order to make them pass: the
refusals (`a-bad-token-is-refused`, `an-overlong-client-id-is-refused`); create and idempotency
(`create-returns-session-and-id`, `create-replays-the-same-request-id`,
`request-id-reused-with-another-body-conflicts`, `create-without-a-graph-is-graph-required`); listing and isolation
(`list-shows-the-created-session`, `another-principal-does-not-list-it`, `another-principal-cannot-read-it`,
`another-graphs-path-does-not-find-it`); the lease (`a-command-without-the-lease-is-lease-required`,
`claim-then-command-is-accepted`, `a-command-from-another-client-is-lease-held`,
`a-second-client-of-the-same-principal-takes-over`, `the-replay-flag-is-where-documented-and-only-there`,
`a-short-lease-expires-and-a-command-then-needs-one`, `lease-events-carry-the-documented-payloads`); then the log,
which by now must hold `lease.claimed` and `room.policy` (`events-from-zero-arrive-in-order-with-no-gaps`,
`since-n-replays-nothing-before-n-and-misses-nothing-after`); the waits (`long-poll-returns-at-wait-ms-when-idle`,
`a-long-poll-without-wait-ms-returns-at-once`, `rename-answers-the-summary`,
`long-poll-returns-early-when-an-event-lands`, `event-stream-delivers-an-event-sent-after-it-opened`,
`event-stream-resumes-after-last-event-id`); chimes (`a-chime-lands-pending-under-suggest`,
`the-driver-resolves-a-pending-chime`, `a-chime-is-refused-while-the-room-observes`);
`a-no-model-host-refuses-text-as-model-unavailable`; and the end (`release-frees-the-lease`,
`release-by-a-non-holder-is-lease-not-held`, `an-unknown-session-is-not-found`, `delete-removes-the-session`).
A failed create skips nearly everything after it.

## The suite

```
node conformance/ride-host/run.mjs --base <url ending where /sessions begins> --token <t> \
  [--token2 <another principal's token>] [--graph <graph the base binds>] [--unbound-base <url>] \
  [--other-graph <g>] [--no-model] [--json out.jsonl]
```

Node 22, no dependencies, HTTP only, no model call (its commands are `set_room_policy`, `reject_chime`, `abort`
with `--no-model` only, and the lease verbs). It creates two sessions (one deleted at once), deletes the other at
the end and releases any lease it took; a host with a trash keeps two entries per run. `--unbound-base` is
derived from `--base` when it ends in `/g/<graph>` and is not a door address. It exits 1 when a check is red.
Rows are `suite check result ms reason`, as in sophia-mcp's conformance; `--json` writes one record per line and
a summary line. `node conformance/ride-host/durability.mjs [--host reference | --host worker]` is the crash test
of "Durability". `cargo test --test ride_host_suite` runs the suite against the shipped host (bare and door) and
the reference host (memory and SQLite), and the crash test against the SQLite and Durable Object hosts.

## Open questions

Behaviour of the shipped host that a second host should not copy until someone decides:

1. **Chimes skip the owner check.** Any authenticated caller may chime into any session of the bound graph, and on
   an unbound path into any session by id, including sessions it cannot read. Intended collaboration, or a hole?
2. **Chime ids come from the log's next `seq`**, tying id allocation to the event write (a proposal below).
3. **Reading appends.** An expired lease is noticed lazily: a GET can append `lease.expired` and move the cursor
   (a proposal below).
4. **`set_room_policy` to the same policy appends an event.** The suite relies on it to make events without a
   model call.
5. **`more` is a guess**: true when exactly 500 events came back, even if there are no more.
6. **`since` below 0 reads as 0**, and a `since` beyond the cursor returns nothing and echoes it: neither refused.
7. **Three idempotency scopes and two places for `replayed`** (the table above; a proposal below).
8. **Idempotency is forever**: answers are kept for the session's life; a second host needs a stated window.
9. **Create on replay** answers 200 and does not claim again.
10. **A refused chime is a 200** (`chime.rejected`), while every other refusal is an error frame.
11. **Errors carry no `requestId`** over HTTP (the JSONL form adds it).
12. **`session-all` is not the owner**, and a `read-only` token cannot reach the service at all. What should a
    graph's viewer be able to do with its conversations?
13. **`expiresAt` is ISO in frames and epoch ms in events.**
14. **The chime text and the chimer's principal are in the log**, which the owner reads.
15. **Delete moves the record to a trash** no route can list or restore.
16. **The base under a door** carries the graph twice (`/o/<o>/g/<g>/services/vehicle/g/<g>`), pending the
    engine's door fix.
17. **The event-stream heartbeat (15 s)** is not checked.
18. **`not_session_owner` is unreachable over HTTP** (another principal is a 404 first); ride-v2 lists it.

## Three proposals for the owner

Not implemented; each is a decision.

1. **Expiry as computed state.** Today a GET can write `lease.expired`. Proposed: the lease is expired when
   `now >= expiresAt`, computed on read; no event is written by a read; `lease.expired` is written only when a
   later mutation (a claim, a command) needs the log to show it, or never. *Breaks in today's client:* the room
   (`src/room.rs`) stops showing "driver=you" only on `lease.released`, `lease.expired`, `lease.revoked` or
   `session.shutdown`, and prints "<client>'s lease expired" from the event; with no event it would keep showing
   itself as driver until its next command is refused. *Migration:* the client first learns to compare
   `expiresAt` with its clock (from `lease.claimed`/`lease.renewed`, or the summary) and to treat a
   `lease_required` refusal as the end of its lease; then hosts stop appending on read; old logs keep the event.
2. **Opaque chime ids.** Proposed: the host mints the id (for example a UUID) and carries it in `chime.received`.
   *Breaks:* nothing in the shipped client, which treats a chime id as an opaque string it shows and echoes
   (`chime-<n>` appears only as fixture literals in its unit tests). *Migration:* new ids for new chimes; old
   `chime-<n>` ids stay valid in old logs; the document drops the rule tying the id to a `seq`.
3. **One idempotency key and one place for `replayed`.** Proposed: key (principal, session or none, requestId),
   a stated retention window (for example 24 h), and `replayed: true` always at the top level. *Breaks:* nothing
   in the shipped client, which never reads `replayed` (it mints a fresh `requestId` per request and reuses one
   only to retry the same request); a client relying on a claim and a command conflicting over one id, or on a
   replay after the window, would see a new answer. *Migration:* hosts set both places for one release, then drop
   `value.replayed`. The key itself changes nothing observable today: create is already (principal, none), chimes
   (session, principal), and only the owner can claim or command, so (session) is already (principal, session).
