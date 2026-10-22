# Human team model boundary

`createHumanTeamModel({getBot,getApi,runNativeTask?,assertOpen?,rootDir,env?,chatOnce?})`
returns `available(botId, options?)`, `availableForSuggestion(botId)`,
`run({botId,context,signal,scopeKey,privateSuggestion?})`, and async `close()`.
The host resolvers and execution guard must be synchronous. `rootDir` is accepted
for host compatibility; it is never read as project context or used as native cwd.

## Shared room execution

Only local API Bots are offered by `available(botId)`. The adapter selects only
execution configuration fields from the Bot. It never reads Bot messages,
memories, persona, skills, project files, or ordinary conversation history.
The caller owns room membership, authorization, imported context, and publication.
Every request copies only supplied `{role,content}` messages, with no retained
conversation or native session. Non-text/tool messages are rejected. API calls
reuse `src/llm.chatOnce`, resolve current API settings on each dispatch, send
`tools: []` and `maxTokens: 2048`, and reject tool-call responses.

Scope keys prevent simultaneous duplicate dispatch in one adapter; completed
keys may be reused for a new stateless request. This is not durable idempotency.
Before accepting output, the adapter re-resolves the Bot and API configuration;
changed configuration discards the answer. `close()` aborts owned requests and
waits for their cleanup. Provider errors are replaced with a generic error so
stderr or provider error bodies cannot expose credentials/context.

## Private owner suggestions using Codex

A Codex Bot is **never available for shared room execution**. The mainbrain
suggestion path must explicitly check `availableForSuggestion(botId)` (equivalent
to `available(botId,{privateSuggestion:true})`) and call `run` with
`privateSuggestion:true`. This flag belongs to the trusted local host, not a
remote request. The result is private local-owner planning text; it must undergo
host-side catalog validation and explicit owner selection before shared metadata
is created. This adapter does not publish or execute suggestions.

This path uses the existing owner's login without copying/printing credentials.
The adapter supplies only goal/catalog context from its caller. It preserves
`HOME`/`CODEX_HOME` for login, filters the inherited environment to login/network
runtime variables, creates a fresh mode-0700 cwd under the OS temporary directory,
and deletes that cwd after completion or cancellation. It does not set any resume
key. The native model comes from `bot.agent.model`, independently of the API model.
The adapter never reads identity credential files itself. There are no additional
CLI frameworks or arbitrary adapter manifests.
`runNativeTask` is a trusted host/test dependency with the same request shape as
`agents.runAgent`; production defaults directly to that existing parser and
owned-process lifecycle.

Local `codex exec --help` and `codex features list` are checked without making a
model call before native availability is reported. Required flags are
`--ephemeral --ignore-user-config --ignore-rules --sandbox read-only --json`.
Fixed config overrides are `approval_policy="never"`,
`project_doc_max_bytes=0`, and `web_search="disabled"`. The adapter disables
advertised shell, execution, multi-agent, code mode, apps/plugins, browser,
computer, image, skill-search, memory, hooks, and workspace dependency features.
It only sends feature names actually reported by the installed CLI; removed
`js_repl` flags are not invented.

**This private path is not a filesystem confidentiality sandbox.** CLI read-only
protects against model-driven writes and does not deny reading private files.
The normal owner's authentication home remains available to the trusted CLI;
we do not claim that an ephemeral session or feature flags prevent every native
read or every CLI-internal cache write. Current official configuration docs also
state that user opt-outs of `unified_exec` can be ignored. These limits are why
Codex cannot be used by this adapter for shared group text generation.

Two local macOS `/usr/bin/sandbox-exec` smoke probes, including an allow-default
profile running `/bin/echo`, terminated with status 134 in this execution
environment. Therefore no enforceable native read-isolation capability was
established and no shared-Codex route is enabled. A future shared route must
first prove an OS boundary denies private-path content reads, including when
native tools remain enabled, and must use isolated authentication/configuration.

Official flag/config reference:
https://learn.chatgpt.com/docs/config-file/config-reference
Local CLI help/features were checked on 2026-10-22. Availability indicates a
compatible local command, not validated login, account access, or quota.
The command capability probe is cached for this adapter lifetime; reopen the
adapter after installing/updating the command.

## Verification

Run `node --test test/human-team-model.test.js`. The suite uses a real spawned,
Codex-shaped executable fixture for args, parser, fresh cwd, environment filtering,
cancellation, and cleanup; API fixtures verify context separation, current
settings, changed-binding rejection, tools refusal, cancellation, and scope
exclusion. No real provider or account request is made by this suite.

An actual owner-account probe is deliberately opt-in: after explicit approval,
call the private-suggestion path once with a tiny synthetic goal/catalog and
verify a private answer, unchanged owner files, and cwd cleanup. Do not use a
shared-room route or infer private-read isolation from a successful answer.


## Further official app-server capability check (2026-10-22)

A later protocol probe inspected installed official CLI 0.149.0 and generated its experimental schema. A localhost fake Responses provider, temporary HOME/CODEX_HOME, fake key and owned private skill/MCP canaries were used; no real provider or credential was accessed. `environments: []` caused injected `exec_command` to return `unsupported call`. It did not establish an empty tool set: skill tools remained and private fixture skill names/descriptions entered model input; an explicitly configured fixture MCP resource remained readable and returned its private canary. The skill-read probe did not prove arbitrary private skill body reads, and must not be described as such. This demonstrates that the environment option alone is insufficient; it is not a statement about every future CLI version. Current shared Codex remains disabled. Exact original evidence is preserved under the implementation evidence's `codex-tool-boundary/`; the required follow-up is a supported tool/context restriction or verified OS isolation.
