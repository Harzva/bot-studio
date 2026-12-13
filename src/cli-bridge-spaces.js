'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJson, validBotId } = require('./persistence');
const { looksLikeSecretValue } = require('./protocol-sanitizer');

const PERSONAL_MESSAGES_FILE = 'personal-space-messages.json';
const SPACE_MESSAGE_META_FILE = 'space-message-meta.json';
const MAX_PERSONAL_MESSAGES = 500;
const MAX_ORG_MESSAGE_META = 500;
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const WAIT_MAX_SECONDS = 30;
const SPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const WIKI_ID_RE = /^[\w.:-]{1,128}$/;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const MENTION_MEMBER_RE = /\[@([^\[\]\r\n]+?)\]\(#member:([A-Za-z0-9][A-Za-z0-9_-]{0,79})\)/g;
const MENTION_HERE_RE = /\[@here\]\(#here\)/g;
const ACTIVE_TASK_STATUSES = new Set(['queued', 'running']);

function fail(code, message, httpStatus) {
  const error = new Error(message);
  error.code = code;
  if (Number.isInteger(httpStatus)) error.httpStatus = httpStatus;
  throw error;
}

function digestValue(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function safeAvatar(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value) ? value : '';
}

function safeColor(value) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : '';
}

function containsSecret(value) {
  if (typeof value !== 'string' || !value) return false;
  return looksLikeSecretValue(value, { includeXApiKey: true }) || PRIVATE_KEY_RE.test(value);
}

function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    fail('INVALID_ARGUMENT', `参数必须在 ${min} 到 ${max} 的整数范围内。`, 400);
  }
  return num;
}

function validateSpaceIdFormat(spaceId) {
  if (typeof spaceId !== 'string' || !SPACE_ID_RE.test(spaceId)) {
    fail('INVALID_ARGUMENT', 'spaceId 格式无效。', 400);
  }
  return spaceId;
}

/**
 * Split markdown text into code (fenced or inline) and prose segments so
 * structured mentions are parsed and relabeled strictly outside code blocks.
 */
function splitCodeSegments(text) {
  if (typeof text !== 'string' || !text) return [];
  const segments = [];
  const codeRe = /(^|\n)([ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\3[ \t]*(?=\n|$)|$))|(`+)([^\n`]*?)\4/g;
  let lastIndex = 0;
  for (const match of text.matchAll(codeRe)) {
    const start = match.index + (match[1] ? match[1].length : 0);
    if (start > lastIndex) {
      segments.push({ code: false, text: text.slice(lastIndex, start) });
    }
    const codeText = match[2] !== undefined ? match[2] : match[0];
    segments.push({ code: true, text: codeText });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    segments.push({ code: false, text: text.slice(lastIndex) });
  }
  return segments;
}

function parseAndRelabelMentions(rawText, memberMap) {
  const segments = splitCodeSegments(String(rawText || ''));
  const mentions = [];
  const seen = new Set();
  const relabeledParts = [];

  for (const seg of segments) {
    if (seg.code) {
      relabeledParts.push(seg.text);
      continue;
    }
    let chunk = seg.text;
    // Collect mentions in appearance order
    const tokens = [];
    for (const m of chunk.matchAll(MENTION_MEMBER_RE)) {
      const id = m[2];
      const live = memberMap.get(id);
      const label = live?.name || m[1];
      tokens.push({ index: m.index, kind: 'member', id, label });
    }
    for (const m of chunk.matchAll(MENTION_HERE_RE)) {
      tokens.push({ index: m.index, kind: 'here', id: 'here', label: 'here' });
    }
    tokens.sort((a, b) => a.index - b.index);
    for (const tok of tokens) {
      const key = `${tok.kind}:${tok.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        mentions.push({ kind: tok.kind, id: tok.id, label: tok.label });
      }
    }
    chunk = chunk.replace(MENTION_MEMBER_RE, (full, oldLabel, id) => {
      const live = memberMap.get(id);
      if (!live?.name) return full;
      return `[@${live.name}](#member:${id})`;
    });
    relabeledParts.push(chunk);
  }

  return {
    text: relabeledParts.join(''),
    mentions,
  };
}

function sanitizeSpaceTask(task) {
  if (!task || typeof task !== 'object') return task;
  const avatar = safeAvatar(task.avatar || task.botAvatar);
  const color = safeColor(task.color || task.botColor);
  return {
    ...task,
    avatar,
    color,
    spaceId: typeof task.spaceId === 'string' && task.spaceId ? task.spaceId : 'personal',
  };
}

function summarizeWikiPage(page) {
  if (!page || typeof page !== 'object') return null;
  const excerptSource = page.excerpt !== undefined ? page.excerpt : (page.body || '');
  const excerpt = String(excerptSource).replace(/\s+/g, ' ').trim().slice(0, 180);
  return {
    id: page.id,
    title: page.title || page.id,
    revision: Number.isInteger(page.revision) ? page.revision : 1,
    updatedAt: Number.isFinite(page.updatedAt) ? page.updatedAt : null,
    ...(excerpt ? { excerpt } : {}),
    ...(page.source ? { source: String(page.source) } : {}),
  };
}

class CliBridgeSpaces {
  constructor(bridge, host = null) {
    this.bridge = bridge;
    this.host = host && typeof host === 'object' ? host : {};
    this.personalFile = path.join(bridge.home, PERSONAL_MESSAGES_FILE);
    this.orgMetaFile = path.join(bridge.home, SPACE_MESSAGE_META_FILE);
    this.waiters = new Map();
    this.orgWatched = new WeakSet();
  }

  readPrivateJson(file, fallback) {
    if (!fs.existsSync(file)) return fallback;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.size > MAX_MESSAGE_BYTES) {
      fail('PRIVATE_STATE_REQUIRED', '空间消息存储文件权限不安全，请核查后重试。', 409);
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
    } catch (_) {
      return fallback;
    }
  }

  writePrivateJson(file, value) {
    fs.mkdirSync(this.bridge.home, { recursive: true, mode: 0o700 });
    writeJson(file, value);
    fs.chmodSync(file, 0o600);
  }

  loadPersonalStore() {
    const raw = this.readPrivateJson(this.personalFile, null);
    if (!raw || raw.version !== 1 || !Array.isArray(raw.messages)) {
      return { version: 1, nextSeq: 1, messages: [], requests: {} };
    }
    const messages = raw.messages.filter(m => m && typeof m === 'object' && Number.isInteger(m.seq) && m.seq > 0);
    const maxSeq = messages.reduce((acc, m) => Math.max(acc, m.seq), 0);
    const nextSeq = Number.isInteger(raw.nextSeq) && raw.nextSeq > maxSeq ? raw.nextSeq : maxSeq + 1;
    const requests = raw.requests && typeof raw.requests === 'object' && !Array.isArray(raw.requests)
      ? raw.requests
      : {};
    return { version: 1, nextSeq, messages: messages.slice(-MAX_PERSONAL_MESSAGES), requests };
  }

  savePersonalStore(store) {
    const trimmedMessages = store.messages.slice(-MAX_PERSONAL_MESSAGES);
    const reqEntries = Object.entries(store.requests || {}).slice(-MAX_PERSONAL_MESSAGES);
    this.writePrivateJson(this.personalFile, {
      version: 1,
      nextSeq: store.nextSeq,
      messages: trimmedMessages,
      requests: Object.fromEntries(reqEntries),
    });
  }

  loadOrgMetaStore() {
    const raw = this.readPrivateJson(this.orgMetaFile, null);
    if (!raw || raw.version !== 1 || !raw.runs || typeof raw.runs !== 'object') {
      return { version: 1, runs: {}, requests: {} };
    }
    return {
      version: 1,
      runs: raw.runs && typeof raw.runs === 'object' && !Array.isArray(raw.runs) ? raw.runs : {},
      requests: raw.requests && typeof raw.requests === 'object' && !Array.isArray(raw.requests) ? raw.requests : {},
    };
  }

  saveOrgMetaStore(store) {
    const runs = Object.fromEntries(Object.entries(store.runs || {}).slice(-MAX_ORG_MESSAGE_META));
    const requests = Object.fromEntries(Object.entries(store.requests || {}).slice(-MAX_ORG_MESSAGE_META));
    this.writePrivateJson(this.orgMetaFile, { version: 1, runs, requests });
  }

  async resolveOrgService({ allowInitialize = false } = {}) {
    if (typeof this.host.getOrgService === 'function') {
      const org = await this.host.getOrgService({ allowInitialize });
      return org || null;
    }
    return this.host.orgService || null;
  }

  async resolveOrgState({ allowInitialize = false } = {}) {
    const org = await this.resolveOrgService({ allowInitialize });
    if (!org || typeof org.state !== 'function') return { org: null, state: null };
    try {
      return { org, state: org.state() };
    } catch (_) {
      return { org: null, state: null };
    }
  }

  async resolveSpaceDescriptor(spaceId, { allowInitialize = true } = {}) {
    validateSpaceIdFormat(spaceId);
    if (spaceId === 'personal') {
      const appState = this.bridge.getState() || {};
      const store = this.loadPersonalStore();
      return {
        kind: 'personal',
        space: {
          id: 'personal',
          name: '个人空间',
          kind: 'personal',
          description: '本地个人空间与所有可用桌面 Bot',
          leaderBotId: appState.primaryBotId || appState.bots?.[0]?.id || null,
          revision: Math.max(0, store.nextSeq - 1),
          groupConversationId: 'personal',
        },
        org: null,
        orgState: null,
        orgSpace: null,
      };
    }
    const { org, state: orgState } = await this.resolveOrgState({ allowInitialize });
    const orgSpace = orgState?.spaces?.find(s => s.id === spaceId) || null;
    if (!orgSpace) {
      fail('SPACE_NOT_FOUND', `空间 “${spaceId}” 不存在。`, 404);
    }
    let description = typeof orgSpace.description === 'string' ? orgSpace.description : '';
    if (!description && typeof this.host.getSpaceDescription === 'function') {
      try { description = String(await this.host.getSpaceDescription(spaceId) || ''); } catch (_) {}
    } else if (!description && typeof org.exportProfile === 'function') {
      try {
        const prof = org.exportProfile({ spaceId });
        if (typeof prof?.goal === 'string') description = prof.goal;
      } catch (_) {}
    }
    return {
      kind: 'org',
      space: {
        id: orgSpace.id,
        name: orgSpace.name || orgSpace.id,
        kind: 'org',
        description,
        leaderBotId: orgSpace.leaderBotId || null,
        revision: Number.isInteger(orgState?.revision) ? orgState.revision : 0,
        groupConversationId: orgSpace.groupConversationId || `group:${orgSpace.id}`,
      },
      org,
      orgState,
      orgSpace,
    };
  }

  runningBotIdsForSpace(spaceId, orgRuns = []) {
    const running = new Set();
    const tasks = this.tasksForSpace(spaceId, { limit: 200 });
    for (const task of tasks) {
      if (ACTIVE_TASK_STATUSES.has(task.status) && task.botId) running.add(task.botId);
    }
    for (const run of orgRuns) {
      if (run && run.status === 'running' && run.botId) running.add(run.botId);
    }
    return running;
  }

  buildMembers(descriptor, principal, orgRuns = []) {
    const bridgeBots = this.bridge.bots(principal);
    const bridgeMap = new Map(bridgeBots.map(b => [b.id, b]));
    const appState = this.bridge.getState() || {};
    const primaryBotId = appState.primaryBotId || descriptor.orgState?.primaryBotId || null;
    const runningSet = this.runningBotIdsForSpace(descriptor.space.id, orgRuns);

    if (descriptor.kind === 'personal') {
      return bridgeBots.map(bot => ({
        id: bot.id,
        name: bot.name || bot.id,
        avatar: safeAvatar(bot.avatar),
        color: safeColor(bot.color),
        role: bot.id === primaryBotId ? 'primary' : 'member',
        harness: bot.harness || '',
        model: bot.model || bot.nativeModel || '',
        ...(bot.agentId ? { agentId: bot.agentId } : {}),
        running: runningSet.has(bot.id),
        ...(bot.reason ? { unavailableReason: bot.reason } : {}),
      }));
    }

    const orgSpace = descriptor.orgSpace;
    const orgState = descriptor.orgState || {};
    const instances = Array.isArray(orgState.instances)
      ? orgState.instances.filter(inst => inst.spaceId === orgSpace.id)
      : [];
    const instanceMap = new Map(instances.map(inst => [inst.botId, inst]));
    const orgBotMap = new Map((orgState.bots || []).map(b => [b.id, b]));
    const members = [];

    for (const memberId of orgSpace.memberBotIds || []) {
      const bridgeBot = bridgeMap.get(memberId) || null;
      const inst = instanceMap.get(memberId) || null;
      const orgBot = orgBotMap.get(memberId) || null;
      const role = memberId === orgSpace.leaderBotId
        ? 'leader'
        : (memberId === primaryBotId ? 'primary' : 'member');
      const reason = bridgeBot?.reason || inst?.unsupportedReason || orgBot?.unsupportedReason || undefined;
      members.push({
        id: memberId,
        name: inst?.name || bridgeBot?.name || orgBot?.name || memberId,
        avatar: safeAvatar(bridgeBot?.avatar || inst?.avatar || orgBot?.avatar),
        color: safeColor(bridgeBot?.color || inst?.color || orgBot?.color),
        role,
        harness: bridgeBot?.harness || inst?.harness || orgBot?.harness || '',
        model: bridgeBot?.model || bridgeBot?.nativeModel || inst?.model || orgBot?.model || '',
        ...(bridgeBot?.agentId ? { agentId: bridgeBot.agentId } : {}),
        running: runningSet.has(memberId),
        ...(reason ? { unavailableReason: String(reason) } : {}),
      });
    }
    return members;
  }

  readOrgGroupView(descriptor) {
    const { org, orgSpace } = descriptor;
    const anchorBotId = orgSpace.leaderBotId || orgSpace.memberBotIds?.[0];
    if (!anchorBotId || typeof org?.view !== 'function') {
      return { messages: [], runs: [] };
    }
    try {
      return org.view({ spaceId: orgSpace.id, botId: anchorBotId, mode: 'group' }) || { messages: [], runs: [] };
    } catch (_) {
      return { messages: [], runs: [] };
    }
  }

  formatMessages(rawMessages, members) {
    const memberMap = new Map(members.map(m => [m.id, m]));
    return rawMessages.map(raw => {
      const parsed = parseAndRelabelMentions(raw.text, memberMap);
      let authorName = raw.authorName;
      if (raw.authorType === 'bot' && raw.authorId && memberMap.has(raw.authorId)) {
        authorName = memberMap.get(raw.authorId).name;
      }
      return {
        seq: raw.seq,
        id: raw.id,
        authorType: raw.authorType,
        authorId: raw.authorId,
        authorName,
        ...(raw.callerName ? { callerName: raw.callerName } : {}),
        text: parsed.text,
        mentions: parsed.mentions,
        createdAt: raw.createdAt,
        ...(raw.requestId ? { requestId: raw.requestId } : {}),
      };
    });
  }

  readAllRawMessages(descriptor) {
    if (descriptor.kind === 'personal') {
      const store = this.loadPersonalStore();
      return {
        messages: store.messages,
        headSeq: store.messages.length ? store.messages[store.messages.length - 1].seq : Math.max(0, store.nextSeq - 1),
      };
    }
    const view = this.readOrgGroupView(descriptor);
    const metaStore = this.loadOrgMetaStore();
    const runMap = new Map((view.runs || []).map(run => [run.id, run]));
    const messages = (view.messages || []).map((msg, idx) => {
      const run = runMap.get(msg.runId);
      const runMeta = metaStore.runs[msg.runId] || null;
      const isBot = msg.role === 'assistant';
      const authorType = isBot ? 'bot' : (runMeta?.callerName ? 'mcp' : 'owner');
      const authorId = isBot ? (msg.speakerBotId || run?.botId || 'bot') : (authorType === 'mcp' ? 'mcp' : 'owner');
      const authorName = isBot ? authorId : (authorType === 'mcp' ? runMeta.callerName : 'Owner');
      return {
        seq: idx + 1,
        id: msg.id,
        runId: msg.runId,
        authorType,
        authorId,
        authorName,
        ...(runMeta?.callerName ? { callerName: runMeta.callerName } : {}),
        text: msg.text,
        createdAt: msg.at,
        ...(run?.requestId ? { requestId: run.requestId } : {}),
      };
    });
    return {
      messages,
      headSeq: messages.length,
      runs: view.runs || [],
    };
  }

  tasksForSpace(spaceId, { limit = 50 } = {}, principal = { kind: 'owner' }) {
    const bounded = clampInt(limit, 50, 1, 200);
    const list = this.bridge.tasks({ spaceId, limit: bounded }, principal);
    return list.map(sanitizeSpaceTask);
  }

  async searchKnowledgeForSpace(spaceId, query = '', { limit = 50 } = {}) {
    const q = typeof query === 'string' ? query.trim() : '';
    if (q.length > 200) fail('INVALID_ARGUMENT', '知识检索词最长 200 字符。', 400);
    let pages = [];
    if (typeof this.host.knowledge === 'function') {
      const res = await this.host.knowledge({ spaceId, query: q });
      pages = Array.isArray(res?.pages) ? res.pages : [];
    } else if (this.host.botKnowledge && typeof this.host.botKnowledge.wikiRead === 'function') {
      const scope = await this.resolveFallbackKnowledgeScope(spaceId);
      if (q) {
        const res = this.host.botKnowledge.wikiRead(scope, { query: q, sharedOnly: true });
        pages = Array.isArray(res?.pages) ? res.pages : [];
      } else if (typeof this.host.botKnowledge.command === 'function') {
        const res = this.host.botKnowledge.command(scope, { action: 'list', library: 'shared', query: '' });
        pages = (res?.entries || []).filter(e => e && e.status === 'published' && !e.wikiBlocked && !e.wikiReferences?.some(r => r.needsReview));
      }
    } else if (spaceId === 'personal' && typeof this.bridge.knowledge === 'function' && q) {
      const res = await this.bridge.knowledge({ query: q });
      pages = Array.isArray(res?.pages) ? res.pages : [];
    }
    return pages.map(summarizeWikiPage).filter(Boolean).slice(0, limit);
  }

  async readKnowledgePageForSpace(spaceId, id) {
    if (typeof id !== 'string' || !WIKI_ID_RE.test(id.trim())) {
      fail('INVALID_ARGUMENT', '知识条目 ID 格式无效。', 400);
    }
    const trimmedId = id.trim();
    if (typeof this.host.knowledge === 'function') {
      const res = await this.host.knowledge({ spaceId, id: trimmedId });
      return res?.page ?? null;
    }
    if (this.host.botKnowledge && typeof this.host.botKnowledge.wikiRead === 'function') {
      const scope = await this.resolveFallbackKnowledgeScope(spaceId);
      const res = this.host.botKnowledge.wikiRead(scope, { id: trimmedId, sharedOnly: true });
      return res?.page ?? null;
    }
    if (spaceId === 'personal' && typeof this.bridge.knowledge === 'function') {
      const res = await this.bridge.knowledge({ id: trimmedId });
      return res?.page ?? null;
    }
    return null;
  }

  async resolveFallbackKnowledgeScope(spaceId) {
    const desc = await this.resolveSpaceDescriptor(spaceId, { allowInitialize: true });
    const appState = this.bridge.getState() || {};
    if (spaceId === 'personal') {
      const botId = appState.primaryBotId || appState.bots?.[0]?.id;
      if (!validBotId(botId)) fail('SPACE_NOT_FOUND', '当前没有可用 Bot 以读取个人空间知识库。', 404);
      return { spaceId: 'personal', botId };
    }
    const botId = desc.space.leaderBotId || desc.orgSpace?.memberBotIds?.[0];
    if (!validBotId(botId)) fail('SPACE_NOT_FOUND', `空间 ${spaceId} 缺少有效成员 Bot。`, 404);
    return { spaceId, botId };
  }

  async listSpaces({ query, includePersonal = true, limit = 50 } = {}, principal = { kind: 'owner' }) {
    const uiSkin = this.bridge.getUiPreferences(principal).mcpUiSkin;
    const boundedLimit = clampInt(limit, 50, 1, 50);
    const trimmedQuery = typeof query === 'string' ? query.trim() : '';
    if (trimmedQuery.length > 200) fail('INVALID_ARGUMENT', 'query 最长 200 字符。', 400);

    const descriptors = [];
    if (includePersonal !== false) {
      descriptors.push(await this.resolveSpaceDescriptor('personal'));
    }
    const { org, state: orgState } = await this.resolveOrgState({ allowInitialize: false });
    if (orgState?.spaces?.length) {
      for (const orgSpace of orgState.spaces) {
        descriptors.push(await this.resolveSpaceDescriptor(orgSpace.id, { allowInitialize: false }));
      }
    }

    const summaries = [];
    for (const desc of descriptors) {
      const members = this.buildMembers(desc, principal);
      const tasks = this.tasksForSpace(desc.space.id, { limit: 200 }, principal);
      const activeTaskCount = tasks.filter(t => ACTIVE_TASK_STATUSES.has(t.status)).length;
      const rawMsgs = this.readAllRawMessages(desc);
      let wikiCount = 0;
      try {
        const wikiPages = await this.searchKnowledgeForSpace(desc.space.id, '', { limit: 200 });
        wikiCount = wikiPages.length;
      } catch (_) {
        wikiCount = 0;
      }
      summaries.push({
        id: desc.space.id,
        name: desc.space.name,
        kind: desc.space.kind,
        description: desc.space.description || '',
        leaderBotId: desc.space.leaderBotId || null,
        memberCount: members.length,
        activeTaskCount,
        messageCount: rawMsgs.messages.length,
        wikiCount,
        revision: desc.space.revision,
      });
    }

    let filtered = summaries;
    if (trimmedQuery) {
      const tokens = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean);
      filtered = summaries.filter(s => {
        const hay = `${s.id} ${s.name} ${s.description}`.toLowerCase();
        return tokens.every(tok => hay.includes(tok));
      });
    }

    const total = filtered.length;
    return {
      ok: true,
      spaces: filtered.slice(0, boundedLimit),
      total,
      uiSkin,
    };
  }

  async getOverview(spaceId, { messageLimit = 20, taskLimit = 20, wikiLimit = 20 } = {}, principal = { kind: 'owner' }) {
    const uiSkin = this.bridge.getUiPreferences(principal).mcpUiSkin;
    const msgLimit = clampInt(messageLimit, 20, 1, 50);
    const tLimit = clampInt(taskLimit, 20, 1, 50);
    const wLimit = clampInt(wikiLimit, 20, 1, 50);

    const desc = await this.resolveSpaceDescriptor(spaceId, { allowInitialize: true });
    const rawResult = this.readAllRawMessages(desc);
    const members = this.buildMembers(desc, principal, rawResult.runs || []);
    const allFormatted = this.formatMessages(rawResult.messages, members);
    const messages = allFormatted.slice(-msgLimit);
    const nextSeq = rawResult.headSeq;
    const tasks = this.tasksForSpace(spaceId, { limit: tLimit }, principal);
    let wiki = [];
    try {
      wiki = await this.searchKnowledgeForSpace(spaceId, '', { limit: wLimit });
    } catch (_) {
      wiki = [];
    }

    return {
      ok: true,
      view: 'overview',
      uiSkin,
      space: desc.space,
      members,
      messages,
      nextSeq,
      tasks,
      wiki,
    };
  }

  waitForSpaceActivity(spaceId, timeoutMs) {
    return new Promise(resolve => {
      let set = this.waiters.get(spaceId);
      if (!set) {
        set = new Set();
        this.waiters.set(spaceId, set);
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        set.delete(done);
        if (set.size === 0) this.waiters.delete(spaceId);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      set.add(done);
    });
  }

  notifySpace(spaceId) {
    if (!spaceId) return;
    const set = this.waiters.get(spaceId);
    if (!set) return;
    for (const wake of [...set]) {
      try { wake(); } catch (_) {}
    }
  }

  notifyAll() {
    for (const spaceId of [...this.waiters.keys()]) {
      this.notifySpace(spaceId);
    }
  }

  async getMessages(spaceId, { sinceSeq, limit = 50, waitSeconds = 0 } = {}, principal = { kind: 'owner' }) {
    const uiSkin = this.bridge.getUiPreferences(principal).mcpUiSkin;
    const boundedLimit = clampInt(limit, 50, 1, 100);
    const boundedWait = clampInt(waitSeconds, 0, 0, WAIT_MAX_SECONDS);
    const hasSince = sinceSeq !== undefined && sinceSeq !== null && sinceSeq !== '';
    const cursor = hasSince ? clampInt(sinceSeq, 0, 0, Number.MAX_SAFE_INTEGER) : null;

    let desc = await this.resolveSpaceDescriptor(spaceId, { allowInitialize: true });
    let rawResult = this.readAllRawMessages(desc);

    const sliceForCursor = result => {
      if (cursor !== null) {
        const newer = result.messages.filter(m => m.seq > cursor);
        const sliced = newer.slice(0, boundedLimit);
        const hasMore = newer.length > boundedLimit;
        const nextSeq = sliced.length ? sliced[sliced.length - 1].seq : Math.min(cursor, result.headSeq);
        return { sliced, hasMore, nextSeq };
      }
      const sliced = result.messages.slice(-boundedLimit);
      const hasMore = result.messages.length > boundedLimit;
      const nextSeq = result.headSeq;
      return { sliced, hasMore, nextSeq };
    };

    let viewSlice = sliceForCursor(rawResult);
    if (boundedWait > 0 && viewSlice.sliced.length === 0 && (cursor !== null || rawResult.messages.length === 0)) {
      const baselineHead = rawResult.headSeq;
      const deadline = Date.now() + boundedWait * 1000;
      while (Date.now() < deadline && !this.bridge.closing) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await this.waitForSpaceActivity(spaceId, remaining);
        if (this.bridge.closing) break;
        desc = await this.resolveSpaceDescriptor(spaceId, { allowInitialize: true });
        rawResult = this.readAllRawMessages(desc);
        viewSlice = sliceForCursor(rawResult);
        if (viewSlice.sliced.length > 0 || rawResult.headSeq > baselineHead) break;
      }
    }

    const members = this.buildMembers(desc, principal, rawResult.runs || []);
    const messages = this.formatMessages(viewSlice.sliced, members);

    return {
      ok: true,
      view: 'messages',
      uiSkin,
      space: desc.space,
      members,
      messages,
      nextSeq: viewSlice.nextSeq,
      hasMore: viewSlice.hasMore,
    };
  }

  resolveSpaceMember(descriptor, targetRef, principal) {
    if (typeof targetRef !== 'string' || !targetRef.trim()) {
      fail('INVALID_ARGUMENT', 'targetBot 不能为空。', 400);
    }
    const wanted = targetRef.trim();
    const members = this.buildMembers(descriptor, principal);
    const byId = members.find(m => m.id === wanted);
    if (byId) return byId;
    const exactName = members.filter(m => m.name === wanted);
    if (exactName.length === 1) return exactName[0];
    const loose = members.filter(m => m.name.toLowerCase() === wanted.toLowerCase());
    if (loose.length === 1) return loose[0];
    if (descriptor.kind === 'personal') {
      fail('BOT_NOT_FOUND', `个人空间没有找到 Bot “${wanted}”。`, 404);
    }
    fail('SPACE_MEMBER_REQUIRED', `Bot “${wanted}” 不是空间 “${descriptor.space.id}” 的成员。`, 403);
  }

  async postMessage(spaceId, input, principal = { kind: 'owner' }) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      fail('INVALID_ARGUMENT', '请求体必须是对象。', 400);
    }
    const uiSkin = this.bridge.getUiPreferences(principal).mcpUiSkin;
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text || text.length > 8000 || text.includes('\0')) {
      fail('INVALID_ARGUMENT', '消息内容必须为 1 到 8000 字符。', 400);
    }
    if (containsSecret(text)) {
      fail('INVALID_ARGUMENT', '消息内容包含敏感凭据，已拒绝写入。', 400);
    }
    const requestId = input.requestId;
    if (typeof requestId !== 'string' || !UUID_V4_RE.test(requestId)) {
      fail('INVALID_ARGUMENT', 'requestId 必须是 UUID v4。', 400);
    }
    let callerName;
    if (input.callerName !== undefined) {
      if (typeof input.callerName !== 'string' || !input.callerName.trim() || input.callerName.trim().length > 60 || input.callerName.includes('\0')) {
        fail('INVALID_ARGUMENT', 'callerName 必须为 1 到 60 字符。', 400);
      }
      callerName = input.callerName.trim();
      if (containsSecret(callerName)) {
        fail('INVALID_ARGUMENT', 'callerName 包含敏感凭据，已拒绝写入。', 400);
      }
    }
    const targetBot = input.targetBot !== undefined ? String(input.targetBot).trim() : undefined;
    if (input.targetBot !== undefined && (!targetBot || targetBot.length > 120)) {
      fail('INVALID_ARGUMENT', 'targetBot 必须为 1 到 120 字符。', 400);
    }

    const desc = await this.resolveSpaceDescriptor(spaceId, { allowInitialize: true });
    let resolvedMember = null;
    if (targetBot !== undefined) {
      resolvedMember = this.resolveSpaceMember(desc, targetBot, principal);
    }

    const reqDigest = digestValue({
      spaceId,
      text,
      targetBot: resolvedMember ? resolvedMember.id : null,
      callerName: callerName || null,
    });

    if (desc.kind === 'personal') {
      const store = this.loadPersonalStore();
      const prior = store.requests[requestId];
      if (prior) {
        if (prior.digest !== reqDigest) {
          fail('TASK_REQUEST_CONFLICT', '此 requestId 已用于另一条空间消息。', 409);
        }
        const members = this.buildMembers(desc, principal);
        const formatted = this.formatMessages(store.messages, members);
        const found = formatted.find(m => m.id === prior.messageId || m.requestId === requestId) || formatted[formatted.length - 1] || null;
        return {
          ok: true,
          view: 'messages',
          uiSkin,
          space: desc.space,
          members,
          posted: found,
          messages: formatted.slice(-50),
          nextSeq: store.messages.length ? store.messages[store.messages.length - 1].seq : Math.max(0, store.nextSeq - 1),
          idempotentReplay: true,
        };
      }

      const seq = store.nextSeq;
      const now = Date.now();
      const record = {
        seq,
        id: 'spacemsg_' + crypto.randomUUID(),
        authorType: callerName ? 'mcp' : 'owner',
        authorId: callerName ? 'mcp' : 'owner',
        authorName: callerName || 'Owner',
        ...(callerName ? { callerName } : {}),
        text,
        createdAt: now,
        requestId,
      };
      store.messages.push(record);
      store.nextSeq = seq + 1;
      store.requests[requestId] = { digest: reqDigest, messageId: record.id, seq };
      this.savePersonalStore(store);
      this.notifySpace('personal');

      const updatedDesc = await this.resolveSpaceDescriptor('personal');
      const members = this.buildMembers(updatedDesc, principal);
      const formatted = this.formatMessages(store.messages.slice(-50), members);
      const posted = formatted.find(m => m.id === record.id) || formatted[formatted.length - 1];
      return {
        ok: true,
        view: 'messages',
        uiSkin,
        space: updatedDesc.space,
        members,
        posted,
        messages: formatted,
        nextSeq: seq,
      };
    }

    // Org Space via orgWorkspaceService
    const metaStore = this.loadOrgMetaStore();
    const priorMeta = metaStore.requests[requestId];
    if (priorMeta && priorMeta.digest !== reqDigest) {
      fail('TASK_REQUEST_CONFLICT', '此 requestId 已用于另一条空间消息。', 409);
    }

    const { org, orgSpace } = desc;
    let receipt;
    if (resolvedMember) {
      receipt = org.send({
        spaceId: orgSpace.id,
        botId: resolvedMember.id,
        mode: 'group',
        text,
        requestId,
      });
    } else {
      const anchorBotId = orgSpace.leaderBotId || orgSpace.memberBotIds?.[0];
      if (!anchorBotId) fail('SPACE_NOT_FOUND', `空间 “${spaceId}” 缺少有效成员。`, 404);
      receipt = org.postMessage({
        spaceId: orgSpace.id,
        botId: anchorBotId,
        text,
        requestId,
      });
    }

    if (receipt?.runId) {
      if (callerName && !metaStore.runs[receipt.runId]) {
        metaStore.runs[receipt.runId] = { callerName, requestId, spaceId: orgSpace.id };
      }
      metaStore.requests[requestId] = { digest: reqDigest, runId: receipt.runId, spaceId: orgSpace.id };
      this.saveOrgMetaStore(metaStore);
    }

    if (!receipt?.duplicate) {
      this.notifySpace(spaceId);
      if (resolvedMember && typeof org.wait === 'function' && receipt?.runId) {
        Promise.resolve(org.wait(receipt.runId)).then(
          () => this.notifySpace(spaceId),
          () => this.notifySpace(spaceId)
        );
      }
    }

    const freshDesc = await this.resolveSpaceDescriptor(spaceId, { allowInitialize: true });
    const rawResult = this.readAllRawMessages(freshDesc);
    const members = this.buildMembers(freshDesc, principal, rawResult.runs || []);
    const allFormatted = this.formatMessages(rawResult.messages, members);
    const matchingIdx = rawResult.messages.findIndex(m => m.runId === receipt.runId || m.requestId === requestId);
    const posted = matchingIdx >= 0 ? allFormatted[matchingIdx] : allFormatted[allFormatted.length - 1] || null;

    return {
      ok: true,
      view: 'messages',
      uiSkin,
      space: freshDesc.space,
      members,
      posted,
      messages: allFormatted.slice(-50),
      nextSeq: rawResult.headSeq,
      ...(receipt?.duplicate ? { idempotentReplay: true } : {}),
    };
  }

  async assertSpaceMember(spaceId, botId) {
    const desc = await this.resolveSpaceDescriptor(spaceId, { allowInitialize: true });
    if (desc.kind === 'personal') return desc;
    if (!desc.orgSpace?.memberBotIds?.includes(botId)) {
      fail('SPACE_MEMBER_REQUIRED', `Bot “${botId}” 不属于空间 “${spaceId}”。`, 403);
    }
    return desc;
  }

  async dispatchInSpace(spaceId, body, principal = { kind: 'owner' }, headers = {}) {
    const desc = await this.resolveSpaceDescriptor(spaceId, { allowInitialize: true });
    const uiSkin = this.bridge.getUiPreferences(principal).mcpUiSkin;
    const { waitSeconds: _ignoredWait, ...dispatchBody } = body || {};
    const task = await this.bridge.dispatch({ ...dispatchBody, spaceId: desc.space.id }, principal, headers);
    const normalizedTask = sanitizeSpaceTask(task);
    const members = this.buildMembers(desc, principal);
    const tasks = this.tasksForSpace(desc.space.id, { limit: 50 }, principal);
    const mergedTasks = tasks.some(t => t.id === normalizedTask.id)
      ? tasks
      : [normalizedTask, ...tasks].slice(0, 50);

    return {
      ok: true,
      view: 'tasks',
      uiSkin,
      space: desc.space,
      members,
      task: normalizedTask,
      tasks: mergedTasks,
    };
  }

  async searchKnowledge(spaceId, query = '', principal = { kind: 'owner' }) {
    const uiSkin = this.bridge.getUiPreferences(principal).mcpUiSkin;
    const desc = await this.resolveSpaceDescriptor(spaceId, { allowInitialize: true });
    const trimmed = typeof query === 'string' ? query.trim() : '';
    const pages = await this.searchKnowledgeForSpace(spaceId, trimmed, { limit: 50 });
    return {
      ok: true,
      view: 'wiki',
      uiSkin,
      space: desc.space,
      query: trimmed,
      pages,
    };
  }

  async readKnowledgePage(spaceId, id, principal = { kind: 'owner' }) {
    const uiSkin = this.bridge.getUiPreferences(principal).mcpUiSkin;
    const desc = await this.resolveSpaceDescriptor(spaceId, { allowInitialize: true });
    const page = await this.readKnowledgePageForSpace(spaceId, id);
    return {
      ok: true,
      view: 'wiki',
      uiSkin,
      space: desc.space,
      page,
    };
  }

  close() {
    this.notifyAll();
  }
}

module.exports = {
  CliBridgeSpaces,
  parseAndRelabelMentions,
  splitCodeSegments,
  sanitizeSpaceTask,
  summarizeWikiPage,
};
