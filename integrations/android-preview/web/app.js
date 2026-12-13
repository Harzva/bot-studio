const $ = (id) => document.getElementById(id);

const ui = {
  loading: $("loading-screen"),
  auth: $("auth-screen"),
  authTitle: $("auth-title"),
  authCopy: $("auth-copy"),
  retry: $("retry-button"),
  chat: $("chat-screen"),
  botName: $("bot-name"),
  botAvatar: $("bot-avatar"),
  connectionStatus: $("connection-status"),
  networkBadge: $("network-badge"),
  reconnect: $("reconnect-button"),
  notReady: $("not-ready-banner"),
  notReadyText: $("not-ready-text"),
  history: $("history"),
  progressLive: $("progress-live"),
  linkNotice: $("link-notice"),
  empty: $("empty-state"),
  form: $("chat-form"),
  input: $("message-input"),
  send: $("send-button"),
  stop: $("stop-button"),
  submitStatus: $("submit-status"),
  jumpLatest: $("jump-latest"),
  textSheet: $("text-sheet"),
  sheetBody: $("sheet-body"),
  sheetCopy: $("sheet-copy"),
  sheetClose: $("sheet-close"),
  sheetStatus: $("sheet-status"),
  filesOpen: $("files-open"),
  filesRefresh: $("files-refresh"),
  filesSearch: $("files-search"),
  filesSheet: $("files-sheet"),
  filesClose: $("files-close"),
  filesStatus: $("files-status"),
  filesBody: $("files-body"),
  viewerSheet: $("viewer-sheet"),
  viewerTitle: $("viewer-title"),
  viewerToggle: $("viewer-toggle"),
  viewerDownload: $("viewer-download"),
  viewerClose: $("viewer-close"),
  viewerStatus: $("viewer-status"),
  viewerBody: $("viewer-body"),
};

const REQUEST_TIMEOUT_MS = 12000;
const FOREGROUND_RECONNECT_COOLDOWN_MS = 2500;
// 输入框高度上下限，与 styles.css 的 #message-input 保持一致。
const MIN_COMPOSER_HEIGHT = 34;
const MAX_COMPOSER_HEIGHT = 150;
// 离底部超过这个距离才算「翻上去了」，才给「回到最新」；比贴底判定的 72px 更宽，
// 免得只是差一点点也弹按钮。
const JUMP_AWAY_PX = 200;
// 草稿存在本机 localStorage：WebView 被系统回收再回来时，用户打了一半的长交办不该没。
// 这不是从 Rakazo 借的——它的草稿只在内存里。授权失效时必须清掉（见 showAuth）。
const DRAFT_KEY = "openbot.mobile.draft";
const DRAFT_SAVE_DELAY_MS = 250;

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
  hubReachable: false,
  authorized: false,
  ready: false,
  sending: false,
  reconnecting: false,
  loading: false,
  refreshInFlight: false,
  lastForegroundAttempt: 0,
  reconnectTimer: null,
  reconnectAttempts: 0,
  generation: 0,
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

async function fetchWithTimeout(path, init) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const request = fetch(path, controller ? { ...init, signal: controller.signal } : init);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort();
      reject(new NetworkError("Hub 请求超时，请稍后重试"));
    }, REQUEST_TIMEOUT_MS);
  });
  try {
    const response = await Promise.race([request, timeout]);
    // Authorization failure is actionable as soon as headers arrive. Do not
    // wait for a broken/revoked Hub to finish a response body before clearing
    // private DOM state.
    if (response.status === 401 || response.status === 403) {
      controller?.abort();
      return { response, body: "" };
    }
    // Keep the same deadline while draining the body. A Hub that accepts a
    // connection but stalls while sending JSON is still unavailable to the
    // mobile client and must be abortable.
    const body = await Promise.race([response.text(), timeout]);
    return { response, body };
  } finally {
    clearTimeout(timer);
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

function generationCurrent(generation) {
  return generation === state.generation;
}

function authorizedGenerationCurrent(generation) {
  return generationCurrent(generation) && state.authorized;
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
  if (typeof response === "string") {
    try {
      return JSON.parse(response);
    } catch {
      return {};
    }
  }
  try {
    return await response.json();
  } catch {
    return {};
  }
}

async function ensureSession() {
  const generation = state.generation;
  let result;
  try {
    result = await fetchWithTimeout("/api/hub/me", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
  } catch (error) {
    if (error.network) throw error;
    throw new NetworkError();
  }
  const response = result.response;
  const data = await jsonResponse(result.body);
  if (response.status === 401 || response.status === 403) throw new AuthError(data.message);
  if (!response.ok || data.ok === false || !data.csrf) {
    throw new HubError(data.message || "设备授权未就绪", { status: response.status, code: data.code });
  }
  if (!generationCurrent(generation)) return data;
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
  let result;
  try {
    result = await fetchWithTimeout(path, init);
  } catch (error) {
    if (error.network) throw error;
    throw new NetworkError();
  }
  const response = result.response;
  const data = await jsonResponse(result.body);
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

function snapshotIdentity(identity, history) {
  if (!identity?.primaryBot) {
    throw new HubError("当前账号没有可用的主 Bot", { code: "BOT_NOT_FOUND" });
  }
  const declaredBotId = text(identity.primaryBotId);
  const primaryBotId = text(identity.primaryBot.id || declaredBotId);
  const historyBotId = text(history?.bot?.id);
  if (!primaryBotId || (declaredBotId && declaredBotId !== primaryBotId) || !historyBotId || primaryBotId !== historyBotId) {
    throw new HubError("主 Bot 状态刚刚变化，请重新连接", { code: "HUB_CHAT_SNAPSHOT_MISMATCH" });
  }
  const rawTurns = Array.isArray(history?.turns) ? history.turns : [];
  if (rawTurns.some((turn) => text(turn?.botId) !== primaryBotId)) {
    throw new HubError("主 Bot 状态刚刚变化，请重新连接", { code: "HUB_CHAT_SNAPSHOT_MISMATCH" });
  }
  return { primaryBotId };
}

function formatTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }).format(date);
}

// 按本地自然日分组。用 getFullYear/getMonth/getDate 而不是截 ISO 字符串：
// 服务器给的是 UTC，直接截会在东八区把凌晨的消息分到前一天。
function dayKey(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.getFullYear() + "-" + date.getMonth() + "-" + date.getDate();
}

function dayLabel(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const target = dayKey(value);
  const today = dayKey(new Date());
  if (target === today) return "今天";
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (target === dayKey(yesterday)) return "昨天";
  // 跨年时补上年份，否则「10月17日」会让人以为就是今年。
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat("zh-CN", sameYear
    ? { month: "long", day: "numeric" }
    : { year: "numeric", month: "long", day: "numeric" }).format(date);
}

// ── 主 Bot 结果的 Markdown 子集 ───────────────────────────────────────────
// 只认下面这几种；认不出来的一律当普通段落。全部用 createTextNode/setAttribute
// 构造，**任何地方都不用 innerHTML** —— 结果正文来自模型，不能当 HTML 信任。
// 链接故意不渲染成可点的 <a>：这个 WebView 没有 JS 桥，点进去会直接离开对话。
  const MD_FENCE = /^\s*```(.*)$/;
  const MD_HEADING = /^\s*(#{1,3})\s+(.*)$/;
  const MD_QUOTE = /^\s*>\s?(.*)$/;
  const MD_BULLET = /^\s*[-*+]\s+(.*)$/;
  const MD_ORDERED = /^\s*\d+[.)]\s+(.*)$/;
  const MD_RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
  const MD_TABLE_ROW = /^\s*\|.*\|\s*$/;
  const MD_TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/;

// 行内只处理 **粗体** 和 `代码`。需求没到的地方宁可不认，也不要猜错把正文吃掉。
function appendInline(parent, source) {
  const pattern = /\*\*([^*]+)\*\*|`([^`]+)`/g;
  let cursor = 0;
  for (const match of source.matchAll(pattern)) {
    if (match.index > cursor) parent.appendChild(document.createTextNode(source.slice(cursor, match.index)));
    if (match[1] !== undefined) {
      const strong = document.createElement("strong");
      strong.textContent = match[1];
      parent.appendChild(strong);
    } else {
      const code = document.createElement("code");
      code.className = "md-code";
      code.textContent = match[2];
      parent.appendChild(code);
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < source.length) parent.appendChild(document.createTextNode(source.slice(cursor)));
}

function renderMarkdown(source) {
  const fragment = document.createDocumentFragment();
  const lines = text(source).split(/\r?\n/);
  let index = 0;
  let paragraph = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    const node = document.createElement("p");
    node.className = "md-p";
    appendInline(node, paragraph.join("\n"));
    fragment.appendChild(node);
    paragraph = [];
  };

  // 表格：表头行 + |---|---| 分隔行才成表；认不出分隔行的竖线段落照旧按正文走。
  function appendTable(start) {
    const head = splitRow(lines[start]);
    let cursor = start + 1;
    if (cursor >= lines.length || !MD_TABLE_SEP.test(lines[cursor])) return null;
    cursor += 1;
    const table = document.createElement("table");
    table.className = "md-table";
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const cell of head) {
      const th = document.createElement("th");
      appendInline(th, cell);
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);
    const tbody = document.createElement("tbody");
    while (cursor < lines.length && MD_TABLE_ROW.test(lines[cursor])) {
      const cells = splitRow(lines[cursor]);
      const tr = document.createElement("tr");
      for (let column = 0; column < head.length; column++) {
        const td = document.createElement("td");
        if (cells[column] !== undefined) appendInline(td, cells[column]);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
      cursor += 1;
    }
    table.appendChild(tbody);
    fragment.appendChild(table);
    return cursor;
  }

  function splitRow(line) {
    return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
  }

  while (index < lines.length) {
    const line = lines[index];

    const fence = line.match(MD_FENCE);
    if (fence) {
      flushParagraph();
      const body = [];
      index += 1;
      while (index < lines.length && !MD_FENCE.test(lines[index])) {
        body.push(lines[index]);
        index += 1;
      }
      // 没有收尾围栏时 index 已经到末尾，这里多走一格也没关系。
      index += 1;
      const pre = document.createElement("pre");
      pre.className = "md-pre";
      const code = document.createElement("code");
      const language = fence[1].trim();
      if (language) code.dataset.lang = language;
      code.textContent = body.join("\n");
      pre.appendChild(code);
      fragment.appendChild(pre);
      continue;
    }

    if (MD_TABLE_ROW.test(line)) {
      const consumed = appendTable(index);
      if (consumed !== null) {
        flushParagraph();
        index = consumed;
        continue;
      }
    }

    if (!line.trim()) {
      flushParagraph();
      index += 1;
      continue;
    }

    if (MD_RULE.test(line)) {
      flushParagraph();
      const rule = document.createElement("hr");
      rule.className = "md-rule";
      fragment.appendChild(rule);
      index += 1;
      continue;
    }

    const heading = line.match(MD_HEADING);
    if (heading) {
      flushParagraph();
      const node = document.createElement("p");
      node.className = "md-heading";
      node.setAttribute("role", "heading");
      node.setAttribute("aria-level", String(3 + heading[1].length));
      appendInline(node, heading[2]);
      fragment.appendChild(node);
      index += 1;
      continue;
    }

    const bullet = line.match(MD_BULLET);
    const ordered = line.match(MD_ORDERED);
    if (bullet || ordered) {
      flushParagraph();
      const tag = bullet ? "ul" : "ol";
      const pattern = bullet ? MD_BULLET : MD_ORDERED;
      const list = document.createElement(tag);
      list.className = "md-list";
      while (index < lines.length) {
        const item = lines[index].match(pattern);
        if (!item) break;
        const li = document.createElement("li");
        appendInline(li, item[1]);
        list.appendChild(li);
        index += 1;
      }
      fragment.appendChild(list);
      continue;
    }

    const quote = line.match(MD_QUOTE);
    if (quote) {
      flushParagraph();
      const node = document.createElement("blockquote");
      node.className = "md-quote";
      const inner = [];
      while (index < lines.length) {
        const item = lines[index].match(MD_QUOTE);
        if (!item) break;
        inner.push(item[1]);
        index += 1;
      }
      appendInline(node, inner.join("\n"));
      fragment.appendChild(node);
      continue;
    }

    paragraph.push(line);
    index += 1;
  }

  flushParagraph();
  return fragment;
}

function appendText(parent, className, value) {
  const node = document.createElement("p");
  node.className = className;
  node.textContent = text(value);
  parent.appendChild(node);
  return node;
}

// 长结果或多段结果才需要「全文」入口；短消息不加控件，界面保持干净。
const SHEET_BLOCK = /(^|\n)\s*(#{1,3}\s|[-*+]\s|\d+[.)]\s|>|```)/;
function needsSheet(value) {
  const source = text(value);
  if (!source) return false;
  return source.length > 300 || SHEET_BLOCK.test(source);
}

function workingBubble() {
  const row = document.createElement("div");
  row.className = "turn-message turn-bot";
  const bubble = document.createElement("div");
  bubble.className = "turn-bubble working-bubble";
  bubble.dataset.working = "true";
  // 三个点是装饰：读屏只需要一个「正在处理」，不要把三个 i 念出来。
  bubble.setAttribute("role", "img");
  bubble.setAttribute("aria-label", "主 Bot 正在处理");
  for (let index = 0; index < 3; index += 1) {
    const dot = document.createElement("i");
    dot.setAttribute("aria-hidden", "true");
    bubble.appendChild(dot);
  }
  row.appendChild(bubble);
  return row;
}

function renderTurn(turn) {
  const article = document.createElement("article");
  article.className = "turn";

  if (turn.instruction) {
    const userRow = document.createElement("div");
    userRow.className = "turn-message turn-user";
    const userBubble = document.createElement("div");
    userBubble.className = "turn-bubble";
    userBubble.textContent = turn.instruction;
    userRow.appendChild(userBubble);
    article.appendChild(userRow);
    // 服务端明确没接这条交办（不是「结果未知」）才给重发。
    // 结果未知的回合进 pending_check，绝不能换编号重发，否则可能重复执行。
    if (turn.retryable && !isActive(turn)) {
      const retryRow = document.createElement("div");
      retryRow.className = "turn-retry";
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "retry-turn";
      retry.textContent = "未发送 · 重新发送";
      retry.setAttribute("aria-label", "重新发送这条交办");
      retry.addEventListener("click", () => retryTurn(turn));
      retryRow.appendChild(retry);
      article.appendChild(retryRow);
    }
  }

  if (turn.text) {
    const botRow = document.createElement("div");
    botRow.className = "turn-message turn-bot";
    const botBubble = document.createElement("div");
    botBubble.className = "turn-bubble md";
    // 主 Bot 的结果按 Markdown 子集渲染；用户说的话仍按字面显示（见上面的 userBubble）。
    botBubble.appendChild(renderMarkdown(turn.text));
    botRow.appendChild(botBubble);
    article.appendChild(botRow);
  } else if (isActive(turn)) {
    // 还没正文但仍在跑：给一个会动但很窄的气泡，而不是一行灰字。
    article.appendChild(workingBubble());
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
  if (turn.text && needsSheet(turn.text)) {
    const openSheetButton = document.createElement("button");
    openSheetButton.type = "button";
    openSheetButton.className = "sheet-open";
    openSheetButton.textContent = "全文";
    openSheetButton.setAttribute("aria-label", "查看这条结果的全文，可选中复制");
    openSheetButton.addEventListener("click", () => openSheet(turn));
    meta.appendChild(openSheetButton);
  }
  article.appendChild(meta);

  if (turn.progress && isActive(turn)) appendText(article, "turn-progress", turn.progress);
  if (turn.error) appendText(article, "turn-error", turn.error);
  if (turn.status === "pending_check") appendText(article, "turn-progress", "提交结果待核查，Bot Studio 不会重复提交。");
  return article;
}

function scrollingRoot() {
  return document.scrollingElement || document.documentElement;
}

// 轮询每 1.6 秒把状态拉一次。原来每次都 replaceChildren 整段重建，代价有两个：
// 用户长按选中的文字会被抹掉（想复制一段结果时最气人），长对话每次还要重排全部节点。
// 现在按回合缓存节点：条目与顺序没变，就只替换内容真的变了的那几条。
const turnNodes = new Map(); // 回合标识 -> { node, sig }
let turnOrderKey = ""; // 当前 DOM 里回合的顺序，用来判断要不要整表重建

function turnIdentity(turn) {
  return text(turn.clientRequestId) || text(turn.requestId) || text(turn.id);
}

// 只放进真正影响 DOM 的字段：状态、进度、正文、错误、能否重发、两个时间戳。
function turnSignature(turn) {
  return [
    statusKey(turn.status),
    text(turn.progress),
    text(turn.error),
    text(turn.text),
    turn.retryable === true,
    text(turn.updatedAt),
    text(turn.createdAt),
    text(turn.requestId),
  ].join("\u0001");
}

// 清空对话（授权失效、切主 Bot、加载失败）时一并忘掉缓存。
// 说明：这几条路径目前都会让回合顺序也变掉，本来就落到整表重建那条分支，所以这里是兜底。
// 没有用例能单独咬住它（401 之后页面按设计只能回配对页，页内没有回到对话的路径），
// 因此不声称它被闸门覆盖。
function resetTurnRender() {
  ui.history.replaceChildren();
  turnNodes.clear();
  turnOrderKey = "";
}

function renderTurns({ pin = "auto" } = {}) {
  const root = scrollingRoot();
  const before = { top: root.scrollTop, gap: root.scrollHeight - root.scrollTop - root.clientHeight };
  const wasNearBottom = before.gap < 72;
  const order = state.turns.map(turnIdentity).join("\u0002");
  if (order !== turnOrderKey) {
    // 有新回合、少了回合、或顺序变了：这条路径整表重建，缓存跟着重来。
    resetTurnRender();
    turnOrderKey = order;
    let renderedDay = "";
    state.turns.forEach((turn) => {
      const key = dayKey(turn.createdAt || turn.updatedAt);
      // 只在自然日变化时插一条，隔夜的历史才有日期，同一天不重复刷日期。
      if (key && key !== renderedDay) {
        renderedDay = key;
        const separator = document.createElement("p");
        separator.className = "day-separator";
        separator.setAttribute("role", "heading");
        separator.setAttribute("aria-level", "2");
        separator.textContent = dayLabel(turn.createdAt || turn.updatedAt);
        ui.history.appendChild(separator);
      }
      const node = renderTurn(turn);
      ui.history.appendChild(node);
      turnNodes.set(turnIdentity(turn), { node, sig: turnSignature(turn) });
    });
  } else {
    // 只换内容变了的回合，其余节点（连同里面的文本选区）原样留着。
    state.turns.forEach((turn) => {
      const identity = turnIdentity(turn);
      const entry = turnNodes.get(identity);
      const sig = turnSignature(turn);
      if (!entry || entry.sig === sig) return;
      const node = renderTurn(turn);
      entry.node.replaceWith(node);
      turnNodes.set(identity, { node, sig });
    });
  }
  setVisible(ui.empty, state.turns.length === 0);
  if (pin === "bottom" || (pin === "auto" && wasNearBottom)) root.scrollTop = root.scrollHeight;
  else root.scrollTop = before.top;
  updateJumpLatest();
  announceTurnState();
}

// 阅读位置现在会被保留，所以需要给一个回到底部的出口：翻上去超过 JUMP_AWAY_PX
// 才出现，贴底就收起。
function updateJumpLatest() {
  if (!ui.jumpLatest) return;
  const root = scrollingRoot();
  const gap = root.scrollHeight - root.scrollTop - root.clientHeight;
  setVisible(ui.jumpLatest, state.turns.length > 0 && !ui.chat.hidden && gap > JUMP_AWAY_PX);
}

function jumpToLatest() {
  const root = scrollingRoot();
  root.scrollTop = root.scrollHeight;
  updateJumpLatest();
}

// ── 草稿 ──────────────────────────────────────────────────────────────────
let draftTimer = null;

function writeDraft(value) {
  try {
    if (value) window.localStorage.setItem(DRAFT_KEY, value);
    else window.localStorage.removeItem(DRAFT_KEY);
  } catch {
    // 隐私模式或配额满：草稿存不下就算了，绝不能因此耽误发送。
  }
}

function readDraft() {
  try {
    return window.localStorage.getItem(DRAFT_KEY) || "";
  } catch {
    return "";
  }
}

function scheduleDraftSave() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    draftTimer = null;
    writeDraft(ui.input.value);
  }, DRAFT_SAVE_DELAY_MS);
}

// 页面被关掉/切到后台时立刻落盘，别等防抖。reload 前只剩这一下机会。
function flushDraft() {
  clearTimeout(draftTimer);
  draftTimer = null;
  writeDraft(ui.input.value);
}

function clearDraft() {
  clearTimeout(draftTimer);
  draftTimer = null;
  writeDraft("");
}

// ── 全文面板 ───────────────────────────────────────────────────────────────
let sheetReturnFocus = null;

function setSheetStatus(message) {
  if (ui.sheetStatus) ui.sheetStatus.textContent = text(message);
}

function openSheet(turn) {
  if (!ui.textSheet || !turn?.text) return;
  ui.sheetBody.textContent = turn.text;
  setSheetStatus("");
  sheetReturnFocus = document.activeElement;
  setVisible(ui.textSheet, true);
  ui.sheetClose.focus();
}

function closeSheet() {
  if (!ui.textSheet || ui.textSheet.hidden) return;
  setVisible(ui.textSheet, false);
  ui.sheetBody.textContent = "";
  setSheetStatus("");
  const target = sheetReturnFocus;
  sheetReturnFocus = null;
  if (target && typeof target.focus === "function") target.focus();
}

async function copySheetText() {
  const value = ui.sheetBody.textContent || "";
  if (!value) return;
  try {
    if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
    await navigator.clipboard.writeText(value);
    setSheetStatus("已复制");
  } catch {
    // 剪贴板被拒时不能让按钮看起来没反应：退回 execCommand 并如实说结果。
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "true");
    area.className = "sr-only";
    document.body.appendChild(area);
    area.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    }
    area.remove();
    setSheetStatus(copied ? "已复制" : "复制失败，请长按选中后复制");
  }
}

// ── 文件浏览（服务器端 Bot 空间文件） ─────────────────────────────────────
// 列表与内容都走 /api/hub/files：会话 Cookie 鉴权，Node 令牌只在服务端。
// 渲染口径与桌面查看器一致：MD 渲染、HTML 沙箱 iframe（脚本不执行）、媒体原生标签。
const FILE_KIND_META = {
  markdown: { icon: "MD", label: "Markdown" },
  html: { icon: "<>", label: "网页（脚本不执行）" },
  image: { icon: "图", label: "图片" },
  video: { icon: "播", label: "视频" },
  audio: { icon: "声", label: "音频" },
  text: { icon: "TXT", label: "文本" },
  pdf: { icon: "PDF", label: "PDF" },
  unknown: { icon: "?", label: "文件" },
};

function fileMeta(kind) {
  return FILE_KIND_META[kind] || FILE_KIND_META.unknown;
}

function fileContentUrl(botId, name) {
  return "/api/hub/files/content?botId=" + encodeURIComponent(botId) + "&name=" + encodeURIComponent(name);
}

function formatFileSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return "";
  if (value < 1024) return value + " B";
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + " KB";
  return (value / 1024 / 1024).toFixed(1) + " MB";
}

function setFilesStatus(message) {
  ui.filesStatus.textContent = text(message);
}

function setViewerStatus(message) {
  ui.viewerStatus.textContent = text(message);
}

let filesReturnFocus = null;

function openFiles() {
  filesReturnFocus = document.activeElement;
  if (ui.filesSearch.value) ui.filesSearch.value = "";
  setVisible(ui.filesSheet, true);
  ui.filesClose.focus();
  loadFiles();
}

function closeFiles() {
  if (ui.filesSheet.hidden) return;
  closeViewer(true);
  setVisible(ui.filesSheet, false);
  ui.filesBody.textContent = "";
  setFilesStatus("");
  const target = filesReturnFocus;
  filesReturnFocus = null;
  if (target && typeof target.focus === "function") target.focus();
}

let filesCache = null; // 最近一次 /api/hub/files 的数据；搜索在这个缓存上过滤，不再发请求

async function loadFiles() {
  setFilesStatus("正在读取文件…");
  ui.filesBody.textContent = "";
  try {
    const data = await api("/api/hub/files");
    filesCache = Array.isArray(data.bots) ? data.bots : [];
    renderFilesList();
  } catch (error) {
    setFilesStatus(error instanceof HubError || error instanceof AuthError
      ? text(error.message) : "文件列表读取失败，请稍后再试");
  }
}

// 图片缩略图只给小图：大图点开再看，避免列表一次拉一堆原图。
const THUMBNAIL_MAX_BYTES = 500 * 1024;

function renderFilesList() {
  const filter = (ui.filesSearch.value || "").trim().toLowerCase();
  ui.filesBody.textContent = "";
  let total = 0;
  for (const bot of filesCache || []) {
    const files = (Array.isArray(bot.files) ? bot.files : [])
      .filter(file => file?.name && (!filter || file.name.toLowerCase().includes(filter)));
    if (filter && !files.length && !bot.error) continue;
    const group = document.createElement("section");
    group.className = "files-group";
    const head = document.createElement("p");
    head.className = "files-group-title";
    head.textContent = text(bot.name || bot.id) + (files.length ? " · " + files.length : "");
    group.appendChild(head);
    if (bot.error) {
      const bad = document.createElement("p");
      bad.className = "files-group-error";
      bad.textContent = "这一位的文件暂时读不到";
      group.appendChild(bad);
    }
    const list = document.createElement("div");
    list.className = "files-list";
    if (!files.length && !bot.error) {
      const empty = document.createElement("p");
      empty.className = "files-empty";
      empty.textContent = filter ? "没有匹配的文件" : "这位 Bot 暂时没有文件";
      list.appendChild(empty);
    }
    for (const file of files) {
      total += 1;
      const meta = fileMeta(file.kind);
      const row = document.createElement("button");
      row.type = "button";
      row.className = "file-row";
      let lead;
      if (file.kind === "image" && file.onDisk !== false && Number(file.size) <= THUMBNAIL_MAX_BYTES) {
        lead = document.createElement("img");
        lead.className = "file-thumb";
        lead.loading = "lazy";
        lead.alt = "";
        lead.src = fileContentUrl(bot.id, file.name);
        lead.addEventListener("error", () => {
          const fallback = document.createElement("span");
          fallback.className = "file-icon";
          fallback.setAttribute("aria-hidden", "true");
          fallback.textContent = meta.icon;
          lead.replaceWith(fallback);
        });
      } else {
        lead = document.createElement("span");
        lead.className = "file-icon";
        lead.setAttribute("aria-hidden", "true");
        lead.textContent = meta.icon;
      }
      const copy = document.createElement("span");
      copy.className = "file-copy";
      const name = document.createElement("span");
      name.className = "file-name";
      name.textContent = file.name;
      const sub = document.createElement("span");
      sub.className = "file-sub";
      sub.textContent = [meta.label, formatFileSize(file.size), file.taskId ? "派单产物" : ""]
        .filter(Boolean).join(" · ") + (file.onDisk === false ? " · 未落盘" : "");
      copy.append(name, sub);
      row.append(lead, copy);
      row.addEventListener("click", () => openFile(text(bot.id), file));
      list.appendChild(row);
    }
    group.appendChild(list);
    ui.filesBody.appendChild(group);
  }
  setFilesStatus(total ? "" : (filter ? "没有匹配的文件" : "还没有可浏览的文件"));
}

let viewerState = null; // { botId, file, showingSource }

function closeViewer(keepFiles) {
  if (ui.viewerSheet.hidden) return;
  setVisible(ui.viewerSheet, false);
  ui.viewerBody.textContent = "";
  setViewerStatus("");
  ui.viewerToggle.hidden = true;
  ui.viewerDownload.hidden = true;
  viewerState = null;
  if (!keepFiles) {
    const target = filesReturnFocus;
    if (target && typeof target.focus === "function") target.focus();
  }
}

async function fetchFileText(url) {
  // fetchWithTimeout 返回的 body 已经是文本，不能再 .text()。
  const { response, body } = await fetchWithTimeout(url, { credentials: "same-origin", cache: "no-store" });
  if (!response.ok) throw new HubError("内容读取失败（" + response.status + "）", { status: response.status });
  return body;
}

function clearViewerBody() {
  ui.viewerBody.textContent = "";
}

function viewerDownloadNote(message) {
  const wrap = document.createElement("div");
  const note = document.createElement("p");
  note.className = "viewer-note";
  note.textContent = message + (viewerState ? "（iOS 上如未开始下载，长按按钮选「存储链接」。）" : "");
  const link = document.createElement("a");
  link.className = "viewer-download-link";
  link.href = viewerState ? fileContentUrl(viewerState.botId, viewerState.file.name) : "#";
  link.setAttribute("download", viewerState ? viewerState.file.name : "");
  link.textContent = "下载原文件";
  wrap.append(note, link);
  return wrap;
}

function viewerFallback(kind) {
  ui.viewerBody.appendChild(viewerDownloadNote(kind === "pdf"
    ? "PDF 不在页面里预览。"
    : "这类文件不预览。"));
}

const VIEWER_TEXT_MAX_BYTES = 2 * 1024 * 1024;

async function renderViewer(showSource) {
  const { botId, file } = viewerState;
  const kind = file.kind;
  const url = fileContentUrl(botId, file.name);
  clearViewerBody();
  if (["markdown", "html", "text"].includes(kind) && Number(file.size) > VIEWER_TEXT_MAX_BYTES) {
    ui.viewerBody.appendChild(viewerDownloadNote("文件超过 2 MB，页面里不载入；用下面的按钮拿原文件。"));
    setViewerStatus("");
    return;
  }
  if (["markdown", "html", "text"].includes(kind)) setViewerStatus("正在载入…");
  try {
    if (kind === "markdown" || kind === "text") {
      const raw = await fetchFileText(url);
      if (viewerState.showingSource || kind === "text") {
        const pre = document.createElement("pre");
        pre.className = "viewer-source";
        pre.textContent = raw;
        ui.viewerBody.appendChild(pre);
      } else {
        const article = document.createElement("article");
        article.className = "viewer-md";
        article.appendChild(renderMarkdown(raw));
        ui.viewerBody.appendChild(article);
      }
      setViewerStatus("");
      return;
    }
    if (kind === "html") {
      if (viewerState.showingSource) {
        const raw = await fetchFileText(url);
        const pre = document.createElement("pre");
        pre.className = "viewer-source";
        pre.textContent = raw;
        ui.viewerBody.appendChild(pre);
      } else {
        const frame = document.createElement("iframe");
        frame.className = "viewer-frame";
        // sandbox 不给任何权限：脚本不执行，纯静态渲染。
        frame.setAttribute("sandbox", "");
        frame.title = "HTML 静态预览";
        frame.src = url;
        ui.viewerBody.appendChild(frame);
        const note = document.createElement("p");
        note.className = "viewer-note";
        note.textContent = "静态预览：脚本不执行，页面引用的其他资源不加载。";
        ui.viewerBody.appendChild(note);
      }
      setViewerStatus("");
      return;
    }
    if (kind === "image" || kind === "video" || kind === "audio") {
      const tag = kind === "image" ? "img" : kind;
      const media = document.createElement(tag);
      media.className = "viewer-media";
      if (tag !== "img") {
        media.controls = true;
        media.setAttribute("playsinline", "");
        media.preload = "metadata";
      }
      media.src = url;
      media.addEventListener("error", () => {
        clearViewerBody();
        viewerFallback(kind);
      });
      ui.viewerBody.appendChild(media);
      setViewerStatus("");
      return;
    }
    viewerFallback(kind);
  } catch (error) {
    clearViewerBody();
    setViewerStatus(error instanceof HubError ? text(error.message) : "内容读取失败，请稍后再试");
  }
}

function openFile(botId, file) {
  if (!botId || !file?.name || file.onDisk === false) {
    setFilesStatus(file && file.onDisk === false ? "这个文件只在列表里，还没有落到服务器磁盘" : "");
    return;
  }
  const kind = file.kind;
  viewerState = { botId, file, showingSource: false };
  ui.viewerTitle.textContent = file.name;
  const toggleLabel = kind === "html" ? "看源码" : "看原文";
  ui.viewerToggle.hidden = !(kind === "markdown" || kind === "html");
  ui.viewerToggle.textContent = toggleLabel;
  ui.viewerDownload.hidden = !(kind === "pdf" || kind === "unknown");
  if (!ui.viewerDownload.hidden) ui.viewerDownload.href = fileContentUrl(botId, file.name);
  setVisible(ui.viewerSheet, true);
  ui.viewerClose.focus();
  renderViewer(false);
}

function toggleViewer() {
  if (!viewerState || ui.viewerToggle.hidden) return;
  viewerState.showingSource = !viewerState.showingSource;
  ui.viewerToggle.textContent = viewerState.file.kind === "html"
    ? (viewerState.showingSource ? "看预览" : "看源码")
    : (viewerState.showingSource ? "看渲染" : "看原文");
  renderViewer(viewerState.showingSource);
}

// 历史不再是 live region（整段重建会把同一段话反复念给读屏用户），
// 状态改由这里单独播报；同一句话不重复念。
let lastAnnounced = "";
function announce(message) {
  const value = text(message).trim();
  if (!value || value === lastAnnounced || !ui.progressLive) return;
  lastAnnounced = value;
  ui.progressLive.textContent = value;
}

function announceTurnState() {
  const active = state.turns.find((turn) => isActive(turn));
  if (active) return announce(`${statusLabel(active.status)}${active.progress ? "：" + active.progress : ""}`);
  const last = state.turns[state.turns.length - 1];
  if (last) announce(statusLabel(last.status));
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
  const connected = state.online && state.hubReachable;
  const status = state.reconnecting ? "连接中" : connected ? "在线" : state.online ? "未连接" : "离线";
  ui.networkBadge.textContent = status;
  ui.networkBadge.className = "network-badge" + (state.reconnecting ? " connecting" : connected ? "" : " offline");
  setVisible(ui.reconnect, !state.reconnecting && !connected);
  ui.reconnect.disabled = state.reconnecting;
  const canSend = connected && state.ready && !state.sending && !state.loading && !state.refreshInFlight;
  ui.input.disabled = !canSend;
  ui.send.disabled = !canSend;
  renderLinkNotice(connected);
}

// 断连提示条。renderNetwork 每轮轮询都会走到这里，所以**文案没变就不写 DOM**：
// role=alert 是 assertive，重复写入同一句话会把读屏用户烦死。
function renderLinkNotice(connected) {
  if (!ui.linkNotice) return;
  const message = connected || ui.chat.hidden
    ? ""
    : !state.online
      ? "已离线 · 屏幕上的记录不会消失"
      : state.reconnecting
        ? "正在重新连接 Hub…"
        : "Hub 暂时连不上 · 点右上角重新连接";
  if (ui.linkNotice.textContent !== message) ui.linkNotice.textContent = message;
  setVisible(ui.linkNotice, message !== "");
}

function renderComposer() {
  const target = stoppableTurn();
  ui.stop.hidden = !target;
  ui.stop.disabled = !target || state.reconnecting || !state.online || !state.hubReachable;
  ui.send.textContent = state.sending ? "发送中" : "发送";
  renderNetwork();
}

function showAuth(error) {
  state.generation += 1;
  stopPolling();
  clearReconnect();
  state.authorized = false;
  state.csrf = "";
  state.me = null;
  state.identity = null;
  state.bot = null;
  state.primaryBotId = "";
  state.turns = [];
  state.hubReachable = false;
  state.reconnecting = false;
  state.ready = false;
  state.sending = false;
  resetTurnRender();
  setVisible(ui.empty, false);
  // 全文面板里是主 Bot 的完整结果：授权失效时不清掉，私有内容会留在屏幕上。
  closeSheet();
  ui.input.value = "";
  // 授权失效/读不到主 Bot 时连草稿一起清：这是「设备上不留私有文本」的一部分，
  // 否则下一次打开会把用户写的内容原样恢复出来。
  clearDraft();
  setSubmitStatus("");
  setVisible(ui.retry, false);
  setVisible(ui.reconnect, false);
  setVisible(ui.loading, false);
  setVisible(ui.chat, false);
  setVisible(ui.auth, true);
  ui.authTitle.textContent = error?.message || "需要连接你的 Hub";
  ui.authCopy.textContent = "设备授权已失效或尚未完成，请回到配对页面重新连接。";
}

function showLoadError(error) {
  state.generation += 1;
  stopPolling();
  clearReconnect();
  state.identity = null;
  state.bot = null;
  state.primaryBotId = "";
  state.turns = [];
  state.online = false;
  state.hubReachable = false;
  state.reconnecting = false;
  state.ready = false;
  state.sending = false;
  resetTurnRender();
  setVisible(ui.empty, false);
  // 全文面板里是主 Bot 的完整结果：授权失效时不清掉，私有内容会留在屏幕上。
  closeSheet();
  ui.input.value = "";
  // 授权失效/读不到主 Bot 时连草稿一起清：这是「设备上不留私有文本」的一部分，
  // 否则下一次打开会把用户写的内容原样恢复出来。
  clearDraft();
  setSubmitStatus("");
  setVisible(ui.loading, false);
  setVisible(ui.chat, false);
  setVisible(ui.auth, true);
  setVisible(ui.retry, true);
  setVisible(ui.reconnect, false);
  ui.authTitle.textContent = error?.network ? "暂时无法连接 Hub" : "暂时无法读取主 Bot";
  ui.authCopy.textContent = error?.code === "HUB_CHAT_SNAPSHOT_MISMATCH"
    ? "主 Bot 状态刚刚变化，请重新读取后再继续。"
    : "请检查 Hub 状态后重试；已有配对不会被自动替换。";
}

function markHubUnavailable(message = "Hub 暂时不可达，点击重新连接。") {
  // Keep browser connectivity separate from the Hub reachability probe. A
  // stopped/restarting Hub should not tell the user that the phone is offline.
  state.online = navigator.onLine !== false;
  state.hubReachable = false;
  state.reconnecting = false;
  stopPolling();
  renderNetwork();
  renderComposer();
  if (message) setSubmitStatus(message, "error");
  scheduleReconnect();
}

function clearReconnect() {
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  state.reconnectAttempts = 0;
}

function scheduleReconnect() {
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  if (document.hidden || navigator.onLine === false || !state.authorized || ui.chat.hidden || state.hubReachable) return;
  const delay = Math.min(15000, 2500 * 2 ** Math.min(state.reconnectAttempts, 3));
  state.reconnectAttempts += 1;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    if (document.hidden || navigator.onLine === false || !state.authorized || ui.chat.hidden || state.refreshInFlight || state.hubReachable) return;
    refreshHistory({ resume: true });
  }, delay);
}

function clearStaleNetworkStatus() {
  const message = text(ui.submitStatus.textContent);
  if (ui.submitStatus.classList.contains("error") && !message.includes("待核查")) setSubmitStatus("");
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
    // 只有「服务端明确拒绝」时才置 true；结果未知的回合走 pending_check，永远不可重发。
    retryable: false,
  };
}

function makeRequestId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto?.getRandomValues?.(bytes);
  return "mobile-" + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("") + "-" + Date.now().toString(36);
}

// 「当前回合」按屏幕顺序取**最新**那条还在跑的。state.turns 是历史顺序（旧 → 新），
// 所以要从后往前找：Hub 允许同时 3 条在跑，取到最早那条等于答非所问（见 stoppableTurn）。
function currentActive() {
  for (let i = state.turns.length - 1; i >= 0; i -= 1) {
    const turn = state.turns[i];
    if (isActive(turn) && (turn.requestId || turn.clientRequestId)) return turn;
  }
  return null;
}

// 输入条上的「停止」要停哪一条。只有拿到服务端编号的回合才停得掉：
// 刚发出去、回执还没回来的那条只有本地编号，对它发取消等于对着空气点。
// 这个函数同时决定按钮显不显示、可不可点、点了停哪条 —— 三件事必须是同一个判据，
// 原来是 some() 判可见、find() 定目标，一旦有多条在跑就会「看得见、点下去停错了」。
function stoppableTurn() {
  for (let i = state.turns.length - 1; i >= 0; i -= 1) {
    const turn = state.turns[i];
    if (isActive(turn) && turn.requestId) return turn;
  }
  return null;
}

function schedulePoll(requestId, delay = 1600) {
  clearTimeout(state.pollTimer);
  state.pollRequestId = requestId;
  if (document.hidden) {
    state.pollTimer = null;
    return;
  }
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
  if (document.hidden || !state.online || !state.hubReachable) return;
  const generation = state.generation;
  state.pollBusy = true;
  state.pollAttempts += 1;
  try {
    let turn;
    if (requestId) {
      const data = await api("/api/hub/chat/requests/" + encodeURIComponent(requestId));
      if (!authorizedGenerationCurrent(generation) || state.pollRequestId !== requestId) return;
      const request = data.request || data;
      turn = mergeRequest(request);
    }
    if (!authorizedGenerationCurrent(generation) || state.pollRequestId !== requestId) return;
    renderTurns();
    renderComposer();
    if (turn && !isTerminal(turn) && state.pollAttempts < 120) schedulePoll(turn.requestId || turn.clientRequestId, 1600);
    else {
      stopPolling();
      // 一次只轮一条，但这条终结后要把轮询交给下一条还在跑的回合。原来这里直接停手，
      // 于是同时发两条时，第二条会永远停在「执行中」——Hub 允许 3 条并发，
      // 所以这不是理论情形。只接力「终结」的这一条：pending_check 不接力，
      // 否则两条待核查回合会每 1.6 秒互相踢一次、永远停不下来。
      if (turn && isTerminal(turn)) chainPolling(turn.requestId || requestId);
    }
  } catch (error) {
    if (!authorizedGenerationCurrent(generation)) return;
    if (error.auth) {
      showAuth(error);
    } else if (error.network) {
      markHubUnavailable("Hub 暂时不可达，点击重新连接；当前记录仍保留在屏幕上。");
    } else if (error.status === 404 && state.pollAttempts < 12) {
      // A lost submit response may leave us with only clientRequestId. Read
      // history to recover the server request id; never POST the task again.
      await refreshHistory({ resume: false });
      if (!authorizedGenerationCurrent(generation)) return;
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
    if (generationCurrent(generation)) state.pollBusy = false;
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

// 一条回合终结后，把轮询交给另一条还在跑的回合（倒序找最新的那条）。
// finishedId 排掉刚轮完的那条，免得原地重开；pending_check 跳过 ——
// 那种状态的含义就是「别再查了，等用户手动刷新」，接力会变成两条互相踢。
function chainPolling(finishedId) {
  for (let i = state.turns.length - 1; i >= 0; i -= 1) {
    const turn = state.turns[i];
    const id = turn.requestId || turn.clientRequestId;
    if (!id || id === finishedId || !isActive(turn)) continue;
    if (statusKey(turn.status) === "pending_check") continue;
    startPolling(id);
    return true;
  }
  return false;
}

async function refreshHistory({ resume = true, force = false } = {}) {
  if (!state.authorized || state.refreshInFlight) return false;
  if (document.hidden && !force) return false;
  let generation = state.generation;
  state.refreshInFlight = true;
  state.reconnecting = true;
  state.hubReachable = false;
  renderNetwork();
  renderComposer();
  try {
    // Reconfirm the device session before treating the Hub as reachable again.
    await ensureSession();
    if (!generationCurrent(generation)) return false;
    const [identity, data] = await Promise.all([
      api("/api/hub/chat/identity"),
      api("/api/hub/chat/history?conversationId=main"),
    ]);
    if (!authorizedGenerationCurrent(generation)) return false;
    const snapshot = snapshotIdentity(identity, data);
    const primaryChanged = Boolean(state.primaryBotId && state.primaryBotId !== snapshot.primaryBotId);
    // 本地回合分两种：还在跑的，和「服务端明确拒绝、等用户重发」的。
    // 只保留前者会让重连把用户写好的交办悄悄吃掉，所以两种都留着。
    const previous = primaryChanged
      ? []
      : state.turns.filter((turn) => turn.local && (isActive(turn) || turn.retryable === true));
    if (primaryChanged) {
      // In-flight polls for the previous primary must not merge after this
      // snapshot becomes authoritative.
      state.generation += 1;
      generation = state.generation;
    }
    state.identity = identity;
    state.bot = identity.primaryBot;
    state.primaryBotId = snapshot.primaryBotId;
    state.ready = primaryReady(identity);
    const turns = normalizeTurns(data);
    for (const pending of previous) {
      if (!turns.some((turn) =>
        (pending.clientRequestId && turn.clientRequestId === pending.clientRequestId) ||
        (pending.requestId && turn.requestId === pending.requestId)
      )) turns.push(pending);
    }
    state.turns = turns;
    state.online = navigator.onLine !== false;
    state.hubReachable = true;
    state.reconnecting = false;
    clearReconnect();
    if (primaryChanged) {
      stopPolling();
      resetTurnRender();
    }
    renderHeader();
    renderTurns();
    clearStaleNetworkStatus();
    renderComposer();
    const active = currentActive();
    if (resume && active) startPolling(active.requestId || active.clientRequestId, active.status === "pending_check");
    return true;
  } catch (error) {
    if (!generationCurrent(generation)) return false;
    if (error.auth) showAuth(error);
    else if (error.code === "BOT_NOT_FOUND" || error.code === "HUB_CHAT_SNAPSHOT_MISMATCH") {
      showLoadError(error);
    } else {
      markHubUnavailable(error.network
        ? "Hub 暂时不可达，点击重新连接；当前记录仍保留在屏幕上。"
        : "暂时无法确认 Hub 状态，点击重新连接；当前记录仍保留在屏幕上。");
    }
    return false;
  } finally {
    state.refreshInFlight = false;
    renderComposer();
  }
}

async function cancelRequest(requestId) {
  const turn = state.turns.find((item) => item.requestId === requestId || item.clientRequestId === requestId);
  if (!turn || !requestId || turn.status === "canceling") return;
  const generation = state.generation;
  turn.status = "canceling";
  turn.progress = "正在停止…";
  renderTurns();
  try {
    const data = await api("/api/hub/chat/requests/" + encodeURIComponent(requestId) + "/cancel", {
      method: "POST",
      body: {},
    });
    if (!authorizedGenerationCurrent(generation)) return;
    mergeRequest(data.request || data);
    setSubmitStatus("已发送停止请求");
    renderTurns();
    if (turn && turn.requestId) startPolling(turn.requestId);
  } catch (error) {
    if (!authorizedGenerationCurrent(generation)) return;
    if (error.auth) return showAuth(error);
    if (error.network || error.unknown) {
      turn.status = "pending_check";
      turn.progress = "停止结果待核查，不会重复操作。";
      markHubUnavailable("停止结果待核查，点击重新连接；不会重复操作。");
      renderTurns();
      return;
    }
    turn.status = "running";
    turn.progress = "停止未完成，请稍后重试";
    setSubmitStatus(error.message, "error");
    renderTurns();
  }
}

// 提交一条本地回合。首次发送与「重新发送」共用这一条路径，免得两份重试逻辑
// 在「结果未知时不许换编号」这条规则上分叉。
// clearInput 只给首次发送用：点「重新发送」时用户可能正在打下一句，不能顺手清掉。
async function deliver(requestId, instruction, { clearInput = false } = {}) {
  const generation = state.generation;
  const pending = localTurn(requestId, instruction);
  state.turns.push(pending);
  if (clearInput) {
    ui.input.value = "";
    clearDraft();
    resizeInput();
  }
  state.sending = true;
  setSubmitStatus("正在提交…");
  renderTurns({ pin: "bottom" });
  renderComposer();
  try {
    const data = await api("/api/hub/chat/requests", {
      method: "POST",
      body: { requestId, conversationId: "main", text: instruction },
    });
    if (!authorizedGenerationCurrent(generation)) return;
    const turn = mergeRequest(data.request || data);
    if (turn) turn.local = false;
    setSubmitStatus(data.duplicate ? "已找到这次交办的已有记录" : "已交给主 Bot");
    renderTurns();
    if (turn && !isTerminal(turn)) startPolling(turn.requestId || turn.clientRequestId || requestId);
  } catch (error) {
    if (!authorizedGenerationCurrent(generation)) return;
    if (error.auth) {
      showAuth(error);
      return;
    }
    const turn = state.turns.find((item) => item.requestId === requestId || item.clientRequestId === requestId);
    if (turn && (error.network || error.unknown || error.status >= 500)) {
      // 结果未知：可能已经落到服务端。只能核查，绝不能换个编号再发一次。
      turn.status = "pending_check";
      turn.retryable = false;
      turn.progress = "提交结果待核查，不会换编号重试。";
      markHubUnavailable("提交结果待核查，点击重新连接；不会换编号重试。", "error");
      renderTurns();
    } else {
      if (turn) {
        // 这一支只收「服务端明确没接」的错误：4xx 校验失败、BOT_NOT_FOUND、
        // REQUEST_CONFLICT、主 Bot 已变化等。既然确定没接，换新编号重发是安全的。
        turn.status = "error";
        turn.retryable = true;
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
  if (!state.online || !state.hubReachable || state.reconnecting) {
    setSubmitStatus("Hub 尚未连接，点击重新连接后再发送。", "error");
    return;
  }
  await deliver(makeRequestId(), instruction, { clearInput: true });
}

// 重发一条被明确拒绝的交办。原地替换那一条（服务端从未接受过它，没必要在屏幕上
// 留两个一模一样的句子），用新编号重发，并把旧文案清掉。
async function retryTurn(turn) {
  if (state.sending) return;
  if (!turn?.instruction) return;
  if (!state.authorized) return showAuth();
  if (!state.ready) {
    setSubmitStatus("当前主 Bot 尚未配置模型，不能发送。", "error");
    return;
  }
  if (!state.online || !state.hubReachable || state.reconnecting) {
    setSubmitStatus("Hub 尚未连接，点击重新连接后再发送。", "error");
    return;
  }
  // 待核查的回合不在可重发之列；按钮本身也不会渲染，这里是第二道闸。
  if (turn.status === "pending_check" || !turn.retryable) return;
  const index = state.turns.indexOf(turn);
  if (index < 0) return;
  state.turns.splice(index, 1);
  await deliver(makeRequestId(), turn.instruction);
}

function resizeInput() {
  const input = ui.input;
  if (!input) return;
  // 先收回 auto 再量 scrollHeight —— 已经撑开的高度会把测量值本身顶大。
  // 用 CSSOM 设高度不受 style-src 限制（被拒的是 style 属性），所以这里不需要内联 style。
  input.style.height = "auto";
  const needed = Math.min(MAX_COMPOSER_HEIGHT, Math.max(MIN_COMPOSER_HEIGHT, input.scrollHeight));
  input.style.height = needed + "px";
  // 到上限后由 textarea 自己滚动，别让输入框吃掉整个屏幕。
  input.classList.toggle("scrolls", input.scrollHeight > MAX_COMPOSER_HEIGHT);
}

async function load() {
  if (state.loading) return false;
  const generation = state.generation;
  state.loading = true;
  state.reconnecting = true;
  state.hubReachable = false;
  setVisible(ui.loading, true);
  setVisible(ui.auth, false);
  setVisible(ui.chat, false);
  setVisible(ui.retry, false);
  renderNetwork();
  try {
    await ensureSession();
    const [identity, history] = await Promise.all([
      api("/api/hub/chat/identity"),
      api("/api/hub/chat/history?conversationId=main"),
    ]);
    if (!generationCurrent(generation)) return false;
    const snapshot = snapshotIdentity(identity, history);
    state.identity = identity;
    state.bot = identity.primaryBot;
    state.primaryBotId = snapshot.primaryBotId;
    state.ready = primaryReady(identity);
    state.turns = normalizeTurns(history);
    state.online = navigator.onLine !== false;
    state.hubReachable = true;
    state.reconnecting = false;
    clearReconnect();
    setVisible(ui.loading, false);
    setVisible(ui.auth, false);
    setVisible(ui.chat, true);
    renderHeader();
    renderTurns();
    clearStaleNetworkStatus();
    renderComposer();
    const active = currentActive();
    if (active) startPolling(active.requestId || active.clientRequestId, active.status === "pending_check");
    return true;
  } catch (error) {
    if (!generationCurrent(generation)) return false;
    if (error.auth) showAuth(error);
    else if (error.code === "BOT_NOT_FOUND" || error.code === "HUB_CHAT_SNAPSHOT_MISMATCH") showLoadError(error);
    else showLoadError(error);
    return false;
  } finally {
    state.loading = false;
    renderComposer();
  }
}

async function retryConnection() {
  if (state.loading || state.refreshInFlight) return;
  clearReconnect();
  if (ui.chat.hidden) {
    await load();
  } else {
    await refreshHistory({ resume: true, force: true });
  }
}

function onOnline() {
  // The browser's online event only says that a network interface exists. Do
  // not re-enable sending until the Hub session, identity, and history all
  // complete a fresh read.
  state.reconnecting = true;
  state.hubReachable = false;
  clearReconnect();
  renderNetwork();
  if (state.authorized) {
    if (ui.chat.hidden) load();
    else refreshHistory({ resume: true, force: true });
  }
}

function onOffline() {
  state.online = false;
  state.hubReachable = false;
  state.reconnecting = false;
  clearReconnect();
  stopPolling();
  renderNetwork();
  // 断连只在提示条那一处说（它已经是 role=alert）。这里再写一遍 submit-status
  // 会让同一句话出现在屏幕上两遍、也被念两遍。
  if (ui.submitStatus.classList.contains("error")) setSubmitStatus("");
}

function attemptForegroundRecovery() {
  if (document.hidden || !state.authorized || state.loading || state.refreshInFlight) return;
  const now = Date.now();
  if (now - state.lastForegroundAttempt < FOREGROUND_RECONNECT_COOLDOWN_MS) return;
  state.lastForegroundAttempt = now;
  if (ui.chat.hidden) load();
  else refreshHistory({ resume: true, force: true });
}

// 键盘遮挡：原生外壳已用 IME insets 缩小 WebView，正常路径不需要这里。
// 但个别 ROM/输入法以浮层方式弹键盘（不调整窗口），此时 visualViewport 会变矮，
// 而布局视口不变 —— 输入条会被压在键盘下面。这里把差额记到 --kb-inset 上，
// CSS 用它抬高输入条；键盘收起时归零。
function setupKeyboardInsets() {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const apply = () => {
    const gap = Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop));
    // 小于 80px 的差额多半是浏览器工具栏折叠，不当键盘处理。
    document.documentElement.style.setProperty("--kb-inset", (gap > 80 ? gap : 0) + "px");
  };
  viewport.addEventListener("resize", apply);
  viewport.addEventListener("scroll", apply);
  apply();
}

ui.form.addEventListener("submit", submitMessage);
ui.input.addEventListener("input", () => {
  resizeInput();
  scheduleDraftSave();
});
ui.input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    ui.form.requestSubmit();
  }
});
ui.stop.addEventListener("click", () => {
  const target = stoppableTurn();
  if (target?.requestId) cancelRequest(target.requestId);
});
ui.retry.addEventListener("click", retryConnection);
ui.reconnect.addEventListener("click", retryConnection);
ui.jumpLatest.addEventListener("click", jumpToLatest);
ui.sheetCopy.addEventListener("click", copySheetText);
ui.sheetClose.addEventListener("click", closeSheet);
ui.textSheet.addEventListener("click", (event) => {
  // 点遮罩关闭；点面板内部不关。
  if (event.target === ui.textSheet) closeSheet();
});
ui.filesOpen.addEventListener("click", openFiles);
ui.filesClose.addEventListener("click", closeFiles);
ui.filesRefresh.addEventListener("click", () => loadFiles());
ui.filesSearch.addEventListener("input", () => renderFilesList());
ui.filesSheet.addEventListener("click", (event) => {
  if (event.target === ui.filesSheet) closeFiles();
});
ui.viewerClose.addEventListener("click", () => closeViewer(false));
ui.viewerToggle.addEventListener("click", toggleViewer);
ui.viewerSheet.addEventListener("click", (event) => {
  if (event.target === ui.viewerSheet) closeViewer(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (!ui.viewerSheet.hidden) closeViewer(false);
    else closeSheet();
  }
});
window.addEventListener("scroll", updateJumpLatest, { passive: true });
window.addEventListener("resize", updateJumpLatest);
window.addEventListener("online", onOnline);
window.addEventListener("offline", onOffline);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) flushDraft();
  attemptForegroundRecovery();
});
// pagehide 是 reload/关闭前最后一个可靠时机，草稿在这里同步落盘。
window.addEventListener("pagehide", flushDraft);
window.addEventListener("pageshow", attemptForegroundRecovery);

const restored = readDraft();
if (restored) ui.input.value = restored;
setupKeyboardInsets();
resizeInput();
renderNetwork();
load();
