# Native agent workspace core

Adapted from the independently verified OpenBot Agent Workspace 0.1.0, MIT.
The native build imports `../agents.js` rather than carrying a second executable
runner. All dependencies are Node built-ins. The host service injects the real
catalog, execution boundary, trusted working directory, approvals and limits.

`index.cjs` owns inventory/configuration and per-Bot execution locks.
`codex-inspector.cjs` uses only the documented initialize/model/list/account
rate-limit read protocol. `quota.cjs` preserves source and per-window freshness.
`openbot-bridge.cjs` fixes host Bot and workspace/session identity and rechecks
host policy after asynchronous inspection. `store.cjs` atomically persists only
inventory, bindings and snapshots; it never stores prompt/output/credentials.

Public integration lives in `../agent-workspace-service.js`; renderer requests
cannot supply executable paths, environments or permission overrides. Machine
bindings are protected by `../agent-workspace-binding.js`. Portable expectations
are separately validated in `../agent-workspace-portable.js` and require explicit
rebinding after Meta Profile import.

CodexHost/AionUi were architecture references only; no LGPL implementation was
copied. Reference commits and licensing are in `docs/agent-workspace-references.md`.
