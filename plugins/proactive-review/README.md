# Proactive Review

The manual scan checks task and run metadata for the current personal Bot. Pass a suggestion’s evidenceId to check whether the observation is still present and unchanged. A missing match leaves the outcome unconfirmed. This action cannot schedule or dispatch work.

## Automation rules

Use the desktop automation panel to create a paused rule. Inspect its scope, then confirm activation in the native dialog. The host binds the selected Bot, executor, project, chosen workspace and plugin generation. Switching models or replacing the workspace requires another review. Disabling, updating, rolling back or uninstalling the plugin invalidates its dispatch permission. The private local ledger keeps rules and receipts.

- Project scans check authorized work items for this Bot. Scanning a GitHub pull request requires a local, signed-in GitHub CLI. Adopting a suggestion requires separate confirmation and a fresh evidence check.
- A schedule uses a time with an explicit time zone or a recurring interval. After sleep, only the most recent due interval is considered.
- An event matches both its topic and scope. Replaying the same event key resolves the original request. Event details stay out of the Bot instruction.
- A pull request wait uses one previously accepted task and the same workspace. An observed matching change or a deadline consumes the wait once.

The app must be running for checks and dispatches. Enabled rules resume on a normal restart. Pause a rule to prevent new work. Use the task list to stop an active task. If a receipt is uncertain, reconcile its original request ID before deciding what to do next.

The host’s workspace picker is the only way to choose a directory. An API Bot can read the selected directory and optionally write files. The automation tool does not grant it shell access, owner research tools or delegation. A local native executor requires explicit workspace-write authorization for dispatch and uses its existing native permission policy. Review the selected executor and prompt before approving.

Rule management is desktop-only. The plugin has no independent HTTP management endpoint. The desktop host owns scheduling, local storage, authorization, process execution and receipt reconciliation.
