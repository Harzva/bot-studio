# DSH + DeepSeek Flash defaults

An unconfigured installation without saved profiles or API credentials/addresses starts with
`https://api.deepseek.com/v1`, `deepseek-flash` and Flash for summaries. Its first
Bot explicitly uses `dsh` and `deepseek-flash`. The creation dialog names Flash
and uses it when no active-profile or config model has been selected.

The first explicit API key/Base URL save pins that new connection's Base URL,
`defaultApiModel` and summary default so reopening cannot reinterpret its new key
as an old key-only connection. A summary selected before setup keeps priority.
The historical top-level `model` field remains inert for old configurations.

An existing configuration containing only named profiles keeps the historical
implicit global summary fallback, `grok-3-mini`. Named-profile summaries use the
selected profile's own model, including Flash for a newly configured Flash
profile. A saved summary selection always wins; a previously pinned new default
connection keeps its Flash summary when a named profile is added later.

Saved Bots, executor bindings and named profiles are not migrated. Existing
stored/environment connections retain their URL precedence, empty default-model
semantics and Grok summary fallback unless a summary model was explicitly saved.
In particular, a key-only legacy connection retains its implicit xAI origin;
changing a product default must not retarget an existing credential. The LLM
transport's existing xAI/Grok fallbacks remain unchanged.

Ownership for this change is limited to `src/config.js`, `src/api-defaults.js`,
`renderer/index.html`, `test/dsh-flash-defaults.test.js` and this document. The
prior frozen task-workbench candidate is untouched. Tests use temporary owned
configuration directories and production renderer functions without an App,
GUI, network or real-provider request. Visual verification, baseline registration,
packaging and native lifecycle acceptance belong to the coordinating task.
