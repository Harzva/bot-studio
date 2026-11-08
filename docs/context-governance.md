# Context Governance

This document describes OpenBot's model context metadata, token budget, deterministic compaction, and native overflow recovery. It applies to the unified workspace API, ACP, Codex app-server, and one-shot CLI paths. It does not replace provider usage accounting.

## Scope and invariants

- Context window metadata is optional. Missing or invalid data remains unknown; OpenBot does not infer a window from a model name or substitute 128K.
- Token values are conservative estimates (`openbot-heuristic/1`), not billed usage. Provider `usage` remains the billing authority.
- A request that has been dispatched is never replayed automatically after an overflow or an unknown outcome.
- Recovery removes only native continuation that is proven unusable. It does not delete transcripts, messages, files, workspaces, Runs, or native threads.
- A protocol terminal overflow may close OpenBot's continuation eligibility. An unconfirmed outcome must remain `needs_review`.
- Existing Runs and bindings without these fields remain valid. They display as historically not recorded or unknown.

## Model capability metadata

### Canonical record

`src/model-capabilities.js` produces:

```js
{
  modelId,
  contextWindowTokens: number | null,
  maxOutputTokens: number | null,
  source: 'local-override' | 'provider-catalog' | 'codex-catalog' | 'builtin-catalog' | 'unknown',
  fieldSources: { contextWindowTokens, maxOutputTokens },
  observedAt: ISO string | null,
  unknownReason: 'missing' | 'invalid' | 'partial' | 'source-unavailable' | null,
  fieldReasons: { contextWindowTokens, maxOutputTokens },
  digest
}
```

`null` means "unknown", never "zero" or an implied default; every unknown field carries a reason. `fieldSources` records the winning source for each field, so a partial local override can set only the window while the output limit still comes from the catalog. The digest is SHA-256 over the canonical capability fields (including `fieldSources`) without `digest` or `observedAt`. Observation time is audit metadata; re-discovering the same window/output later must not create capability drift. A cache record is accepted only when its schema, fields, and digest are valid. Corrupt records are discarded instead of becoming budget input.

### Accepted aliases

Context window aliases:

```text
context_window, contextWindow, context_length, contextLength,
max_context_length, maxContextLength, max_input_tokens, maxInputTokens,
limits.context_window, limits.contextWindow
```

Maximum output aliases:

```text
max_output_tokens, maxOutputTokens, max_completion_tokens, maxCompletionTokens,
output_token_limit, outputTokenLimit, limits.max_output_tokens, limits.maxOutputTokens
```

Only positive safe integers are accepted. Zero, negative, fractional, oversized, missing, or malformed values are unknown with a field-level reason. A legal window can remain usable when only the output limit is unknown.

### Source priority

Highest priority wins:

```text
local override > current provider catalog > Codex catalog > built-in catalog > unknown
```

The current trusted value is recorded with its source and observation time. Lower-priority conflicting values are retained as bounded conflict diagnostics rather than merged into the selected record.

A local override replaces only the fields it explicitly supplies. Any catalog value it overrides stays in `conflicts` with its source and observation time; a fully overridden record is not reported as catalog-derived.

Native Codex runs resolve their capability from the Codex `model/list` catalog recorded by the inspector (`providerId: "codex"`), keyed by the same credential-context scope as the bound Codex Home. A model id observed under another scope is not a fallback source. If the matching scope has no window for the selected model, or the run belongs to an un-inspected multi-home account, the Run stays on character fallback and records the unknown reason instead of assuming 128K.

### Cache identity

The in-process cache is keyed by:

```text
providerId + endpoint digest + account identity digest + modelId
```

The account identity digest is derived from the current credential without storing the credential. A changed endpoint, account, provider, or catalog version invalidates the prior scope. The cache never reuses a window between accounts or endpoints.

### Binding and Run evidence

- A thread execution binding stores `modelCapability`, `capabilityDigest`, and `capabilityObservedAt`.
- A new Run resolves the current trusted capability and records it as `Run.modelCapability`.
- If the binding digest differs, the Run records `capabilityDrift` and uses the current trusted value; older Runs keep their original evidence.
- Model selection and Run detail show window, maximum output, source, and unknown/character-fallback status.

Relevant tests:

```bash
node --test test/model-capabilities.test.js
node --test test/executor-model-discovery.test.js
node --test test/agent-workspace-codex-inspector.test.js
node --test test/unified-thread-profiles.test.js
```

## Token budget and compaction

### Known-window formula

`src/context-budget.js` uses:

```text
protocolOverheadTokens = 512
upperOutputReserve = max(512, floor(contextWindowTokens / 4))

if maxOutputTokens is known:
  outputReserveTokens = clamp(maxOutputTokens, 512, upperOutputReserve)
else:
  outputReserveTokens = clamp(floor(contextWindowTokens / 8), 512, 4096)

effectiveInputTokens = contextWindowTokens - outputReserveTokens - protocolOverheadTokens
triggerTokens = floor(effectiveInputTokens * 0.75)
hardInputTokens = effectiveInputTokens
```

If `effectiveInputTokens < 2048`, planning fails with `CONTEXT_WINDOW_TOO_SMALL` before dispatch.

The default trigger ratio is 0.75. It leaves room for protocol framing, current user input, tool receipts, and estimation error. The ratio is injectable for tests and is not an arbitrary user-facing tuning control in the first release.

### `openbot-heuristic/1`

The estimator is deterministic and network-free:

| Input | Estimate |
| --- | --- |
| ASCII text | `ceil(chars / 4)` |
| CJK, full-width, and non-BMP text | at least one token per code point |
| Other non-ASCII text | `ceil(chars / 2)` |
| Each tool call | serialized signature estimate plus 16 tokens |
| Tool result text | normal text rules |
| Reasoning content | normal text rules |
| Image | 1024 tokens |
| Audio | 2048 tokens |
| Unknown non-text block | 1024 tokens |
| Each message | 8 fixed protocol tokens |

The sum receives a 5% safety margin and is rounded up. The result contains the method, version, message count, raw total, and safety-margin total. The same input always produces the same estimate. Provider usage may be recorded for later calibration but never rewrites a completed budget or compaction decision.

### Compaction behavior

`compactContext(messages, { maxTokens })` reuses the existing deterministic character compactor through a bounded search:

1. Estimate the original message set.
2. If it is within budget, return it unchanged.
3. Binary-search the character allowance and run the existing deterministic fold.
4. Keep system/developer rules verbatim.
5. Keep tool calls and their results as atomic groups.
6. Keep the current user task and recent messages by the existing priority rules.
7. Reject with `CONTEXT_BUDGET_EXCEEDED` when mandatory rules/protocol exceed the budget.

The summary is untrusted `role: "user"` history with `kind: "compaction"`. It is inserted after trusted rules, never promoted to a system instruction. The visible transcript remains the source of truth.

### Unified workspace flow

For each Run:

1. Resolve the model capability and plan the budget.
2. For Codex app-server, budget only this Run's user input because the native thread owns prior history. ACP/CLI budget the full submitted OpenBot context.
3. Assemble the manifest and estimate it.
4. If a token policy is active and the estimate exceeds `triggerTokens`, compact the non-rule message set for ACP/CLI.
5. Persist the compaction summary to the transcript first. If persistence fails, do not claim that compaction succeeded.
6. Persist `contextCompaction` on the thread only after the summary is durable.
7. Reassemble the manifest and compare the full estimate with `hardInputTokens`.
8. If it still exceeds the hard limit, fail with `CONTEXT_BUDGET_EXCEEDED` before executor dispatch.

Run evidence includes:

```js
contextBudget: {
  mode, model, capabilityDigest, capabilitySource,
  contextWindowTokens, maxOutputTokens, outputReserveTokens,
  protocolOverheadTokens, effectiveInputTokens, hardInputTokens,
  triggerTokens, estimatedBefore, estimatedAfter,
  uncompressed, compactedMessages, keptMessages,
  estimator, fallbackReason
}
```

`contextCompaction` records both the full submitted-manifest estimates and the message-only estimates used by the compactor:

```js
contextCompaction: {
  mode, reason, model, capabilityDigest, capabilitySource,
  contextWindowTokens, outputReserveTokens, protocolOverheadTokens,
  effectiveInputTokens, triggerTokens,
  estimatedBefore, estimatedAfter,
  messageEstimatedBefore, messageEstimatedAfter,
  estimator, compactedMessages, keptMessages, fallbackReason
}
```

### Unknown-window fallback

If the window is unknown, the mode is `char-fallback`:

- Unified workspace: 96 KiB threshold, keep 20 messages.
- `compactModelMessages`: 60,000 characters, keep 16 messages, unless the caller explicitly supplies a token budget.
- The Run records `fallbackReason`, character threshold, and retained count.
- UI text says `Character fallback`, never a token threshold or an invented default window.

The character path remains compatible and does not throw away the token estimator evidence. If the provider later reports an overflow, recovery begins; OpenBot does not repeatedly lower the character limit and replay.

Relevant tests:

```bash
node --test test/context-budget.test.js
node --test test/context-compact.test.js test/desktop-context-compact.test.js
node --test test/unified-workspace-service.test.js
```

## Native overflow recovery

### Evidence-only classification

`src/context-recovery.js` normalizes only explicit evidence to `CONTEXT_WINDOW_EXCEEDED`.

Strong codes:

```text
contextWindowExceeded
context_length_exceeded
model_context_window_exceeded
context_length_exceeded_error
```

Bounded text patterns include:

```text
context window
context length
maximum context length
input exceeds the context window
prompt is too long
上下文窗口/上下文长度 around 超限/超过/溢出/过长
```

Ordinary 400 responses, authentication failures, rate limits, quota errors, and network failures are not context overflow unless a separate structured field explicitly proves overflow. The preserved diagnostic excerpt is bounded to 500 characters and redacts credentials and control characters.

### Terminal versus unknown

| Evidence | Run status | `outcomeUnknown` | Invalidate continuation? |
| --- | --- | --- | --- |
| Native terminal failure plus overflow code | `failed` | `false` | Yes, only for that native continuation |
| Explicit RPC error response plus overflow evidence | `failed` | `false` | Yes, only for that ACP session key |
| Explicit CLI error/result event plus overflow evidence | `failed` | `false` | No persistent session; user retries manually |
| Text-only or transport-only evidence | `needs_review` | `true` | No |
| Disconnect after dispatch without terminal receipt | `needs_review` | `true` | No |

The classifier never equates "dispatched" with "settled". A CLI stderr tail, nonzero exit without an explicit error/result event, or a connection loss may mean the provider is still running, so it cannot prove billing stopped or make the continuation safely replaceable. An explicit CLI protocol error event is terminal evidence, but a one-shot CLI has no persistent continuation to detach.

### Transport boundaries

| Transport | What is detached | What remains | Next turn |
| --- | --- | --- | --- |
| ACP | The named `agent-sessions.json` entry | Transcript, workspace, other session keys | New ACP session |
| Codex project thread | `NativeSessionLink.canResume=false` plus invalidation metadata | Old native ID, thread, Run evidence | New Codex thread because selection requires `canResume === true` |
| Codex Home keyed session | The named Codex Home index entry | Other keys and old native thread | New Codex thread |
| One-shot CLI | Nothing persistent | Run and diagnostics | User explicitly retries |

For Codex project threads, `previousNativeLink` selection filters both the exact session identity and `canResume === true`. Invalidating the link does not delete or modify the native thread. For Codex Home, an `unknown` row or an active turn is not auto-invalidated.

### Serial and idempotent invalidation

- ACP invalidation is serialized per session key.
- The old index row is removed and atomically persisted.
- If persistence fails, the in-memory row is restored and the operation raises `CONTEXT_RECOVERY_PERSIST_FAILED`.
- A failed invalidation also fences that session key in memory: every following turn is rejected with `CONTEXT_RECOVERY_PERSIST_FAILED` before it can `loadSession`, until a later invalidation or explicit reset succeeds.
- Repeating invalidation on an already detached key reports `alreadyDetached` rather than creating another tombstone.
- A busy session raises `CODEX_SESSION_BUSY` or `CONTEXT_RECOVERY_BUSY`; recovery never aborts or takes over another active turn.
- Other session keys, Bots, Homes, and owners remain untouched.

### Run and UI behavior

A recovery Run keeps:

```js
contextRecovery: {
  reason: 'CONTEXT_WINDOW_EXCEEDED',
  rawCode, matchedBy, rawMessageExcerpt,
  transport, terminal,
  detached, detachedAt, previousNativeSessionId,
  nextSessionMode, persistence, persistenceError
}
```

The Run detail recovery card states:

- that the context limit was reached;
- that this turn was not replayed;
- whether OpenBot closed native continuation;
- whether invalidation was confirmed on disk;
- the prior native identifier as audit evidence;
- the next manual action and the fact that no automatic replay occurs.

It must not say that OpenBot recovered automatically, successfully continued, deleted the native thread, or stopped provider billing.

Relevant tests:

```bash
node --test test/context-recovery.test.js
node --test test/agent-adapter-runtime.test.js
node --test test/codex-home-runtime.test.js
node --test test/codex-appserver-runtime-env.test.js
node --test test/unified-workspace-service.test.js
node test/unified-workspace-ui.e2e.js
```

## Compatibility and rollback

- Persistence changes are optional fields; there is no schema migration.
- Old Runs are not backfilled. Missing evidence is labeled `history not recorded`.
- A capability record that cannot be validated falls back to the character policy.
- Disabling token compaction does not disable overflow recovery; explicit overflow still preserves evidence and avoids replay.
- A new Run always re-resolves capability and budget. Previously completed Runs never change their recorded basis.

## Verification

The OpenSpec change includes directed tests for:

- known, missing, invalid, conflicting, and cache-corrupt capability metadata;
- budget thresholds, estimator determinism, textual/Chinese/media/tool accounting;
- rule and tool-pair preservation, summary persistence failure, hard budget rejection;
- ACP/Codex terminal invalidation, unknown outcomes, persistence failure, busy sessions, and other-key isolation;
- no automatic replay and truthful Run/UI wording.

Run:

```bash
npm run test:agent-adapters
npm run test:executors
npm run test:unified-workspace
npm run test:executors-ui
node test/unified-workspace-ui.e2e.js
npm run check:ui-baseline
```
