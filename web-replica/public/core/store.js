import { GOVERNOR_MODES, SSE_TOPICS } from '/shared/contract.js';

const VALID_VIEWS = new Set(['chat', 'space', 'matrix']);
const VALID_TABS = new Set(['bot', 'tasks', 'skills', 'health', 'slot']);
const VALID_SKINS = new Set(['studio', 'kimi', 'rail', 'terminal']);

function readStorage(key, fallback) {
  try {
    const val = window.localStorage.getItem(key);
    return val !== null ? val : fallback;
  } catch (_) {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch (_) {}
}

function normalizeList(res, key) {
  if (Array.isArray(res)) return res;
  if (res && Array.isArray(res[key])) return res[key];
  if (res && Array.isArray(res.items)) return res.items;
  return [];
}

function applyThemeDom(theme) {
  document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
}

function applySkinDom(skin) {
  document.documentElement.dataset.skin = VALID_SKINS.has(skin) ? skin : 'studio';
}

export function createStore(transport) {
  const initialTheme = readStorage('bs_web_theme', 'light') === 'dark' ? 'dark' : 'light';
  const savedSkin = readStorage('bs_web_skin', 'studio');
  const initialSkin = VALID_SKINS.has(savedSkin) ? savedSkin : 'studio';

  applyThemeDom(initialTheme);
  applySkinDom(initialSkin);

  let toastSeq = 0;
  const listeners = new Set();

  const state = {
    bots: [],
    activeBotId: null,
    activeBotDetail: null,
    botMessages: new Map(),
    spaces: [],
    activeSpaceId: null,
    activeSpaceMessages: [],
    tasks: [],
    skills: [],
    skillsCatalog: null,
    health: null,
    vaults: [],
    activeVaultId: null,
    config: null,
    casPacks: [],
    casSlots: [],
    governorStatus: null,
    controlPlane: null,
    activeView: 'chat',
    rightPaneOpen: false,
    activeTab: 'bot',
    theme: initialTheme,
    mcpUiSkin: initialSkin,
    drafts: new Map(),
    runs: new Map(),
    toasts: [],
    settingsOpen: false,
    settingsCategory: 'general',
    fencedBanner: null,
    sseConnected: false,
    loading: false,
  };

  function emit() {
    for (const fn of listeners) {
      try {
        fn(state);
      } catch (_) {}
    }
  }

  function setState(patch) {
    if (!patch || typeof patch !== 'object') return;
    Object.assign(state, patch);
    emit();
  }

  function getState() {
    return state;
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function toast(message, tone = 'info', durationMs = 3600) {
    const id = `toast_${++toastSeq}`;
    const next = { id, message: String(message || ''), tone, ts: Date.now() };
    state.toasts = [...state.toasts.slice(-4), next];
    emit();
    if (durationMs > 0) {
      setTimeout(() => {
        state.toasts = state.toasts.filter((t) => t.id !== id);
        emit();
      }, durationMs);
    }
    return id;
  }

  function updateFencedFromGovernor(gov) {
    if (!gov || typeof gov !== 'object') return;
    const mode = gov.mode || state.governorStatus?.mode || null;
    if (mode === GOVERNOR_MODES.FENCED_READONLY || gov.readonly === true) {
      state.fencedBanner = {
        active: true,
        mode: GOVERNOR_MODES.FENCED_READONLY,
        reason: gov.fenceReason || gov.reason || '当前处于受保护只读模式（FENCED_READONLY），写入操作已拦截。',
      };
    } else {
      state.fencedBanner = null;
    }
  }

  function handleApiError(err, fallbackMsg) {
    if (err?.status === 423 || err?.code === 'FENCED_READONLY') {
      state.fencedBanner = {
        active: true,
        mode: GOVERNOR_MODES.FENCED_READONLY,
        reason: err.message || '数据目录已进入只读围栏，已阻止写入。',
      };
      emit();
      toast(state.fencedBanner.reason, 'warning', 5000);
      return;
    }
    toast(err?.message || fallbackMsg || '操作失败', 'error', 4200);
  }

  function getBotMessages(botId) {
    if (!botId) return [];
    if (state.botMessages.has(botId)) return state.botMessages.get(botId);
    if (state.activeBotDetail && state.activeBotDetail.id === botId && Array.isArray(state.activeBotDetail.messages)) {
      return state.activeBotDetail.messages;
    }
    return [];
  }

  function setBotMessages(botId, messages) {
    const list = Array.isArray(messages) ? messages : [];
    state.botMessages.set(botId, list);
    if (state.activeBotDetail && state.activeBotDetail.id === botId) {
      state.activeBotDetail = { ...state.activeBotDetail, messages: list };
    }
  }

  function getActiveRunForBot(botId) {
    if (!botId) return null;
    for (const run of state.runs.values()) {
      if (run.botId === botId && (run.status === 'starting' || run.status === 'streaming')) {
        return run;
      }
    }
    return null;
  }

  function setDraft(botId, text) {
    if (!botId) return;
    state.drafts.set(botId, String(text ?? ''));
  }

  function getDraft(botId) {
    if (!botId) return '';
    return state.drafts.get(botId) || '';
  }

  function setView(view) {
    if (!VALID_VIEWS.has(view) || state.activeView === view) return;
    state.activeView = view;
    emit();
  }

  function setTheme(theme) {
    const normalized = theme === 'dark' ? 'dark' : 'light';
    state.theme = normalized;
    applyThemeDom(normalized);
    writeStorage('bs_web_theme', normalized);
    emit();
  }

  function setSkin(skin) {
    if (!VALID_SKINS.has(skin)) return;
    state.mcpUiSkin = skin;
    applySkinDom(skin);
    writeStorage('bs_web_skin', skin);
    emit();
  }

  function setTab(tab) {
    if (!VALID_TABS.has(tab)) return;
    state.activeTab = tab;
    state.rightPaneOpen = true;
    emit();
  }

  function toggleRightPane(open) {
    const next = typeof open === 'boolean' ? open : !state.rightPaneOpen;
    state.rightPaneOpen = next;
    emit();
  }

  function openSettings(category = 'general') {
    state.settingsOpen = true;
    if (category) state.settingsCategory = category;
    emit();
    if (!state.controlPlane || category === 'control-plane') {
      transport.getControlPlaneOverview({ limit: 20 })
        .then((res) => { state.controlPlane = res; emit(); })
        .catch(() => {});
    }
  }

  function closeSettings() {
    if (!state.settingsOpen) return;
    state.settingsOpen = false;
    emit();
  }

  async function selectBot(botId) {
    if (!botId) return null;
    state.activeBotId = botId;
    emit();
    try {
      const res = await transport.getBot(botId);
      const detail = res?.bot || res;
      if (detail && detail.id) {
        if (state.activeBotId === botId) {
          state.activeBotDetail = detail;
        }
        if (Array.isArray(detail.messages)) {
          setBotMessages(detail.id, detail.messages);
        }
        emit();
        return detail;
      }
    } catch (err) {
      handleApiError(err, '加载机器人详情失败');
    }
    return null;
  }

  async function selectSpace(spaceId) {
    if (!spaceId) return [];
    state.activeSpaceId = spaceId;
    emit();
    try {
      const res = await transport.listSpaceMessages(spaceId);
      const msgs = normalizeList(res, 'messages');
      if (state.activeSpaceId === spaceId) {
        state.activeSpaceMessages = msgs;
        emit();
      }
      return msgs;
    } catch (err) {
      handleApiError(err, '加载空间消息失败');
      return [];
    }
  }

  async function sendChat(botId, text, opts = {}) {
    const targetId = botId || state.activeBotId;
    const cleanText = String(text || '').trim();
    if (!targetId || !cleanText) return null;

    const userMsg = {
      id: `local_u_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      role: 'user',
      content: cleanText,
      ts: Date.now(),
    };
    const prev = getBotMessages(targetId);
    setBotMessages(targetId, [...prev, userMsg]);
    state.drafts.set(targetId, '');
    emit();

    try {
      const res = await transport.startChat(targetId, { text: cleanText, requestId: userMsg.id, ...opts });
      const runId = res?.runId;
      if (runId) {
        const existing = state.runs.get(runId);
        if (!existing) {
          state.runs.set(runId, {
            runId,
            botId: targetId,
            status: 'starting',
            accumulated: '',
            messageId: res.messageId || `msg_${runId}`,
          });
        }
        state.bots = state.bots.map((b) => (b.id === targetId ? { ...b, running: true } : b));
        emit();
      }
      return res;
    } catch (err) {
      handleApiError(err, '发送消息失败');
      throw err;
    }
  }

  async function abortRun(runId) {
    if (!runId) return null;
    try {
      const res = await transport.abortRun(runId);
      const run = state.runs.get(runId);
      if (run) {
        run.status = 'aborted';
        state.bots = state.bots.map((b) => (b.id === run.botId ? { ...b, running: false } : b));
        emit();
      }
      return res;
    } catch (err) {
      handleApiError(err, '停止生成失败');
      return null;
    }
  }

  async function renameBot(botId, name) {
    const clean = String(name || '').trim();
    if (!botId || clean.length < 1 || clean.length > 20) {
      toast('名称长度需在 1 到 20 个字符之间', 'warning');
      return null;
    }
    return updateBot(botId, { name: clean });
  }

  async function updateBot(botId, patch) {
    if (!botId) return null;
    try {
      const res = await transport.updateBot(botId, patch);
      const updated = res?.bot || res;
      if (updated && updated.id) {
        state.bots = state.bots.map((b) => (b.id === updated.id ? { ...b, ...updated } : b));
        if (state.activeBotDetail?.id === updated.id) {
          state.activeBotDetail = { ...state.activeBotDetail, ...updated };
        }
        emit();
      }
      return updated;
    } catch (err) {
      handleApiError(err, '更新机器人失败');
      throw err;
    }
  }

  async function createBot(payload) {
    try {
      const res = await transport.createBot(payload);
      const created = res?.bot || res;
      if (created && created.id) {
        state.bots = [...state.bots, created];
        emit();
        await selectBot(created.id);
        toast(`已创建机器人「${created.name || created.id}」`, 'success');
      }
      return created;
    } catch (err) {
      handleApiError(err, '创建机器人失败');
      throw err;
    }
  }

  async function deleteBot(botId) {
    if (!botId) return false;
    try {
      await transport.deleteBot(botId);
      state.bots = state.bots.filter((b) => b.id !== botId);
      state.botMessages.delete(botId);
      state.drafts.delete(botId);
      if (state.activeBotId === botId) {
        const nextId = state.bots[0]?.id || null;
        state.activeBotId = nextId;
        state.activeBotDetail = null;
        if (nextId) await selectBot(nextId);
      }
      emit();
      toast('机器人已删除', 'info');
      return true;
    } catch (err) {
      handleApiError(err, '删除机器人失败');
      return false;
    }
  }

  const workingTask = task => /^(queued|pending|running|in_progress|working|active|dispatched)$/i.test(task?.status || '');
  const watchedTasks = new Set();
  function watchHostedTask(task) {
    if (!task?.id || !workingTask(task) || watchedTasks.has(task.id)) return;
    watchedTasks.add(task.id);
    const deadline = Date.now() + 120000;
    const poll = async () => {
      const existing = state.tasks.find(row => row.id === task.id);
      if (Date.now() >= deadline || !workingTask(existing)) { watchedTasks.delete(task.id); return; }
      if (state.governorStatus?.mode && state.governorStatus.mode !== 'LIVE_BRIDGE_PROXY') { watchedTasks.delete(task.id); return; }
      let nextDelay = 600;
      try {
        const { task: current } = await transport.getTask(task.id);
        const previous = state.tasks.find(row => row.id === task.id);
        // A late poll must not override a newer terminal response or SSE.
        if (previous && workingTask(previous) && current?.id === task.id) {
          state.tasks = state.tasks.map(row => row.id === task.id ? {...row,...current} : row);
          if (current.status !== previous.status || current.updatedAt !== previous.updatedAt || current.result?.text !== previous.result?.text) emit();
        }
        if (!workingTask(state.tasks.find(row => row.id === task.id))) { watchedTasks.delete(task.id); return; }
      } catch (err) {
        nextDelay=1800;
      }
      setTimeout(poll,nextDelay);
    };
    setTimeout(poll,160);
  }

  async function dispatchTask(payload) {
    try {
      const res = await transport.dispatchTask(payload);
      const task = res?.task || res;
      if (task && task.id) {
        state.tasks = [task, ...state.tasks.filter((t) => t.id !== task.id)];
        emit();
        if (res?.deliveryMode === 'preview-only') toast(res.duplicate ? '已找回原预览，不重复创建' : '已保存预览，未交给执行器', 'info');
        else { toast('宿主已接收，执行状态见任务列表', 'success'); watchHostedTask(task); }
      }
      return task;
    } catch (err) {
      handleApiError(err, '派发任务失败');
      throw err;
    }
  }

  async function cancelTask(taskId) {
    if (!taskId) return null;
    try {
      const res = await transport.cancelTask(taskId);
      const task = res?.task || res;
      if (task && task.id) {
        state.tasks = state.tasks.map((t) => (t.id === task.id ? { ...t, ...task } : t));
        emit();
      }
      toast('任务已取消', 'info');
      return task;
    } catch (err) {
      handleApiError(err, '取消任务失败');
      return null;
    }
  }

  async function postSpaceMessage(spaceId, text, opts = {}) {
    const targetSpace = spaceId || state.activeSpaceId;
    const clean = String(text || '').trim();
    if (!targetSpace || !clean) return null;
    try {
      const res = await transport.postSpaceMessage(targetSpace, { text: clean, ...opts });
      const msg = res?.message || res;
      if (msg && targetSpace === state.activeSpaceId) {
        const exists = msg.id && state.activeSpaceMessages.some((m) => m.id === msg.id);
        if (!exists) {
          state.activeSpaceMessages = [...state.activeSpaceMessages, msg];
          emit();
        }
      }
      return msg;
    } catch (err) {
      handleApiError(err, '发送空间消息失败');
      throw err;
    }
  }

  async function addBotSpaceFile(botId, payload) {
    try {
      const res = await transport.postBotSpaceFile(botId, payload);
      await selectBot(botId);
      toast('已添加私有文件', 'success');
      return res;
    } catch (err) {
      handleApiError(err, '添加私有文件失败');
      throw err;
    }
  }

  async function addBotSpaceSkill(botId, payload) {
    try {
      const res = await transport.postBotSpaceSkill(botId, payload);
      await selectBot(botId);
      toast('已添加私有技能', 'success');
      return res;
    } catch (err) {
      handleApiError(err, '添加私有技能失败');
      throw err;
    }
  }

  async function addBotSpaceMemory(botId, payload) {
    try {
      const res = await transport.postBotSpaceMemory(botId, payload);
      await selectBot(botId);
      toast('已更新机器人记忆', 'success');
      return res;
    } catch (err) {
      handleApiError(err, '更新记忆失败');
      throw err;
    }
  }

  async function updateConfig(patch) {
    try {
      const res = await transport.updateConfig(patch);
      state.config = res?.config || res;
      emit();
      toast('配置已保存', 'success');
      return state.config;
    } catch (err) {
      handleApiError(err, '保存配置失败');
      throw err;
    }
  }

  function upsertAssistantMessage(botId, runId, messageId, content, status) {
    const list = getBotMessages(botId).slice();
    const id = messageId || `msg_${runId}`;
    const idx = list.findIndex((m) => m.id === id || (runId && m.runId === runId && m.role === 'assistant'));
    const nextMsg = {
      id,
      runId,
      role: 'assistant',
      content: String(content || ''),
      status,
      ts: idx >= 0 ? list[idx].ts : Date.now(),
    };
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...nextMsg };
    } else {
      list.push(nextMsg);
    }
    setBotMessages(botId, list);
  }

  // Subscribe to single multiplexed SSE stream
  transport.onConnectionChange(({ connected }) => {
    state.sseConnected = connected;
    emit();
  });

  transport.onEvent((frame) => {
    const { topic, runId, botId, spaceId, payload } = frame || {};
    const p = payload && typeof payload === 'object' ? payload : {};

    switch (topic) {
      case SSE_TOPICS.CHAT_DELTA: {
        const targetBot = botId || p.botId;
        if (!runId || !targetBot) break;
        const prevRun = state.runs.get(runId) || {
          runId,
          botId: targetBot,
          status: 'streaming',
          accumulated: '',
          messageId: p.messageId || `msg_${runId}`,
        };
        const accumulated = typeof p.accumulated === 'string'
          ? p.accumulated
          : prevRun.accumulated + String(p.delta || '');
        const nextRun = {
          ...prevRun,
          status: 'streaming',
          accumulated,
          messageId: p.messageId || prevRun.messageId,
        };
        state.runs.set(runId, nextRun);
        upsertAssistantMessage(targetBot, runId, nextRun.messageId, accumulated, 'streaming');
        state.bots = state.bots.map((b) => (b.id === targetBot ? { ...b, running: true } : b));
        emit();
        break;
      }

      case SSE_TOPICS.CHAT_DONE: {
        const targetBot = botId || p.botId || state.runs.get(runId)?.botId;
        const prevRun = runId ? state.runs.get(runId) : null;
        const finalText = typeof p.content === 'string'
          ? p.content
          : (typeof p.accumulated === 'string' ? p.accumulated : prevRun?.accumulated || '');
        if (runId && prevRun) {
          state.runs.set(runId, { ...prevRun, status: 'done', accumulated: finalText });
        }
        if (targetBot) {
          upsertAssistantMessage(targetBot, runId, p.messageId || prevRun?.messageId, finalText, 'done');
          state.bots = state.bots.map((b) =>
            b.id === targetBot
              ? { ...b, running: false, lastMessagePreview: finalText.slice(0, 80) }
              : b
          );
        }
        emit();
        break;
      }

      case SSE_TOPICS.CHAT_ABORTED: {
        const targetBot = botId || p.botId || state.runs.get(runId)?.botId;
        const prevRun = runId ? state.runs.get(runId) : null;
        const partial = typeof p.accumulated === 'string' ? p.accumulated : prevRun?.accumulated || '';
        if (runId && prevRun) {
          state.runs.set(runId, { ...prevRun, status: 'aborted', accumulated: partial });
        }
        if (targetBot) {
          if (partial) {
            upsertAssistantMessage(targetBot, runId, p.messageId || prevRun?.messageId, partial, 'aborted');
          }
          state.bots = state.bots.map((b) => (b.id === targetBot ? { ...b, running: false } : b));
        }
        emit();
        break;
      }

      case SSE_TOPICS.CHAT_ERROR: {
        const targetBot = botId || p.botId || state.runs.get(runId)?.botId;
        const prevRun = runId ? state.runs.get(runId) : null;
        if (runId && prevRun) {
          state.runs.set(runId, { ...prevRun, status: 'error', error: p.message || '生成失败' });
        }
        if (targetBot) {
          state.bots = state.bots.map((b) => (b.id === targetBot ? { ...b, running: false } : b));
        }
        toast(p.message || '对话生成出错', 'error');
        emit();
        break;
      }

      case SSE_TOPICS.BOT_UPDATED: {
        const bot = p.bot || p;
        if (bot && bot.id) {
          const exists = state.bots.some((b) => b.id === bot.id);
          state.bots = exists
            ? state.bots.map((b) => (b.id === bot.id ? { ...b, ...bot } : b))
            : [...state.bots, bot];
          if (state.activeBotDetail?.id === bot.id) {
            state.activeBotDetail = { ...state.activeBotDetail, ...bot };
          }
          emit();
        }
        break;
      }

      case SSE_TOPICS.SPACE_MESSAGE: {
        const targetSpace = spaceId || p.spaceId;
        const msg = p.message || p;
        if (targetSpace && targetSpace === state.activeSpaceId && msg) {
          const dup = msg.id && state.activeSpaceMessages.some((m) => m.id === msg.id);
          if (!dup) {
            state.activeSpaceMessages = [...state.activeSpaceMessages, msg];
            emit();
          }
        }
        break;
      }

      case SSE_TOPICS.TASK_UPDATED: {
        const task = p.task || p;
        if (task && task.id) {
          const exists = state.tasks.some((t) => t.id === task.id);
          state.tasks = exists
            ? state.tasks.map((t) => (t.id === task.id ? { ...t, ...task } : t))
            : [task, ...state.tasks];
          emit();
        }
        break;
      }

      case SSE_TOPICS.HEALTH_UPDATED: {
        if (p) {
          state.health = p.health || p;
          emit();
        }
        break;
      }

      case SSE_TOPICS.GOVERNOR_CHANGED: {
        state.governorStatus = { ...(state.governorStatus || {}), ...p };
        updateFencedFromGovernor(state.governorStatus);
        emit();
        break;
      }

      case SSE_TOPICS.SLOT_TOAST: {
        if (p.message) toast(p.message, p.tone || 'info');
        break;
      }

      default:
        break;
    }
  });

  async function refreshControlPlane(limit = 20) {
    try {
      const res = await transport.getControlPlaneOverview({ limit });
      state.controlPlane = res;
      emit();
      return res;
    } catch (err) {
      handleApiError(err, '刷新控制平面状态失败');
      return null;
    }
  }

  async function refreshAll() {
    state.loading = true;
    emit();

    const session = await transport.getSession().catch(() => null);
    if (session?.governor) {
      state.governorStatus = session.governor;
      updateFencedFromGovernor(session.governor);
    }

    const [
      botsRes,
      spacesRes,
      tasksRes,
      skillsRes,
      healthRes,
      vaultsRes,
      configRes,
      packsRes,
      slotsRes,
      govRes,
      cpRes,
    ] = await Promise.allSettled([
      transport.listBots(),
      transport.listSpaces(),
      transport.listTasks(),
      transport.getSkills(),
      transport.getHealthOverview(),
      transport.listVaults(),
      transport.getConfig(),
      transport.listCasPacks(),
      transport.listCasSlots(),
      transport.getGovernorStatus(),
      transport.getControlPlaneOverview({ limit: 20 }),
    ]);

    if (botsRes.status === 'fulfilled') state.bots = normalizeList(botsRes.value, 'bots');
    if (spacesRes.status === 'fulfilled') state.spaces = normalizeList(spacesRes.value, 'spaces');
    if (tasksRes.status === 'fulfilled') state.tasks = normalizeList(tasksRes.value, 'tasks');
    if (skillsRes.status === 'fulfilled') {
      state.skillsCatalog = skillsRes.value;
      state.skills = normalizeList(skillsRes.value, 'skills');
    }
    if (healthRes.status === 'fulfilled') state.health = healthRes.value;
    if (vaultsRes.status === 'fulfilled') {
      state.vaults = normalizeList(vaultsRes.value, 'vaults');
      if (!state.activeVaultId && state.vaults[0]) {
        state.activeVaultId = state.vaults[0].id || state.vaults[0].name || 'default';
      }
    }
    if (configRes.status === 'fulfilled') {
      const cfg = configRes.value?.config || configRes.value;
      state.config = cfg;
      if (cfg?.ui?.theme && !readStorage('bs_web_theme', null)) {
        setTheme(cfg.ui.theme);
      }
      if (cfg?.ui?.mcpUiSkin && !readStorage('bs_web_skin', null)) {
        setSkin(cfg.ui.mcpUiSkin);
      }
    }
    if (packsRes.status === 'fulfilled') state.casPacks = normalizeList(packsRes.value, 'packs');
    if (slotsRes.status === 'fulfilled') state.casSlots = normalizeList(slotsRes.value, 'slots');
    if (govRes.status === 'fulfilled') {
      state.governorStatus = govRes.value;
      updateFencedFromGovernor(govRes.value);
    }
    if (cpRes.status === 'fulfilled') state.controlPlane = cpRes.value;
    if (state.governorStatus?.mode === 'LIVE_BRIDGE_PROXY') state.tasks.slice(0, 16).forEach(watchHostedTask);

    state.loading = false;
    emit();

    const targetBotId =
      state.activeBotId && state.bots.some((b) => b.id === state.activeBotId)
        ? state.activeBotId
        : (session?.activeBotId && state.bots.some((b) => b.id === session.activeBotId)
          ? session.activeBotId
          : state.bots[0]?.id || null);

    if (targetBotId) {
      await selectBot(targetBotId);
    }

    const targetSpaceId =
      state.activeSpaceId && state.spaces.some((s) => s.id === state.activeSpaceId)
        ? state.activeSpaceId
        : (session?.activeSpaceId && state.spaces.some((s) => s.id === session.activeSpaceId)
          ? session.activeSpaceId
          : state.spaces[0]?.id || null);

    if (targetSpaceId) {
      await selectSpace(targetSpaceId);
    }

    return state;
  }

  return {
    getState,
    subscribe,
    setState,
    selectBot,
    setView,
    setTheme,
    setSkin,
    setTab,
    toggleRightPane,
    openSettings,
    closeSettings,
    setDraft,
    getDraft,
    getBotMessages,
    getActiveRunForBot,
    sendChat,
    abortRun,
    renameBot,
    updateBot,
    createBot,
    deleteBot,
    dispatchTask,
    cancelTask,
    postSpaceMessage,
    selectSpace,
    addBotSpaceFile,
    addBotSpaceSkill,
    addBotSpaceMemory,
    updateConfig,
    refreshAll,
    refreshControlPlane,
    toast,
  };
}

export default createStore;
