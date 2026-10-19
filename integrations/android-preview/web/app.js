const $ = (id) => document.getElementById(id);

const ui = {
  loading: $("loading-screen"),
  auth: $("auth-screen"),
  authTitle: $("auth-title"),
  authCopy: $("auth-copy"),
  chat: $("chat-screen"),
  botName: $("bot-name"),
  botAvatar: $("bot-avatar"),
  connectionStatus: $("connection-status"),
  networkBadge: $("network-badge"),
  notReady: $("not-ready-banner"),
  notReadyText: $("not-ready-text"),
  history: $("history"),
  empty: $("empty-state"),
  form: $("chat-form"),
  input: $("message-input"),
  send: $("send-button"),
  stop: $("stop-button"),
  submitStatus: $("submit-status"),
};

const ACTIVE_STATUSES = new Set(["queued", "pending", "accepted", "running", "executing", "canceling", "pending_check"]);
const TERMINAL_STATUSES = new Set(["done", "completed", "success", "failed", "error", "canceled", "cancelled", "interrupted", "rejected"]);
const STATUS_LABELS = {
  queued: "已接收",
  pending: "等待执行",
  accepted: "已接收",
  running: "执行中",
  executing: "执行中",
  canceling: "正在停止",
  pending_check: "待核查",
  done: "已完成",
  completed: "已完成",
  success: "已完成",
  failed: "失败",
  error: "失败",
  canceled: "已停止",
  cancelled: "已停止",
  interrupted: "已中断",
  rejected: "未执行",
  unknown: "状态未知",
};

const state = {
  csrf: "",
  me: null,
  identity: null,
  bot: null,
  primaryBotId: "",
  turns: [],
  online: navigator.onLine !== false,
  authorized: false,
  ready: false,
  sending: false,
  pollTimer: null,
  pollBusy: false,
  pollRequestId: "",
  pollAttempts: 0,
  reconcileMode: false,
};

class AuthError extends Error {
  constructor(message = "设备授权已失效") {
    super(message);
    this.name = "AuthError";
    this.auth = true;
  }
}

class NetworkError extends Error {
  constructor(message = "网络暂时不可用") {
    super(message);
    this.name = "NetworkError";
    this.network = true;
    this.unknown = true;
  }
}

class HubError extends Error {
  constructor(message, details = {}) {
    super(message || "Hub 请求未完成");
    this.name = "HubError";
    Object.assign(this, details);
  }
}

function text(value) {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function setVisible(node, visible) {
  node.hidden = !visible;
}

function setSubmitStatus(message, kind = "") {
  ui.submitStatus.textContent = text(message);
  ui.submitStatus.className = "submit-status" + (kind ? " " + kind : "");
}

function statusKey(value) {
  const key = text(value).trim().toLowerCase();
  return key || "unknown";
}

function isActive(turn) {
  return ACTIVE_STATUSES.has(statusKey(turn.status));
}

function isTerminal(turn) {
  return TERMINAL_STATUSES.has(statusKey(turn.status));
}

function statusLabel(value) {
  const key = statusKey(value);
  return STATUS_LABELS[key] || "处理中";
}

function primaryReady(identity) {
  const bot = identity?.primaryBot || null;
  const status = identity?.primaryStatus;
  if (!bot) return false;
  if (identity.available === false) return false;
  if (identity.available === true) return true;
  if (typeof status === "string" && /unavailable|disabled|未配置|不可用|offline/i.test(status)) return false;
  if (status && typeof status === "object") {
    if (status.available === false || status.ready === false || status.configured === false || status.modelConfigured === false) return false;
  }
  if (bot.available === false || bot.ready === false || bot.configured === false || bot.modelConfigured === false) return false;
  if (status && typeof status === "object" && (status.available === true || status.ready === true || status.configured === true || status.modelConfigured === true)) return true;
  if (bot.available === true || bot.ready === true || bot.configured === true || bot.modelConfigured === true) return true;
  const model = text(status?.model || bot.model).trim();
  return Boolean(model);
}

async function jsonResponse(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

async function ensureSession() {
  let response;
  try {
    response = await fetch("/api/hub/me", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
  } catch {
    throw new NetworkError();
  }
  const data = await jsonResponse(response);
  if (response.status === 401 || response.status === 403) throw new AuthError(data.message);
  if (!response.ok || data.ok === false || !data.csrf) {
    throw new HubError(data.message || "设备授权未就绪", { status: response.status, code: data.code });
  }
  state.csrf = text(data.csrf);
  state.me = data;
  state.authorized = true;
  return data;
}

async function api(path, options = {}) {
  const method = options.method || "GET";
  if (method !== "GET" && method !== "HEAD" && !state.csrf) await ensureSession();
  const headers = { Accept: "application/json", ...(options.headers || {}) };
  const init = { method, credentials: "same-origin", cache: "no-store", headers };
  if (options.body !== undefined) {
    init.body = JSON.stringify(options.body);
    headers["Content-Type"] = "application/json";
  }
  if (method !== "GET" && method !== "HEAD") headers["X-OpenBot-CSRF"] = state.csrf;
  let response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new NetworkError();
  }
  const data = await jsonResponse(response);
  if (response.status === 401 || response.status === 403) throw new AuthError(data.message);
  if (!response.ok || data.ok === false) {
    throw new HubError(data.message || "Hub 请求未完成", {
      status: response.status,
      code: data.code,
      payload: data,
      unknown: response.status >= 500,
    });
  }
  return data;
}

function normalizeTurn(raw, index = 0) {
  if (!raw || typeof raw !== "object") return null;
  const clientRequestId = text(raw.clientRequestId || raw.requestId);
  const requestId = text(raw.id);
  return {
    id: requestId || clientRequestId || "turn-" + index,
    requestId,
    clientRequestId,
    botId: text(raw.botId),
    botName: text(raw.botName),
    status: statusKey(raw.status),
    progress: text(raw.progress),
    instruction: text(raw.instruction),
    text: text(raw.text),
    error: text(raw.error),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    local: false,
  };
}

function normalizeTurns(data) {
  const turns = Array.isArray(data?.turns) ? data.turns : [];
  return turns.map(normalizeTurn).filter(Boolean);
}

function formatTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }).format(date);
}

function appendText(parent, className, value) {
  const node = document.createElement("p");
  node.className = className;
  node.textContent = text(value);
  parent.appendChild(node);
  return node;
}

function renderTurn(turn, index) {
  const article = document.createElement("article");
  article.className = "turn";
  article.dataset.turnIndex = String(index);

  if (turn.instruction) {
    const userRow = document.createElement("div");
    userRow.className = "turn-message turn-user";
    const userBubble = document.createElement("div");
    userBubble.className = "turn-bubble";
    userBubble.textContent = turn.instruction;
    userRow.appendChild(userBubble);
    article.appendChild(userRow);
  }

  if (turn.text) {
    const botRow = document.createElement("div");
    botRow.className = "turn-message turn-bot";
    const botBubble = document.createElement("div");
    botBubble.className = "turn-bubble";
    botBubble.textContent = turn.text;
    botRow.appendChild(botBubble);
    article.appendChild(botRow);
  }

  const meta = document.createElement("div");
  meta.className = "turn-meta";
  const chip = document.createElement("span");
  chip.className = "status-chip";
  if (isActive(turn)) chip.classList.add("active");
  if (["failed", "error", "rejected"].includes(statusKey(turn.status))) chip.classList.add("error");
  chip.textContent = statusLabel(turn.status);
  meta.appendChild(chip);
  const time = formatTime(turn.updatedAt || turn.createdAt);
  if (time) appendText(meta, "turn-time", time);
  if (isActive(turn) && turn.requestId) {
    const cancel = document.createElement("button");
    cancel.className = "cancel-button";
    cancel.type = "button";
    cancel.textContent = "停止";
    cancel.setAttribute("aria-label", "停止这次交办");
    cancel.addEventListener("click", () => cancelRequest(turn.requestId));
    meta.appendChild(cancel);
  }
  article.appendChild(meta);

  if (turn.progress && isActive(turn)) appendText(article, "turn-progress", turn.progress);
  if (turn.error) appendText(article, "turn-error", turn.error);
  if (!turn.text && isActive(turn) && turn.progress === "") appendText(article, "turn-progress", "正在处理…");
  if (turn.status === "pending_check") appendText(article, "turn-progress", "提交结果待核查，OpenBot 不会重复提交。");
  return article;
}

function renderTurns() {
  ui.history.replaceChildren();
  state.turns.forEach((turn, index) => ui.history.appendChild(renderTurn(turn, index)));
  setVisible(ui.empty, state.turns.length === 0);
}

function renderHeader() {
  const bot = state.bot;
  const name = text(bot?.name || "主 Bot");
  ui.botName.textContent = name;
  ui.botAvatar.textContent = "OB";
  ui.connectionStatus.textContent = state.ready ? "主 Bot · 可交办" : "主 Bot · 未配置模型";
  ui.connectionStatus.className = "connection-status" + (state.ready ? "" : " warning");
  ui.notReadyText.textContent = state.ready ? "" : "当前主 Bot 尚未配置可用模型";
  setVisible(ui.notReady, !state.ready);
}

function renderNetwork() {
  ui.networkBadge.textContent = state.online ? "在线" : "离线";
  ui.networkBadge.className = "network-badge" + (state.online ? "" : " offline");
  ui.input.disabled = !state.online || !state.ready || state.sending;
  ui.send.disabled = !state.online || !state.ready || state.sending;
}

function renderComposer() {
  const stoppable = state.turns.some((turn) => isActive(turn) && turn.requestId);
  ui.stop.hidden = !stoppable;
  ui.stop.disabled = !stoppable;
  ui.send.textContent = state.sending ? "发送中" : "发送";
  renderNetwork();
}

function showAuth(error) {
  stopPolling();
  state.authorized = false;
  state.csrf = "";
  state.me = null;
  state.identity = null;
  state.bot = null;
  state.primaryBotId = "";
  state.turns = [];
  state.ready = false;
  ui.history.replaceChildren();
  setVisible(ui.empty, false);
  ui.input.value = "";
  setSubmitStatus("");
  setVisible(ui.loading, false);
  setVisible(ui.chat, false);
  setVisible(ui.auth, true);
  ui.authTitle.textContent = error?.message || "需要连接你的 Hub";
  ui.authCopy.textContent = "设备授权已失效或尚未完成，请回到配对页面重新连接。";
}

function showLoadError(error) {
  stopPolling();
  state.identity = null;
  state.bot = null;
  state.primaryBotId = "";
  state.turns = [];
  state.ready = false;
  ui.history.replaceChildren();
  setVisible(ui.empty, false);
  ui.input.value = "";
  setSubmitStatus("");
  setVisible(ui.loading, false);
  setVisible(ui.chat, false);
  setVisible(ui.auth, true);
  ui.authTitle.textContent = error?.network ? "暂时无法连接 Hub" : "暂时无法读取主 Bot";
  ui.authCopy.textContent = "请检查 Hub 状态后重试；已有配对不会被自动替换。";
}

function mergeRequest(raw) {
  const next = normalizeTurn(raw, state.turns.length);
  if (!next) return null;
  const requestId = next.requestId || next.id;
  let index = state.turns.findIndex((turn) =>
    (next.clientRequestId && turn.clientRequestId === next.clientRequestId) ||
    (requestId && (turn.requestId === requestId || turn.id === requestId))
  );
  if (index < 0) {
    state.turns.push(next);
    index = state.turns.length - 1;
  } else {
    const previous = state.turns[index];
    state.turns[index] = {
      ...previous,
      ...next,
      instruction: next.instruction || previous.instruction,
      text: next.text || previous.text,
      progress: next.progress || previous.progress,
      error: next.error || previous.error,
      clientRequestId: next.clientRequestId || previous.clientRequestId,
      requestId: next.requestId || previous.requestId,
      local: false,
    };
  }
  return state.turns[index];
}

function localTurn(requestId, instruction) {
  return {
    id: requestId,
    requestId: "",
    clientRequestId: requestId,
    botId: state.primaryBotId,
    botName: text(state.bot?.name),
    status: "queued",
    progress: "正在提交…",
    instruction,
    text: "",
    error: "",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    local: true,
  };
}

function makeRequestId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto?.getRandomValues?.(bytes);
  return "mobile-" + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("") + "-" + Date.now().toString(36);
}

function currentActive() {
  return state.turns.find((turn) => isActive(turn) && (turn.requestId || turn.clientRequestId)) || null;
}

function schedulePoll(requestId, delay = 1600) {
  clearTimeout(state.pollTimer);
  state.pollRequestId = requestId;
  state.pollTimer = setTimeout(() => pollRequest(requestId), delay);
}

function stopPolling() {
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
  state.pollRequestId = "";
  state.pollBusy = false;
  state.pollAttempts = 0;
  state.reconcileMode = false;
}

async function pollRequest(requestId) {
  if (!requestId || state.pollBusy || state.pollRequestId !== requestId) return;
  if (!state.online) return;
  state.pollBusy = true;
  state.pollAttempts += 1;
  try {
    let turn;
    if (requestId) {
      const data = await api("/api/hub/chat/requests/" + encodeURIComponent(requestId));
      const request = data.request || data;
      turn = mergeRequest(request);
    }
    renderTurns();
    renderComposer();
    if (turn && !isTerminal(turn) && state.pollAttempts < 120) schedulePoll(turn.requestId || turn.clientRequestId, 1600);
    else stopPolling();
  } catch (error) {
    if (error.auth) {
      showAuth(error);
    } else if (error.network) {
      state.online = false;
      renderNetwork();
    } else if (error.status === 404 && state.pollAttempts < 12) {
      // A lost submit response may leave us with only clientRequestId. Read
      // history to recover the server request id; never POST the task again.
      await refreshHistory({ resume: false });
      const turn = state.turns.find((item) => item.clientRequestId === requestId || item.requestId === requestId);
      if (turn && turn.requestId && !isTerminal(turn)) schedulePoll(turn.requestId, 1600);
      else if (turn && !isTerminal(turn)) schedulePoll(requestId, 2200);
      else stopPolling();
    } else if (state.pollAttempts < 12) {
      schedulePoll(requestId, 2200);
    } else {
      const turn = state.turns.find((item) => item.requestId === requestId || item.clientRequestId === requestId);
      if (turn) {
        turn.status = "pending_check";
        turn.progress = "暂时无法核对状态，请稍后刷新。";
        renderTurns();
      }
      stopPolling();
    }
  } finally {
    state.pollBusy = false;
  }
}

function startPolling(requestId, reconcile = false) {
  if (!requestId) return;
  state.reconcileMode = reconcile;
  state.pollAttempts = 0;
  clearTimeout(state.pollTimer);
  state.pollRequestId = requestId;
  pollRequest(requestId);
}

async function refreshHistory({ resume = true } = {}) {
  if (!state.authorized || !state.online) return;
  try {
    const [identity, data] = await Promise.all([
      api("/api/hub/chat/identity"),
      api("/api/hub/chat/history?conversationId=main"),
    ]);
    if (!identity.primaryBot) throw new HubError("当前账号没有可用的主 Bot", { code: "BOT_NOT_FOUND" });
    const nextPrimaryId = text(identity.primaryBotId || identity.primaryBot.id || data.bot?.id);
    const primaryChanged = Boolean(state.primaryBotId && nextPrimaryId && state.primaryBotId !== nextPrimaryId);
    const previous = primaryChanged ? [] : state.turns.filter((turn) => turn.local && isActive(turn));
    state.identity = identity;
    state.bot = identity.primaryBot;
    state.primaryBotId = nextPrimaryId;
    state.ready = primaryReady(identity);
    const turns = normalizeTurns(data);
    for (const pending of previous) {
      if (!turns.some((turn) =>
        (pending.clientRequestId && turn.clientRequestId === pending.clientRequestId) ||
        (pending.requestId && turn.requestId === pending.requestId)
      )) turns.push(pending);
    }
    state.turns = turns;
    if (primaryChanged) {
      stopPolling();
      ui.history.replaceChildren();
    }
    renderHeader();
    renderTurns();
    renderComposer();
    const active = currentActive();
    if (resume && active) startPolling(active.requestId || active.clientRequestId, active.status === "pending_check");
  } catch (error) {
    if (error.auth) showAuth(error);
    else if (error.network) {
      state.online = false;
      renderNetwork();
    } else if (error.code === "BOT_NOT_FOUND") {
      showLoadError(error);
    }
  }
}

async function cancelRequest(requestId) {
  const turn = state.turns.find((item) => item.requestId === requestId || item.clientRequestId === requestId);
  if (!turn || !requestId || turn.status === "canceling") return;
  turn.status = "canceling";
  turn.progress = "正在停止…";
  renderTurns();
  try {
    const data = await api("/api/hub/chat/requests/" + encodeURIComponent(requestId) + "/cancel", {
      method: "POST",
      body: {},
    });
    mergeRequest(data.request || data);
    setSubmitStatus("已发送停止请求");
    renderTurns();
    if (turn && turn.requestId) startPolling(turn.requestId);
  } catch (error) {
    if (error.auth) return showAuth(error);
    if (error.network || error.unknown) {
      turn.status = "pending_check";
      turn.progress = "停止结果待核查，不会重复操作。";
      setSubmitStatus("停止结果待核查");
      renderTurns();
      startPolling(turn.requestId || turn.clientRequestId, true);
      return;
    }
    turn.status = "running";
    turn.progress = "停止未完成，请稍后重试";
    setSubmitStatus(error.message, "error");
    renderTurns();
  }
}

async function submitMessage(event) {
  event.preventDefault();
  if (state.sending) return;
  const instruction = ui.input.value.trim();
  if (!instruction) return;
  if (instruction.length > 6000) {
    setSubmitStatus("这条交办不能超过 6000 个字符。", "error");
    return;
  }
  if (!state.authorized) return showAuth();
  if (!state.ready) {
    setSubmitStatus("当前主 Bot 尚未配置模型，不能发送。", "error");
    return;
  }
  if (!state.online) {
    setSubmitStatus("当前离线，恢复连接后再发送。", "error");
    return;
  }
  const requestId = makeRequestId();
  const pending = localTurn(requestId, instruction);
  state.turns.push(pending);
  ui.input.value = "";
  resizeInput();
  state.sending = true;
  setSubmitStatus("正在提交…");
  renderTurns();
  renderComposer();
  try {
    const data = await api("/api/hub/chat/requests", {
      method: "POST",
      body: { requestId, conversationId: "main", text: instruction },
    });
    const turn = mergeRequest(data.request || data);
    if (turn) turn.local = false;
    setSubmitStatus(data.duplicate ? "已找到这次交办的已有记录" : "已交给主 Bot");
    renderTurns();
    if (turn && !isTerminal(turn)) startPolling(turn.requestId || turn.clientRequestId || requestId);
  } catch (error) {
    if (error.auth) {
      showAuth(error);
      return;
    }
    const turn = state.turns.find((item) => item.requestId === requestId || item.clientRequestId === requestId);
    if (turn && (error.network || error.unknown || error.status >= 500)) {
      turn.status = "pending_check";
      turn.progress = "提交结果待核查，不会换编号重试。";
      setSubmitStatus("提交结果待核查", "error");
      renderTurns();
      startPolling(requestId, true);
    } else {
      if (turn) {
        turn.status = "error";
        turn.error = error.message || "提交失败";
        turn.progress = "";
      }
      setSubmitStatus(error.message || "提交失败", "error");
      renderTurns();
    }
  } finally {
    state.sending = false;
    renderComposer();
  }
}

function resizeInput() {
  // The native WebView keeps the composer scrollable; avoiding an inline style
  // also keeps the strict same-origin CSP free of style attributes.
}

async function load() {
  try {
    await ensureSession();
    const [identity, history] = await Promise.all([
      api("/api/hub/chat/identity"),
      api("/api/hub/chat/history?conversationId=main"),
    ]);
    if (!identity.primaryBot) throw new HubError("当前账号没有可用的主 Bot");
    state.identity = identity;
    state.bot = identity.primaryBot;
    state.primaryBotId = text(identity.primaryBotId || identity.primaryBot.id);
    state.ready = primaryReady(identity);
    state.turns = normalizeTurns(history);
    setVisible(ui.loading, false);
    setVisible(ui.auth, false);
    setVisible(ui.chat, true);
    renderHeader();
    renderTurns();
    renderComposer();
    const active = currentActive();
    if (active) startPolling(active.requestId || active.clientRequestId, active.status === "pending_check");
  } catch (error) {
    if (error.auth) showAuth(error);
    else showLoadError(error);
  }
}

function onOnline() {
  state.online = true;
  renderNetwork();
  if (state.authorized) refreshHistory();
}

function onOffline() {
  state.online = false;
  renderNetwork();
  if (state.authorized) setSubmitStatus("已离线，当前记录仍保留在屏幕上。", "error");
}

ui.form.addEventListener("submit", submitMessage);
ui.input.addEventListener("input", resizeInput);
ui.input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    ui.form.requestSubmit();
  }
});
ui.stop.addEventListener("click", () => {
  const active = currentActive();
  if (active?.requestId) cancelRequest(active.requestId);
});
window.addEventListener("online", onOnline);
window.addEventListener("offline", onOffline);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.authorized) refreshHistory();
});

renderNetwork();
load();
