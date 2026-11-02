# Bot activity analytics

The data panel defaults to the last seven calendar days. It supports today, 7/30 days and a custom interval of up to 90 days, using the requested IANA time zone. Class totals and captured workspace-instance totals are separate. This view includes only currently visible Bot subjects; deleted/unavailable peers are excluded from its totals and rankings, not converted to anonymous inferred activity. Calls are execution attempts; game model requests have their own counter. Execution returned does not mean that a user accepted the business result.

## Data and coverage

`bot-activity.json` contains only allowlisted identities, source, captured instance/revision, timestamps, result category and existing usage accounting. It does not contain prompts, transcripts, credentials, tool arguments or results. Existing `bot-call-stats.json` is read-only and remains in a collapsed legacy section. Old counters are neither migrated nor added to period counts.

New observation covers local chat, TaskBoard attempts, organization space execution, unified workspaces, meetings, external Bot services and game model requests. Direct remote Node chat is outside this host ledger. Existing records cannot reconstruct unobserved history. UI refresh and query never initialize the ledger, run a Bot, or backfill history.

Retention is bounded by 20,000 records, 16 MiB and a maximum age of 90 days; these limits do not guarantee 90 days of coverage. Trimming removes oldest terminal records and advances a durable watermark to their start time plus one millisecond, so old replay cannot reinsert retired attempts. Active records are never silently evicted; exhausted active capacity becomes an explicit observation fault. Model-request records share the same storage limits. Gaps use millisecond interval bounds; intersecting calendar days are partial, retained counts remain visible, and those days are excluded from the full-day average. Missing coverage, current partial days, storage faults and unknown outcomes are explicit. A genuine observed zero differs from unknown. Daily averages use only fully observed calendar days, including observed zero days. Duration averages include only returned invocations with measured duration. Known and missing usage are counted separately and costs retain their currencies.

## Collaborations and instances

Partners are ranked by explicitly recorded delegated task pairs. `(taskId, delegatorBotId, botId)` identifies one collaboration; distinct execution attempts still count separately. Direction means received from or sent to the selected Bot. The latest observed attempt supplies that pair's result, with business completion separately marked confirmed, unmet or unknown. Frequency is not evidence that a Bot likes another Bot, chose it autonomously, or produces higher-quality work. Selection remains unknown without recorded evidence.

Instance attribution requires the captured space, stable workspace-instance ID and revision. Current membership cannot retroactively attribute a historical call. Selecting another Bot preserves the time interval and returns to class scope; the former Bot's instance is not silently reused.

## Persistence and shutdown

Each actual TaskBoard runner invocation generates one UUID attempt key; task.runId remains correlation only. TaskBoard runner-token guards and its live lane prevent late prior execution results from starting or finishing a new attempt.

One worker owns ordered ledger I/O and query projection. Each begin/finish awaits persistence verification; observer failure preserves the original business execution and never retries it. Atomic replacement, private-path validation, writer locking and backup-only refusal protect against reset and partial-write ambiguity. The production writer lazily reuses the existing kernel gate and verified process ownership in a dedicated private directory. A same-host/boot/namespace dead process owner can be recovered with a durable uncertainty gap; active, unknown and legacy locks are not automatically deleted. A dead worker with its App process still alive requires App restart. Direct ledger writers compete for the same lock.

A transport failure or declined write persists a small independent fault marker before returning an unknown observation. Later queries cannot present that period as complete. When storage cannot persist even that marker, the state remains explicitly unavailable. At shutdown the host drains accepted execution and IPC, confirms its statistics worker exited, and permits profile archiving only after a verified flush, a read-only failure, or a durable uncertainty marker. A repeated quit after disk repair can retry that marker; it never replays execution or ledger writes.

## Verification boundary

Unit and worker tests cover time zones/DST, retention/replay, task-pair deduplication, immutable scope, backup loss, private paths, unknown writes, worker failure, disk repair and main-thread responsiveness. Real renderer tests cover themes, languages, 1440/980 widths, loading races and error/unknown/zero states. `test/bot-activity-native.e2e.js` exercises actual Electron/preload/IPC/worker in a private T7 profile, uses a local synthetic model endpoint, proves one chat attempt is persisted, and checks normal quit/reopen without replay. It does not certify external providers or production data.

Evidence root: `/Volumes/T7/Builds/openbot-bot-analytics/run-6yb5ie5n/evidence`. Native source proof: `native-r1/verification.json`. Candidate package and independent final review are recorded separately; source or fixture success alone is not formal App installation.
