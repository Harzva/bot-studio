# Session execution view

This candidate reuses the native unified workspace. A session remains a Thread;
linked WorkTasks, each independent Run, messages, ActivityEvents and authorized
FileRefs remain their existing records. Viewing or switching perspectives never
dispatches an executor or writes a second execution history.

The session list summarizes the responsible Bot, task and current attention.
Explicit child tasks participate even before their first Run. An ordinary older
failure stays in history after a newer successful attempt; an explicitly unknown
external outcome stays linked to its original Run until the source clears it.

The conversation keeps the existing goal, acceptance, result, file and explicit
completion workflow. The execution perspective offers task and Run disclosure,
recorded start/end intervals, event markers and navigation back to the exact
message, approval record, task, Run or authorized file. Each perspective keeps
its own scroll position; stable IDs retain selection and disclosure state.

## Recorded facts and limits

- Task membership comes from typed Run receipts, explicit task/thread links and
  delegation. Shared Bot names or overlapping timestamps never create a link.
- Run intervals use valid reported timestamps. Events have point timestamps;
  they are not invented tool durations. Missing timing, usage and costs remain
  unknown. A coordinator generation is a collaboration attempt, not inferred
  proof of a user retry.
- Native permission dialogs use the existing decision and audit path. A narrow
  observation callback records when the real dialog opens and its final result
  in ActivityEvents. It does not approve actions or change scheduler Run status.
  Only active Runs with an unresolved recorded dialog show waiting for approval.
  Restarted/terminal Runs cannot leave a live approval badge. Old dialog history
  is not retroactively reconstructed.
- Existing dependency wait sets, explicit input states and registered
  continuations are distinct. An executor that reports no tool/resource wait
  cannot be assigned an invented wait reason.
- Detail projection caps related tasks at 24, Runs at 200, transcript sources at
  48, activity events at 1000 and message locators at 2000. Coverage indicates
  truncation or unavailable related items. The underlying authorized store
  reads are broader; very large production history performance is unverified.
- Message/file/Run navigation reuses current authorization. A missing source
  produces an explanation; viewing history is separate from existing explicit
  send/retry actions. No new permission or replay entry point is introduced.

## Validation

The focused projection, service and actual native-permission-function VM suite
has 33 passing cases, including unresolved historical outcomes, child attention,
approval ordering, duplicate callbacks, cancellation and observer failure.
Fixtures are explicitly synthetic and do not claim a real model execution.
Browser, packaged App and lifecycle evidence is recorded separately beside the
candidate under `../evidence`; those stages must pass before release acceptance.

This source also includes the previously reviewed task-workbench change through
a narrow commit onto the UI-fixes candidate. The shared native mainline and its
other owners' WIP, the installed App and the real user profile are separate.
