# Durable execution notifications

Node execution notifications now survive a process restart. This is the first
bounded implementation slice from the Rakazo comparison: it extends OpenBot's
existing task persistence, request deduplication and action ledger. It does not
move Electron data into a Node home or unify separate installations.

## Existing API, additive recovery fields

`GET /api/v1/execution/events?after=N` keeps its existing master-token
authentication and the `events`, `cursor`, `reset` and `approvals` fields.
`N` must be a nonnegative safe integer, either a number internally or a canonical
decimal query string. A future cursor also requires reconciliation.

Bootstrap (`after=0`), a cursor from an older runtime, missing retained events,
and notification storage trouble return a current snapshot:

```json
{
  "ok": true,
  "cursor": 123,
  "reset": true,
  "events": [],
  "approvals": [],
  "snapshot": {
    "cursor": 123,
    "tasks": [],
    "screens": [],
    "approvals": []
  }
}
```

The example cursor is illustrative. Production cursor values retain the numeric
protocol already in use. `warning`, when present, means notifications are not a
complete durable record; clients must reconcile current state. A snapshot's
cursor must equal the response cursor.

The remote client consumes a snapshot in place of historical progress/control
events, clears stale local approval cards, updates current screen state and
emits `execution:reset` with the authenticated task snapshot for consumers. Full
results remain in the Node task endpoint. Existing task runners continue their
normal task polling; a notification never submits or replays a task.

For older Nodes that return `reset` without a snapshot, the client queries the
existing task and screen endpoints before advancing its cursor. Changed tokens,
connections and Bot bindings are checked again after asynchronous reads.

## Stored information and authority

The optional projection lives in `execution-events.json` in the Node home. It
uses the existing atomic `writeJson` implementation and private file modes.
There are at most 500 events and 2 MiB per current document or live window; an
event is limited to 64 KiB. A `.bak` copy is maintained by the existing writer,
so the two bounded documents can consume up to roughly 4 MiB together.

The disk projection contains identifiers, lifecycle/status fields, timestamps
and screen generations. It omits prompts, results, tool arguments, input text,
URLs, screenshots, local paths, credentials and control session IDs. It is not
another conversation store. Current-process notifications still carry their
usual live payloads; those are not copied verbatim into this file.

`tool:approval` is never persisted. Approvals and decisions are current-session
memory only. An omitted notification marks a replay gap while preserving other
known historical metadata. Replayed metadata cannot authorize actions or renew
a lease. The current `approvals` list is the only source for an actionable
request, subject to the existing host, Bot, driver, generation and session checks.

TaskBoard, ActionLedger, ToolHistory and the control-session implementation keep
their original authority. Restarted queued/running tasks remain `interrupted`;
the event log does not resume them. This API still requires the Node master
token; it does not expose execution events to anonymous or ordinary Hub devices.

## Failure and recovery semantics

- `floor` records actual retention eviction. `gap` records omitted notifications.
  A cursor behind either boundary requires a current snapshot.
- Sequence ranges are reserved in both the current document and its backup
  before use. Normal reload skips the unused remainder of the previous range
  and records a new boundary, even when the clock moves back. Cursors can jump;
  they are ordered identifiers, not event counts. Old cursors require a snapshot.
- Corrupt/ambiguous recovery reports a warning and requires a snapshot. Complete
  loss of both documents cannot prove all historical sequence identifiers unique;
  the log explicitly makes no exactly-once or full-history claim in that case.
- Projection failures, oversized events and filesystem write failures do not
  escape notification emission. An applied action cannot become a retry merely
  because its notification failed. Stop, cancel and close still function.
- If repeated write failures exhaust the last successfully reserved range,
  `append` omits the notification and returns `null` instead of publishing an
  unsafe/reused sequence. Polling continues with a warning and current snapshots.
- A storage warning remains visible for that runtime. A successful later write
  can be verified by a subsequent clean startup; the client should continue
  using snapshots while the warning is present.

## Verification

```sh
npm run test:execution-recovery
node test/node-execution.test.js
node test/remote-execution.test.js
npm test
npm run test:integrations
npm run test:node-lifecycle
git diff --check
```

The process test launches two real Node processes against one temporary home,
leaves the first task/control session unclosed, and checks metadata recovery,
the interrupted task snapshot and rejection of the old approval. It also checks
that private input markers are absent from both notification documents. Other
tests cover cursor bounds, UTF-8 size limits, write failures, backup recovery,
stale credentials, legacy reset fallback and cross-host/Bot filtering.

The existing lock-process fixture now installs its SIGTERM handler before
announcing readiness. A parallel verification run exposed the former ordering
race, where the parent could terminate a winner before its clean-release handler
was installed. This changes the test handshake, not the runtime lock protocol.

These checks use fixtures, temporary homes and loopback HTTP only. They do not
call paid models, start a real browser, replace the installed application, or
validate mobile LAN/physical sleep behavior. Runtime unification, Hub/client
contract integration and persistent routines remain separate implementation
slices.

## Integration boundary

The kernel slice from `73c3722` was integrated into the external-gateway branch
as `8542bb0`, preserving the later LAN/TLS and Android handoff commits. The
original verification JSON describes the source worktree; the combined branch
has its own [integration receipt](durable-events-integration-verification.json)
and [work log](WORKLOG.md).

`npm test` includes the remote client regression tests. It does not run the
separate event-log and two-process recovery tests; run
`npm run test:execution-recovery` as well when changing this protocol.

The desktop now consumes `execution:reset` and ordinary `execution:tasks`
snapshots through a connection-scoped read-only projection. The main process
merges that view into `task:list`; a thin `task:snapshot` invalidation reaches
preload and the existing renderer cache. A batch of task notifications triggers
one authoritative list read, with a roughly 15-second fallback for older Nodes.
Ordinary refreshes preserve live approvals. Both connection epochs and renderer
request epochs reject late results.

Existing local task proxies retain their own lifecycle, polling and delivery;
unmatched explicitly bound Node tasks become read-only cards. Neither reading a
snapshot nor displaying a card loads, enqueues or finishes a TaskBoard entry.
The view omits full output, prompts, remote paths and authorization data. The
latest 500 unique remote records are retained, with a truncation flag in the
list response. See the [desktop projection contract](task-projection.md) and
[verification receipt](task-projection-verification.json). Hub/mobile consumers
and runtime identity/version unification remain separate work.
