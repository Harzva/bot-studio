'use strict';

// Reset runs ONLY before business stores open, under the desktop startup
// lease. Intent/journal live outside the archived profile so restoring an
// archive cannot silently replay the destructive action.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { normalizeSnapshot } = require('./org-memory-store');
const { loadLedger, FILE } = require('./workspace-plan-import');
const { clone, hash, fail, safe, sync, read, write, lifecycleRoot } = require('./workspace-plan-files');
const { archiveAtBoundary } = require('./unified-workspace-profile');
const { verifyArchive } = require('./unified-workspace-recovery');
const { openSqliteReader } = require('./unified-sqlite-reader');
const { acquireNodeInstanceLock } = require('./node-instance-lock');
const backupLocation = require('./unified-backup-location');
function resetStorage(home, requireExternalBackup) {
  const location = backupLocation.resolveBackupLocation(home);
  location.assertCurrent();
  if (requireExternalBackup && !location.configured) fail('UW_BACKUP_STORAGE_UNAVAILABLE', '请先完成 T7 备份位置配置与迁移，再重置空间；尚未安排重启或删除资料。');
  return { ...location, root: location.configured ? location.root : path.join(location.root, 'workspace-resets') };
}
const ORG = 'org-workspaces/organization-memory.json';
const TARGETS = ['bots.json', 'bots.json.bak', ORG, FILE];
const MAX_JOURNAL_BYTES = 128 * 1024 * 1024;
function assertCapacity(snapshot) {
  const documents = [snapshot.state, snapshot.state, snapshot.memory, snapshot.ledger];
  // Conservative preflight before queueing a restart: deletion shrinks the
  // documents; reserve 16 KiB for timestamps, receipt paths and JSON framing.
  const reserve = 16384;
  if (documents.some(value => Buffer.byteLength(JSON.stringify(value, null, 2)) + reserve > 32 * 1024 * 1024) ||
      Buffer.byteLength(JSON.stringify({ files: documents.map(after => ({ after })) }, null, 2)) + reserve > MAX_JOURNAL_BYTES) {
    fail('WORKSPACE_PLAN_LIMIT', '重置记录超过容量限制，请先归档资料；尚未安排重启。');
  }
}
function assertHome(home) {
  if (!path.isAbsolute(home)) fail('WORKSPACE_PLAN_UNSAFE', '资料目录无效。');
  safe(home, true); safe(path.join(home, 'org-workspaces'), true);
}
function loadResetSnapshot(home, batchId, { requireExternalBackup = false } = {}) {
  assertHome(home);
  const storage = resetStorage(home, requireExternalBackup);
  const ledger = loadLedger(home), batch = ledger.batches.find(b => b.batchId === batchId && b.status === 'applied');
  if (!batch) fail('WORKSPACE_PLAN_NOT_FOUND', '这个导入空间不存在或已重置。');
  const state = read(path.join(home, 'bots.json'), null), memory = normalizeSnapshot(read(path.join(home, ORG), null));
  const organization = memory.organization, ids = new Set(batch.botIds);
  const space = organization.spaces.find(s => s.id === batch.spaceId), conflicts = [];
  const legacyMemory = read(path.join(home, 'organization-memory.json'), null);
  if (legacyMemory) {
    const legacy = normalizeSnapshot(legacyMemory);
    if (legacy.organization.primaryBotId && ids.has(legacy.organization.primaryBotId) ||
        legacy.organization.spaces.some(s => s.memberBotIds.some(id => ids.has(id))) ||
        legacy.retiredMemberships.some(r => ids.has(r.botId)) ||
        legacy.memory.records.some(r => ids.has(r.ownerBotId) || r.readerBotIds.some(id => ids.has(id)) || r.writerBotIds.some(id => ids.has(id)))) {
      conflicts.push('兼容组织资料仍引用这些 BOT，请先处理原有组织关系。');
    }
  }
  if (!state || !Array.isArray(state.bots) || !space) fail('WORKSPACE_PLAN_RECOVERY_REQUIRED', '导入空间记录不完整，未重置。');
  if (ids.has(state.primaryBotId) || ids.has(organization.primaryBotId)) conflicts.push('本次导入的 BOT 已成为主 BOT，请先调整主 BOT。');
  if (space.memberBotIds.some(id => !ids.has(id)) || batch.botIds.some(id => !space.memberBotIds.includes(id))) conflicts.push('空间成员已经变化，请先核对成员，不能重置原始批次。');
  if (batch.botIds.some(id => !state.bots.some(b => b.id === id))) conflicts.push('部分导入 BOT 已移除，请核查资料。');
  for (const other of organization.spaces.filter(s => s.id !== space.id && s.memberBotIds.some(id => ids.has(id)))) conflicts.push('BOT 已加入其他空间：' + other.name);
  if (memory.retiredMemberships.some(r => r.orgSpaceId !== space.id && ids.has(r.botId))) conflicts.push('其他空间仍持有这些 BOT 的历史授权记录。');
  const removed = new Set(memory.memory.records.filter(r => r.orgSpaceId === space.id || ids.has(r.ownerBotId)).map(r => r.id));
  for (const r of memory.memory.records) {
    if (removed.has(r.id)) {
      if (r.readerBotIds.some(id => !ids.has(id)) || r.writerBotIds.some(id => !ids.has(id)) ||
          r.kind === 'shared' && (r.allowedOrgSpaceIds === null || r.allowedOrgSpaceIds.some(id => id !== space.id))) conflicts.push('存在共享给外部 BOT 或空间的记忆，请先取消共享。');
    } else if (r.readerBotIds.some(id => ids.has(id)) || r.writerBotIds.some(id => ids.has(id)) ||
        r.allowedOrgSpaceIds?.includes(space.id) || r.sourceRefs.some(ref => removed.has(ref.id))) conflicts.push('其他记忆仍引用这个空间或它的 BOT，请先处理引用。');
  }
  const conversations = read(path.join(home, 'org-workspaces/conversations.json'), { conversations: [], runs: [] });
  const rooms = conversations.conversations.filter(c => c.spaceId === space.id);
  const runs = conversations.runs.filter(r => r.spaceId === space.id);
  if (runs.some(r => r.status === 'running')) conflicts.push('空间还有未结束的交办，请先停止并等待结束。');
  const savedTasks = read(path.join(home, 'tasks.json'), []);
  const tasks = (Array.isArray(savedTasks) ? savedTasks : savedTasks.tasks || []).filter(t => ids.has(t.botId) || t.spaceId === space.id || t.orgSpaceId === space.id);
  if (tasks.some(t => ['queued', 'running'].includes(t.status) || t.remoteCancelPending || ['sending', 'unknown'].includes(t.remoteSubmission))) conflicts.push('这些 BOT 还有待执行或未确认停止的任务。');
  let unifiedTaskCount = 0, externalReferences = [];
  const db = path.join(home, 'unified-workspace/workspace.db');
  if (fs.existsSync(db)) {
    safe(path.dirname(db), true); safe(db);
    const reader = openSqliteReader(db);
    try {
      const entries = reader.database.prepare("SELECT body FROM entities WHERE space_id = ? AND type = 'WorkTask'").all(space.id).map(row => JSON.parse(row.body));
      unifiedTaskCount = entries.length;
      if (entries.some(t => t.status === 'running' && !t.archivedAt && !t.deletedAt)) conflicts.push('空间还有运行中的任务，请先停止。');
      const outside = reader.database.prepare("SELECT space_id, type, id, body FROM entities WHERE space_id != ? AND type IN ('BotInstanceRef','Relation','Project','WorkTask','Thread','Run','ProjectWatch') LIMIT 50001").all(space.id);
      if (outside.length > 50000) fail('WORKSPACE_PLAN_LIMIT', '外部项目引用过多，请先整理后再重置。');
      const records = outside.map(row => ({ ...row, entity: JSON.parse(row.body) }));
      const references = new Set(records.filter(r => r.type === 'BotInstanceRef' && ids.has(r.entity.botId)).map(r => r.space_id + ':' + r.id));
      const matches = (row, ref) => ref?.type === 'BotInstanceRef' && references.has(row.space_id + ':' + ref.id);
      externalReferences = records.filter(row => {
        const e = row.entity;
        if (e.archivedAt || e.deletedAt || e.endedAt) return false;
        if (row.type === 'Relation') return ['bot_owns_project', 'bot_participates_project', 'bot_owns_root'].includes(e.predicate) && matches(row, e.subjectRef);
        if (row.type === 'Project') return matches(row, e.defaultBotRef);
        if (row.type === 'WorkTask') return matches(row, e.ownerBotRef);
        if (row.type === 'Thread') return e.kind !== 'daily' && matches(row, e.botRef);
        if (row.type === 'Run') return ['running', 'queued', 'pending', 'unknown'].includes(e.status) && matches(row, e.executorBotRef);
        if (row.type === 'ProjectWatch') return ids.has(e.supervisorBotId) || e.allowedBotIds?.some(id => ids.has(id));
        return false;
      }).map(row => ({ spaceId: row.space_id, type: row.type, id: row.id, entity: row.entity }));
      if (externalReferences.length) conflicts.push('个人空间或其他空间的项目、任务仍使用这些 BOT，请先调整负责人或归档相关项目。');
    } finally { reader.close(); }
  }
  // Compare the exact affected records and all organization references again
  // after native confirmation and at startup. Unrelated chat UI may change.
  const fingerprint = hash({ batch, bots: state.bots.filter(b => ids.has(b.id)), primaryBotId: state.primaryBotId,
    memory, legacyMemory, rooms, runs, tasks, unifiedTaskCount, externalReferences, backupRoot: storage.root });
  return { ledger, batch, state, memory, removed, conflicts: [...new Set(conflicts)], fingerprint,
    summary: { name: space.name, botCount: ids.size,
      messageCount: rooms.reduce((n, c) => n + c.messages.length, 0) + state.bots.filter(b => ids.has(b.id)).reduce((n, b) => n + (b.messages?.length || 0), 0),
      taskCount: tasks.length + runs.filter(r => r.kind !== 'human-message').length, unifiedTaskCount,
      memoryCount: removed.size, backupRoot: storage.root } };
}
function pendingReset(home) { return read(path.join(lifecycleRoot(home), 'request.json'), null); }
function createWorkspacePlanReset({ home, isIdle, requireExternalBackup = false }) {
  const previews = new Map();
  return {
    pending: () => pendingReset(home),
    lastResult: () => read(path.join(lifecycleRoot(home), 'last-result.json'), null),
    confirmationDetails(resetToken) {
      const preview = previews.get(resetToken);
      if (!preview) fail('WORKSPACE_PLAN_STALE', '重置预览已过期。');
      const snapshot = loadResetSnapshot(home, preview.batchId, { requireExternalBackup });
      if (snapshot.fingerprint !== preview.fingerprint) fail('WORKSPACE_PLAN_STALE', '空间已变化，请重新预览。');
      return snapshot.summary;
    },
    preview({ batchId } = {}) {
      const snapshot = loadResetSnapshot(home, batchId, { requireExternalBackup }), resetToken = crypto.randomUUID();
      assertCapacity(snapshot);
      if (!isIdle()) snapshot.conflicts.push('请先停止任务、对话和检测，再重置空间。');
      previews.clear(); previews.set(resetToken, { batchId, fingerprint: snapshot.fingerprint });
      return { ok: true, resetToken, summary: snapshot.summary, conflicts: snapshot.conflicts };
    },
    schedule({ resetToken, confirmation } = {}) {
      const preview = previews.get(resetToken);
      if (!preview || confirmation !== '确认重置这个空间') fail('WORKSPACE_PLAN_CONFIRMATION', '请重新预览并明确确认重置这个空间。');
      if (!isIdle()) fail('WORKSPACE_PLAN_BUSY', '请先停止任务、对话和检测。');
      const snapshot = loadResetSnapshot(home, preview.batchId, { requireExternalBackup });
      assertCapacity(snapshot);
      if (snapshot.fingerprint !== preview.fingerprint) fail('WORKSPACE_PLAN_STALE', '确认期间空间已变化，请重新预览重置范围。');
      if (snapshot.conflicts.length) fail('WORKSPACE_PLAN_CONFLICT', snapshot.conflicts.join('\n'));
      if (pendingReset(home)) fail('WORKSPACE_PLAN_PENDING', '已有重置等待重启完成。');
      write(path.join(lifecycleRoot(home), 'request.json'), { schema: 'openbot.workspace-plan-reset-request/1',
        operationId: crypto.randomUUID(), batchId: preview.batchId, fingerprint: preview.fingerprint, requestedAt: Date.now() });
      previews.delete(resetToken);
      return { ok: true, restartRequired: true, summary: snapshot.summary };
    }
  };
}
async function recoverReset(home, isBoundaryHeld, fault) {
  const root = lifecycleRoot(home), file = path.join(root, 'journal.json'), journal = read(file, null, MAX_JOURNAL_BYTES);
  if (!journal) return false;
  if (!isBoundaryHeld() || journal.schema !== 'openbot.workspace-plan-reset-transaction/1' ||
      !Array.isArray(journal.files) || journal.files.map(f => f.name).join('|') !== TARGETS.join('|') ||
      journal.checksum !== hash({ ...journal, checksum: undefined })) fail('WORKSPACE_PLAN_RECOVERY_REQUIRED', '空间重置事务无效，尚未启动业务写入。');
  await verifyArchive({ archiveDirectory: journal.backupPath });
  for (const entry of journal.files) {
    if (!isBoundaryHeld()) fail('HOST_WRITE_FENCE_REQUIRED', '空间重置栅栏已失效。');
    if (hash(entry.after) !== entry.afterHash) fail('WORKSPACE_PLAN_RECOVERY_REQUIRED', '空间重置校验失败。');
    const target = path.join(home, entry.name), current = read(target, null), digest = hash(current);
    if (![entry.beforeHash, entry.afterHash].includes(digest)) fail('WORKSPACE_PLAN_RECOVERY_REQUIRED', '空间重置文件已被其他写入改变，请保留资料核查。');
    if (digest !== entry.afterHash) write(target, entry.after);
    if (fault) fault(entry.name);
  }
  // Remove intent first: a crash after this line still finishes journal replay.
  const requestFile = path.join(root, 'request.json');
  if (safe(requestFile)) fs.unlinkSync(requestFile);
  sync(root); fs.unlinkSync(file); sync(root);
  return true;
}
async function prepareWorkspacePlanReset({ home, isBoundaryHeld, fault, requireExternalBackup = false } = {}) {
  if (typeof isBoundaryHeld !== 'function' || !isBoundaryHeld()) fail('HOST_WRITE_FENCE_REQUIRED', '空间重置只能在启动写入之前执行。');
  assertHome(home);
  const root = lifecycleRoot(home);
  if (!safe(path.join(root, 'request.json')) && !safe(path.join(root, 'journal.json'))) return { status: 'none' };
  const storage = resetStorage(home, requireExternalBackup), hostBoundary = isBoundaryHeld;
  isBoundaryHeld = () => { storage.assertCurrent(); return hostBoundary(); };
  // Electron's singleton does not exclude the organization-memory CLI. Hold
  // its actual store locks until backup and every recovery write are complete.
  const locks = [];
  try {
    locks.push(await acquireNodeInstanceLock(home));
    locks.push(await acquireNodeInstanceLock(path.join(home, 'org-workspaces')));
    return await prepareLockedReset({ home, isBoundaryHeld, fault, requireExternalBackup });
  } finally { for (const lock of locks.reverse()) await lock.release(); }
}
async function prepareLockedReset({ home, isBoundaryHeld, fault, requireExternalBackup }) {
  if (await recoverReset(home, isBoundaryHeld, fault)) return { status: 'recovered' };
  const request = pendingReset(home);
  if (!request) return { status: 'none' };
  if (request.schema !== 'openbot.workspace-plan-reset-request/1' || !/^[a-f0-9]{64}$/.test(request.fingerprint || '')) fail('WORKSPACE_PLAN_RECOVERY_REQUIRED', '重置请求格式无效。');
  const snapshot = loadResetSnapshot(home, request.batchId, { requireExternalBackup });
  if (snapshot.fingerprint !== request.fingerprint || snapshot.conflicts.length) {
    // Do not brick an otherwise healthy profile after a changed preview.
    const root = lifecycleRoot(home);
    write(path.join(root, 'last-result.json'), { status: 'cancelled', batchId: request.batchId, message: snapshot.conflicts.join('\n') || '空间已变化，重置已取消，请重新预览。' });
    fs.unlinkSync(path.join(root, 'request.json')); sync(root);
    return { status: 'cancelled' };
  }
  const archive = await archiveAtBoundary({ home, phase: 'startup', kind: 'backup', archiveRoot: snapshot.summary.backupRoot, isBoundaryHeld, excludeOrganizationLock: true });
  await verifyArchive({ archiveDirectory: archive.archiveDirectory });
  if (!isBoundaryHeld() || loadResetSnapshot(home, request.batchId, { requireExternalBackup }).fingerprint !== snapshot.fingerprint) fail('WORKSPACE_PLAN_STALE', '备份期间空间发生变化，未重置。');
  const ids = new Set(snapshot.batch.botIds), state = clone(snapshot.state), memory = clone(snapshot.memory), ledger = clone(snapshot.ledger);
  state.bots = state.bots.filter(b => !ids.has(b.id));
  if (ids.has(state.activeId)) state.activeId = state.primaryBotId;
  if (state.activeSpaceId === snapshot.batch.spaceId) state.activeSpaceId = '';
  if (ids.has(state.orgPreviousActiveId)) state.orgPreviousActiveId = null;
  state.hiddenBotIds = (state.hiddenBotIds || []).filter(id => !ids.has(id));
  state.boardDrafts = Object.fromEntries(Object.entries(state.boardDrafts || {}).filter(([id]) => !ids.has(id)));
  state.ownerSettingsRevision = (state.ownerSettingsRevision || 0) + 1;
  memory.organization.spaces = memory.organization.spaces.filter(s => s.id !== snapshot.batch.spaceId);
  memory.organization.botIds = memory.organization.botIds.filter(id => !ids.has(id));
  memory.retiredMemberships = memory.retiredMemberships.filter(r => r.orgSpaceId !== snapshot.batch.spaceId);
  memory.memory.records = memory.memory.records.filter(r => !snapshot.removed.has(r.id));
  memory.revision += 1; normalizeSnapshot(memory);
  Object.assign(ledger.batches.find(b => b.batchId === request.batchId), { status: 'reset', resetAt: Date.now(), backupPath: archive.archiveDirectory });
  // Store.load can fall back to bots.json.bak. Sanitize that fallback in the
  // same recoverable transaction so corruption cannot resurrect retired BOTs.
  const values = [state, state, memory, ledger], before = [snapshot.state, read(path.join(home, 'bots.json.bak'), null), snapshot.memory, snapshot.ledger];
  const journal = { schema: 'openbot.workspace-plan-reset-transaction/1', backupPath: archive.archiveDirectory,
    files: TARGETS.map((name, i) => ({ name, beforeHash: hash(before[i]), afterHash: hash(values[i]), after: values[i] })) };
  journal.checksum = hash(journal);
  write(path.join(lifecycleRoot(home), 'journal.json'), journal, MAX_JOURNAL_BYTES);
  await recoverReset(home, isBoundaryHeld, fault);
  write(path.join(lifecycleRoot(home), 'last-result.json'), { status: 'reset', batchId: request.batchId, backupPath: archive.archiveDirectory });
  return { status: 'reset', backupPath: archive.archiveDirectory };
}
module.exports = { createWorkspacePlanReset, prepareWorkspacePlanReset, loadResetSnapshot, pendingReset };
