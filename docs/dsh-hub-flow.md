# DSH market capabilities for a personal Bot

The DSH pane beside Sessions and Files shows the current Bot's bound plugins
and their inspected tools. Its Add action opens the unmodified dsh.fish Hub
0.5.1 client in a local, sandboxed frame. The catalog retains Bundle, Profile,
Skill and Agent preset filters. Only supported single-package tool Bundles
can currently be installed. Profiles, presets, skills and arbitrary community
workbenches are not automatically imported by this adapter.

The feature is scoped to a local personal API Bot using DSH. Codex keeps its
native execution route. Organization workspaces, remote Bot instances and
other native executors do not inherit this installation authority.

`hub_search`, `hub_show`, `hub_install` and `hub_list` let a Bot find and enable
a capability while doing its current task. Installation uses OpenBot's
existing plugin manager: fixed Git commit or exact npm version and integrity,
no install/build scripts, disposable DSH tool inspection, recorded artifact
and schema, then a revision-checked Bot binding. Installation is approved at
the preparation, inspection and final capability stages. Each Bot can opt
into automatic installation in its DSH pane; this defaults to off and does
not remove ordinary tool action permissions.

The new capability is loaded after the current tool batch and the old DSH
child finish. The same outer task, provider transcript, action receipts,
step budget, deadline and cancellation signal continue into the next child.
Tool schemas must match the approved inspection before the model sees them.
A failed activation stops explicitly with the binding retained for inspection;
it does not replay earlier effects or silently roll back.

Admission to the shared code catalog, binding to a Bot, loading in a running
task and successful invocation are separate facts. The sidebar says Bound
and displays only inspected tools. Removing a binding affects that Bot and
does not delete the admitted code or another Bot's configuration.

Views are bound to the trusted main frame and current selection. Closing,
navigating, switching Bot or entering a Space revokes their request lifetime,
including pending approval dialogs. A→B→A cannot revive an old view. Current
Bot actions flush the renderer's selected state before requesting authority;
switches during that wait discard the action. Background model tasks keep
their separate lifetime.

The upstream UI and anonymous HubClient have pinned provenance under
`renderer/dsh-hub/PROVENANCE.md` and `vendor/dsh-fish-hub/PROVENANCE.json`.
Account login, Hub self-update and build-script execution are unavailable.
The imported market is not a native permission source.

Validation includes live DeepSeek discovery → pinned dsh-pace-calc installation
→ actual pace_calc invocation → one result file in a disposable Bot, persisted
admission reload, source Electron UI across four catalog types and two Bots,
and negative tests for cancellation, stale scope, schema drift and effect
replay. Managed package and formal installation have separate receipts.
