/**
 * Fleet 配置包：把一个实例的「机器人配置」导出成一个 JSON，换电脑或换节点时一键带过去。
 *
 * 为什么需要它：
 * - 现在的配置散在 bots.json / config.json / secrets.json / spaces 里，换机等于手工搬目录；
 * - 云上节点和本机之间也需要一个明确的「谁是谁」的交接格式。
 *
 * 三条硬规则：
 * 1. **凭据绝不进包**：模型 Key、Telegram Token 一律不导出，导入后仍需在本机重新填。
 * 2. **两种粒度**：`config` 只带人设/模型/技能/记忆（默认，体积小）；`full` 额外带对话与文件内容。
 * 3. **导入不毁本机数据**：同名时不静默覆盖。默认 `merge` 生成副本，`replace` 只换配置、
 *    保留本机的对话、记忆与文件内容，`skip` 直接跳过。full 包也需要另行显式
 *    overwriteFiles 才能覆盖已有文件内容；配置包里的连接状态不能覆盖本机授权信息。
 */
'use strict';
const { normalizeTags, normalizeHiddenBotIds } = require('./bot-scope');
const { importedHiddenBotIds } = require('./bot-import-visibility');

const { validatePortableProfile } = require('./agent-workspace-portable');

const SCHEMA = 'openbot.fleet/1';
const APP = 'Bot Studio';
const MAX_BOTS = 200;
const MAX_MESSAGES = 2000;

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v == null ? null : v));
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

function validId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(id) &&
    !['__proto__', 'constructor', 'prototype'].includes(id);
}

function cleanSkill(s) {
  if (!isObj(s)) return null;
  const name = str(s.name, 40).trim();
  if (!name) return null;
  return { id: str(s.id, 80) || ('s_' + name), name, desc: str(s.desc, 600) };
}

function cleanFile(f, withContent) {
  if (!isObj(f)) return null;
  const name = str(f.name, 120).trim();
  if (!name) return null;
  const out = { id: str(f.id, 80) || ('f_' + name), name, size: Number(f.size) || 0, ts: Number(f.ts) || Date.now() };
  if (withContent && typeof f.content === 'string') out.content = str(f.content, 400000);
  return out;
}

function cleanMessage(m) {
  if (!isObj(m)) return null;
  const role = m.role === 'user' ? 'user' : 'bot';
  const text = str(m.text, 20000);
  if (!text.trim()) return null;
  const out = { role, text, ts: Number(m.ts) || Date.now() };
  if (m.kind === 'task') out.kind = 'task';
  return out;
}

// Fleet remains a configuration format, never a transfer of local native
// execution authority. Invalid expectations must not be silently downgraded
// to the older, immediately runnable CLI Bot shape.
function workspaceProfile(bot) {
  if (!isObj(bot)) return null;
  if (!Object.hasOwn(bot, 'agentWorkspaceProfile')) {
    if (bot.workspaceBinding || bot.agentWorkspaceNeedsSetup === true) {
      throw Object.assign(new Error('智能体工作空间缺少有效期望配置，未迁移本机绑定'), { code: 'INVALID_AGENT_WORKSPACE_PROFILE' });
    }
    return null;
  }
  const profile = validatePortableProfile(bot.agentWorkspaceProfile);
  if (!isObj(bot.agent) || !validId(bot.agent.id) || bot.agent.id !== profile.agentId ||
      bot.agent.transport !== (profile.transport || 'cli') || (bot.agent.model || null) !== profile.model || bot.toolsEnabled === true) {
    throw Object.assign(new Error('智能体工作空间期望配置与执行器不一致'), { code: 'INVALID_AGENT_WORKSPACE_PROFILE' });
  }
  return profile;
}

function requireWorkspaceRebind(bot, profile) {
  bot.agentWorkspaceProfile = clone(profile);
  bot.agentWorkspaceNeedsSetup = true;
  bot.toolsEnabled = false;
  bot.executionLocation = 'local';
  delete bot.workspaceBinding;
  delete bot.nodeHostId;
}

/** 只保留「能重建这个 bot 的东西」，同时确保任何凭据字段都进不去 */
function exportBot(bot, mode) {
  if (!isObj(bot) || !validId(bot.id)) return null;
  const full = mode === 'full';
  const channels = {};
  if (isObj(bot.channels)) {
    Object.keys(bot.channels).forEach((key) => {
      const c = bot.channels[key];
      if (isObj(c)) channels[key] = { connected: !!c.connected };
    });
  }
  const memory = isObj(bot.memory) ? bot.memory : {};
  const portableWorkspace = workspaceProfile(bot);
  return {
    id: bot.id,
    name: str(bot.name, 40) || bot.id,
    ...(Object.hasOwn(bot, 'tags') ? { tags: normalizeTags(bot.tags) } : {}),
    ...(typeof bot.title === 'string' ? { title: str(bot.title, 80) } : {}),
    ...(typeof bot.section === 'string' ? { section: str(bot.section, 80) } : {}),
    color: str(bot.color, 20) || '',
    ...(typeof bot.avatar === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(bot.avatar)
      ? { avatar: bot.avatar } : {}),
    model: str(bot.model, 120) || '',
    ...(typeof bot.providerId === 'string' ? { providerId: str(bot.providerId, 80) } : {}),
    ...(typeof bot.harness === 'string' ? { harness: str(bot.harness, 80) } : {}),
    temperature: typeof bot.temperature === 'number' ? Math.max(0, Math.min(2, bot.temperature)) : 0.7,
    persona: str(bot.persona, 8000),
    skills: (Array.isArray(bot.skills) ? bot.skills : []).map(cleanSkill).filter(Boolean).slice(0, 30),
    files: (Array.isArray(bot.files) ? bot.files : []).map((f) => cleanFile(f, full)).filter(Boolean).slice(0, 200),
    agent: isObj(bot.agent) && validId(bot.agent.id)
      ? { id: bot.agent.id, name: str(bot.agent.name, 60), transport: bot.agent.transport === 'acp' ? 'acp' : 'cli',
        ...(typeof bot.agent.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(bot.agent.model.trim())
          ? { model: bot.agent.model.trim() } : {}) }
      : null,
    ...(portableWorkspace ? { agentWorkspaceProfile: portableWorkspace, toolsEnabled: false } : {}),
    channels,
    memory: {
      profile: str(memory.profile, 4000),
      journal: (Array.isArray(memory.journal) ? memory.journal : [])
        .filter(isObj)
        .slice(-60)
        .map((j) => ({ ts: Number(j.ts) || 0, text: str(j.text, 1000) }))
        .filter((j) => j.text)
    },
    summary: isObj(bot.summary) ? { upTo: Number(bot.summary.upTo) || 0, text: str(bot.summary.text, 8000) } : null,
    messages: full
      ? (Array.isArray(bot.messages) ? bot.messages : []).map(cleanMessage).filter(Boolean).slice(-MAX_MESSAGES)
      : [],
    createdAt: Number(bot.createdAt) || Date.now()
  };
}

/**
 * @param {object} state { bots, shared }
 * @param {object} opts  { mode:'config'|'full', device, appVersion }
 */
function exportBundle(state, opts) {
  const o = opts || {};
  const mode = o.mode === 'full' ? 'full' : 'config';
  const sourceBots = Array.isArray(state?.bots) ? state.bots : [];
  const bots = sourceBots
    .map((b) => exportBot(b, mode))
    .filter(Boolean)
    .slice(0, MAX_BOTS);
  const exportedIds = new Set(bots.map(bot => bot.id));
  const hiddenBotIds = importedHiddenBotIds(sourceBots.filter(bot => exportedIds.has(bot?.id)), state?.hiddenBotIds, state?.primaryBotId);
  const shared = isObj(state && state.shared) ? state.shared : {};
  return {
    schema: SCHEMA,
    app: APP,
    appVersion: str(o.appVersion, 40),
    exportedAt: Date.now(),
    device: str(o.device, 60) || 'device',
    mode,
    bots,
    ...(hiddenBotIds !== undefined ? { hiddenBotIds } : {}),
    shared: {
      skills: (Array.isArray(shared.skills) ? shared.skills : []).map(cleanSkill).filter(Boolean).slice(0, 100),
      files: (Array.isArray(shared.files) ? shared.files : []).map((f) => cleanFile(f, mode === 'full')).filter(Boolean).slice(0, 200)
    }
  };
}

function validateBundle(bundle) {
  if (!isObj(bundle)) return '配置包不是有效的 JSON 对象';
  if (typeof bundle.schema !== 'string' || bundle.schema.indexOf('openbot.fleet/') !== 0) {
    return '这不是 Bot Studio 的配置包（缺少 openbot.fleet 版本标记）';
  }
  if (!Array.isArray(bundle.bots)) return '配置包里没有机器人列表';
  if (bundle.bots.length > MAX_BOTS) return '配置包里的机器人数量异常（超过 ' + MAX_BOTS + '）';
  if (Object.hasOwn(bundle, 'hiddenBotIds') && (!Array.isArray(bundle.hiddenBotIds) || bundle.hiddenBotIds.length > MAX_BOTS ||
      Object.keys(bundle.hiddenBotIds).length !== bundle.hiddenBotIds.length || bundle.hiddenBotIds.some(id => !validId(id)) ||
      new Set(bundle.hiddenBotIds).size !== bundle.hiddenBotIds.length)) return '配置包里的侧栏隐藏列表无效';
  try { bundle.bots.forEach(workspaceProfile); }
  catch (_) { return '智能体工作空间期望配置无效，请使用有效配置包并重新绑定本机智能体'; }
  return '';
}

/** 导入后的 id 不能撞车 */
function uniqueId(base, taken) {
  const root = validId(base) ? base : 'bot';
  if (!taken.has(root)) return root;
  for (let i = 2; i < 1000; i += 1) {
    const next = root + '-' + i;
    if (!taken.has(next)) return next;
  }
  return root + '-' + Date.now();
}

function uniqueName(base, taken) {
  const root = str(base, 40) || '机器人';
  if (!taken.has(root)) return root;
  for (let i = 2; i < 1000; i += 1) {
    const next = (root.slice(0, 36) + ' ' + i);
    if (!taken.has(next)) return next;
  }
  return root + ' ' + Date.now();
}

// Configuration import must never replace local file bytes with metadata-only
// descriptors. Preserve local-only files too; a full bundle needs a separate,
// explicit overwriteFiles opt-in before it may replace an existing file.
function importFiles(incoming, local, overwrite, report) {
  const files = Array.isArray(local) ? local : [];
  for (const file of incoming) {
    const same = files.find((existing) => existing &&
      (String(existing.name || '').toLowerCase() === file.name.toLowerCase() ||
        (existing.id && file.id && existing.id === file.id)));
    if (!same) { files.push(file); continue; }
    if (overwrite && typeof file.content === 'string') {
      Object.assign(same, file);
      report.filesOverwritten.push(file.name);
    } else report.filesPreserved.push(same.name);
  }
  return files;
}

/**
 * 把配置包合进现有状态。返回新状态 + 一份可读的报告（不改原对象）。
 * @param {object} bundle
 * @param {object} state
 * @param {object} opts { strategy:'merge'|'replace'|'skip', overwriteFiles?:boolean }
 * overwriteFiles only applies to explicit full-bundle replacement; config
 * bundles always retain matching local content and all local-only files.
 */
function importBundle(bundle, state, opts) {
  const err = validateBundle(bundle);
  if (err) return { ok: false, message: err };
  const o = opts || {};
  const strategy = ['merge', 'replace', 'skip'].includes(o.strategy) ? o.strategy : 'merge';
  const base = clone(state) || { bots: [] };
  base.bots = Array.isArray(base.bots) ? base.bots : [];
  base.shared = isObj(base.shared) ? base.shared : { files: [], skills: [] };
  base.shared.files = Array.isArray(base.shared.files) ? base.shared.files : [];
  base.shared.skills = Array.isArray(base.shared.skills) ? base.shared.skills : [];

  const overwriteFiles = bundle.mode === 'full' && strategy === 'replace' && o.overwriteFiles === true;
  const report = { strategy, added: [], replaced: [], renamed: [], skipped: [], invalid: [],
    filePolicy: overwriteFiles ? 'overwrite-from-full' : 'preserve-local', filesPreserved: [], filesOverwritten: [] };
  const byId = new Map(base.bots.filter((b) => isObj(b) && b.id).map((b) => [b.id, b]));
  const names = new Set(base.bots.map((b) => b && b.name).filter(Boolean));
  const sourceHiddenIds = new Set(importedHiddenBotIds(bundle.bots, bundle.hiddenBotIds));
  const receivingHiddenIds = normalizeHiddenBotIds(base);
  const importedHiddenIds = [];
  const now = Date.now();
  let workspaceChanged = false;

  bundle.bots.forEach((raw) => {
    const incoming = exportBot(raw, bundle.mode === 'full' ? 'full' : 'config');
    if (!incoming) { report.invalid.push(str(raw && raw.name, 40) || '(未命名)'); return; }
    const existing = byId.get(incoming.id);

    if (existing) {
      if (strategy === 'skip') { report.skipped.push(incoming.name); return; }
      if (strategy === 'replace') {
        if(existing.supervisionEnabled===true)existing.permissionRevision=require('./bot-permissions').nextPermissionRevision(existing);
        existing.supervisionEnabled=false;
        const preserveWorkspace = !incoming.agentWorkspaceProfile &&
          !!(existing.workspaceBinding || existing.agentWorkspaceProfile || existing.agentWorkspaceNeedsSetup === true);
        // 只换配置，本机的对话与记忆留着（它们是用户在这台机器上的使用痕迹）
        existing.name = uniqueName(incoming.name, new Set([...names].filter((n) => n !== existing.name))) || existing.name;
        if (typeof incoming.title === 'string') existing.title = incoming.title;
        if (typeof incoming.section === 'string') existing.section = incoming.section;
        if (Object.hasOwn(incoming, 'tags')) existing.tags = clone(incoming.tags);
        existing.color = incoming.color || existing.color;
        if (incoming.avatar) existing.avatar = incoming.avatar;
        existing.model = incoming.model || existing.model;
        if (typeof incoming.providerId === 'string') existing.providerId = incoming.providerId;
        if (typeof incoming.harness === 'string') existing.harness = incoming.harness;
        existing.temperature = incoming.temperature;
        existing.persona = incoming.persona;
        existing.skills = incoming.skills;
        if (!preserveWorkspace) existing.agent = incoming.agent;
        else {
          if (!report.workspaceBindingsPreserved) report.workspaceBindingsPreserved = [];
          report.workspaceBindingsPreserved.push(existing.id);
        }
        if (incoming.agentWorkspaceProfile) {
          requireWorkspaceRebind(existing, incoming.agentWorkspaceProfile);
          workspaceChanged = true;
          if (!report.workspaceRebindRequired) report.workspaceRebindRequired = [];
          report.workspaceRebindRequired.push(existing.id);
        }
        existing.files = importFiles(incoming.files, existing.files, overwriteFiles, report);
        // Imported connected flags do not replace local credentials, allowlists
        // or other connection state. Those belong to the receiving device.
        existing.channels = { ...incoming.channels, ...(existing.channels || {}) };
        // A portable snapshot carries no current local memory revision or
        // authority to replace native records/tombstones. Keep local memory;
        // new Bots may still import the package's legacy projection below.
        const nativeMemory = require('./personal-memory').isCanonicalPersonalMemory(existing.memory);
        if (!nativeMemory) {
          if (!isObj(existing.memory)) existing.memory = { profile: '', journal: [] };
          if (incoming.memory.profile) existing.memory.profile = incoming.memory.profile;
          if (incoming.memory.journal.length && !(existing.memory.journal || []).length) existing.memory.journal = incoming.memory.journal;
        } else {
          report.memoryPreserved = [...(report.memoryPreserved || []), existing.id];
        }
        if (!nativeMemory && incoming.summary && incoming.summary.text && !(existing.summary && existing.summary.text)) {
          existing.summary = incoming.summary;
        }
        report.replaced.push(existing.name);
        return;
      }
    }

    const taken = new Set(base.bots.map((b) => b && b.id).filter(Boolean));
    const id = uniqueId(incoming.id, taken);
    const bot = {
      ...incoming,
      supervisionEnabled: false,
      id,
      name: uniqueName(incoming.name, names),
      createdAt: incoming.createdAt || now
    };
    if (incoming.agentWorkspaceProfile) {
      requireWorkspaceRebind(bot, incoming.agentWorkspaceProfile);
      workspaceChanged = true;
      if (!report.workspaceRebindRequired) report.workspaceRebindRequired = [];
      report.workspaceRebindRequired.push(bot.id);
    }
    if (id !== incoming.id) report.renamed.push({ from: incoming.id, to: id, name: bot.name });
    else report.added.push(bot.name);
    base.bots.push(bot);
    if (sourceHiddenIds.has(incoming.id)) importedHiddenIds.push(id);
    byId.set(id, bot);
    names.add(bot.name);
  });

  const sharedSkills = new Set(base.shared.skills.map((s) => s && s.name));
  (Array.isArray(bundle.shared && bundle.shared.skills) ? bundle.shared.skills : []).forEach((s) => {
    const skill = cleanSkill(s);
    if (skill && !sharedSkills.has(skill.name)) { base.shared.skills.push(skill); sharedSkills.add(skill.name); }
  });
  const sharedFiles = new Set(base.shared.files.map((f) => f && f.name));
  (Array.isArray(bundle.shared && bundle.shared.files) ? bundle.shared.files : []).forEach((f) => {
    const file = cleanFile(f, bundle.mode === 'full');
    if (file && !sharedFiles.has(file.name)) { base.shared.files.push(file); sharedFiles.add(file.name); }
  });

  report.totalBots = base.bots.length;
  if (importedHiddenIds.length) {
    base.hiddenBotIds = normalizeHiddenBotIds({ ...base, hiddenBotIds: [...receivingHiddenIds, ...importedHiddenIds] });
    const hidden = new Set(base.hiddenBotIds);
    const effectiveImported = importedHiddenIds.filter(id => hidden.has(id));
    if (effectiveImported.length) report.importedHiddenBotIds = effectiveImported;
  }
  if (workspaceChanged) {
    const previousRevision = Number.isSafeInteger(base.agentWorkspaceRevision) && base.agentWorkspaceRevision >= 0
      ? base.agentWorkspaceRevision : 0;
    if (previousRevision === Number.MAX_SAFE_INTEGER) return { ok: false, message: '智能体工作空间修订号已达上限，未导入配置' };
    base.agentWorkspaceRevision = previousRevision + 1;
  }
  return { ok: true, state: base, report };
}

module.exports = { exportBundle, importBundle, validateBundle, exportBot, cleanMessage, SCHEMA, APP, MAX_BOTS };
