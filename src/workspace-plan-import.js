'use strict';

// Local desktop-owner flow only. Recommendations are data, never executable
// grants. Reuse the portable profile validator and its collision handling.
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const meta = require('./meta-profile');
const { validBotId } = require('./persistence');
const { clone, hash, fail, read, write, lifecycleRoot } = require('./workspace-plan-files');
const { normalizeBrief, briefFromWorkflow, legacyIdentity } = require('./workspace-plan-brief');
const { inspectResources } = require('./workspace-plan-resources');
const { normalizeBenchmark, benchmarkFromWorkflow } = require('./workspace-plan-benchmark');
const FILE = 'workspace-plan-imports.json';
const SCHEMA = 'openbot.workspace-plan-imports/1';
const EXECUTORS = ['dsh', 'pi', 'agent:codex'];
function text(value, max, label, empty = false) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0') || (!empty && !value.trim())) fail('WORKSPACE_PLAN_INVALID', label + '为空或超过长度限制。');
  return value.trim();
}
function array(value, max, label) {
  if (!Array.isArray(value) || value.length > max) fail('WORKSPACE_PLAN_INVALID', label + '格式或数量无效。');
  return value;
}
function normalizeDraft(input, original) {
  if (!input || typeof input !== 'object') fail('WORKSPACE_PLAN_INVALID', '空间方案无效。');
  const bots = array(input.bots, 32, 'BOT').map((bot, index) => {
    if (!bot || !validBotId(bot.roleId) || original && bot.roleId !== original.bots[index]?.roleId) fail('WORKSPACE_PLAN_INVALID', 'BOT 角色标识已变化，请重新导入。');
    if (!EXECUTORS.includes(bot.executorId) || typeof bot.selected !== 'boolean') fail('WORKSPACE_PLAN_INVALID', '请选择 Codex、DSH 或 Pi。');
    const avatar = text(bot.avatar || 'orbit', 32, '头像');
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(avatar) || !/^#[a-fA-F0-9]{6}$/.test(bot.color || '')) fail('WORKSPACE_PLAN_INVALID', '头像或颜色无效。');
    const source = original ? original.bots[index] : bot;
    return { roleId: bot.roleId, name: text(bot.name, 40, 'BOT 名称'), persona: text(bot.persona, 8000, '人设', true),
      avatar, color: bot.color, executorId: bot.executorId, model: text(bot.model || '', 120, '模型', true), selected: bot.selected,
      reason: text(source.reason || '', 3000, '推荐原因', true),
      requirements: array(source.requirements || [], 20, '待配置项').map(item => text(item, 1000, '待配置项')),
      brief: normalizeBrief(source.brief || {}) };
  });
  if (!bots.length || new Set(bots.map(b => b.roleId)).size !== bots.length || original && bots.length !== original.bots.length) fail('WORKSPACE_PLAN_INVALID', 'BOT 列表无效。');
  if (!bots.some(b => b.selected && b.roleId === input.leaderRoleId)) fail('WORKSPACE_PLAN_INVALID', '请选择一个已选 BOT 作为空间负责人。');
  return { name: text(input.name, 120, '空间名称'), leaderRoleId: input.leaderRoleId, bots,
    benchmarkPlan: normalizeBenchmark((original || input).benchmarkPlan, bots.map(b => b.roleId)) };
}
function adaptWorkflow(bundle) {
  if (bundle?.schemaVersion !== 'mate.workflow-plan/0.4') fail('WORKSPACE_PLAN_SCHEMA', '请选择 mate.workflow-plan/0.4 空间方案。');
  const roles = array(bundle.roles, 32, '角色');
  const bots = roles.map((role, index) => {
    if (!role || !validBotId(role.id)) fail('WORKSPACE_PLAN_INVALID', '角色标识无效。');
    const recommendation = role.executorRecommendation;
    if (!recommendation || !EXECUTORS.includes(recommendation.primaryBinding)) fail('WORKSPACE_PLAN_INVALID', '方案含暂不支持的执行器，请先调整推荐。');
    return { roleId: role.id, name: role.name, persona: text(role.purpose, 4000, '职责'),
      avatar: ['orbit', 'pebble', 'luma', 'nook', 'sprout', 'peek', 'wink'][index % 7], color: '#5b8cff',
      executorId: recommendation.primaryBinding, model: '', selected: true,
      reason: recommendation.why || role.reason || '', requirements: recommendation.requirements || [], brief: briefFromWorkflow(bundle, role) };
  });
  return normalizeDraft({ name: text(String(bundle.subject || '我的'), 80, '方案名称') + ' 的 BOT 空间', leaderRoleId: bots[0]?.roleId, bots,
    benchmarkPlan: benchmarkFromWorkflow(bundle) });
}
function loadLedger(home) {
  const ledger = read(path.join(home, FILE), { schema: SCHEMA, batches: [] });
  if (ledger.schema !== SCHEMA || !Array.isArray(ledger.batches) || ledger.batches.length > 100) fail('WORKSPACE_PLAN_RECOVERY_REQUIRED', '空间导入记录格式无效。');
  const ids = new Set();
  for (const b of ledger.batches) {
    if (!b || !validBotId(b.batchId) || ids.has(b.batchId) || !/^[a-f0-9]{64}$/.test(b.sourceDigest || '') ||
        !['initializing', 'applied', 'reset'].includes(b.status) || !Array.isArray(b.botIds) || !b.botIds.length ||
        !b.botIds.every(validBotId) || new Set(b.botIds).size !== b.botIds.length || !Array.isArray(b.createdBots) ||
        b.createdBots.map(bot => bot.id).join('|') !== b.botIds.join('|') || !Array.isArray(b.createdProfiles) ||
        !b.createdProfiles.every(p => p.apiKey === '') || !b.draft || !b.sourceDraft) fail('WORKSPACE_PLAN_RECOVERY_REQUIRED', '空间导入所有权记录无效。');
    normalizeDraft(b.draft, b.sourceDraft);
    if (b.benchmarkHistory != null && (!Array.isArray(b.benchmarkHistory) || b.benchmarkHistory.length > 20)) fail('WORKSPACE_PLAN_RECOVERY_REQUIRED', '验收方案修订记录无效。');
    ids.add(b.batchId);
  }
  return ledger;
}
function publicBatch(b) {
  return { batchId: b.batchId, sourceDigest: b.sourceDigest, status: b.status, name: b.draft.name,
    spaceId: b.spaceId || null, botIds: b.botIds, backupPath: b.backupPath || null, draft: clone(b.draft),
    benchmarkRevision: b.benchmarkRevision || (b.draft.benchmarkPlan ? 1 : 0) };
}
function createWorkspacePlanImport({ home, getState, getConfig, commit, getOrganization, isIdle, reservedBotIds = () => [], getOpenedWorkspace = async () => null }) {
  const previews = new Map();
  const revision = () => hash([getState(), getConfig()]);
  function existing(ledger, digest) { return ledger.batches.findLast(b => b.sourceDigest === digest && b.status !== 'reset'); }
  function preview(bundle) {
    const draft = adaptWorkflow(bundle), sourceDigest = hash(legacyIdentity(draft)), prior = existing(loadLedger(home), sourceDigest);
    const names = new Set(getState().bots.map(b => b.name)), nameWarnings = [];
    if (!prior) for (const bot of draft.bots) {
      const base = bot.name; let suffix = 2;
      while (names.has(bot.name)) { const tail = ' ' + suffix++; bot.name = base.slice(0, 40 - tail.length) + tail; }
      if (bot.name !== base) nameWarnings.push(base + ' 已存在；预览中的新 BOT 名称为“' + bot.name + '”。');
      names.add(bot.name);
    }
    const previewToken = crypto.randomUUID();
    // Resume the original durable proposal exactly, even when a re-export adds
    // planning metadata. Applied batches opt in to that metadata separately.
    previews.clear(); previews.set(previewToken, { draft: clone(prior?.status === 'initializing' ? prior.sourceDraft : draft),
      sourceDigest, revision: revision(), priorBatchHash: prior ? hash(prior) : null });
    return { ok: true, previewToken, sourceDigest, draft: prior ? clone(prior.draft) : draft, existing: prior ? publicBatch(prior) : null,
      benchmarkUpdate: prior?.status === 'applied' && draft.benchmarkPlan && hash(draft.benchmarkPlan) !== hash(prior.draft.benchmarkPlan || null)
        ? { benchmarkPlan: clone(draft.benchmarkPlan) } : null,
      conflicts: [],
      warnings: [...nameWarnings, '初始化只创建所选角色，不会自动安装市场候选模板。', '导入后工具权限关闭，模型账户与本机 Codex 需在设置中显式连接。', '当前空间会话只支持 API BOT；Codex 配置会保留，可在独立 BOT 对话中连接使用。'] };
  }
  async function apply(input) {
    const p = previews.get(input?.previewToken);
    if (!p) fail('WORKSPACE_PLAN_STALE', '预览已过期，请重新导入。');
    let ledger = loadLedger(home), batch = existing(ledger, p.sourceDigest);
    if (batch?.status === 'applied') return { ok: true, batch: publicBatch(batch), state: clone(getState()), duplicate: true };
    const draft = normalizeDraft(input.draft, p.draft);
    if (batch && hash(draft) !== hash(normalizeDraft(batch.draft, batch.sourceDraft))) fail('WORKSPACE_PLAN_PENDING', '初始化尚未完成，请保留原设置重试。');
    if (!isIdle()) fail('WORKSPACE_PLAN_BUSY', '请先停止任务、对话和检测，再初始化空间。');
    const organization = await getOrganization();
    // No await between the final revision check and the synchronous durable
    // bot/config commit, organization creation and ledger receipt.
    if (!isIdle() || !batch && revision() !== p.revision) fail('WORKSPACE_PLAN_STALE', '预览期间配置或任务已变化，请重新导入。');
    ledger = loadLedger(home); batch = existing(ledger, p.sourceDigest);
    if (!batch) {
      if (ledger.batches.length >= 100) fail('WORKSPACE_PLAN_LIMIT', '导入批次已达上限。');
      const batchId = 'import_' + crypto.randomUUID().replaceAll('-', '');
      const selected = draft.bots.filter(b => b.selected);
      const takenNames = new Set(getState().bots.map(b => b.name));
      for (const b of selected) {
        if (takenNames.has(b.name)) fail('WORKSPACE_PLAN_INVALID', 'BOT 名称重复，请调整名称：' + b.name);
        takenNames.add(b.name);
      }
      const profileId = 'pending_' + batchId.slice(7, 27);
      const bots = selected.map(b => ({ id: b.roleId, name: b.name, persona: b.persona, avatar: b.avatar, color: b.color,
        harness: b.executorId === 'pi' ? 'pi' : 'dsh', model: b.executorId === 'agent:codex' ? 'codex' : b.model,
        providerId: profileId, toolsEnabled: false, containerEnabled: false, skills: [], channels: {},
        agent: b.executorId === 'agent:codex' ? { id: 'codex', name: 'Codex', transport: 'cli', ...(b.model ? { model: b.model } : {}) } : null,
        ...(b.executorId === 'agent:codex' ? { agentWorkspaceProfile: { schema: 1, agentId: 'codex', model: b.model || null, reasoningEffort: null, specialties: [] } } : {}) }));
      const bundle = meta.exportProfile({ bots, primaryBotId: null, shared: { skills: [] } },
        { profiles: [{ id: profileId, name: draft.name.slice(0, 60) + ' · 待连接', baseUrl: '', model: '' }], activeProfileId: null });
      const plan = meta.planImport(bundle, getState(), getConfig(), { useImportedPrimary: false, applyPreferences: false,
        reservedBotIds: [...reservedBotIds(), ...ledger.batches.flatMap(b => b.botIds)] });
      if (!plan.ok) fail(plan.code || 'WORKSPACE_PLAN_INVALID', plan.message);
      const botIds = plan.report.added.map(b => b.id);
      batch = { batchId, sourceDigest: p.sourceDigest, status: 'initializing', sourceDraft: p.draft, draft,
        botIds, leaderBotId: plan.report.botIdMap[draft.leaderRoleId], spaceId: null,
        createdBots: plan.state.bots.filter(b => botIds.includes(b.id)),
        createdProfiles: plan.configData.profiles.filter(b => Object.values(plan.report.providerIdMap).includes(b.id)), createdAt: Date.now() };
      ledger.batches.push(batch); write(path.join(home, FILE), ledger);
    }
    const state = clone(getState()), config = clone(getConfig());
    const present = batch.botIds.filter(id => state.bots.some(b => b.id === id));
    const profiles = config.profiles || [];
    if (present.length && present.length !== batch.botIds.length) fail('WORKSPACE_PLAN_RECOVERY_REQUIRED', '初始化记录不完整，请保留资料并核查。');
    if (!present.length) {
      if (batch.createdProfiles.some(p => profiles.some(x => x.id === p.id))) fail('WORKSPACE_PLAN_RECOVERY_REQUIRED', '模型连接标识冲突，请核查初始化记录。');
      state.bots.push(...clone(batch.createdBots)); config.profiles = profiles.concat(clone(batch.createdProfiles));
      state.agentWorkspaceRevision = (state.agentWorkspaceRevision || 0) + 1;
      state.ownerSettingsRevision = (state.ownerSettingsRevision || 0) + 1;
      commit(state, config);
    } else if (batch.createdBots.some(b => hash(state.bots.find(x => x.id === b.id)) !== hash(b)) ||
        batch.createdProfiles.some(b => hash(profiles.find(x => x.id === b.id)) !== hash(b))) {
      fail('WORKSPACE_PLAN_RECOVERY_REQUIRED', '未完成初始化的 BOT 配置已变化，请先核查资料。');
    }
    const result = organization.createSpace({ name: batch.draft.name, leaderBotId: batch.leaderBotId,
      memberBotIds: batch.botIds, requestId: batch.batchId });
    const space = result.spaces.find(s => s.id.startsWith('space_req_' + crypto.createHash('sha256').update(JSON.stringify(batch.batchId)).digest('hex').slice(0, 32) + '_'));
    if (!space) fail('WORKSPACE_PLAN_RECOVERY_REQUIRED', '空间创建回执不完整。');
    batch.spaceId = space.id; batch.status = 'applied'; batch.appliedAt = Date.now();
    write(path.join(home, FILE), ledger);
    return { ok: true, batch: publicBatch(batch), state: clone(getState()) };
  }
  async function inspect(input) {
    const batch = loadLedger(home).batches.find(b => b.batchId === input?.batchId);
    if (!batch || batch.status !== 'applied') fail('WORKSPACE_PLAN_INVALID', '只能查看已初始化空间的当前实例配置。');
    const organization = await getOrganization(), workspace = await getOpenedWorkspace();
    return inspectResources({ batch, organization, state: getState(), config: getConfig(), workspace });
  }
  function updateBenchmark(input) {
    const p = previews.get(input?.previewToken);
    if (!p || !p.draft.benchmarkPlan) fail('WORKSPACE_PLAN_STALE', '请重新导入并预览个人 Benchmark。');
    if (!isIdle() || ['request.json', 'journal.json'].some(name => fs.existsSync(path.join(lifecycleRoot(home), name)))) {
      fail('WORKSPACE_PLAN_BUSY', '请等待当前任务或空间重置完成，再补充验收方案。');
    }
    const ledger = loadLedger(home), batch = existing(ledger, p.sourceDigest);
    if (!batch || batch.status !== 'applied') fail('WORKSPACE_PLAN_STALE', '空间状态已变化，请重新预览。');
    const next = normalizeBenchmark(p.draft.benchmarkPlan, batch.draft.bots.map(b => b.roleId));
    if (hash(next) === hash(batch.draft.benchmarkPlan || null)) return { ok: true, batch: publicBatch(batch), benchmarkUpdated: false, duplicate: true };
    if (hash(batch) !== p.priorBatchHash || revision() !== p.revision) fail('WORKSPACE_PLAN_STALE', '预览后空间或验收方案已变化，请重新导入。');
    const history = batch.benchmarkHistory || [];
    if (history.length >= 20) fail('WORKSPACE_PLAN_LIMIT', '验收方案修订已达上限，请先保留并整理历史版本。');
    history.push({ revision: batch.benchmarkRevision || (batch.draft.benchmarkPlan ? 1 : 0),
      replacedAt: Date.now(), plan: clone(batch.draft.benchmarkPlan || null) });
    batch.benchmarkHistory = history;
    batch.benchmarkRevision = (batch.benchmarkRevision || (batch.draft.benchmarkPlan ? 1 : 0)) + 1;
    batch.draft.benchmarkPlan = clone(next); batch.sourceDraft.benchmarkPlan = clone(next);
    write(path.join(home, FILE), ledger);
    return { ok: true, batch: publicBatch(batch), benchmarkUpdated: true };
  }
  return { preview, apply, inspect, updateBenchmark, list: () => ({ ok: true, batches: loadLedger(home).batches.map(publicBatch) }) };
}
module.exports = { createWorkspacePlanImport, adaptWorkflow, normalizeDraft, loadLedger, publicBatch, FILE, SCHEMA };
