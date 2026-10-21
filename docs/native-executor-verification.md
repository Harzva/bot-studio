# Installed native executor verification

On 2026-10-21, the installed **Codex CLI 0.149.0** and **Claude Code 2.1.306** completed Codex → Claude → Codex turns for one Bot through the production `ExecutorCatalog`, `ExecutorService`, `ExecutorDispatch`, `AgentRuntime`, and `agents.runAgent` implementations.

This verifies real vendor programs against a deterministic local model server. It does **not** verify a vendor account, subscription, live hosted model, ACP transport, native tool permissions, or installed OpenBot App. The test starts no App and changes no installed program or user configuration.

## Recorded result

Evidence directory:

`/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-executors/native-local/2026-10-21T14-19-23-365Z-bbd151`

- Five end-to-end checks passed; zero failures. The separate legacy `bot_update` guard regression passed 2/2.
- Exactly three loopback model requests: `gpt-5.4`, `claude-sonnet-4-6`, `gpt-5.4`. These are requested identifiers, not claims that the fixture runs those models.
- Each native program produced its own successful terminal protocol event. All three processes exited with code 0 and no signal, and were physically drained before the next binding became available.
- Three distinct vendor session IDs; no private session was resumed or transferred. The authoritative host context contained 0, 2, then 4 earlier messages, with six messages persisted after completion.
- One Bot retained its persona, explicit memory marker, and unchanged file. Binding revisions were 1/3/5, generations 0/1/2. All three file checkpoint digests matched: `afa1a4a2e47694129d6eedee2724ba9715830bb84de6f796dbea6ce3144be7dd`.
- Relevant source digests matched before and after the run. `result.json` records those digests, argv, PIDs, receipts, checkpoints, versions, and checks. `model-requests.json` records fixture context and requested models; native stdout/stderr are retained separately.
- `owned-runtime.tar.gz` preserves generated configuration, native transcripts, host state, and immutable checkpoint manifests. `cleanup.json` confirms the isolated home was removed and the test driver exited 0.

## Production arguments and isolation

The test uses the shared built-in catalog without overriding its specs. Discovery uses symlinks to the installed executables, with no argument-changing wrapper. The observer asserts the actual spawned argv exactly:

```text
codex exec --json --skip-git-repo-check --sandbox workspace-write --color never - --model gpt-5.4
claude -p --output-format stream-json --verbose
```

The test driver launches a separate Node process with an explicit environment allowlist and owned `HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, temporary and cache directories. Catalog version probes inherit that same isolation. No real credentials are copied or supplied.

Codex reads a custom Responses provider pointing to `127.0.0.1` from its owned `config.toml`, with `requires_openai_auth = false`. These provider fields are documented in the [Codex configuration reference](https://developers.openai.com/codex/config-reference/).

Claude uses the local `ANTHROPIC_BASE_URL` and a fixed, non-secret fixture API-key placeholder. `CLAUDE_CODE_SIMPLE=1` is the documented environment equivalent of bare mode: it disables discovery of user extensions and does not read OAuth/keychain credentials. The environment also disables nonessential traffic and background tasks. See the official [Claude Code environment reference](https://code.claude.com/docs/en/env-vars). The server returns text only; it never requests tools. This run does not claim an OS-wide network audit.

The fixture's streaming framing reuses the existing memory-handoff prototype's local Responses/Messages protocol approach. Host context in this focused test is built from owned fixture data; this is not separate verification of production memory selection or summarization.

## Re-run explicitly

```sh
node test/executor-native-local.e2e.js
node --test test/executor-legacy-tools.test.js
```

The end-to-end script is opt-in and is not part of the default `*.test.js` suite. It pins the tested version expectations and creates a new evidence attempt on every invocation. Optional `OPENBOT_NATIVE_LOCAL_CODEX`, `OPENBOT_NATIVE_LOCAL_CLAUDE`, and `OPENBOT_NATIVE_LOCAL_EVIDENCE` select already installed executables and the evidence parent; they do not install software, add CLI flags, or alter product bindings.

The current receipt follows merge e3b6b93, preserving supervisor/market and installed team/API baseline 6bdf4f26. Its source digests define the verified implementation. The 0.10.27 candidate is not installed or published; final full-suite and package verification remain in progress.

## DSH interruption limit

DSH runtime 0.6.0 can retain its empty private `run.lock` after an abnormal App exit. The lock contains no trustworthy process identity, so OpenBot must not delete it or treat explicit outcome review as proof that the private runtime is reusable. Preflight reports `DSH_RUNTIME_LOCKED`. Review preserves the Bot's files and conversation, but a subsequent DSH attempt remains blocked by the runtime lock. After reviewing the unknown outcome, explicitly switching to Pi or another available executor is the supported recovery path. Automatic profile cloning is not used: a fresh DSH profile would also change plugin workspace paths and could discard private plugin state.

## Final merged-source recheck

After merging installed team/API baseline `6bdf4f26` and adding retained child/dependency ownership, the same five checks passed again at:

`/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/native-mainline-evidence/20261021-unified-executors/native-local/2026-10-21T14-19-23-365Z-bbd151`

The new receipt records the exact relevant source digests; this remains official Codex/Claude programs with local deterministic responses, not a live-account test.


## Separate evidence boundaries

`ui-attempt-8-en/result.json` records 15 passing source Electron interaction checks with local model/protocol fixtures and isolated homes, including abnormal exit, explicit review and Pi continuation without replay or lock deletion. `memory-final.log` records 12/12 memory checks including installed Hy 2.0.4 lite/Chroma with local embeddings. Neither certifies a real vendor account. Pre-merge npm attempt 2 passed core 986 and additional groups; attempt 3's lifecycle fixture failure was repaired, while attempt 4 retains three HTTP timing failures under concurrency. Final npm/build/package results must be recorded separately when complete.
