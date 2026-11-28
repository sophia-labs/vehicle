# What a ride host must do (`sophia.vehicle-ride.v2`)

This is the contract between a ride client (`vehicle`, Sophia's chat panel, an agent) and a **ride host**: the
service that keeps conversations ("sessions"), runs their turns and lets clients drive and watch them. It is
written from the code of the one host we have, `ts/packages/vehicle-host` (`src/server.ts`, `src/session.ts`,
`src/host.ts`, `src/logs.ts`, `src/protocol.ts`), and from what that host was observed to do behind gardend
(0.1.4, the r3 build) and behind the tests' gardend-shaped front. Where the code and `protocol/ride-v2.md`
(the design spec, which covers more: bodies, the mirror, the capsule, public sessions) agree, this document
says less and points there. Where behaviour looks accidental, it is listed under **Open questions** at the end
instead of being written up as a rule.

Every claim a second host must meet names the check that proves it, in brackets:
`[create-returns-session-and-id]` is a row of `node conformance/ride-host/run.mjs` (see "The suite").

## Where a host lives

A client is given one **base** address and appends the routes below to it. Seen so far:

| base | what answers |
|---|---|
| `http://127.0.0.1:<port>/services/vehicle/g/<graph>` | gardend, bound to `<graph>` by the path |
| `http://127.0.0.1:<port>/services/vehicle` | gardend, unbound (lists every graph; cannot create) |
| `http://127.0.0.1:<port>/o/<owner>/g/<graph>/services/vehicle/g/<graph>` | gardend's door; refused today (403) until the engine lets service routes under the door, works through a stand-in proxy |

The host behind gardend never sees the prefix: gardend strips `/services/vehicle` and `/g/<graph>` and passes the
graph and the caller's identity as headers (below). A second host may be reached directly; it must answer the
same routes under whatever base it hands out.

## Authentication and identity

A client sends `Authorization: Bearer <credential>` and, optionally, `x-vehicle-client-id: <id>` (one terminal,
tab or agent: the unit that holds the lease). Nothing else it sends about identity is believed.

Behind gardend, gardend checks the credential and forwards with headers it mints: `x-internal-service` (a
per-spawn secret; without it the host answers 401 `unauthorized`), `x-user-id` (the principal: `owner` for the
profile key, `token:<id>` for a client token), `x-sophia-caller-role`, and on a graph-bound path `x-graph-id` and
`x-sophia-graph-role`. The host keys everything on the **principal**; the role decides what a session may do.
`x-vehicle-client-id` passes through; when it is absent the client id is the principal.

Observed through gardend 0.1.4 (bare address, the faux model):

| credential | list | read own session | create | chime into another's session |
|---|---|---|---|---|
| profile key (`owner`) | yes | yes | yes | yes |
| `member` token | yes (its own) | yes (its own) | yes | yes, held pending |
| `session-all` token | yes (its own: a different principal from the key) | its own only | yes | yes, held pending |
| `read-only` token | 403 at gardend: `missing required scope services.proxy` | 403 | 403 | 403 |

A refusal made by gardend (or any front) is **not** a ride frame: it is gardend's own JSON
(`{"ok":false,"error":"..."}`) with 401/403/404. A client must tell the two apart by the absence of `protocol`.

## The envelope

Every answer of the host is one JSON **frame**:

```json
{"protocol":"sophia.vehicle-ride.v2","type":"driver.claimed","requestId":"r-7","value":{...}}
{"protocol":"sophia.vehicle-ride.v2","type":"error","code":"lease_held","message":"...","details":{...}}
```

- `protocol` is always `sophia.vehicle-ride.v2` `[create-returns-session-and-id]`, also on errors
  (every refusal check).
- `requestId` echoes the request's own when the verb takes one `[create-returns-session-and-id]`; error frames
  over HTTP carry none.
- A request repeated with the same `requestId` and the same body is answered from the first answer, with
  `value.replayed: true` (create: status 200 instead of 201) `[create-replays-the-same-request-id]`; with another
  body it is 409 `request_id_conflict` `[request-id-reused-with-another-body-conflicts]`.
- Ids: a session id is `[A-Za-z0-9-]{1,128}` (the host makes UUIDs); a `requestId` is any non-empty single-line
  string of at most 256 bytes.

## Routes

All bodies are JSON objects (at most 256 KiB; otherwise 400 `invalid_json` / `invalid_request`, 413
`body_too_large`). Paths are relative to the base.

| method and path | body | success frame | notes |
|---|---|---|---|
| `POST /sessions` | `requestId`; optional `claim` (default true), `title`, `model`, `profile` (`chat`/`agent`), `budget`, `graphId` (only the bound one) | 201 `session.created`, `value.session` | needs a bound graph: 400 `graph_required`; another `graphId` 400 `graph_mismatch` |
| `GET /sessions` | | 200 `session.list`, `value.sessions[]` | the caller's own, on the bound graph (every graph when unbound), newest activity first `[list-shows-the-created-session]` |
| `GET /sessions/:id` | | 200 `session.snapshot` | `value`: `cursor`, `session`, `commands`, `queue`, `chimes` (pending only), `transcript`, `tools`, `stats`, `mirror` |
| `PATCH /sessions/:id` | `title` (string or null); optional `requestId` | 200 `session.renamed` | no lease needed |
| `DELETE /sessions/:id` | | 200 `session.deleted` | 409 `session_running` while a run or unsettled command is open |
| `POST /sessions/:id/claim` | `requestId`; optional `ttlMs` (1000 to 86 400 000, default 1 800 000), `takeover` | 200 `driver.claimed`, `value.lease` | |
| `POST /sessions/:id/release` | `requestId` | 200 `driver.released` | |
| `POST /sessions/:id/commands` | `requestId`, `op`, op fields | 200, by op (below) | needs the lease |
| `POST /sessions/:id/chimes` | `requestId`, `author`, `text`; optional `delivery` | 200 `chime.accepted` or `chime.rejected` | no lease; see Chimes |
| `GET /sessions/:id/events` | query `since`, `waitMs` | 200 `watch.completed`, or an event stream | see Events |
| `GET /sessions/:id/capsule` | | 200 `session.capsule` | a bounded hand-over summary (`protocol/ride-v2.md`) |
| `GET /account`, `POST /account/grants` | | | public mode and credit (`protocol/ride-v2.md`) |
| `GET /health` | | `{"protocol":...,"ok":true}` | no auth; not a frame |

A session summary (`value.session`, list rows) carries at least `sessionId`, `graphId`, `profile`, `access`,
`model`, `createdAt`, `updatedAt`, `status` (`running`/`idle`/`dormant`), `cursor`, `lease` (null or
`{clientId, claimedAt, expiresAt}`), `roomPolicy`, and `title`/`preview` when there are any
`[create-returns-session-and-id]`. A session created with `claim: false` has `lease: null`.

Commands (`op`): `prompt`, `follow_up`, `steer` (text: `text`, optional `commandId`, `contextRefs`) answer
`command.accepted`; `abort` `command.accepted`; `cancel` `command.cancelled`; `shutdown` `closed`;
`set_room_policy` (`policy`) `room.policy` `[claim-then-command-is-accepted]`; `accept_chime` `command.accepted`;
`reject_chime` (`chimeId`) `chime.rejected` `[the-driver-resolves-a-pending-chime]`; `fork`/`clone`
`session.forked`/`session.cloned` (ownership only, no lease). An unknown `op` is 400 `invalid_request`.

**Isolation.** A session is visible only to the principal that created it, and only on its own graph: another
principal, or the owner through another graph's path, gets 404 `not_found` on read, events, rename, delete,
claim, release and commands `[another-principal-does-not-list-it]` `[another-principal-cannot-read-it]`. An
unknown id is the same 404 `[an-unknown-session-is-not-found]`. **Chimes are the exception** (see Chimes).

## Events

Every session has an append-only **event log**. Each durable event is
`{"seq": <int>, "ts": "<ISO 8601>", "type": "<name>", "payload": {...}}`.

- `seq` starts at 1 and increases by exactly 1 per event; there are no gaps and no repeats
  `[events-from-zero-arrive-in-order-with-no-gaps]`. The session's `cursor` (in the summary and the snapshot) is
  the last `seq`. A new session's log starts with `session.created` (seq 1); a claim appends `lease.claimed`, a
  `set_room_policy` appends `room.policy`, whether or not the policy changed.
- The log is durable: the host rebuilds sessions, leases, the room policy and pending chimes from it after a
  restart (`session.ts` `replay`).
- Event types are listed in `protocol/ride-v2.md` ("Watch"). A client must ignore types it does not know.

**Long-poll.** `GET /sessions/:id/events?since=N&waitMs=W` answers `watch.completed` with
`value = {events, cursor, count, more}`: the events with `seq > N`, at most 500, ascending. `cursor` is the last
returned `seq`, or `N` when none `[since-n-replays-nothing-before-n-and-misses-nothing-after]`. With nothing
after `N` and `W > 0` (at most 30 000) it waits: it answers as soon as an event lands
`[long-poll-returns-early-when-an-event-lands]`, else after about `W` ms with no events and `cursor = N`
`[long-poll-returns-at-wait-ms-when-idle]`. `more: true` means exactly 500 came back: ask again from `cursor`.
`since` and `waitMs` must be integers (400 `invalid_request`); `since` below 0 reads as 0.

**Event stream.** The same route with `Accept: text/event-stream` answers 200 `text/event-stream` and sends the
headers at once (a client may open it before it sends a command). It first replays every event after `since`
(or after the `Last-Event-ID` header when `since` is absent) `[event-stream-resumes-after-last-event-id]`, then
follows live `[event-stream-delivers-an-event-sent-after-it-opened]`. Each durable event is

```
id: <seq>
event: <type>
data: {"protocol":"sophia.vehicle-ride.v2","type":"event","cursor":<seq>,"event":{...}}
```

and `id` always equals `cursor` (checked in both stream checks). Text deltas (`message.delta`) come as
`data: {"protocol":...,"type":"event","ephemeral":true,"event":{...}}` with no `id`: never logged, never
replayed. A `: keep-alive <cursor>` comment comes every 15 s. After `session.deleted` the stream ends
`[delete-removes-the-session]`.

**What a client may assume after a reconnect** with `since=N` (either form): it receives every durable event
with `seq > N`, in order, each exactly once, and none with `seq <= N`
`[since-n-replays-nothing-before-n-and-misses-nothing-after]` `[event-stream-resumes-after-last-event-id]`.
Deltas missed while away are gone; `message.completed` carries the whole message.

## The lease

One **driver** at a time: the lease names one `(principal, clientId)`.

- `claim` gives it to the calling client, with `expiresAt = now + ttlMs` `[claim-then-command-is-accepted]`.
  `POST /sessions` claims for the creating client unless `claim: false`.
- Every command except `fork`/`clone` needs the exact lease. No lease: 409 `lease_required`
  `[a-command-without-the-lease-is-lease-required]`. Another client holds it: 409 `lease_held` with
  `details.holder = {clientId, claimedAt, expiresAt}` and `details.canTakeOver` (true only for the same principal)
  `[a-command-from-another-client-is-lease-held]`. Another principal never reaches the lease check: the
  session is not theirs, so it is 404 `not_found` (`not_session_owner`, 403, exists in the code but is reached
  only past that check).
- `claim` while another client holds it is `lease_held`; with `takeover: true` and the same principal it revokes
  the holder's lease (`lease.revoked`) and takes it. Another principal's lease is never taken over.
- `release` by the holder frees it (`lease.released`; the summary's `lease` is null) and any client of the owner
  may claim it `[release-frees-the-lease]`; `release` by anyone else is 409 `lease_not_held`
  `[release-by-a-non-holder-is-lease-not-held]`.
- **Expiry.** A lease past `expiresAt` is gone: the next request that looks at it appends `lease.expired`.
  A command renews it (`lease.renewed`, a full `ttlMs` again) once less than half the TTL is left.
  `shutdown` also ends it. Reading needs no lease.

## Chimes

A **chime** is an attributed message from anyone in the room; the room's policy (`roomPolicy`, default `suggest`,
set by the driver with `set_room_policy`) decides what becomes of it:

- `suggest`: held as **pending**: `chime.accepted` with `value = {disposition: "pending", chimeId, policy}`; a
  `chime.received` event carries it; it appears in the snapshot's `chimes` with `status: "pending"` until the
  driver sends `accept_chime` (it becomes a command, text prefixed `[<author> collaborator]`) or `reject_chime`
  (`chime.resolved` with the status; it leaves the pending list; a second resolution is 409 `chime_not_pending`)
  `[a-chime-lands-pending-under-suggest]` `[the-driver-resolves-a-pending-chime]`;
- `observe`, `mute`: refused, but as a 200 `chime.rejected` with `disposition: "rejected"`
  `[a-chime-is-refused-while-the-room-observes]`;
- `co-drive`: submitted at once under the current driver's lease (`disposition: "submitted"`), or pending when
  nobody holds the lease.

`author` is 1 to 64 of letters, digits, space, `_ . -`; `text` at most 16 000 characters; `delivery` is
`prompt`, `follow_up` (default) or `steer`. Chime ids are `chime-<seq of its chime.received>`.

**Who may chime.** Unlike every other per-session route, a chime does not require the session's owner: on a
graph-bound request any authenticated caller may chime into any session of that graph, and on an unbound request
(`/services/vehicle/sessions/:id/chimes`, which `vehicle chime` uses) into any session at all, by its id
(`server.ts`; observed: a `member` token chimed into the owner's session it could not read). The suite's chime
checks run with `--token2` when given, so they record this.

## Errors

An error frame is `{protocol, type: "error", code, message, details?}` with the HTTP status. Seen in the checks:

| status | code | when |
|---|---|---|
| 400 | `invalid_request`, `invalid_json`, `graph_required`, `graph_mismatch`, `invalid_identity`, `model_unavailable` | the request |
| 401 | `unauthorized`, `identity_required` | no service secret, no identity (behind gardend, never seen by a client) |
| 402 | `model_key_required`, `out_of_credit`, `email_unverified` | public sessions |
| 403 | `not_session_owner`, `access_reduced`, `forbidden_profile`, `chimes_closed`, `not_public`, `forbidden` | |
| 404 | `not_found` | no such session, not the caller's, or no such route `[an-unknown-session-is-not-found]` |
| 405 | `method_not_allowed` | |
| 409 | `lease_required`, `lease_held`, `lease_not_held`, `request_id_conflict`, `command_exists`, `not_cancellable`, `chime_not_pending`, `nothing_to_fork`, `session_running`, `delegation_required`, `body_tampered` | state |
| 413 | `body_too_large` | |
| 429 | `daily_turn_limit`, `session_turn_limit` | public sessions |
| 500 | `internal_error`, `fork_failed` | |
| 503 | `model_unavailable`, `isolation_unavailable`, `credit_pool_exhausted` | |

## For a second host

The routes are the easy part. A host must also provide:

1. **A durable event log per session** with a monotonic `seq` from 1, no gaps, assigned once, replayable from
   any `N` in order. Everything a client shows is rebuilt from it; the lease, the room policy and pending chimes
   are state carried by events, so they must survive a restart with it.
2. **Long-poll and stream from the same log**: an answer as soon as an event lands, and an SSE stream whose
   `id` is the `seq`, honouring `Last-Event-ID`, with headers sent before the first event.
3. **At-least-once delivery to a reconnecting client, deduplicated by `seq`**: a client resumes with
   `since=<last seq it saw>` and must get every later event exactly once from its point of view.
4. **A lease with expiry** keyed on `(principal, clientId)`, checked on every command, renewed by use, with
   `lease_required` and `lease_held` distinguished.
5. **Idempotency by `requestId`**: per principal for create and chimes, per session for claim, release and
   commands; the same body replays the first answer with `replayed: true`, another body is
   `request_id_conflict`.
6. **Isolation by principal and graph**: a session not the caller's is indistinguishable from none (404).

Run the checks in this order, each depending on the ones before it: `create-returns-session-and-id`,
`events-from-zero-arrive-in-order-with-no-gaps`, `since-n-replays-nothing-before-n-and-misses-nothing-after`,
then the lease (`a-command-without-the-lease-is-lease-required`, `claim-then-command-is-accepted`,
`a-command-from-another-client-is-lease-held`, `release-frees-the-lease`), then the waits
(`long-poll-returns-early-when-an-event-lands`, `event-stream-delivers-an-event-sent-after-it-opened`), then the
rest. The suite runs them in that order anyway; a failed create skips everything after it.

## The suite

```
node conformance/ride-host/run.mjs --base <url ending where /sessions begins> --token <t> \
  [--token2 <another principal's token>] [--graph <graph the base binds>] [--json out.jsonl]
```

Node 22, no dependencies, HTTP only, no model call (its commands are `set_room_policy`, `reject_chime` and the
lease verbs). It creates one session, deletes it at the end and releases any lease it took; on this host a
deleted session's directory is moved to the host's trash, so the trash keeps one entry per run. It exits 1 when a
check is red. Rows are `suite check result ms reason`, as in sophia-mcp's conformance; `--json` writes one record
per line and a summary line. `cargo test --test ride_host_suite` runs it against this repo's host at a bare base
and at a door address.

## Open questions

Behaviour of the one host that a second host should not copy until someone decides:

1. **Chimes skip the owner check.** Any authenticated caller may chime into any session of the bound graph, and
   on an unbound path into any session by id, including sessions it cannot read. Intended collaboration, or a
   hole? If intended, should a chime need the graph's editor role, and should the unbound route exist?
2. **The chime text and the chimer's principal are in the event log**, which only the owner reads today; if
   chimes stay open, is it right that a pending chime's text is shown to whoever drives?
3. **Reading appends.** An expired lease is noticed lazily: a GET (snapshot, list) can append `lease.expired`, so
   a read moves the cursor. Should expiry be an event at all, or a computed state?
4. **`set_room_policy` to the same policy appends an event.** Harmless; the suite relies on it to make events
   without a model call. Should a no-op command append?
5. **`more` is a guess**: true when exactly 500 events came back, even if there are no more.
6. **`since` below 0 reads as 0**, and a `since` beyond the cursor returns nothing and echoes it as the cursor:
   neither is refused. Should a host answer 400, or tell the client its cursor is ahead (a host that lost
   events)?
7. **Command `requestId`s are per session, not per principal** (only the owner can command, so it does not
   matter today); create and chime ids are per principal. Should one rule hold?
8. **Idempotency is forever**: answers are kept in `commands.jsonl` for the session's life. A second host needs a
   window.
9. **Create on replay** answers 200 and does not claim again, even when the first create claimed for another
   client of the same principal.
10. **A refused chime is a 200** (`chime.rejected`), while every other refusal is an error frame.
11. **Errors carry no `requestId`** over HTTP (the JSONL form adds it), so a client matches errors to requests
    by the HTTP exchange only.
12. **`session-all` is not the owner.** A `session-all` token is its own principal and cannot see the owner's
    sessions; a `read-only` token cannot reach the service at all (gardend requires `services.proxy`). What
    should a viewer of a graph be able to do with its conversations?
13. **The lease's `expiresAt`** is an ISO string in frames but epoch milliseconds in `lease.claimed` events.
14. **Event stream heartbeat and deltas** are host choices (15 s; ephemeral `message.delta`), not checked.
15. **Delete moves the record to a trash** that no route can list or restore; a second host decides its own.
16. **The base shape under a door** carries the graph twice (`/o/<o>/g/<g>/services/vehicle/g/<g>`). Whether a
    hosted host keeps the inner `/g/<g>` is for the engine's door fix to settle.
