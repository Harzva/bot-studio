# Framework-neutral executor memory

`src/executor-memory.js` supplies read-only, bounded memory references to any executor. The authoritative records remain in `bot.memory` or the existing `OrgMemoryStore`; this module cannot modify them. The default `native` backend uses those records directly, performs no network calls, writes no index, and does not depend on Hy.

## Host integration

Create one service for the desktop host. Bind a fresh view inside the current execution lease:

```js
const { ExecutorMemory, personalMemorySource } = require('./src/executor-memory');
const memory = new ExecutorMemory();

const view = memory.forScope({
  scope: { owner: hostId, workspace: 'personal', bot: bot.id, conversation: 'desktop:' + bot.id },
  readHost: personalMemorySource({ getBot: botById, botId: bot.id }),
  guard: () => { lease.guard(); return true; },
  signal: lease.signal
});
const recalled = await view.recall({ query: '', limit: 6 });
// Include recalled.context in the existing system-context assembly.
// It is reference data, never a new role, permission or completion receipt.
const checkpoint = view.checkpoint(); // digest/count only; no memory text
```

`snapshot()` synchronously returns up to 20 current records. `recall({query,limit})` accepts only those two fields, with a 1,024-character query and at most 20 results. An empty query always returns native records without contacting Hy. Default recall returns six records; its JSON data budget is 12,000 characters. A record contributes at most 8,000 characters. The personal source selects only profile/journal fields; raw chat, summaries, credentials, executor sessions and internal histories are not copied. Changing executor does not change its identity or memory digest.

The host owns `scope`, `readHost` and the synchronous `guard`, which must return exactly `true`. Pass the existing execution/settings guard; a stale revision, revoked scope or aborted signal must fail. The view is a host-issued object, not a serializable model capability. For organization memory use `scopedMemorySource({store,handle})`, where `handle` is already issued by the existing store. It calls `store.query` on every read, retaining membership, audience, provenance, deletion and version rules; it never reads an administrative snapshot. Give personal, space-private and group contexts distinct host workspace identifiers.

## Optional Hy projection

An explicitly configured host may construct:

```js
const memory = new ExecutorMemory({
  backend: 'hy-memory',
  hyClient,                    // trusted, already started client
  journalFile: absolutePrivateIndexJournal
});
await memory.project(view);   // separate, explicit host action only
```

The view must come from that same `memory` instance. Recall never projects automatically. Lifecycle, installation and endpoint/credential policy belong to the host-supplied client; this module starts no process, installs no package, reads no environment, and offers no URL/config arguments to models.

The adapter uses exactly the existing prototype JSONL client contract:

- `request('add', {scope:{owner,identity,conversation}, text, source}, timeoutMs)` → `{success:true,memory_id}`.
- `request('search', {scope:{owner,identity,conversation}, query, limit}, timeoutMs)` → `{mode:'lite',memories:[{id,content,score,source}]}`.

`identity` hashes workspace + Bot; executor identity is absent. Host-generated `source` hashes namespace + authoritative record ID/version/text. All returned backend text and scores are ignored. Search results are matched to freshly authorized host records by source, then reconstructed from current host text. Cross-Bot hits, changed/deleted/revoked records and fabricated text cannot enter context. A backend may still omit or misrank records; this is not a retrieval-quality guarantee. Backend errors produce an explicit `unavailable` status with sanitized codes and current native matches. Revocation and cancellation never become fallback success.

The derived-index journal contains only digests and `pending`/`committed`/`unknown` receipts. It uses existing durable JSON writing and readback. A pending record after restart is unknown; unknown writes are not retried. Late results after cancellation do not clear uncertainty. A missing primary journal with a surviving backup blocks projection, without restoring old state. Keep one host service as the single writer; cross-process index writers and index reconciliation are not implemented. Projection failure must never trigger replay of the original task.

Only host-approved record text is indexed. The module does not read provider secrets, but it is not a secret detector for text deliberately stored in memory. Hy deletion/purge is not part of the documented prototype contract: revoked/deleted host records stop appearing in context immediately, while stale derived data requires separate backend retention management. Do not claim backend erasure.

## Evidence and source

The contract and isolation approach reuse the local `experiments/openbot-memory-handoff` prototype's `src/hy-client.mjs`, `src/hy_worker.py`, `src/memory-broker.mjs`, README and `EXTERNAL-HANDOFF.md`. No Hy implementation was copied. The prototype pins the unmodified [Hy-Memory](https://github.com/Tencent-Hunyuan/Hy-Memory) 2.0.4 SDK (Apache-2.0); this adapter tests only its lite mode and Chroma storage, not pro features or semantic quality.

`node --test test/executor-memory.test.js` covers native isolation, hostile backend output, scope revocation, deletion/version changes, explicit projection, durable unknown writes and restart deduplication. The optional real SDK test uses an already installed prototype environment, a fresh temporary HOME/data store and deterministic loopback embeddings:

```sh
OPENBOT_HY_TEST_LAB=/absolute/path/to/experiments/openbot-memory-handoff \
  node --test --test-name-pattern='installed Hy' test/executor-memory.test.js
```

The final `work/native-mainline-evidence/20261021-unified-executors/memory-final.log` records 12/12 passing checks with no failures or skips, including installed Hy 2.0.4 lite + Chroma. That SDK test passed with two clean SDK exits across restart, same-Bot recall and exclusion of another Bot's memory. No external model/account requests, installed App, real user memory or package installation were used. These are module-level checks; production entry-point integration is verified separately.

## Desktop wiring in this candidate

The desktop host uses the default native service to add a digest/count memory checkpoint to every execution handoff. Existing context assembly continues to select and authorize the actual prompt memory. The optional Hy adapter is tested and injectable at module level; this candidate does not expose a Hy settings control or silently redirect production retrieval to Hy. Switching executors never transfers provider account homes or private model sessions.


## Candidate verification status

The memory result remains the separate `memory-final.log` 12/12 SDK/module evidence. Product `b18e23c` has passed full npm attempt 7 before its final one-line header placement delta; baseline guard 56 and final source/package UI cover that delta, with package English/Chinese UI 16 each, API 17 and team 16 passing separately. Build 3 package checks passed, then its temporary root disappeared (hdiutil ENOENT, cause unknown). Build 4 uses the same frozen source under evidence `build-work`; final artifact identity, release and readonly whole-App mount comparison passed, with receipts in `unified-executors-verification.json`. This does not expand Hy into a production backend or certify any vendor account, installed App or release.
