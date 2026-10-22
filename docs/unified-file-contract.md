# Unified file service contract

`src/unified-file-service.js` is the host facade. `src/unified-search-worker.js` is its single worker and owns all filesystem traversal, identity writes, compressed content reads, and SQLite queries. The renderer receives typed results; it never receives SQL or permission to choose a path. No model, provider, or network call participates in search.

```js
const { UnifiedFileService } = require('../src/unified-file-service');
const files = new UnifiedFileService({
  dir: '/private/owned-userData/unified-files',
  authorizeRoot: async (spaceId, rootId) => trustedRootOrNull,
  onChanged: event => notifyRenderer(event),
  watch: true,                       // default
  rescanIntervalMs: 30000,           // default compensation scan interval
  maxTextBytes: 8 * 1024 * 1024       // default per-file UTF-8 limit
});
await files.ready();
```

The trusted RootBinding has `{id, spaceId, hostId:'local', path, worktree, status, revision}`. `path` must be canonical `realpath`, including `/private/var` rather than its macOS `/var` alias. The host obtains that path from its native directory chooser and its metadata repository, never from a renderer argument. Authorization is evaluated before each request and again before its result is returned. A different scope, revocation, offline root, changed root revision, or changed authority prevents delivery of stale results. The host must call `invalidateRoot` immediately when it revokes or removes a binding, and clear visible results on its matching scope event. Relationships do not grant filesystem access.

Only `hostId:'local'` is supported in this implementation. A remote binding returns `ROOT_REMOTE_UNSUPPORTED`; no local path substitution is attempted. `ROOT_OFFLINE` and `ROOT_ACCESS_DENIED` are distinct errors. Root identity includes the root ID, space, local host, filesystem identity and trusted locator revision. An unrelated replacement directory at the same path returns `ROOT_REPLACED` and needs a new explicit binding.

## Methods

All methods below return promises except `cancel` and `pauseIndex`. `scopeRevision` is echoed unchanged and is never used as an authorization claim. The caller must discard responses whose scope revision or current query ID no longer matches its displayed scope.

| Method | Request | Response |
| --- | --- | --- |
| `ready()` | none | Worker/database readiness; startup reauthorizes persisted roots, reconciles filesystem changes and restores watchers |
| `startIndex()` | `{spaceId,rootId,scopeRevision?}` | `{coverage,scopeRevision}` after the scan; progress arrives through `onChanged` |
| `pauseIndex()` | `{spaceId,rootId}` | `{paused,rootId}` immediately; an active index promise rejects `INDEX_PAUSED` |
| `tree()` | `{spaceId,rootId,parentFileId?,cursor?,limit?,scopeRevision?}` | `{items,cursor,coverage,scopeRevision}` |
| `search()` | `{spaceId,rootIds,queryId,scopeRevision,query,kind:'name'|'content',caseSensitive?,cursor?,limit?}` | `{queryId,scopeRevision,items,cursor,truncated,complete,coverage:[],scanned}` |
| `cancel()` | `queryId` | `{queryId,cancelled}` immediately; a cancelled promise rejects `CANCELLED` |
| `preview()` | `{spaceId,rootId,fileId,expectedRevision,line?,scopeRevision?}` | File fields plus `{text,line,lineStart,lineEnd,totalLines,truncated,scopeRevision}` |
| `resolve()` | `{spaceId,rootId,fileId,scopeRevision?}` | Current file fields plus `{identityVerified:true,observedAt,scopeRevision}`, without content |
| `status()` | `{spaceId,rootId,scopeRevision?}` | `{coverage,rssBytes,scopeRevision}` |
| `invalidateRoot()` | `{spaceId,rootId}` | `{invalidated:true}`; cancels queries, drops cached content and removes its watcher, retaining historical identity metadata |
| `close()` | none | Stops timers, cancels outstanding work, drains the worker and closes both databases |

Calling `startIndex` again resumes a paused root. Pause stops its watcher, scheduled rescans and compensation, including across service restarts; querying cached coverage never implicitly resumes a paused index. Bind/create IPC should return the RootBinding immediately and start indexing asynchronously; waiting for a complete pressure-set index is not the binding latency. The first scan is incremental in batches of 50 entries, so tree/search requests can use already covered files while work continues. Limits default to 50 and must be 1–200. Queries are literal nonempty strings up to 512 UTF-16 units. Root lists are explicit, unique and at most 100 entries.

File/tree items contain:

```json
{
  "fileRef": {"fileId":"file_UUID","rootId":"root_ID","revision":2},
  "fileId":"file_UUID","rootId":"root_ID","spaceId":"space_ID",
  "hostId":"local","worktree":"optional trusted label",
  "relativePath":"src/中文.txt","name":"中文.txt","kind":"file",
  "revision":2,"digest":"sha256-or-null","deletedAt":null,"indexRevision":4
}
```

Kinds are `file`, `directory`, `symlink`, and `unsupported`. Content hits add `line` (one based), `start`/`end` (zero-based UTF-16 positions in that line), `snippet`, and `snippetStart` (the snippet's offset in the original line). Name hits use `line:null`, path-relative positions and the relative path as the snippet. Order is stable by requested root order, relative path, file ID, then occurrence. Paging cursors bind to the query, scope, root authority revisions and index revisions. A changed index returns `CURSOR_STALE` rather than mixing pages. `complete` is false when another page exists, the known scope is still building/stale, or content coverage has unsupported/unreadable files. The UI must say “no matches in the searched coverage” in that case.

Preview returns a bounded window (up to 40 lines before and 160 after the requested line), as plain text. The UI must use text rendering, never execute HTML. It opens the current file with `O_NOFOLLOW`, checks every path component, checks inode/birth/signature before and after reading, and compares the digest/revision. A stale hit returns `FILE_REVISION_CHANGED`; it never silently shows replacement content under an old reference. Native “open in original application” remains a host integration operation and must revalidate the same root/file revision immediately before handing its path to the OS.

`resolve` checks current identity without requiring a historical revision. If its saved location or signature changed, it first reconciles the root; a paused root returns `INDEX_PAUSED` until explicitly resumed. A confirmed rename preserves its FileRef, newer content returns the current file revision, and deletion or same-name replacement invalidates the old reference. This is the authorization check for a separately stored historical context snapshot: do not call preview with the snapshot's old revision or substitute present-day content for its historical text. These file IDs belong to the durable file identity store; a work-object repository must explicitly preserve/map them, never confuse its metadata revision with a filesystem revision.

## Identity, content, and recovery

`file-identities.sqlite` is durable source metadata, schema 1. It stores random stable FileRef IDs, root identity, file identity evidence, path history, revisions and deletion tombstones. Do not delete it to rebuild search. Same-root rename is recognized only when a unique live filesystem identity with nonzero birth time has disappeared at its old path. Hardlinks and uncertain moves are not merged. A different file replacing the same pathname gets a new FileRef; a tombstoned ID is never revived by matching content or inode. Ignoring a previously known file hides it without converting the ignore operation into a deletion.

`file-content-index.sqlite` is rebuildable cache, schema 2. UTF-8 text is stored as independent DEFLATE blocks. Contentless SQLite FTS5 trigrams select candidate rows, and literal comparison of decompressed text determines actual matches. SQL is parameterized; `%`, `_` and quotes have no query-language meaning. One- and two-codepoint keywords use the bounded worker scan rather than pretending trigram coverage. Cached results are checked against current path identity, signature and file read permissions before snippets are released. Cache corruption quarantines only the cache, then rebuilds from preserved FileRefs. Identity corruption is a recovery error, never a license to assign new IDs silently.

Both databases use WAL. A backup of identity metadata must use a consistent SQLite backup or close this service before copying the identity database and accompanying files. Do not copy only a live main database file while discarding its WAL. Content cache may be omitted from a backup, but identity metadata/path history must be preserved. A scan commits bounded batches; an interrupted scan remains incomplete and a subsequent scan reconciles it. There is no model/task replay, file mutation, or permission change during recovery.

## Coverage and change observation

Coverage exposes `rootId`, `hostId`, `path`, `worktree`, `status`, `scanning`, `indexRevision`, `updatedAt`, `discovered`, `nameCovered`, `contentCovered`, `directories`, `ignored`, `binary`, `tooLarge`, `unreadable`, `unsupportedEncoding`, `symlinkCount`, `unstable`, `exclusions`, `symlinks`, `encoding`, `maxTextBytes`, and `watcher`.

Statuses are `unindexed`, `indexing`, `ready`, `partial`, `stale`, `paused`, and `revoked`. Background compensation of an already complete, unchanged index retains its existing coverage while separately emitting scan progress. Known filesystem changes mark it stale. `discovered` is not a claim that every file was indexed for content. Watchers emit evidence that files changed, never a claim that a specific Bot changed them.

Recursive watcher events rescan the affected parent subtree; ordered parent ignore rules are loaded again. Changes to ignore files force a full root rescan. Periodic bounded full rescans compensate missed events, and startup does the same after renewed authorization. Events are `progress`, `dirty`, `indexed`, and host-side `unavailable`. Progress events include RSS observations. A watcher failure falls back to the periodic rescan and is reported as `periodic-rescan` coverage.

Default exclusions include `.git/.hg/.svn`, dependency/build/cache directories, `.env*`, credentials/secrets, private key names and key container extensions. `.gitignore`, `.ignore` and `.openbotignore` are read at each visible directory. Supported syntax is ordered `!`, root anchoring, directory suffixes, `*`, `**`, and `?`; escaped/comment-edge syntax and bracket glob classes are not claimed as full Git compatibility. Files must be valid UTF-8, lack NUL bytes, and fit the size limit. Symlinks are visible but never followed, including links that happen to resolve inside the root; therefore loops and later target changes cannot widen scope.

## Verification and performance boundary

```sh
node --test test/unified-file-service.test.js
node test/unified-search-benchmark.js --out /NEW/OWNED/standard-evidence
node test/unified-search-benchmark.js --stress --out /NEW/OWNED/stress-evidence
```

The generator fixes 10,000 × 50,000 bytes (500 MB) and 100,000 × 50,000 bytes (5 GB), bilingual nested paths, 20 files sharing two basenames across different directories, 100 known hit files, 200 cold-distinct and 200 repeated content queries, positive/negative queries, name queries, restart, ten live updates and cancellation. It retains dataset manifests, raw samples and receipts. `--reuse-corpus` reuses an owned generated corpus and records any required basename-only adjustment, without another 5 GB copy; total file count, byte count, content keywords and timed query samples stay fixed. Service timings are **not** end-to-end UI timings. “Cold-distinct” means first query for a keyword after this index build, not an OS page-cache flush. Restart readiness and the first content query are recorded separately. RSS is process RSS and the extra-over-baseline value is a conservative worker upper bound, not a falsely precise isolated worker measurement. Final Electron/packaged SQLite/FTS5 availability and actual renderer latency require the parent integration tests.


## Periodic reconciliation and UI notifications

Identity schema 1 includes the additive internal `roots.scan_generation` column. It is initialized from existing generation values and advances for every scan solely to reconcile seen rows and tombstones. Public `indexRevision` advances for each visible transaction containing searchable identity/path/content or coverage changes. A later changed batch in the same scan therefore invalidates an earlier cursor too. Unchanged periodic scans preserve search and tree pagination cursors; real changes invalidate old cursors. File result `indexRevision` is the public root revision, never the scan epoch.

Worker events distinguish `progress`, `dirty`, `indexed` and `unavailable`; `indexed.changed` reports actual index changes. The desktop service rechecks root authority and forwards only `fileEvent.type/rootId/changed` and safe coverage counts/status/revision/scanning. Paths and watched filenames are not event payloads. If authority is unavailable, only a coarse invalidation is emitted within the still-authorized space. UI progress must not cancel active search; unchanged completion keeps results, while real changes refresh the current query and unavailable/revoked access clears it.

During an active scan `coverage.scanning` is true and search `complete` is false, even when the previous index had reached `ready`. This prevents a missed watcher event from making an unscanned new file look definitively absent. Existing hits remain usable with a refreshing-index indication. On scan completion, the UI reruns an incomplete query that observed scanning to settle its coverage, including when `indexed.changed` is false. An already complete query is left intact on an unchanged scan. The query also checks the public revision after reading and rejects mixed-generation results with `CURSOR_STALE`.

The workspace host additionally emits `fileEvent.type='revoked'` immediately after an authorized root revocation commits, including on an idempotent retry. This event carries the root ID and `changed:true`, without paths or snippets, and is scoped to the authorized space. It is not a worker scan event: waiting for asynchronous worker cleanup would leave an already-visible preview or search result stale. The renderer clears those results and revalidates any open FileRef.
