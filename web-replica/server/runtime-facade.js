'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { Store, safeName, VERSION: STORE_VERSION } = require('../../src/store');
const { mergeTaskResults } = require('../../src/state');
const { Config, mask } = require('../../src/config');
const { KeyStore } = require('../../src/keys');
const { StudioVaults } = require('../../src/studio-vaults');
const skillCenter = require('../../src/skill-center');
const { CliBridgeSpaces, parseAndRelabelMentions, sanitizeSpaceTask } = require('../../src/cli-bridge-spaces');
const cliBridgeClient = require('../../src/cli-bridge-client');
const llm = require('../../src/llm');
const tasksMod = require('../../src/tasks');
const botHealthViews = require('../../src/bot-health-views');
const { BotHealthCenter } = require('../../src/bot-health-center');
const casSubstrateMod = require('../../src/unified-cas-pack-substrate');
const slotBusMod = require('../../src/plugin-slot-bus');
const mcpUiResolverMod = require('../../src/mcp-ui-pack-resolver');
const slotHostMod = require('../../src/sandboxed-slot-host');
const slotBridgeMod = require('../../src/sandboxed-slot-bridge');
const { BotCreationService } = require('../../src/bot-creation-service');
const botScope = require('../../src/bot-scope');
const botRoleLabels = require('../../src/bot-role-labels');

const { validBotId } = require('../../src/persistence');
const { normalize: normalizeBoardCanvas } = require('../../src/board-layout');
const { normalizeSidebarPreferences } = require('../../src/sidebar-preferences');
const {
  normalizePersonalMemory,
  preparePersonalMemoryForSave,
  acknowledgePersonalMemoryCommit,
  applyPersonalMemory,
} = require('../../src/personal-memory');
const { pruneMarketInstalled } = require('../../src/market-installed');
const { redactSecrets } = require('../../src/secret-redactor');
const {
  verifyOwner,
  sealOwner,
  readProfileMarker,
  PROFILE_SCHEMA,
} = require('../../src/profile-owner-integrity');
const { availableForRoster, forExecutor } = require('../../renderer/openbot-agent-avatars');
const { characters: CHARACTERS } = require('../../renderer/openbot-characters');
const { BUILTIN_PACK_META, renderBuiltinSlotHtml } = require('./builtin-slot-pack');

const COMPANION_ART = CHARACTERS.map((c) => `pal-${c.id}`);
const SECRET_FIELD_RE = /^(?:api[_-]?key|token|secret|password|passwd|passphrase|credential|authorization|cookie|privateKey)$/i;

function makeErr(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function redactText(value, extraSecret = '') {
  if (typeof value !== 'string' || !value) return '';
  let out = redactSecrets(value).text;
  if (extraSecret) out = out.split(String(extraSecret)).join('[REDACTED]');
  return out;
}

function scrubDeep(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return redactText(value);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_FIELD_RE.test(k)) {
      if (typeof v === 'string' && v) {
        out[`has${k[0].toUpperCase()}${k.slice(1)}`] = true;
      }
      continue;
    }
    out[k] = scrubDeep(v, depth + 1);
  }
  return out;
}

function unwrapTasksDoc(raw) {
  if (!raw) return { kind: 'empty', tasks: [] };
  if (Array.isArray(raw)) return { kind: 'array', tasks: raw };
  if (raw.schema === 'openbot.owner-store/1' && raw.payload && Array.isArray(raw.payload.tasks)) {
    return { kind: 'owner-envelope', envelope: raw, tasks: raw.payload.tasks };
  }
  if (Array.isArray(raw.tasks)) return { kind: 'wrapped', doc: raw, tasks: raw.tasks };
  return { kind: 'empty', tasks: [] };
}

class RuntimeFacade {
  constructor(options = {}) {
    if (!options.dataDir) throw new Error('RuntimeFacade requires dataDir');
    this.dataDir = path.resolve(options.dataDir);
    this.runtimeRoot = path.resolve(options.runtimeRoot || path.dirname(this.dataDir));
    this.repoRoot = path.resolve(options.repoRoot || path.resolve(__dirname, '../..'));
    this.governor = options.governor;
    this.sseHub = options.sseHub;
    this.testEchoLlm = Boolean(options.testEchoLlm);
    this.standaloneNativeHandoff = typeof options.standaloneNativeHandoff==='function' ? options.standaloneNativeHandoff : null;
    this.standaloneNativeReadiness = typeof options.standaloneNativeReadiness==='function' ? options.standaloneNativeReadiness : null;

    this.packsRoot = path.join(this.runtimeRoot, 'packs');
    this.stateRoot = path.join(this.runtimeRoot, 'plugin-state');

    this.store = new Store(this.dataDir);
    this.healthCenter = new BotHealthCenter(this.dataDir);
    this.casSubstrate = casSubstrateMod.createUnifiedCasPackSubstrate({
      packsRoot: this.packsRoot,
      stateRoot: this.stateRoot,
    });
    this.mcpUiResolver = mcpUiResolverMod.createMcpUiPackResolver({
      packsRoot: path.join(this.packsRoot, 'mcp-ui'),
    });
    this.slotBus = slotBusMod.createPluginSlotBus();
    this.slotHost = slotHostMod.createSandboxedSlotHost({
      approvedGrants: {
        [BUILTIN_PACK_META.packId]: {
          [BUILTIN_PACK_META.slotId]: [...BUILTIN_PACK_META.permissions],
        },
      },
      themeProvider: () => ({ theme: 'light', skin: this.getUiPrefs().mcpUiSkin }),
      workspaceSummaryProvider: () => this.getHealthCounts(),
      onToast: ({ message, tone }) => {
        this.sseHub?.publish({ topic: 'slot.toast', payload: { message, tone } });
      },
    });

    this.activeRuns = new Map();
    this._botsMutationQueue = Promise.resolve();
    this._tasksMutationQueue = Promise.resolve();
    this._spacesMutationQueue = Promise.resolve();
    this._registerBuiltinL2Card();
  }

  _enqueueMutation(queueKey, fn) {
    const prev = this[queueKey] || Promise.resolve();
    const run = prev.catch(() => {}).then(() => fn());
    this[queueKey] = run.catch(() => {});
    return run;
  }

  _registerBuiltinL2Card() {
    try {
      this.slotBus.registerSlotProvider({
        pluginId: 'botstudio-web-core',
        slotId: 'right-pane',
        provider: () => {
          const counts = this.getHealthCounts();
          return {
            id: 'web-runtime-status',
            title: 'Web 运行时摘要',
            status: this.governor?.mode === 'FENCED_READONLY' ? 'warn' : 'ok',
            summary: `模式 ${this.governor?.mode || 'UNKNOWN'} · ${counts.botCount} 个机器人 · ${counts.spaceCount} 个空间`,
            badge: this.governor?.mode || 'ISOLATED_PROFILE',
            metrics: [
              { label: 'Bots', value: String(counts.botCount), tone: 'neutral' },
              { label: 'Spaces', value: String(counts.spaceCount), tone: 'neutral' },
            ],
          };
        },
      });
    } catch (_) {}
  }

  async init() {
    return true;
  }

  isBridgeProxy() {
    return this.governor?.mode === 'LIVE_BRIDGE_PROXY';
  }

  getBridgeClient() {
    return cliBridgeClient.resolveClient({ home: this.dataDir });
  }

  getConfig() {
    return new Config(this.dataDir);
  }

  getKeyStore() {
    return new KeyStore({
      dir: this.dataDir,
      passphrase: process.env.OPENBOT_KEYS_PASSPHRASE || '',
    });
  }

  getUiPrefs() {
    const cfg = this.getConfig();
    const rawUi = cfg.data && typeof cfg.data.webUi === 'object' && cfg.data.webUi ? cfg.data.webUi : {};
    const state = this.readBotsDocRaw() || {};
    return {
      theme: rawUi.theme === 'dark' ? 'dark' : 'light',
      mcpUiSkin: ['studio', 'kimi', 'rail', 'terminal'].includes(rawUi.mcpUiSkin) ? rawUi.mcpUiSkin : 'studio',
      showProgress: state.showProgress !== false,
      showToolDetails: state.showToolDetails === true,
      companionMode: ['quiet', 'natural', 'lively'].includes(state.companionMode) ? state.companionMode : 'natural',
      chatHistorySide: state.chatHistorySide === 'right' ? 'right' : 'left',
    };
  }

  readBotsDocRaw() {
    const file = path.join(this.dataDir, 'bots.json');
    const disk = this.governor.readFileWithHash(file);
    if (!disk.exists || !disk.data || !Array.isArray(disk.data.bots)) return null;
    const loaded = this.store.load();
    return loaded;
  }

  readBotsDocWithHash() {
    const file = path.join(this.dataDir, 'bots.json');
    const disk = this.governor.readFileWithHash(file);
    const state = this.readBotsDocRaw() || {
      version: STORE_VERSION,
      bots: [],
      activeId: null,
      primaryBotId: null,
      hiddenBotIds: [],
      shared: { files: [], skills: [] },
    };
    return { state, sha256: disk.exists ? disk.sha256 : null, exists: disk.exists };
  }

  _buildCanonicalBotsPayload(nextState, previousDiskBots) {
    const prevMap = new Map((previousDiskBots || []).map((b) => [b.id, b]));
    const bots = (nextState.bots || []).map((bot) => {
      if (!bot || !validBotId(bot.id)) throw makeErr(400, 'INVALID_BOT_ID', '机器人 ID 无效');
      const prepared = { ...bot };
      if (bot.memory !== undefined) {
        const mem = preparePersonalMemoryForSave(bot.memory, prevMap.get(bot.id)?.memory, bot.id);
        if (mem !== undefined) prepared.memory = mem;
      }
      if (Object.hasOwn(bot, 'tags')) prepared.tags = botScope.normalizeTags(bot.tags);
      if (Object.hasOwn(bot, 'roleLabelOverrides')) {
        prepared.roleLabelOverrides = botRoleLabels.normalizeRoleLabels(bot.roleLabelOverrides);
      }
      return prepared;
    });

    const ids = new Set(bots.map((b) => b.id));
    if (ids.size !== bots.length) throw makeErr(400, 'DUPLICATE_BOT_ID', '机器人 ID 重复');

    const payload = {
      version: STORE_VERSION,
      savedAt: Date.now(),
      agentWorkspaceRevision: Number.isSafeInteger(nextState.agentWorkspaceRevision) ? nextState.agentWorkspaceRevision : 0,
      ownerSettingsRevision: Number.isSafeInteger(nextState.ownerSettingsRevision) ? nextState.ownerSettingsRevision : 0,
      settingsPreferencesRevision: Number.isSafeInteger(nextState.settingsPreferencesRevision) ? nextState.settingsPreferencesRevision : 0,
      marketInstalled: pruneMarketInstalled(nextState.marketInstalled, bots),
      bots,
      activeId: ids.has(nextState.activeId) ? nextState.activeId : (bots[0]?.id || null),
      primaryBotId: ids.has(nextState.primaryBotId) ? nextState.primaryBotId : (bots[0]?.id || null),
      botMode: botScope.mode(nextState),
      activeSpaceId: validBotId(nextState.activeSpaceId) ? nextState.activeSpaceId : '',
      orgMinimal: botScope.mode(nextState) === 'jarvis',
      orgPreviousActiveId: ids.has(nextState.orgPreviousActiveId) ? nextState.orgPreviousActiveId : null,
      hiddenBotIds: botScope.normalizeHiddenBotIds({ ...nextState, bots }),
      showProgress: nextState.showProgress !== false,
      showBotInteractions: nextState.showBotInteractions !== false,
      showToolDetails: nextState.showToolDetails === true,
      developerMode: nextState.developerMode === true,
      chatHistorySide: nextState.chatHistorySide === 'right' ? 'right' : 'left',
      companionMode: ['quiet', 'natural', 'lively'].includes(nextState.companionMode) ? nextState.companionMode : 'natural',
      configOpen: nextState.configOpen !== false,
      view: ['chat', 'space', 'board'].includes(nextState.view) ? nextState.view : 'chat',
      boardLayout: nextState.boardLayout === 'stack' ? 'stack' : 'grid',
      botRoleLabels: botRoleLabels.normalizeRoleLabels(nextState.botRoleLabels),
      ...normalizeSidebarPreferences(nextState),
      boardDrafts: Object.fromEntries(
        bots
          .filter((b) => nextState.boardDrafts && Object.hasOwn(nextState.boardDrafts, b.id) && typeof nextState.boardDrafts[b.id] === 'string')
          .map((b) => [b.id, nextState.boardDrafts[b.id]])
      ),
      boardCanvas: normalizeBoardCanvas(nextState.boardCanvas, bots.map((b) => b.id)),
      shared: nextState.shared || { files: [], skills: [] },
    };
    return payload;
  }

  async mutateBotsState(mutator, { minBotCount } = {}) {
    return this._enqueueMutation('_botsMutationQueue', async () => {
      this.governor.assertWritable();
      const { state, sha256 } = this.readBotsDocWithHash();
      const prevCount = state.bots.length;
      const prevBots = state.bots;
      const nextState = await mutator(structuredClone(state));
      const payload = this._buildCanonicalBotsPayload(nextState, prevBots);
      const effectiveMin = Number.isFinite(minBotCount) ? minBotCount : (prevCount > 0 ? 1 : 0);
      await this.governor.writeBotsState(payload, {
        expectedSha256: sha256,
        minBotCount: effectiveMin,
      });
      for (const bot of payload.bots) {
        if (bot.memory) acknowledgePersonalMemoryCommit(bot.memory);
      }
      return payload;
    });
  }

  _isBotRunning(botId) {
    for (const run of this.activeRuns.values()) {
      if (run.botId === botId && !run.finished) return true;
    }
    return false;
  }

  projectBotSummary(bot, state = {}) {
    const msgs = Array.isArray(bot.messages) ? bot.messages : [];
    const last = msgs.length ? msgs[msgs.length - 1] : null;
    const lastText = last ? redactText(String(last.text ?? last.content ?? '')).replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    const hiddenSet = new Set(Array.isArray(state.hiddenBotIds) ? state.hiddenBotIds : []);
    return {
      id: bot.id,
      name: String(bot.name || bot.id),
      avatar: String(bot.avatar || ''),
      color: String(bot.color || '#5b8cff'),
      persona: redactText(String(bot.persona || '')).slice(0, 160),
      model: String(bot.model || ''),
      harness: String(bot.harness || 'dsh'),
      providerId: String(bot.providerId || ''),
      isPrimary: state.primaryBotId ? bot.id === state.primaryBotId : false,
      hidden: hiddenSet.has(bot.id),
      tags: Array.isArray(bot.tags) ? bot.tags : [],
      messageCount: msgs.length,
      lastMessagePreview: lastText,
      fileCount: Array.isArray(bot.files) ? bot.files.length : 0,
      skillCount: Array.isArray(bot.skills) ? bot.skills.length : 0,
      running: Boolean(bot.running) || this._isBotRunning(bot.id),
      unreadCount: 0,
      toolsEnabled: bot.toolsEnabled === true,
      createdAt: Number.isFinite(bot.createdAt) ? bot.createdAt : 0,
    };
  }

  sanitizeBotDetail(bot, state = {}) {
    const summary = this.projectBotSummary(bot, state);
    const rawMsgs = Array.isArray(bot.messages) ? bot.messages : [];
    const messages = rawMsgs.map((m, idx) => {
      const text = redactText(String(m?.text ?? m?.content ?? ''));
      return {
        id: m?.id || `msg_${bot.id}_${idx}`,
        role: m?.role === 'user' ? 'user' : 'assistant',
        text,
        content: text,
        ts: Number.isFinite(m?.ts) ? m.ts : 0,
        ...(m?.kind ? { kind: String(m.kind) } : {}),
        ...(m?.taskId ? { taskId: String(m.taskId) } : {}),
        ...(m?.agent ? { agent: String(m.agent) } : {}),
        ...(m?.model ? { model: String(m.model) } : {}),
        ...(m?.runId ? { runId: String(m.runId) } : {}),
      };
    });

    const diskFiles = [];
    try {
      const dir = this.store.spaceDir(bot.id);
      if (fs.existsSync(dir)) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || entry.name.startsWith('.')) continue;
          const st = fs.statSync(path.join(dir, entry.name));
          diskFiles.push({ name: entry.name, size: st.size, updatedAt: st.mtimeMs });
        }
      }
    } catch (_) {}

    const metaFiles = Array.isArray(bot.files) ? bot.files.map((f) => scrubDeep(f)) : [];
    const mergedFiles = diskFiles.length ? diskFiles : metaFiles;

    const skills = Array.isArray(bot.skills)
      ? bot.skills.map((s) => ({
          id: String(s?.id || s?.slug || s?.name || ''),
          slug: String(s?.slug || s?.name || ''),
          name: String(s?.name || s?.slug || ''),
          desc: redactText(String(s?.desc || s?.summary || '')),
          enabled: s?.enabled !== false,
        }))
      : [];

    const memProfile = redactText(String(bot.memory?.profile || ''));
    const memJournal = Array.isArray(bot.memory?.journal)
      ? bot.memory.journal.slice(-20).map((j) => ({
          text: redactText(String(j?.text ?? j ?? '')),
          ts: Number.isFinite(j?.ts) ? j.ts : null,
        }))
      : [];

    return {
      ...summary,
      persona: redactText(String(bot.persona || '')),
      messages,
      files: mergedFiles,
      skills,
      memorySummary: memProfile ? memProfile.slice(0, 240) : (memJournal[0]?.text?.slice(0, 240) || ''),
      memory: { profile: memProfile, journal: memJournal },
      shared: {
        files: Array.isArray(state.shared?.files) ? state.shared.files.map((f) => scrubDeep(f)) : [],
        skills: Array.isArray(state.shared?.skills) ? state.shared.skills.map((s) => scrubDeep(s)) : [],
      },
      settings: {
        temperature: Number.isFinite(bot.temperature) ? bot.temperature : 0.7,
        toolsEnabled: bot.toolsEnabled === true,
        supervisionEnabled: bot.supervisionEnabled === true,
        containerEnabled: bot.containerEnabled === true,
        executionLocation: String(bot.executionLocation || 'local'),
        harness: String(bot.harness || 'dsh'),
        providerId: String(bot.providerId || ''),
        model: String(bot.model || ''),
        channels: {
          telegram: {
            connected: Boolean(bot.channels?.telegram?.connected),
            hasToken: Boolean(bot.channels?.telegram?.token),
          },
        },
      },
    };
  }

  readOrganizationSpaces() {
    const file = path.join(this.dataDir, 'org-workspaces', 'organization-memory.json');
    if (!fs.existsSync(file)) return [];
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) return [];
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(doc?.organization?.spaces) ? doc.organization.spaces : [];
    } catch (_) {
      return [];
    }
  }

  listLocalSpaces() {
    const { state } = this.readBotsDocWithHash();
    const personalMsgs = this._readPersonalSpaceMessages().messages;
    const orgSpaces = this.readOrganizationSpaces();
    const convDoc = this._readOrgConversations();
    const spaces = [
      {
        id: 'personal',
        name: '个人空间',
        kind: 'personal',
        description: '本地个人空间与所有可用桌面 Bot',
        leaderBotId: state.primaryBotId || state.bots[0]?.id || null,
        memberCount: state.bots.length,
        messageCount: personalMsgs.length,
        memberBotIds: state.bots.map((b) => b.id),
      },
    ];
    for (const s of orgSpaces) {
      if (!s || !s.id) continue;
      const convId = s.groupConversationId || `group:${s.id}`;
      const conv = convDoc?.conversations?.find((c) => c.id === convId || c.spaceId === s.id);
      spaces.push({
        id: s.id,
        name: String(s.name || s.id),
        kind: 'org',
        description: String(s.description || ''),
        leaderBotId: s.leaderBotId || null,
        memberCount: Array.isArray(s.memberBotIds) ? s.memberBotIds.length : 0,
        memberBotIds: Array.isArray(s.memberBotIds) ? s.memberBotIds : [],
        messageCount: Array.isArray(conv?.messages) ? conv.messages.length : 0,
      });
    }
    return spaces;
  }

  _readPersonalSpaceMessages() {
    const file = path.join(this.dataDir, 'cli-bridge', 'personal-space-messages.json');
    const disk = this.governor.readFileWithHash(file);
    if (!disk.exists || !disk.data || !Array.isArray(disk.data.messages)) {
      return { file, sha256: disk.exists ? disk.sha256 : null, version: 1, nextSeq: 1, messages: [], requests: {} };
    }
    const messages = disk.data.messages.filter((m) => m && typeof m === 'object');
    const maxSeq = messages.reduce((acc, m) => Math.max(acc, Number(m.seq) || 0), 0);
    return {
      file,
      sha256: disk.sha256,
      version: 1,
      nextSeq: Number.isInteger(disk.data.nextSeq) && disk.data.nextSeq > maxSeq ? disk.data.nextSeq : maxSeq + 1,
      messages,
      requests: disk.data.requests && typeof disk.data.requests === 'object' ? disk.data.requests : {},
    };
  }

  _readOrgConversations() {
    const file = path.join(this.dataDir, 'org-workspaces', 'conversations.json');
    if (!fs.existsSync(file)) return null;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) {
      return null;
    }
  }

  getHealthCounts() {
    const state = this.readBotsDocRaw();
    const botCount = Array.isArray(state?.bots) ? state.bots.length : 0;
    const spaceCount = this.listLocalSpaces().length;
    return { botCount, spaceCount };
  }

  getSessionSummary() {
    const state = this.readBotsDocRaw();
    const spaces = this.listLocalSpaces();
    return {
      activeBotId: state?.activeId || state?.bots?.[0]?.id || null,
      activeSpaceId: state?.activeSpaceId || spaces[0]?.id || 'personal',
    };
  }

  readTasksWithHash() {
    const file = path.join(this.dataDir, 'tasks.json');
    const disk = this.governor.readFileWithHash(file);
    const unwrapped = unwrapTasksDoc(disk.exists ? disk.data : null);
    return { file, sha256: disk.exists ? disk.sha256 : null, ...unwrapped };
  }

  async writeTasksWithGovernor(nextTasks) {
    return this.mutateTasksWithGovernor(() => nextTasks);
  }

  async mutateTasksWithGovernor(mutator) {
    return this._enqueueMutation('_tasksMutationQueue', async () => {
      this.governor.assertWritable();
      const current = this.readTasksWithHash();
      const nextTasks = await mutator(structuredClone(current.tasks), current);
      // A replay can return a response without changing the owner revision.
      if (nextTasks === null) return current.tasks;
      let docToWrite;
      if (current.kind === 'owner-envelope') {
        const payload = { version: 1, tasks: nextTasks };
        docToWrite = sealOwner(
          'taskboard',
          current.envelope.incarnation,
          current.envelope.revision + 1,
          payload
        );
      } else if (current.kind === 'array') {
        docToWrite = nextTasks;
      } else {
        docToWrite = { version: 1, tasks: nextTasks };
      }
      await this.governor.writeJsonAtomic(current.file, docToWrite, {
        expectedSha256: current.sha256,
      });
      return nextTasks;
    });
  }

  runWithSpaceLock(fn) {
    return this._enqueueMutation('_spacesMutationQueue', fn);
  }

  pickNextAvatar(bots, requestedAvatar) {
    if (typeof requestedAvatar === 'string' && requestedAvatar.trim()) {
      return requestedAvatar.trim();
    }
    return availableForRoster(bots || [], forExecutor('dsh'), COMPANION_ART);
  }
}

function createRuntimeFacade(options) {
  return new RuntimeFacade(options);
}

module.exports = {
  RuntimeFacade,
  createRuntimeFacade,
  makeErr,
  sha256Hex,
  redactText,
  scrubDeep,
  mergeTaskResults,
  skillCenter,
  parseAndRelabelMentions,
  sanitizeSpaceTask,
  llm,
  tasksMod,
  botHealthViews,
  slotHostMod,
  slotBridgeMod,
  BotCreationService,
  safeName,
  validBotId,
  applyPersonalMemory,
  readProfileMarker,
  verifyOwner,
  PROFILE_SCHEMA,
};
