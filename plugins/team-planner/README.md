# Team Planner

Select a local personal Bot with a text API model to lead a mission. Use the team directory to select planners and workers. Enter an objective and up to ten acceptance criteria. Review the resolved membership, executor, model and dispatch limit in the Bot Studio confirmation before starting. Each group can contain up to eight members. The round limit defaults to two and may be set from one to five.

The first planner combines proposals. Each worker receives one assignment per stage. The planners review the returned evidence. New rounds keep accepted results and can reassign only work that still needs attention. When a binding changes or a receipt is missing or ambiguous, check the original task before starting another mission. Stopping requests cancellation and prevents new dispatches. Completed actions are retained.

## App actions

- `directory` lists eligible local members and missions led by the selected Bot. Use the returned member and mission offsets for the next page.
- `start` accepts a team specification and a unique operation ID. Reuse that ID when retrying the same request after a lost reply. The desktop supervisor checks its durable record before dispatching.
- `inspect` returns stage and member receipts. Use the returned offset to page through tasks. The configured model and the model reported by the provider are separate fields.
- `stop` stops a mission led by the selected Bot. Active missions are also available from the desktop supervision list if the plugin is disabled.
- `prepare` and `validate-assignments` produce drafts only. They cannot dispatch or authorize a task.

The signed worker does not hold the owner grant, execute models or write the task ledger. These operations remain in the desktop supervisor. The plugin requires a host advertising `team-planner.missions.v1`.
