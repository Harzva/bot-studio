'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { setImmediate: yieldToDesktop } = require('node:timers/promises');
const { atomicWrite } = require('./unified-thread-store');

const STATE_ORDER = { available: 0, missing: 1, conflict: 2, disabled: 3, enabled: 4 };
const SYNCHRONIZATION_ISSUE = {
  MISSING_SOURCE: 'missing-source',
  SOURCE_UNAVAILABLE: 'source-unavailable',
  CONFLICT: 'version-conflict',
  LOCAL_AHEAD: 'version-conflict',
  UPSTREAM_AHEAD: 'update-available',
  BLOCKED_UNSAFE_UPSTREAM: 'source-blocked',
};
const LINK_LIMIT = 5000;
const LINK_BYTES = 2 * 1024 * 1024;

function display(value, limit) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, limit) : '';
}

function skillOrigin(row, botId) {
  const runtime = row.sourceRuntime;
  const file = row.realPath || row.path;
  if (row.sourceKind === 'project') return ['project', file || row.projectRoot || botId];
  if (row.sourceKind === 'agent-native' || (row.syncPolicy === 'live-ref' && (row.sourceOrigin === 'agent-native' || (runtime && runtime !== 'pool')))) {
    return ['agent-native', file || runtime || row.agentOrigin || 'native'];
  }
  if (row.sourceKind === 'pool' || row.syncPolicy === 'live-ref' || row.poolOrigin) {
    return ['library', file || row.id || row.slug];
  }
  return ['bot', botId + '/' + (row.id || row.slug)];
}

function addSkill(rows, row, bot, state, issue) {
  const slug = display(row?.slug, 100);
  if (!slug) return;
  const [source, origin] = skillOrigin(row, bot.id);
  const id = createHash('sha256').update(JSON.stringify([source, origin, slug])).digest('hex').slice(0, 32);
  let skill = rows.get(id);
  if (!skill) {
    skill = {
      id, slug, source,
      name: display(row.name, 160) || slug,
      summary: display(row.summary || row.description, 450),
      runtimes: new Set(), bots: new Map(), issues: new Set(),
    };
    rows.set(id, skill);
  }
  const runtimes = [...(Array.isArray(row.runtimes) ? row.runtimes : []), row.sourceRuntime, row.agentOrigin];
  for (const runtime of runtimes) if (runtime && runtime !== 'pool') skill.runtimes.add(display(runtime, 36));
  const oldState = skill.bots.get(bot.id)?.state;
  if (!oldState || STATE_ORDER[state] > STATE_ORDER[oldState]) skill.bots.set(bot.id, { ...bot, state });
  if (issue) skill.issues.add(issue);
  return skill;
}

function collectBotSkills(rows, bot, snapshot) {
  const attachedBySlug = new Map();
  function add(row, state) {
    const skill = addSkill(rows, row, bot, state);
    if (skill && row.attached) attachedBySlug.set(skill.slug, skill);
  }
  for (const row of snapshot.layers.enabled) add(row, 'enabled');
  for (const row of snapshot.disabled) add(row, 'disabled');
  for (const row of snapshot.layers.pool) addSkill(rows, row, bot, row.disabled ? 'disabled' : 'available');
  for (const row of snapshot.layers.agentNative) addSkill(rows, row, bot, 'available');
  for (const row of snapshot.shadowed || []) {
    if (row.sourceKind === 'project') addSkill(rows, row, bot, 'available');
  }
  for (const binding of snapshot.syncReport?.bindings || []) {
    const issue = SYNCHRONIZATION_ISSUE[binding.state];
    if (!issue || binding.skipRuntime) continue;
    const attached = attachedBySlug.get(binding.slug);
    if (attached) {
      attached.issues.add(issue);
      continue;
    }
    const row = {
      slug: binding.slug,
      sourceKind: binding.sourceKind,
      sourceRuntime: binding.sourceRuntime,
      syncPolicy: binding.policy,
    };
    addSkill(rows, row, bot, issue === 'version-conflict' ? 'conflict' : 'missing', issue);
  }
}

async function buildSkillCenterCatalog({ bots, listBotSkills, guard = () => {} }) {
  const rows = new Map();
  const fleet = bots.map(bot => ({ id: bot.id, name: display(bot.name, 160) || bot.id }));
  let completedBots = 0;
  // Filesystem scans are synchronous, but shared skill directories are reused
  // within this snapshot and the desktop can service events between Bots.
  const directoryCache = new Map();
  for (const bot of fleet) {
    guard();
    try {
      const snapshot = await listBotSkills(bot.id, directoryCache);
      collectBotSkills(rows, bot, snapshot);
      completedBots++;
    } catch (_) { guard(); }
    await yieldToDesktop();
  }
  guard();
  const skills = [...rows.values()].map(skill => ({
    ...skill, runtimes: [...skill.runtimes], bots: [...skill.bots.values()], issues: [...skill.issues],
  })).sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source));
  return { checkedAt: Date.now(), bots: fleet, skills, coverage: { totalBots: fleet.length, completedBots } };
}

function scanSkillCatalog(data, signal) {
  signal.throwIfAborted();
  const worker = new Worker(path.join(__dirname, 'skill-center-worker.js'), { workerData: data });
  return new Promise((resolve, reject) => {
    function finish(error, value) {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(value);
    }
    function abort() {
      void worker.terminate();
      finish(storageError('SKILL_CENTER_CANCELLED', '技能清单读取已结束。重新打开技能中心可再次读取。'));
    }
    const timer = setTimeout(() => {
      void worker.terminate();
      finish(storageError('SKILL_CENTER_TIMEOUT', '技能清单读取超时。可以刷新，或从单个 Bot 查看已启用技能。'));
    }, 90000);
    worker.once('message', value => {
      if (value?.ok) finish(null, value.catalog);
      else finish(storageError('SKILL_CENTER_SCAN', '技能清单读取失败。可以刷新，或从单个 Bot 查看技能。'));
    });
    worker.once('error', error => finish(error));
    worker.once('exit', () => finish(storageError('SKILL_CENTER_SCAN', '技能扫描已退出。可以刷新或重新打开 Bot Studio。')));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

function storageError(code, message) {
  return Object.assign(new Error(message), { code });
}

function linkInput(input) {
  if (!input || typeof input !== 'object' || Object.keys(input).length !== 3 ||
      typeof input.skillId !== 'string' || !/^[a-f0-9]{32}$/.test(input.skillId) ||
      typeof input.instanceId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(input.instanceId) ||
      typeof input.workflowId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(input.workflowId)) {
    throw storageError('SKILL_LINK_INVALID', '请选择一个技能和一个工作流。');
  }
  return { skillId: input.skillId, instanceId: input.instanceId, workflowId: input.workflowId };
}

function linkIdentity({ skillId, instanceId, workflowId }) {
  return [skillId, instanceId, workflowId].join('/');
}

function readSkillLinks(directory) {
  const file = path.join(directory, 'skill-center-links.json');
  let descriptor;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.size > LINK_BYTES) throw new Error('Unsafe skill center data');
    const raw = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
    if (raw.version !== 1 || !Array.isArray(raw.links) || raw.links.length > LINK_LIMIT) throw new Error('Unknown skill link data');
    return raw.links.map(linkInput);
  } catch (error) {
    if (error.code === 'ENOENT' && descriptor === undefined) return [];
    throw storageError('SKILL_LINK_READ', '暂时无法读取已保存的技能关联。请重试或查看资料库中的技能关联文件。');
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function updateSkillLinks(directory, action, input) {
  const link = linkInput(input);
  const links = readSkillLinks(directory);
  const key = linkIdentity(link);
  const exists = links.some(row => linkIdentity(row) === key);
  if (action === 'link' && exists || action === 'unlink' && !exists) return links;
  if (action === 'link' && links.length >= LINK_LIMIT) {
    throw storageError('SKILL_LINK_LIMIT', '技能关联已达上限。可以先移除不再使用的关联。');
  }
  const next = action === 'link' ? [...links, link] : links.filter(row => linkIdentity(row) !== key);
  const document = { version: 1, links: next };
  if (Buffer.byteLength(JSON.stringify(document)) > LINK_BYTES) {
    throw storageError('SKILL_LINK_LIMIT', '技能关联已达上限。可以先移除不再使用的关联。');
  }
  atomicWrite(path.join(directory, 'skill-center-links.json'), document);
  return next;
}

module.exports = { buildSkillCenterCatalog, scanSkillCatalog, readSkillLinks, updateSkillLinks };
