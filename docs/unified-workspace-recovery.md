# Private unified workspace backup, migration and recovery

> 已验证的独立候选：OpenBot 0.11.0 / Mac arm64。实际包功能、性能、迁移与真实执行验收已完成；未替换当前正式 App。
> 冻结产品提交 `c75f8838864b63da789946fe9aeb219add5fb7a5`；source `b2600c36924e5efb1055c4f8bbfb26c54a6542af0902b0801b8c1749e8a462e2`。
> ASAR `1fe0bfb85049f3231c3dc8deccdfd90fba5d1fe7415ae9dfb29ec8cc2ac7a1f6`；DMG `09234da7cc3e1fb7058fce802ced8dc2efbce17b627de3cf16113a752eac31aa`。实际结果与边界见同目录 `unified-workspace-verification.json`。

This is an owner-only recovery library and CLI. It does not stop an App, infer installation authorization, mutate original legacy records, delete source data, overwrite an existing destination, or perform model/provider work. Unit and fault tests use temporary synthetic profiles. 历史候选10（不计入候选11验收）已用明确的历史安装备份（20261021004420966-team-b2078ab7）完成四次实际 App 启动与正常退出（全部0/null）。原5个BOT、8条消息、原字段/配置、新Task/Thread/消息/草稿/关系/FileRef及持久浏览器数据均按演练断言保留；五份归档独立读回校验通过。三处自有profile在所有App与helper PID结束后才清理，归档与测试绑定目录仍保留；原历史备份逐字校验未改。原件为 `package/migration-final-10/report.json` 和 `root-archive-cleanup.json`。演练全程离线、隔离，不代表已经安装或访问当前真实OpenBot资料。

候选11同一最终包已完成四阶段迁移演练：4项检查、4次真实OS退出0/null；5个BOT和8条旧消息保留，原历史备份逐字核验不变。Root另完整验证5份引用归档（270282961 bytes），确认所有App/helper/driver退出、无打开文件后，只清理3处演练profile，全部归档、额外启动backup和绑定fixture保留。证据：package/migration-final-11/report.json、source/M-driver-11.json、package/migration-final-11/root-archive-cleanup.json；独立审阅：source/migration-independent-review-11.json。

## 实际 App 的升级与退出归档

`src/unified-workspace-profile.js` 是桌面宿主接线。它在打开业务存储前核查 schema 与迁移标记，并建立升级前归档；已升级资料的后续启动先处理上一轮未完成的退出归档。归档目录为资料目录旁的 `<profile>.unified-recovery`，拥有者可在其中检查迁移记录、`shutdown-pending.json`、已验证归档与失败 stage。

退出按以下顺序完成：阻止新业务 IPC、停止并等待实际执行、关闭业务和索引写入者、释放浏览器会话写入；专用子进程取得退出后归档任务。主进程正常退出后，子进程才获取跨进程独占锁并读取 Chromium SQLite，避免数据库还被浏览器排他占用时强行复制。只在归档全部读回验证完成后写入 complete。立即重开时，新进程等待同一锁及归档完成，再开放业务存储。

归档 helper 在 IPC 断开后最多等待原主进程实际退出60秒；这是既有45秒退出检查窗口加15秒协调余量。父进程身份仍存活时始终不读取资料。超过60秒仍未退出会保留失败待办并结束 helper，后续启动在原进程确已结束后安全恢复。此等待上限不改变45秒正常退出验收门槛。

待办通过主进程和 helper 的 boot/PID/start 身份、随机 nonce、私有文件权限及独占锁校验。启动失败、等待超时和校验失败保留原资料及错误；同一父进程只有确认失败 helper 已退出后才可重新交接。状态文件不可代替归档完整性验证。不要靠删除待办、migration marker 或数据库跳过恢复检查。

profile 自动归档包含原配置、BOT/聊天/任务、组织与实例资料、新工作空间/草稿/文件身份，以及实际存在的持久浏览器存储。仅有明确列出的运行缓存、Singleton socket/link 等临时文件可排除。SQLite 通过对应运行时备份接口合并 WAL，普通文件验证摘要；外部项目目录仍需要单独备份。归档中的配置可能含凭据，因此归档保持私有，不能发送给 BOT 或提交到仓库。

源码阶段验证了普通退出与立即重开的归档栅栏。退出过程中迟到的页面保存或任务列表请求会收到 `APP_SHUTTING_DOWN`，属于拒绝新写入的预期结果。候选11最终包已验证上述历史备份的迁移、立即重启、离线读取与恢复再升级；具体范围与回执见本文件开头。

恢复 CLI 位于源码交付中的 `scripts/unified-workspace-recovery.js`，不是菜单中的自动降级按钮。需要支持 `node:sqlite` 的配套 Node 运行时，并必须按下面的绝对路径命令明确指定归档和全新的恢复目录。先 `verify`，再 `restore`；原 archive 和旧资料都保留。恢复后的资料仅交给与其 schema 兼容的 App，不能直接覆盖当前正式 home。

## Consistent host backup

```js
const { createWorkspaceArchive } = require('./src/unified-workspace-recovery');
const result = await createWorkspaceArchive({
  destination: '/absolute/private/backups/new-archive', // must not exist
  kind: 'backup', // or post-upgrade
  migrationId: null,
  sources: [{
    name: 'profile', path: '/absolute/canonical/profile',
    sqlite: [
      { relativePath: 'workspace.db', userVersions: [1] },
      { relativePath: 'file-index/file-identities.sqlite', userVersions: [1] },
      { relativePath: 'file-index/file-content-index.sqlite', userVersions: [2] }
    ]
  }],
  withWriteFence: async callback => {
    // HOST RESPONSIBILITY: acquire the profile-wide exclusive lease; reject or
    // queue new business writes; wait for in-flight original JSON, transcript,
    // workspace and file-identity/index writes to reach durable checkpoints.
    const lease = await host.acquireProfileWriteFence();
    try {
      return await callback({
        epoch: lease.id,
        assertHeld: () => lease.isHeld(), // synchronous literal true required
        readState: async () => ({
          epoch: lease.id,
          schemas: await host.sourceSchemas(),
          revisions: await host.sourceRevisions()
        })
      });
    } finally { await lease.release(); }
  }
});
```

The host must call and await the callback exactly once, hold the lease through publication, and attest the same epoch, source schema values and revisions before and after. A SQLite-only mutex is insufficient: original BOT/chat/task JSON writers, transcript writes, identity/index worker mutations and application-level task operations must be included in the fence. The library verifies the lease throughout copying and fails if it is lost. `readState` contains summary schema/revision values only, never credentials or message content.

Every SQLite database must be explicitly declared with its supported `PRAGMA user_version` values. Unknown SQLite files or unsupported versions stop the backup; they are never copied as ordinary files. Verify the actual index schema version at integration time. **`file-identities.sqlite` is persistent identity data and must be included.** The content index is rebuildable, but this library's default is a complete source copy including it. There is no implicit cache exclusion. Missing or misdeclared databases fail closed.

For an Electron userData directory that mixes business data with Chromium runtime files, the host may set `sources[i].includePaths`, for example `['settings.json', 'bots', 'tasks', 'unified-workspace']`. It must be a nonempty list of unique top-level entry names; nested paths, traversal, missing selected entries and SQLite declarations outside the selection are refused. Selected ordinary root files and all descendants of selected directories are included. The manifest retains the exact selection. Omit `includePaths` for the complete-tree default.

The host owns this inclusion policy and must enumerate **every persistent business store**, including credentials/settings, original chats/tasks/BOT data, transcript/drafts, workspace metadata and persistent file identities. It must document any excluded Chromium caches, Singleton links/sockets and other transient runtime files; an unspecified path is not automatically safe to discard. Unselected entries are not opened or followed. Selected symlinks remain errors. A selected SQLite file automatically includes its nonempty WAL in the consistency proof and merges it into the private snapshot; callers must not select only the database while bypassing WAL checks. The host's revision attestation must cover all selected stores through the same startup/shutdown or live write fence.

Each source must be an owned canonical directory, with a unique label and no overlap with other roots or the destination. Symlinks, hardlinked files, devices, sockets and traversal are refused. A source tree containing supported symbolic links needs a separately reviewed policy; this implementation does not follow them. App bundles with symlinks belong to the existing application backup procedure and are not supported by this profile tool. External project files are included only through additional explicit source roots; a cwd or project relation does not select them implicitly.

The library takes file inventories and SHA256 digests under the fence. SQLite uses the actual runtime's `node:sqlite.backup`, merging committed WAL content into a consistent private copy. The copy is checked, checkpointed, and changed to DELETE journal mode before hashing. Nonempty source WAL files participate in before/after consistency checks. SHM and empty WAL files are transient SQLite bookkeeping and are not payload files; read-only SQLite access may materialize these transient files. No application rows or schema are changed in original databases. Plain files stream in 1 MiB buffers. Source inventories and the host state are checked again before atomic publication. Changes abort the operation.

New archives are assembled in a private sibling stage, with files 0600 and directories 0700, file fsync and directory fsync, a complete manifest and a full readback verification. Only a verified stage is renamed to the new destination. Failure preserves the incomplete private stage and attaches `error.stageDirectory`; it does not silently remove evidence or publish a partial archive. `failure.json` explicitly marks archive stages incomplete. The caller may present the stage location to the owner for diagnosis; no automated deletion of user-selected paths exists.

## Manifest and inspection

Schema is `openbot.workspace-archive/1`. `manifest.json` records archive ID/kind, optional migration ID, UTC creation time, source schema/revision/epoch, source roots, every directory and every file's size, SHA256, kind and SQLite user version. Source paths are private manifest metadata. The manifest provides integrity checking, not an authenticity signature against a malicious owner who can replace both manifest and content.

```js
await inspectArchive({ archiveDirectory }); // summary only; no original paths/body
await verifyArchive({ archiveDirectory });  // every listed file; reject extras
await restoreWorkspaceArchive({ archiveDirectory, destination });
```

Verification checks the manifest schema, safe paths, unique entries, privacy modes, absence of symlinks, content hashes, and unlisted files. Restore copies into a new private sibling stage, verifies the restored copy and original archive, then publishes a new directory. Existing destinations are refused. The result retains named roots at `destination/data/<sourceName>` plus the manifest; it never flattens unrelated profiles together.

Owner-authorized read-only inspection is available without modifying the archive:

```js
await readArchiveFile({ archiveDirectory, relativePath: 'data/profile/transcripts.json',
  authorize: request => ownerAuthorized(request) }); // Buffer, 16 MiB default cap
await readArchiveMetadata({ archiveDirectory, relativePath: 'data/profile/workspace.db',
  spaceId: 'personal', type: 'WorkTask', authorize: request => ownerAuthorized(request) });
```

`readArchiveFile` pins one O_NOFOLLOW file descriptor and verifies the exact returned buffer, identity and before/after stat; it does not reopen a pathname after hashing. Large-file views should use a private restore. Metadata inspection supports only schema 1 and fixed entity types, with parameterized queries and no caller SQL. It opens a temporary private verified copy and removes only that self-created temporary directory. Neither function is a BOT/model endpoint. A UI using these APIs must authorize the current owner and object scope; never expose raw backup bytes to a BOT or use archived content to bypass revocation. User-requested data erasure must include retained backup/archive policy; this module does not claim automatic purging.

## CLI

```sh
node scripts/unified-workspace-recovery.js inspect --archive /absolute/private/archive
node scripts/unified-workspace-recovery.js verify --archive /absolute/private/archive
node scripts/unified-workspace-recovery.js restore --archive /absolute/private/archive --destination /absolute/private/new-restored-copy
```

All paths must be explicit and absolute. CLI output contains summary metadata only. Standalone `backup` returns `HOST_WRITE_FENCE_REQUIRED`: no `--force`, stale PID file, or offline assertion flag can prove that the original application writers are fenced. Invoke `createWorkspaceArchive` from the host's actual lease instead. The CLI never displays source file content and has no delete command.

## Sidecar migration and restart

```js
await migrateWorkspaceSidecar({
  source: '/absolute/canonical/legacy-profile',
  sqlite: [{ relativePath: 'legacy.db', userVersions: [0] }],
  destination: '/absolute/private/new-sidecar',
  migrationId: 'stable-migration-id',
  sourceSchema: 'legacy/1', supportedSourceSchemas: ['legacy/1'],
  targetSchemaVersion: 1, withWriteFence,
  project: async ({ sourceDirectory, sidecarDirectory, migrationId,
                    sourceState, previousCheckpoint, checkpoint }) => {
    // HOST READS sourceDirectory; writes only new sidecarDirectory.
    // Use typed source refs, original native IDs, source revisions, and durable
    // stable operation IDs derived from migrationId. Never infer projects/cwd.
    await host.projectLegacySources({ sourceDirectory, sidecarDirectory,
      migrationId, sourceState, previousCheckpoint });
    await checkpoint({ step: 'projection-verified', objectCount: 123 });
    // Close every newly opened SQLite handle before returning.
  }
});
```

The source tree remains authoritative and is never copied over or modified by this module. The supplied projection callback is trusted host code, not arbitrary renderer or CLI code: it is responsible for not writing legacy sources and for using idempotent source mappings. This layer checks source bytes/state before and after, writes a durable migration journal and checkpoints, refuses future schemas, and publishes a separate sidecar directory. It creates no BOT, Project, Thread or business task identity of its own.

On failure, the deterministic private migration stage and checkpoint are retained. Repeating the same migration ID/request/source resumes that stage; the host receives `previousCheckpoint` and repeats only idempotent projection operations. A completed repeat returns `replayed:true` without calling the projector. Changed sources or a different request cannot silently reuse an interrupted stage. A stage is not a usable completed profile. The result's `metadata` directory contains the host projection, and `migration.json` records the completed state.

## Rollback with post-upgrade data

1. Before upgrading, hold the full write fence and create/verify a legacy profile archive; retain the corresponding known application backup separately.
2. Migrate and verify only an isolated sidecar/profile candidate. Keep the original legacy source and backup available.
3. If new tasks, messages, relations, revisions or files have been created after upgrade, take a **post-upgrade** archive first. Reopen it through the owner viewer, verify IDs/body/relations/file hashes, then restore it into a separate new directory and verify again.
4. Restore the pre-upgrade archive into another **new legacy profile directory**. Pair the old binary with that legacy directory only. **Old binaries that do not know the new marker/schema are not prevented from opening upgraded data by a marker file.** Never point them at an upgraded profile or sidecar. The host's profile selection and installation rollback procedure must enforce this separation.
5. Keep the post-upgrade archive accessible for read-only owner inspection while using the old profile. Do not overwrite it with a stale backup.
6. Re-upgrade by restoring the verified post-upgrade archive to another new directory, then open it only with the compatible workspace schema runtime (schema 2 for 1.0.13+ post-upgrade archives; the owner metadata viewer accepts workspace schemas 1 through the current version, and schema-1 pre-upgrade archives pair with the pre-upgrade binary). Compare original object/message IDs, revisions, typed relations and file digests before making it active.

The tool does not automatically install an application or change its active profile. Do those final actions under the actual installation authorization and exclusive coordination window.

## Evidence and limits

Isolated tests cover live uncheckpointed WAL, revision/epoch/fence loss, noncooperating JSON/WAL writes, unsupported schemas, traversal/symlinks, corruption and privacy modes, interrupted stages, sidecar resume/idempotence, archive reads, explicit root-file/directory selection with unselected runtime links, and a new-data archive → old-profile restore → new-data reupgrade restore loop. A SQLite WAL fixture is real SQLite; ENOSPC and interruption cases are explicitly injected errors, not actual disk exhaustion. These deterministic tests alone do not establish full real-user migration, every existing configuration semantic, packaged runtime compatibility, or installation rollback acceptance. The separate historical final10 packaged rehearsal described above covers its specific historical backup and four actual launches; no canonical installation or old-binary rollback was performed.
