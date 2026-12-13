# ContextStudio desktop plugin 0.1.0
A read-only optional plugin for Bot Studio Host API 1.2.0, with the
ContextStudio alpha.3 index engine vendored verbatim. The host resolves the
current private local BOT and its explicit project memberships. No database
paths, arbitrary scope IDs, messages, goals, file contents, or credential
access are supplied to the worker. Each approved invocation builds and
disposes an in-memory metadata index, with a final workspace revision fence.
The project selector may only narrow the current grant. No remote/team scope,
semantic embedding calls, persistent indexing, RSI publication, or background
sync in this version. The app-only export requires an explicit grant and
review before import into a standalone ContextStudio instance.

Production admission requires a compatible host and an authorized signed
catalog entry; an unsigned package is not a production installation.

## Engine provenance

The four vendored ES modules are byte-for-byte copies from the ContextStudio
`0.2.0-alpha.3` npm candidate archive (main commit `7ce2ff1`). The engine
remains independent; this plugin does not fork its indexing implementation.
