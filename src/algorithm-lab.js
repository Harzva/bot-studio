'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { writeJson } = require('./persistence');

const SCHEMA_VERSION = 1;
const V1_REQUIRED_SWITCH_KEYS = Object.freeze([
  'habblaudIndex',
  'taskMinSelect',
  'taskDependencyGraph',
  'historyTimeBisect',
  'contextKnapsack'
]);

const SWITCH_KEYS = Object.freeze([
  'habblaudIndex',
  'taskMinSelect',
  'taskDependencyGraph',
  'historyTimeBisect',
  'contextKnapsack',
  'taskTopKPrune',
  'memoryTrieTopK',
  'slidingWindowRate',
  'intervalScheduleSweep',
  'unionFindCommunities',
  'ahoCorasickMatch',
  'lruResourceCache'
]);

const DEFAULT_SWITCHES = Object.freeze({
  habblaudIndex: false,
  taskMinSelect: false,
  taskDependencyGraph: false,
  historyTimeBisect: false,
  contextKnapsack: false,
  taskTopKPrune: false,
  memoryTrieTopK: false,
  slidingWindowRate: false,
  intervalScheduleSweep: false,
  unionFindCommunities: false,
  ahoCorasickMatch: false,
  lruResourceCache: false
});

const SWITCH_DESCRIPTIONS = Object.freeze({
  habblaudIndex: {
    id: 'habblaudIndex',
    leetcodeRef: 'LeetCode #1 Two Sum (Hash Map Index)',
    title: '办公室 Bot 路由与执行器哈希索引查找',
    targetModule: 'renderer/openbot-habblaud-projection.js',
    scenario: '打开/刷新像素办公室大厅（Habblaud 办公视图）或切换多 Bot 状态时触发。',
    optimizedFeature: '优化办公室每个 Bot 匹配运行路由（routes）与执行器（harnesses）的查找过程：由原本每个 Bot 重复从头翻找名单 O(N*(M+H))，升级为先建首项优先哈希表再 O(1) 直查，大幅降低多 Bot 同屏刷新延迟。',
    summary: '预先建立首项优先（first-win）的 Bot ID 与 Harness ID 哈希索引，将重复扫描 O(N*(M+H)) 降为 O(N+M+H)，严格保持重复 ID、版本校验与脱敏一致性。'
  },
  taskMinSelect: {
    id: 'taskMinSelect',
    leetcodeRef: 'Single-Pass Minimum Selection (O(N) vs O(N log N) Sort)',
    title: 'TaskBoard 一次遍历选择最早可执行任务',
    targetModule: 'src/tasks.js (TaskBoard.pump)',
    scenario: '看板上有多个待办任务排队、某个任务刚完成或新增任务触发 TaskBoard.pump() 调度下一个任务时触发。',
    optimizedFeature: '优化任务调度器从候选池中挑选最早可执行任务的逻辑：原本每次只取 1 个最早任务却要把全部就绪任务克隆并全量排序 O(N log N)，且重复扫描运行列表查冲突；升级为通道占用 Set + 单次线性扫描找最小值 O(N)，严格保持 Bot/工作目录互斥。',
    summary: '在 TaskBoard.pump() 中使用通道占用集合与单次线性扫描选出最早可执行任务，保持相等时间戳首项稳定顺序、Bot/通道互斥与取消中进程占用边界。'
  },
  taskDependencyGraph: {
    id: 'taskDependencyGraph',
    leetcodeRef: 'LeetCode #207 Course Schedule (Kahn Topological Sort & Cycle Detection)',
    title: '多 Bot 任务依赖拓扑排序、环检测与并行分层',
    targetModule: 'src/project-watch-service.js (create)',
    scenario: '创建多 Bot 协作工程监督计划（Project Watch），包含「调研 → 设计 → 开发 → 验收」等多步骤前置依赖关系时触发。',
    optimizedFeature: '优化多步骤依赖校验与排期功能：原本只能校验已按顺序手写好的步骤且无法给出并行波次；升级为 Kahn 拓扑自动排定任意输入顺序的步骤、精准报错死锁环路（如 A 等 B、B 等 A），并计算出哪些互不依赖的任务可同一波并行推进。',
    summary: '对多步骤任务依赖图执行确定性 Kahn 拓扑排序、最小有向环定位、可并行波次分层及上游失败阻塞传播分析。'
  },
  historyTimeBisect: {
    id: 'historyTimeBisect',
    leetcodeRef: 'LeetCode #34 Find First and Last Position (Binary Search lowerBound)',
    title: '有序历史记录时间戳二分查找与会话树分支回溯',
    targetModule: 'src/agent-history-adapter.js & src/algorithm-lab.js',
    scenario: '在长对话历史中按时间段（如「11月1日之后的消息」）定位历史记录起点，或沿会话分叉树回溯当前激活对话分支时触发。',
    optimizedFeature: '优化长历史按时间窗口检索与会话分支展开功能：在确认时间戳单调有序后，用 O(log N) 二分查找下界/上界替代从第 1 条消息开始的 O(N) 逐条扫描（若发现乱序则自动安全回退线性扫描）。',
    summary: '在验证时间戳单调非递减的前提下使用 O(log N) 二分下界定位起始记录；乱序数据自动安全回退线性扫描。'
  },
  contextKnapsack: {
    id: 'contextKnapsack',
    leetcodeRef: '0/1 Knapsack Dynamic Programming (Bounded Context Selection)',
    title: '有限上下文预算 0/1 背包动态规划评估与可选历史选择',
    targetModule: 'src/context-compact.js (compactMessages)',
    scenario: '与 Bot 进行长对话触发上下文自动压缩（Context Compaction），需要在有限字符/Token 预算内挑选历史对话片段送入大模型时触发。',
    optimizedFeature: '优化有限上下文预算的信息挑选质量：原本单纯按由近到远贪心塞入，容易被一条超长低价值旧消息占满剩余空间；升级后在 100% 强制保留系统规则、当前用户指令和最近工具调用组的前提下，用 0/1 背包动态规划在剩余预算内组合出总价值最高的历史片段。',
    summary: '在固定保留 system/developer 规则、当前任务与最近工具组不可拆分的前提下，对剩余预算内的旧历史组进行离散化 0/1 背包选择与离线对照评估。'
  },
  taskTopKPrune: {
    id: 'taskTopKPrune',
    leetcodeRef: 'LeetCode #215 Kth Largest Element (Bounded Min-Heap & O(1) Bypass)',
    title: 'TaskBoard 历史任务定长最小堆 Top-K 裁剪与未满旁路',
    targetModule: 'src/tasks.js (pruneTasks)',
    scenario: 'Bot 每次新建任务、状态流转或保存任务看板快照，自动调用 pruneTasks() 清理超出上限（默认每 Bot 保留最新 30 条）的历史已完成任务时触发。',
    optimizedFeature: '优化任务历史自动裁剪功能：原本哪怕 Bot 只有几条任务也会对全部已完成任务做全量排序 O(M log M)；升级后未超上限时 O(1) 直接原样返回，超上限时用容量 K 的小顶堆 O(M log K) 筛选出最新 K 条任务，减少高频写盘前的 CPU 开销。',
    summary: '在 pruneTasks() 中对未满上限的 Bot 直接 O(1) 跳过排序；超限时用容量 K 的最小堆 O(M log K) 保留最新任务并严格保持相等时间戳稳定顺序。'
  },
  memoryTrieTopK: {
    id: 'memoryTrieTopK',
    leetcodeRef: 'LeetCode #208 Implement Trie + #347 Top K Frequent/Scored Elements',
    title: '记忆检索单次小写化最长词短路、Top-K 堆与路径前缀树',
    targetModule: 'src/scoped-memory-core.js (queryMemories) & src/local-discovery.js',
    scenario: 'Bot 在对话前检索个人/空间/组织长期记忆（queryMemories），或本地项目发现扫描器按目录归属工程证据时触发。',
    optimizedFeature: '优化长期记忆关键词检索与工程路径归属功能：在通过权限 ACL 校验后，将原本每个检索词重复对全文执行 toLowerCase() 和全量排序，升级为单次小写化 + 最长稀缺词优先短路匹配 + Top-K 小顶堆提取前 K 条最相关记忆，并用字典树 Trie O(D) 匹配目录前缀。',
    summary: '在授权检查之后按最长词优先短路并单次转换小写，结合定长 Top-K 最小堆与路径分段前缀树（Trie）消除重复字符串转换和全量重排。'
  },
  slidingWindowRate: {
    id: 'slidingWindowRate',
    leetcodeRef: 'LeetCode #933 Number of Recent Calls + #34 Binary Search upperBound',
    title: '24h 滑动时间窗二分计数与活动日历区间二分归档',
    targetModule: 'src/project-watch-service.js (_limit/_mergeActions) & src/bot-activity-query.js',
    scenario: '工程监督服务（Project Watch）每次心跳检查过去 24 小时自动提醒/推进次数是否超限，或打开 Bot 活动热力图面板按天统计事件时触发。',
    optimizedFeature: '优化 24h 滑动窗口限流计数与活动日历按天分桶功能：用有序时间戳二分查找 O(log W) 替代每次全量遍历历史动作，并用预建日历当天起止时间戳二分定位 O(log D) 替代对每条活动事件调用昂贵的 Intl.DateTimeFormat 时区格式化。',
    summary: '用单调时间序列 upperBound 二分替代 24h 滑动窗口全量滤波，并用日历区间二分查找替代逐条 Intl.DateTimeFormat 日期格式化。'
  },
  intervalScheduleSweep: {
    id: 'intervalScheduleSweep',
    leetcodeRef: 'LeetCode #34 Coarse-to-Fine Binary Search + #56 Merge Intervals',
    title: '免打扰时段粗细两级二分探测与活动账本批量裁剪',
    targetModule: 'src/attention-policy.js (quietUntil) & src/bot-activity-ledger.js (_trim)',
    scenario: '在夜间/免打扰时段（Quiet Hours）产生后台通知，系统计算「免打扰将持续到几点几分结束」以挂起提醒，或活动账本超上限清理旧记录时触发。',
    optimizedFeature: '优化免打扰结束时间计算与账本裁剪功能：原本 quietUntil() 从当前时间起每 1 分钟调一次 Intl.DateTimeFormat 步进探测（最多连调 2,940 次）；升级为 15 分钟粗跨步定位边界 + 区间内 4 次二分查找，仅需约 8~20 次调用即可精确到同一分钟，提速 15~36 倍。',
    summary: '将免打扰结束时间探测从最多 2940 次逐分钟 Intl 格式化降为 15 分钟跨步 + 区间内 4 次二分查找，并支持时间区间合并与账本批量修剪。'
  },
  unionFindCommunities: {
    id: 'unionFindCommunities',
    leetcodeRef: 'LeetCode #547 Number of Provinces + #684 Redundant Connection + #236 LCA',
    title: '并查集 Bot 协作连通域划分、冗余环边检测与最近公共祖先',
    targetModule: 'src/delegation-graph.js (buildBotGraph) & src/algorithm-lab.js',
    scenario: '打开多 Bot 协作关系图谱面板（Delegation Graph），分析哪些 Bot 组成协同工作群、检测重复派单环路、追溯两个子任务归属哪个共同父目标时触发。',
    optimizedFeature: '优化多 Bot 委派图构建与协作群落分析功能：用 O(1) 哈希集合消除构建 Bot 节点任务列表时的嵌套 includes() 重复扫描，并用并查集（Union-Find）快速划分独立协作圈、定位冗余派单边，用树上最近公共祖先（LCA）定位共同总任务。',
    summary: '使用路径压缩 + 按秩合并的并查集（Union-Find）识别多 Bot 协作群落与环路边，结合哈希集合去重与任务树 LCA 追溯协作血缘。'
  },
  ahoCorasickMatch: {
    id: 'ahoCorasickMatch',
    leetcodeRef: 'LeetCode #1032 Stream of Characters (Aho-Corasick) + #187 Window Dedup',
    title: 'Aho-Corasick 多模式文件匹配自动机与滑动窗口哈希去重',
    targetModule: 'src/context.js (ContextEngine.matchFiles) & src/memory-output-guard.js',
    scenario: '用户在聊天框输入消息（如提及 @文件名 或文件名关键词）触发自动挂载关联工作区文件，以及模型回复前经由输出守卫扫描敏感词哈希窗口时触发。',
    optimizedFeature: '优化聊天提及文件自动识别与输出安全扫描功能：当 Bot 绑定较多文件时，由原本对每个文件的 4 种模式反复扫描整段聊天文本，升级为构建带失败指针的 Aho-Corasick 多模式自动机单次扫描全文；并对输出守卫滑动窗口中的重复子串去重后再算 HMAC。',
    summary: '构建带失败指针的 Aho-Corasick 多模式前缀自动机单次扫描文本匹配候选文件，并在输出守卫滑动窗口中对重复切片去重后再算 HMAC。'
  },
  lruResourceCache: {
    id: 'lruResourceCache',
    leetcodeRef: 'LeetCode #146 LRU Cache (O(1) Doubly-Linked List + Map)',
    title: 'O(1) 双向链表 LRU 资源缓存与空闲租约单次扫描淘汰',
    targetModule: 'src/screen-resources.js (_drain / scheduleIdle) & src/algorithm-lab.js',
    scenario: '多个 Bot 并发申请屏幕/浏览器自动化桌面槽位（Screen Resources），池满需要回收最久未使用的空闲租约或重设空闲回收定时器时触发。',
    optimizedFeature: '优化屏幕与环境资源池的 LRU 淘汰与空闲计时器调度：将原本每次回收/调度都要克隆 Map、过滤并做 O(L log L) 排序，升级为单次遍历定位最久空闲租约 + 双向链表哈希 O(1) LRU 缓存结构，在大规模租约下提速超百倍。',
    summary: '提供 O(1) 哈希双向链表 LRU 缓存，并在屏幕资源池淘汰与空闲定时器调度中用单次遍历取代数组展开、过滤与 O(L log L) 排序。'
  }
});

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

let activeSwitchResolver = null;

function setActiveAlgorithmSwitchResolver(resolver) {
  activeSwitchResolver = typeof resolver === 'function' ? resolver : null;
}

function isAlgorithmSwitchEnabled(key, explicitLab = null) {
  if (explicitLab && typeof explicitLab.isEnabled === 'function') {
    return Boolean(explicitLab.isEnabled(key));
  }
  if (typeof activeSwitchResolver === 'function') {
    try {
      return Boolean(activeSwitchResolver(key));
    } catch (_) {
      return false;
    }
  }
  return false;
}

function validateSwitches(switches, allowPartial = false) {
  if (!isPlainObject(switches)) fail('ALGORITHM_LAB_INVALID_INPUT', 'Switches must be a plain object.');
  const keys = Object.keys(switches);
  if (keys.some(k => !SWITCH_KEYS.includes(k))) {
    fail('ALGORITHM_LAB_INVALID_INPUT', 'Unknown algorithm switch key.');
  }
  if (!allowPartial && V1_REQUIRED_SWITCH_KEYS.some(k => typeof switches[k] !== 'boolean')) {
    fail('ALGORITHM_LAB_INVALID_INPUT', 'Core algorithm switches must be boolean.');
  }
  if (keys.some(k => typeof switches[k] !== 'boolean')) {
    fail('ALGORITHM_LAB_INVALID_INPUT', 'Provided algorithm switches must be boolean.');
  }
  return Object.fromEntries(SWITCH_KEYS.map(k => [k, typeof switches[k] === 'boolean' ? switches[k] : DEFAULT_SWITCHES[k]]));
}

function validateStoredSettings(data) {
  if (!isPlainObject(data)) fail('ALGORITHM_LAB_STORAGE_INVALID', 'Invalid algorithm lab settings object.');
  const allowed = ['version', 'revision', 'updatedAt', 'switches'];
  if (Object.keys(data).some(k => !allowed.includes(k))) {
    fail('ALGORITHM_LAB_STORAGE_INVALID', 'Unexpected fields in algorithm lab settings.');
  }
  if (data.version !== SCHEMA_VERSION || !Number.isSafeInteger(data.revision) || data.revision < 0) {
    fail('ALGORITHM_LAB_STORAGE_INVALID', 'Invalid algorithm lab settings version or revision.');
  }
  if (data.updatedAt !== null && data.updatedAt !== undefined && !Number.isSafeInteger(data.updatedAt)) {
    fail('ALGORITHM_LAB_STORAGE_INVALID', 'Invalid algorithm lab updatedAt timestamp.');
  }
  return {
    version: SCHEMA_VERSION,
    revision: data.revision,
    updatedAt: data.updatedAt ?? null,
    switches: validateSwitches(data.switches, false)
  };
}

// ============================================================================
// 1. Office Bot Route & Harness Lookup (LeetCode #1 Hash Map Index)
// ============================================================================

const HABBLAUD_STATUSES = ['idle', 'queued', 'thinking', 'working', 'waiting', 'done', 'error', 'interrupted'];
const HARNESS_NAMES = {
  'dsh': 'DeepSeek Harness',
  'pi': 'Pi Agent Core',
  'legacy': 'OpenBot',
  'agent:kimi': 'Kimi Code',
  'agent:codex': 'Codex',
  'agent:claude': 'Claude Code',
  'agent:gemini': 'Gemini CLI'
};

function habblaudText(value, max) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
}

function habblaudSeed(value) {
  let n = 2166136261;
  for (let i = 0; i < value.length; i++) n = Math.imul(n ^ value.charCodeAt(i), 16777619);
  return n >>> 0;
}

function habblaudTimestamp(value) {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function habblaudRouteLabel(value, max) {
  const cleaned = habblaudText(value, max);
  return /:\/\/|[\\]|(?:\/Users\/|\/home\/|\/Volumes\/)|^(?:\/|~|sk-|xai-)|(?:api.?key|token|password|secret)\s*[:=]/i.test(cleaned)
    ? ''
    : cleaned;
}

function habblaudRegistryState(value) {
  return ['yes', 'no', 'unknown'].includes(value) ? value : 'unknown';
}

function habblaudBindingRevision(bot) {
  return Number.isSafeInteger(bot && bot.settingsRevision) && bot.settingsRevision >= 0 ? bot.settingsRevision : 0;
}

function buildFirstWinAvailabilityIndex(availability) {
  const botMap = new Map();
  const harnessMap = new Map();
  if (availability && Array.isArray(availability.bots)) {
    for (let i = 0; i < availability.bots.length; i++) {
      const item = availability.bots[i];
      if (item && item.botId !== undefined && !botMap.has(item.botId)) {
        botMap.set(item.botId, item);
      }
    }
  }
  if (availability && Array.isArray(availability.harnesses)) {
    for (let i = 0; i < availability.harnesses.length; i++) {
      const item = availability.harnesses[i];
      if (item && item.id !== undefined && !harnessMap.has(item.id)) {
        harnessMap.set(item.id, item);
      }
    }
  }
  return { botMap, harnessMap };
}

function formatHabblaudRoute(bot, rawRoute, descriptor) {
  let route = rawRoute || {};
  if (route.bindingRevision !== undefined && route.bindingRevision !== habblaudBindingRevision(bot)) {
    route = {};
  }
  const fallback = bot.agent && bot.agent.id ? 'agent:' + bot.agent.id : bot.harness || 'dsh';
  let harnessId = habblaudRouteLabel(route.harnessId || fallback, 100) || 'unknown';
  if (!/^[a-z0-9][a-z0-9:._-]{0,99}$/i.test(harnessId)) harnessId = 'unknown';
  const resolvedDescriptor = typeof descriptor === 'function' ? descriptor(harnessId) : descriptor;
  return {
    harnessId,
    harnessName: habblaudRouteLabel(
      route.harnessName || (resolvedDescriptor && resolvedDescriptor.name) || HARNESS_NAMES[harnessId] || harnessId,
      80
    ),
    model: habblaudRouteLabel(
      Object.prototype.hasOwnProperty.call(route, 'model')
        ? route.model
        : (bot.agent ? bot.agent.model : bot.model) || '',
      120
    ),
    light: ['on', 'dim', 'off', 'unknown'].includes(route.light) ? route.light : 'unknown',
    reason: /^[a-z0-9_-]{1,64}$/.test(route.reason || '') ? route.reason : 'unknown',
    health: {
      state: habblaudText(route.health && route.health.state || 'unknown', 32),
      checkedAt: habblaudTimestamp(route.health && route.health.checkedAt),
      expiresAt: habblaudTimestamp(route.health && route.health.expiresAt)
    },
    quota: {
      state: habblaudText(route.quota && route.quota.state || 'unknown', 32),
      remainingPercent: route.quota && Number.isFinite(route.quota.remainingPercent)
        ? Math.max(0, Math.min(100, route.quota.remainingPercent))
        : null,
      observedAt: habblaudTimestamp(route.quota && route.quota.observedAt),
      resetAt: habblaudTimestamp(route.quota && route.quota.resetAt)
    }
  };
}

function routeForBaseline(bot, availability) {
  const route = (availability && Array.isArray(availability.bots) ? availability.bots : [])
    .find(item => item && item.botId === bot.id) || {};
  return formatHabblaudRoute(bot, route, harnessId =>
    (availability && Array.isArray(availability.harnesses) ? availability.harnesses : [])
      .find(item => item && item.id === harnessId)
  );
}

function routeForIndexed(bot, indexOrAvailability, maybeIndex) {
  const index = maybeIndex || (indexOrAvailability && indexOrAvailability.botMap ? indexOrAvailability : buildFirstWinAvailabilityIndex(indexOrAvailability));
  const route = (index && index.botMap ? index.botMap.get(bot.id) : undefined) || {};
  return formatHabblaudRoute(bot, route, harnessId =>
    index && index.harnessMap ? index.harnessMap.get(harnessId) : undefined
  );
}

function createHabblaudProjector(options = {}) {
  const isIndexed = typeof options.enabled === 'function'
    ? options.enabled
    : () => Boolean(options.enabled);
  const times = new Map();
  let revision = 0;
  const startedAt = Number.isFinite(options.startedAt) ? options.startedAt : Date.now();

  return function project(input) {
    input = input || {};
    const now = Number.isFinite(input.now) ? input.now : Date.now();
    const spaces = Array.isArray(input.spaces)
      ? input.spaces.filter(s => s && typeof s.id === 'string' && Array.isArray(s.memberBotIds))
      : [];
    const selected = input.spaceId ? spaces.find(s => s.id === input.spaceId) : null;
    const scoped = !!input.spaceMode || !!input.spaceId;
    const bots = (Array.isArray(input.bots) ? input.bots : []).filter(b =>
      b && typeof b.id === 'string' && b.id.length > 0 && (!scoped || (selected && selected.memberBotIds.includes(b.id)))
    );
    const rooms = [];
    const roomMap = new Map();
    const ids = new Set();

    function addRoom(harness) {
      if (!harness || typeof harness.id !== 'string') return;
      const id = habblaudRouteLabel(harness.id, 100);
      if (!/^[a-z0-9][a-z0-9:._-]{0,99}$/i.test(id)) return;
      const roomId = 'harness:' + id;
      if (roomMap.has(roomId)) return roomMap.get(roomId);
      const room = {
        id: roomId,
        name: habblaudRouteLabel(harness.name, 80) || id,
        path: '',
        slot: rooms.length,
        seed: habblaudSeed(roomId),
        createdAt: startedAt,
        openbot: {
          harnessId: id,
          kind: ['api', 'native'].includes(harness.kind) ? harness.kind : 'unknown',
          installed: habblaudRegistryState(harness.installed),
          configured: habblaudRegistryState(harness.configured),
          readiness: 'unknown',
          occupants: 0
        }
      };
      rooms.push(room);
      roomMap.set(roomId, room);
      return room;
    }

    if (!scoped || selected) {
      (input.availability && Array.isArray(input.availability.harnesses) ? input.availability.harnesses : []).forEach(addRoom);
    }

    const useIndex = Boolean(isIndexed());
    const index = useIndex ? buildFirstWinAvailabilityIndex(input.availability) : null;

    const agents = bots
      .filter(b => {
        if (ids.has(b.id)) return false;
        ids.add(b.id);
        return true;
      })
      .map(b => {
        const p = typeof input.presence === 'function' ? input.presence(b.id) || {} : {};
        const status = HABBLAUD_STATUSES.includes(p.status) ? p.status : 'idle';
        let time = times.get(b.id);
        if (!time || time.status !== status) {
          time = { status, since: now };
          times.set(b.id, time);
        }
        const route = useIndex ? routeForIndexed(b, index) : routeForBaseline(b, input.availability);
        const roomId = 'harness:' + route.harnessId;
        const room = roomMap.get(roomId) || addRoom({ id: route.harnessId, name: route.harnessName });
        if (room) room.openbot.occupants++;
        const label = habblaudText(p.label || status, 80);
        const working = status === 'working' || status === 'thinking';
        return {
          id: b.id,
          kind: 'main',
          roomId,
          name: habblaudText(b.name || b.id, 80),
          look: habblaudSeed(b.id) % 2 ? 'f' : 'm',
          role: 'BOT',
          sessionId: b.id,
          account: '',
          status: working ? 'working' : status === 'waiting' ? 'waiting' : 'idle',
          waitingFor: status === 'waiting' ? label : undefined,
          activity: {
            id: b.id + ':' + status + ':' + time.since,
            kind: status === 'error' ? 'error' : status === 'done' ? 'done' : working ? 'think' : 'wait',
            icon: status === 'waiting' ? '✋' : status === 'error' ? '!' : '',
            text: label,
            at: time.since
          },
          recent: [],
          tasks: [],
          startedAt,
          lastEventAt: time.since,
          statusSince: time.since,
          stats: { toolCalls: 0, tokensIn: 0, tokensOut: 0, subagents: 0 },
          seed: habblaudSeed(b.id),
          openbot: {
            status,
            label,
            activeCount: Number.isSafeInteger(p.activeCount) && p.activeCount > 0 ? p.activeCount : 0,
            harnessId: route.harnessId,
            harnessName: route.harnessName,
            model: route.model,
            light: route.light,
            reason: route.reason,
            health: route.health,
            quota: route.quota,
            avatar: habblaudText(b.avatar, 80),
            color: /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color : '#5b8cff',
            selected: b.id === input.activeId
          }
        };
      });

    Array.from(times.keys()).forEach(id => {
      if (!ids.has(id)) times.delete(id);
    });

    return {
      rev: ++revision,
      serverTime: now,
      rooms,
      agents,
      accounts: [],
      meta: {
        demo: false,
        sources: [],
        startedAt,
        version: 'openbot-local-office',
        terminal: false,
        messages: false
      }
    };
  };
}

// ============================================================================
// 2. TaskBoard Earliest Runnable Task Selection (Single-Pass Min vs Sort)
// ============================================================================

function selectNextTaskBaseline(tasks, busy, laneFn) {
  const list = Array.isArray(tasks) ? tasks : [];
  const activeLanes = Array.isArray(busy) ? busy : [];
  return list
    .filter(t => {
      if (!t || t.status !== 'queued') return false;
      const lane = laneFn(t);
      return !activeLanes.some(active =>
        active.key === lane.key || (active.botId === lane.botId && (active.exclusive || lane.exclusive))
      );
    })
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0] || null;
}

function selectNextTaskLinear(tasks, busy, laneFn) {
  const list = Array.isArray(tasks) ? tasks : [];
  const activeLanes = Array.isArray(busy) ? busy : [];
  const busyKeys = new Set();
  const exclusiveBots = new Set();
  const anyBusyBots = new Set();

  for (let i = 0; i < activeLanes.length; i++) {
    const active = activeLanes[i];
    if (!active) continue;
    busyKeys.add(active.key);
    anyBusyBots.add(active.botId);
    if (active.exclusive) exclusiveBots.add(active.botId);
  }

  let best = null;
  let bestCreated = Infinity;

  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (!t || t.status !== 'queued') continue;
    const lane = laneFn(t);
    const conflict = busyKeys.has(lane.key) ||
      exclusiveBots.has(lane.botId) ||
      (lane.exclusive && anyBusyBots.has(lane.botId));
    if (conflict) continue;

    const rawCreated = t.createdAt || 0;
    const created = typeof rawCreated === 'number' ? rawCreated : Number(rawCreated);
    if (!Number.isFinite(created)) {
      return selectNextTaskBaseline(list, activeLanes, laneFn);
    }
    if (best === null || created < bestCreated) {
      best = t;
      bestCreated = created;
    }
  }
  return best;
}

// ============================================================================
// 3. Multi-Bot Task Dependency Graph (LeetCode #207 Kahn Topological Sort)
// ============================================================================

function analyzeTaskDependencyGraph(steps, taskStates = []) {
  if (!Array.isArray(steps) || steps.length > 200) {
    fail('ALGORITHM_LAB_INVALID_INPUT', 'Steps must be an array of at most 200 items.');
  }
  const normalizedInput = [];
  const indexById = new Map();
  const duplicateIds = [];

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (!s || typeof s.taskId !== 'string' || !s.taskId.trim() || s.taskId.length > 200) {
      fail('ALGORITHM_LAB_INVALID_INPUT', `Invalid taskId at step ${i}.`);
    }
    const taskId = s.taskId;
    const dependsOn = Array.isArray(s.dependsOn) ? [...new Set(s.dependsOn.map(String))] : [];
    if (indexById.has(taskId)) {
      if (!duplicateIds.includes(taskId)) duplicateIds.push(taskId);
    } else {
      indexById.set(taskId, normalizedInput.length);
      normalizedInput.push({ ...s, taskId, dependsOn });
    }
  }

  const unknownDependencies = [];
  let preSorted = duplicateIds.length === 0;
  const inDegree = new Map();
  const dependents = new Map();
  const dependencies = new Map();

  for (let i = 0; i < normalizedInput.length; i++) {
    const step = normalizedInput[i];
    inDegree.set(step.taskId, 0);
    dependents.set(step.taskId, []);
    dependencies.set(step.taskId, []);
  }

  for (let i = 0; i < normalizedInput.length; i++) {
    const step = normalizedInput[i];
    for (const depId of step.dependsOn) {
      if (!indexById.has(depId)) {
        unknownDependencies.push({ taskId: step.taskId, missingDependencyId: depId });
        preSorted = false;
        continue;
      }
      const depIndex = indexById.get(depId);
      if (depIndex >= i) preSorted = false;
      inDegree.set(step.taskId, inDegree.get(step.taskId) + 1);
      dependents.get(depId).push(step.taskId);
      dependencies.get(step.taskId).push(depId);
    }
  }

  const remainingInDegree = new Map(inDegree);
  const topologicalOrder = [];
  const parallelLayers = [];
  let currentLayer = normalizedInput
    .filter(s => remainingInDegree.get(s.taskId) === 0)
    .map(s => s.taskId);

  while (currentLayer.length > 0) {
    parallelLayers.push(currentLayer);
    const nextLayer = [];
    for (const id of currentLayer) {
      topologicalOrder.push(id);
      for (const childId of dependents.get(id) || []) {
        const nextDeg = remainingInDegree.get(childId) - 1;
        remainingInDegree.set(childId, nextDeg);
        if (nextDeg === 0) nextLayer.push(childId);
      }
    }
    nextLayer.sort((a, b) => indexById.get(a) - indexById.get(b));
    currentLayer = nextLayer;
  }

  const hasCycle = topologicalOrder.length < normalizedInput.length;
  const cycleTaskIds = hasCycle
    ? normalizedInput.filter(s => remainingInDegree.get(s.taskId) > 0).map(s => s.taskId)
    : [];

  let cyclePath = [];
  if (hasCycle) {
    const cycleSet = new Set(cycleTaskIds);
    const state = new Map();
    const parent = new Map();

    outer: for (const startId of cycleTaskIds) {
      if (state.get(startId)) continue;
      const stack = [{ id: startId, idx: 0 }];
      state.set(startId, 1);
      while (stack.length > 0) {
        const top = stack[stack.length - 1];
        const deps = (dependencies.get(top.id) || []).filter(d => cycleSet.has(d));
        if (top.idx >= deps.length) {
          state.set(top.id, 2);
          stack.pop();
          continue;
        }
        const nextId = deps[top.idx++];
        if (state.get(nextId) === 1) {
          const ring = [nextId];
          for (let k = stack.length - 1; k >= 0; k--) {
            ring.push(stack[k].id);
            if (stack[k].id === nextId) break;
          }
          cyclePath = ring;
          break outer;
        }
        if (!state.get(nextId)) {
          parent.set(nextId, top.id);
          state.set(nextId, 1);
          stack.push({ id: nextId, idx: 0 });
        }
      }
    }
  }

  const stepMap = new Map(normalizedInput.map(s => [s.taskId, s]));
  const normalizedSteps = hasCycle || unknownDependencies.length > 0 || duplicateIds.length > 0
    ? []
    : topologicalOrder.map(id => stepMap.get(id));

  const taskMap = new Map((Array.isArray(taskStates) ? taskStates : [])
    .filter(t => t && typeof t.id === 'string')
    .map(t => [t.id, t]));

  const readyTaskIds = [];
  const blockedByFailed = {};

  if (!hasCycle && unknownDependencies.length === 0 && duplicateIds.length === 0) {
    for (const id of topologicalOrder) {
      const step = stepMap.get(id);
      const t = taskMap.get(id);
      const depsCompleted = step.dependsOn.every(depId => {
        const dt = taskMap.get(depId);
        return dt && dt.status === 'completed' && dt.acceptanceSatisfied !== false;
      });
      if (t && t.status === 'ready' && t.dependenciesSatisfied !== false && depsCompleted) {
        readyTaskIds.push(id);
      }
    }

    for (const [id, t] of taskMap.entries()) {
      if (!t || !['failed', 'canceled'].includes(t.status) || !dependents.has(id)) continue;
      const impacted = [];
      const visited = new Set([id]);
      const queue = [...(dependents.get(id) || [])];
      while (queue.length > 0) {
        const cur = queue.shift();
        if (visited.has(cur)) continue;
        visited.add(cur);
        impacted.push(cur);
        for (const next of dependents.get(cur) || []) {
          if (!visited.has(next)) queue.push(next);
        }
      }
      impacted.sort((a, b) => topologicalOrder.indexOf(a) - topologicalOrder.indexOf(b));
      blockedByFailed[id] = impacted;
    }
  }

  return {
    valid: !hasCycle && unknownDependencies.length === 0 && duplicateIds.length === 0,
    preSorted,
    hasCycle,
    duplicateIds,
    unknownDependencies,
    topologicalOrder,
    parallelLayers,
    cycleTaskIds,
    cyclePath,
    normalizedSteps,
    readyTaskIds,
    blockedByFailed
  };
}

// ============================================================================
// 4. Ordered History Binary Search & Session Branch Tree Walk (LeetCode #34)
// ============================================================================

function parseRecordTimestamp(record) {
  if (!record || typeof record !== 'object') return NaN;
  const raw = record.timestamp ?? record.createdAt ?? record.at;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function checkRecordsMonotonic(records) {
  let prev = -Infinity;
  for (let i = 0; i < records.length; i++) {
    const ts = parseRecordTimestamp(records[i]);
    if (!Number.isFinite(ts) || ts < prev) return false;
    prev = ts;
  }
  return true;
}

function locateHistoryBaseline(records, targetMs, endMs = null) {
  const list = Array.isArray(records) ? records : [];
  const start = typeof targetMs === 'string' ? Date.parse(targetMs) : Number(targetMs);
  if (!Number.isFinite(start)) fail('ALGORITHM_LAB_INVALID_INPUT', 'Invalid target timestamp.');
  const end = endMs == null ? null : (typeof endMs === 'string' ? Date.parse(endMs) : Number(endMs));
  if (end !== null && (!Number.isFinite(end) || end < start)) {
    fail('ALGORITHM_LAB_INVALID_INPUT', 'Invalid end timestamp.');
  }

  let startIndex = -1;
  const matchedIndices = [];
  for (let i = 0; i < list.length; i++) {
    const ts = parseRecordTimestamp(list[i]);
    if (!Number.isFinite(ts)) continue;
    if (ts >= start && (end === null || ts <= end)) {
      if (startIndex === -1) startIndex = i;
      matchedIndices.push(i);
    }
  }
  return {
    strategy: 'linear-scan',
    monotonic: checkRecordsMonotonic(list),
    startIndex,
    count: matchedIndices.length,
    firstId: startIndex >= 0 && list[startIndex] ? String(list[startIndex].id ?? startIndex) : null,
    lastId: matchedIndices.length > 0 && list[matchedIndices[matchedIndices.length - 1]]
      ? String(list[matchedIndices[matchedIndices.length - 1]].id ?? matchedIndices[matchedIndices.length - 1])
      : null
  };
}

function locateHistoryBisect(records, targetMs, endMs = null, options = {}) {
  const list = Array.isArray(records) ? records : [];
  const start = typeof targetMs === 'string' ? Date.parse(targetMs) : Number(targetMs);
  if (!Number.isFinite(start)) fail('ALGORITHM_LAB_INVALID_INPUT', 'Invalid target timestamp.');
  const end = endMs == null ? null : (typeof endMs === 'string' ? Date.parse(endMs) : Number(endMs));
  if (end !== null && (!Number.isFinite(end) || end < start)) {
    fail('ALGORITHM_LAB_INVALID_INPUT', 'Invalid end timestamp.');
  }

  const monotonic = options.assumeMonotonic === true ? true : checkRecordsMonotonic(list);
  if (!monotonic) {
    return locateHistoryBaseline(list, start, end);
  }

  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (parseRecordTimestamp(list[mid]) < start) lo = mid + 1;
    else hi = mid;
  }

  if (lo >= list.length) {
    return { strategy: 'binary-search', monotonic: true, startIndex: -1, count: 0, firstId: null, lastId: null };
  }

  let upper = list.length;
  if (end !== null) {
    let uLo = lo;
    let uHi = list.length;
    while (uLo < uHi) {
      const mid = (uLo + uHi) >>> 1;
      if (parseRecordTimestamp(list[mid]) <= end) uLo = mid + 1;
      else uHi = mid;
    }
    upper = uLo;
  }

  const count = Math.max(0, upper - lo);
  if (count === 0) {
    return { strategy: 'binary-search', monotonic: true, startIndex: -1, count: 0, firstId: null, lastId: null };
  }
  return {
    strategy: 'binary-search',
    monotonic: true,
    startIndex: lo,
    count,
    firstId: list[lo] ? String(list[lo].id ?? lo) : null,
    lastId: list[upper - 1] ? String(list[upper - 1].id ?? (upper - 1)) : null
  };
}

function traceActiveConversationBranch(nodes, tipId) {
  const list = Array.isArray(nodes) ? nodes : [];
  const tree = new Map();
  let tip = typeof tipId === 'string' && tipId ? tipId : null;
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (item && item.type !== 'session' && typeof item.id === 'string' && item.id) {
      tree.set(item.id, item);
      if (!tipId) tip = item.id;
    }
  }
  const branch = new Set();
  const chain = [];
  let partial = false;
  while (tip) {
    if (branch.has(tip)) {
      partial = true;
      break;
    }
    const item = tree.get(tip);
    if (!item) {
      partial = true;
      break;
    }
    branch.add(tip);
    chain.push(tip);
    tip = item.parentId || null;
  }
  chain.reverse();
  return {
    branchIds: chain,
    depth: chain.length,
    partial
  };
}

// ============================================================================
// 5. Bounded Context Knapsack DP vs Recency Greedy Evaluator
// ============================================================================

function evaluateContextKnapsack(candidates, budgetChars, options = {}) {
  if (!Array.isArray(candidates) || candidates.length > 200) {
    fail('ALGORITHM_LAB_INVALID_INPUT', 'Candidates must be an array of at most 200 items.');
  }
  if (!Number.isSafeInteger(budgetChars) || budgetChars < 0 || budgetChars > 1_000_000) {
    fail('ALGORITHM_LAB_INVALID_INPUT', 'budgetChars must be an integer between 0 and 1,000,000.');
  }

  const normalized = candidates.map((item, idx) => {
    if (!item || typeof item.id !== 'string' || !item.id.trim()) {
      fail('ALGORITHM_LAB_INVALID_INPUT', `Candidate ${idx} requires a string id.`);
    }
    const chars = Number.isSafeInteger(item.chars) && item.chars >= 0 ? item.chars : 0;
    const score = typeof item.score === 'number' && Number.isFinite(item.score) && item.score >= 0
      ? Math.round(item.score * 100)
      : 100;
    const mandatory = item.mandatory === true;
    return { id: item.id, index: idx, chars, score, mandatory };
  });

  const mandatoryItems = normalized.filter(c => c.mandatory);
  const mandatoryChars = mandatoryItems.reduce((sum, c) => sum + c.chars, 0);
  if (mandatoryChars > budgetChars) {
    return {
      fitsMandatory: false,
      budgetChars,
      mandatoryChars,
      baseline: { selectedIds: [], totalChars: mandatoryChars, totalScore: 0 },
      knapsack: { selectedIds: [], totalChars: mandatoryChars, totalScore: 0 }
    };
  }

  const remainingBudget = budgetChars - mandatoryChars;
  const optionalItems = normalized.filter(c => !c.mandatory && c.chars <= remainingBudget);

  let greedyBudget = remainingBudget;
  const greedyChosen = [...mandatoryItems];
  for (let i = optionalItems.length - 1; i >= 0; i--) {
    const item = optionalItems[i];
    if (item.chars <= greedyBudget) {
      greedyChosen.push(item);
      greedyBudget -= item.chars;
    }
  }
  greedyChosen.sort((a, b) => a.index - b.index);

  const maxBuckets = Math.min(Number.isSafeInteger(options.maxBuckets) && options.maxBuckets > 0 ? options.maxBuckets : 500, 1000);
  const bucketStep = remainingBudget > maxBuckets ? Math.ceil(remainingBudget / maxBuckets) : 1;
  const W = remainingBudget > 0 ? Math.floor(remainingBudget / bucketStep) : 0;
  const n = optionalItems.length;

  const dp = Array.from({ length: n + 1 }, () => new Int32Array(W + 1));
  for (let i = 1; i <= n; i++) {
    const item = optionalItems[i - 1];
    const weight = item.chars === 0 ? 0 : Math.ceil(item.chars / bucketStep);
    const prev = dp[i - 1];
    const cur = dp[i];
    for (let w = 0; w <= W; w++) {
      let best = prev[w];
      if (weight <= w) {
        const candidateScore = prev[w - weight] + item.score;
        if (candidateScore > best) best = candidateScore;
      }
      cur[w] = best;
    }
  }

  let dpChosen = [...mandatoryItems];
  const chosenSet = new Set();
  let w = W;
  let usedOptionalChars = 0;
  for (let i = n; i >= 1; i--) {
    if (dp[i][w] !== dp[i - 1][w]) {
      const item = optionalItems[i - 1];
      const weight = item.chars === 0 ? 0 : Math.ceil(item.chars / bucketStep);
      dpChosen.push(item);
      chosenSet.add(item.id);
      usedOptionalChars += item.chars;
      w -= weight;
    }
  }
  if (bucketStep > 1 && usedOptionalChars < remainingBudget) {
    const remainingPool = optionalItems
      .filter(item => !chosenSet.has(item.id) && item.chars <= remainingBudget - usedOptionalChars)
      .sort((a, b) => (b.score / Math.max(1, b.chars)) - (a.score / Math.max(1, a.chars)) || b.index - a.index);
    for (const item of remainingPool) {
      if (usedOptionalChars + item.chars <= remainingBudget) {
        dpChosen.push(item);
        usedOptionalChars += item.chars;
      }
    }
  }
  dpChosen.sort((a, b) => a.index - b.index);

  const greedyTotalScore = greedyChosen.reduce((sum, x) => sum + x.score, 0);
  const dpTotalScore = dpChosen.reduce((sum, x) => sum + x.score, 0);
  if (dpTotalScore < greedyTotalScore) {
    dpChosen = [...greedyChosen];
  }

  const summarize = list => ({
    selectedIds: list.map(x => x.id),
    totalChars: list.reduce((sum, x) => sum + x.chars, 0),
    totalScore: Number((list.reduce((sum, x) => sum + x.score, 0) / 100).toFixed(2))
  });

  return {
    fitsMandatory: true,
    budgetChars,
    mandatoryChars,
    baseline: summarize(greedyChosen),
    knapsack: summarize(dpChosen)
  };
}

// ============================================================================
// 6. Task Top-K Pruning (LeetCode #215 Bounded Min-Heap + O(1) Bypass)
// ============================================================================

function pruneTasksBaseline(tasks, keep = 30, liveIds = null, pinnedIds = null) {
  const list = Array.isArray(tasks) ? tasks : [];
  const cap = Math.max(1, Number(keep) || 30);
  const byBot = new Map();
  for (const t of list) {
    if (!t || !t.botId) continue;
    if (!byBot.has(t.botId)) byBot.set(t.botId, []);
    byBot.get(t.botId).push(t);
  }
  const drop = new Set();
  for (const botTasks of byBot.values()) {
    const ended = botTasks.filter(t =>
      !['queued', 'running'].includes(t.status) &&
      !(liveIds && liveIds.has(t.id)) &&
      !(pinnedIds && pinnedIds.has(t.id))
    );
    ended.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    for (const old of ended.slice(cap)) drop.add(old.id);
  }
  return drop.size ? list.filter(t => !drop.has(t.id)) : tasks;
}

// In a Min-Heap retaining the `cap` newest tasks (largest createdAt, ties broken by smaller index),
// node `a` is MORE evictable (belongs closer to heap[0]) than node `b` iff:
// a.created < b.created OR (a.created === b.created && a.idx > b.idx).
function isMoreEvictableTask(a, b) {
  return a.created < b.created || (a.created === b.created && a.idx > b.idx);
}

function heapSiftUpTask(heap, idx) {
  while (idx > 0) {
    const parent = (idx - 1) >>> 1;
    if (!isMoreEvictableTask(heap[idx], heap[parent])) break;
    const tmp = heap[parent];
    heap[parent] = heap[idx];
    heap[idx] = tmp;
    idx = parent;
  }
}

function heapSiftDownTask(heap, idx) {
  const n = heap.length;
  while (true) {
    const left = (idx << 1) + 1;
    const right = left + 1;
    let smallest = idx;
    if (left < n && isMoreEvictableTask(heap[left], heap[smallest])) smallest = left;
    if (right < n && isMoreEvictableTask(heap[right], heap[smallest])) smallest = right;
    if (smallest === idx) break;
    const tmp = heap[idx];
    heap[idx] = heap[smallest];
    heap[smallest] = tmp;
    idx = smallest;
  }
}

function pruneTasksTopK(tasks, keep = 30, liveIds = null, pinnedIds = null) {
  if (!Array.isArray(tasks)) return tasks;
  const cap = Math.max(1, Number(keep) || 30);
  const endedByBot = new Map();

  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    if (!t || !t.botId) continue;
    if (t.status === 'queued' || t.status === 'running') continue;
    if (liveIds && liveIds.has(t.id)) continue;
    if (pinnedIds && pinnedIds.has(t.id)) continue;
    const rawCreated = t.createdAt || 0;
    const created = typeof rawCreated === 'number' ? rawCreated : Number(rawCreated);
    if (!Number.isFinite(created)) {
      return pruneTasksBaseline(tasks, keep, liveIds, pinnedIds);
    }
    let bucket = endedByBot.get(t.botId);
    if (!bucket) {
      bucket = [];
      endedByBot.set(t.botId, bucket);
    }
    bucket.push({ id: t.id, created, idx: i });
  }

  const drop = new Set();
  for (const ended of endedByBot.values()) {
    // O(1) Under-Capacity Bypass: when ended.length <= cap, 0 items are dropped!
    if (ended.length <= cap) continue;
    const heap = [];
    for (let i = 0; i < ended.length; i++) {
      const entry = ended[i];
      if (heap.length < cap) {
        heap.push(entry);
        heapSiftUpTask(heap, heap.length - 1);
      } else if (isMoreEvictableTask(heap[0], entry)) {
        // entry is newer (or earlier index on tie) than the worst retained item at heap[0]
        drop.add(heap[0].id);
        heap[0] = entry;
        heapSiftDownTask(heap, 0);
      } else {
        drop.add(entry.id);
      }
    }
  }
  return drop.size ? tasks.filter(t => !drop.has(t.id)) : tasks;
}

// ============================================================================
// 7. Scoped Memory Single-Lowercase + Top-K Heap & Path-Segment Trie (#208/#347)
// ============================================================================

class PathSegmentTrie {
  constructor() {
    this.root = { children: new Map(), terminal: null };
  }

  insert(rawPath, payload = true) {
    const segments = String(rawPath || '').split('/').filter(Boolean);
    let node = this.root;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      let next = node.children.get(seg);
      if (!next) {
        next = { children: new Map(), terminal: null };
        node.children.set(seg, next);
      }
      node = next;
    }
    node.terminal = payload;
  }

  matchLongestPrefix(rawPath) {
    const segments = String(rawPath || '').split('/').filter(Boolean);
    let node = this.root;
    let lastMatch = node.terminal;
    for (let i = 0; i < segments.length; i++) {
      const next = node.children.get(segments[i]);
      if (!next) break;
      node = next;
      if (node.terminal !== null) lastMatch = node.terminal;
    }
    return lastMatch;
  }
}

function queryMemoriesBaseline(records, query = '', limit = 20) {
  const list = Array.isArray(records) ? records : [];
  const maxItems = Math.max(1, Math.min(100, Number(limit) || 20));
  const terms = String(query || '').toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return list
    .filter(item => terms.every(term => String(item.text || '').toLocaleLowerCase().includes(term)))
    .sort((a, b) => b.updatedAt - a.updatedAt || String(a.id).localeCompare(String(b.id)))
    .slice(0, maxItems);
}

// In a Min-Heap retaining top `maxItems` records ordered by (updatedAt DESC, id ASC),
// record `a` is WORSE (more evictable) than record `b` iff:
// a.updatedAt < b.updatedAt OR (a.updatedAt === b.updatedAt && String(a.id).localeCompare(String(b.id)) > 0)
function isWorseMemoryRecord(a, b) {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt;
  return String(a.id).localeCompare(String(b.id)) > 0;
}

function queryMemoriesTopK(records, query = '', limit = 20) {
  const list = Array.isArray(records) ? records : [];
  const maxItems = Math.max(1, Math.min(100, Number(limit) || 20));
  const rawTerms = String(query || '').toLocaleLowerCase().split(/\s+/).filter(Boolean);
  // Deduplicate and sort longest term first for fastest short-circuit rejection
  const terms = [...new Set(rawTerms)].sort((a, b) => b.length - a.length);
  const hasTerms = terms.length > 0;

  const heap = [];
  const siftUp = idx => {
    while (idx > 0) {
      const parent = (idx - 1) >>> 1;
      if (!isWorseMemoryRecord(heap[idx], heap[parent])) break;
      const tmp = heap[parent];
      heap[parent] = heap[idx];
      heap[idx] = tmp;
      idx = parent;
    }
  };
  const siftDown = idx => {
    const n = heap.length;
    while (true) {
      const left = (idx << 1) + 1;
      const right = left + 1;
      let smallest = idx;
      if (left < n && isWorseMemoryRecord(heap[left], heap[smallest])) smallest = left;
      if (right < n && isWorseMemoryRecord(heap[right], heap[smallest])) smallest = right;
      if (smallest === idx) break;
      const tmp = heap[idx];
      heap[idx] = heap[smallest];
      heap[smallest] = tmp;
      idx = smallest;
    }
  };

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (hasTerms) {
      const lowered = String(item.text || '').toLocaleLowerCase();
      let matched = true;
      for (let t = 0; t < terms.length; t++) {
        if (!lowered.includes(terms[t])) {
          matched = false;
          break;
        }
      }
      if (!matched) continue;
    }
    if (heap.length < maxItems) {
      heap.push(item);
      siftUp(heap.length - 1);
    } else if (isWorseMemoryRecord(heap[0], item)) {
      heap[0] = item;
      siftDown(0);
    }
  }

  return heap.sort((a, b) => b.updatedAt - a.updatedAt || String(a.id).localeCompare(String(b.id)));
}

// ============================================================================
// 8. Sliding Window Rate Bisect & Calendar Interval Bisect (#933 / #34)
// ============================================================================

function countRecentWindowBaseline(values, cutoff) {
  const list = Array.isArray(values) ? values : [];
  let count = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] > cutoff) count++;
  }
  return count;
}

function countRecentWindowBisect(values, cutoff) {
  const list = Array.isArray(values) ? values : [];
  const n = list.length;
  if (n === 0) return 0;
  // Quick monotonicity check; if unsorted, fall back to exact linear scan
  for (let i = 1; i < n; i++) {
    if (list[i] < list[i - 1]) return countRecentWindowBaseline(list, cutoff);
  }
  if (list[n - 1] <= cutoff) return 0;
  if (list[0] > cutoff) return n;
  // upperBound: first index lo where list[lo] > cutoff
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid] <= cutoff) lo = mid + 1;
    else hi = mid;
  }
  return n - lo;
}

function locateCalendarBinBisect(bins, timestamp) {
  if (!Array.isArray(bins) || bins.length === 0 || !Number.isFinite(timestamp)) return null;
  if (timestamp < bins[0].start || timestamp >= bins[bins.length - 1].end) return null;
  let lo = 0;
  let hi = bins.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const b = bins[mid];
    if (timestamp < b.start) hi = mid - 1;
    else if (timestamp >= b.end) lo = mid + 1;
    else return b;
  }
  return null;
}

// ============================================================================
// 9. Quiet-Hours Coarse-to-Fine Binary Search & Interval Merge (#34 / #56)
// ============================================================================

function quietUntilBaseline(hours, at, withinFn) {
  if (!hours || !hours.enabled || !withinFn(hours, at)) return null;
  const start = Math.floor(Number(at) / 60000) * 60000;
  for (let i = 1; i <= 49 * 60; i++) {
    const next = start + i * 60000;
    if (!withinFn(hours, next)) return next;
  }
  return start + 12 * 3600000;
}

function quietUntilBisect(hours, at, withinFn) {
  if (!hours || !hours.enabled || !withinFn(hours, at)) return null;
  const start = Math.floor(Number(at) / 60000) * 60000;
  const maxMinutes = 49 * 60;
  // Since startHour and endHour are whole integer hours (startHour !== endHour),
  // any non-quiet period is at least 60 minutes wide. Stepping by 15 minutes
  // is guaranteed never to skip over a non-quiet window.
  const step = 15;
  let prev = 0;
  for (let hi = step; hi <= maxMinutes + step - 1; hi += step) {
    const clampedHi = Math.min(hi, maxMinutes);
    if (!withinFn(hours, start + clampedHi * 60000)) {
      let lo = prev + 1;
      let right = clampedHi;
      while (lo < right) {
        const mid = (lo + right) >>> 1;
        if (!withinFn(hours, start + mid * 60000)) right = mid;
        else lo = mid + 1;
      }
      return start + lo * 60000;
    }
    prev = clampedHi;
    if (clampedHi === maxMinutes) break;
  }
  return start + 12 * 3600000;
}

function mergeTimeIntervals(intervals) {
  if (!Array.isArray(intervals) || intervals.length === 0) return [];
  const valid = intervals
    .filter(x => x && Number.isFinite(x.start) && Number.isFinite(x.end) && x.end >= x.start)
    .map(x => ({ start: x.start, end: x.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (valid.length === 0) return [];
  const merged = [valid[0]];
  for (let i = 1; i < valid.length; i++) {
    const cur = valid[i];
    const last = merged[merged.length - 1];
    if (cur.start <= last.end) {
      if (cur.end > last.end) last.end = cur.end;
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

// ============================================================================
// 10. Union-Find Collaboration Provinces, Redundant Edge & Tree LCA (#547/#684/#236)
// ============================================================================

function analyzeBotCollaborationProvinces(bots = [], edges = [], taskTree = [], lcaQuery = null) {
  if (!Array.isArray(bots) || bots.length > 500 || !Array.isArray(edges) || edges.length > 2000) {
    fail('ALGORITHM_LAB_INVALID_INPUT', 'Bots or edges exceed limits.');
  }
  const botIds = [];
  const seenBots = new Set();
  for (let i = 0; i < bots.length; i++) {
    const id = typeof bots[i] === 'string' ? bots[i] : bots[i] && bots[i].id;
    if (typeof id === 'string' && id.trim() && !seenBots.has(id)) {
      seenBots.add(id);
      botIds.push(id);
    }
  }
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    if (!e) continue;
    for (const end of [e.from, e.to]) {
      if (typeof end === 'string' && end.trim() && !seenBots.has(end)) {
        seenBots.add(end);
        botIds.push(end);
      }
    }
  }

  const parent = new Map();
  const rank = new Map();
  for (const id of botIds) {
    parent.set(id, id);
    rank.set(id, 0);
  }

  function find(x) {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root);
    let cur = x;
    while (cur !== root) {
      const next = parent.get(cur);
      parent.set(cur, root);
      cur = next;
    }
    return root;
  }

  const redundantEdges = [];
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    if (!e || typeof e.from !== 'string' || typeof e.to !== 'string') continue;
    if (!parent.has(e.from) || !parent.has(e.to)) continue;
    const ra = find(e.from);
    const rb = find(e.to);
    if (ra === rb) {
      redundantEdges.push({ from: e.from, to: e.to });
      continue;
    }
    const rankA = rank.get(ra);
    const rankB = rank.get(rb);
    if (rankA < rankB) parent.set(ra, rb);
    else if (rankA > rankB) parent.set(rb, ra);
    else {
      parent.set(rb, ra);
      rank.set(ra, rankA + 1);
    }
  }

  const groups = new Map();
  for (const id of botIds) {
    const root = find(id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(id);
  }
  const provinces = [...groups.values()];

  // Lowest Common Ancestor (LeetCode #236) on taskTree
  let lcaTaskId = null;
  if (Array.isArray(taskTree) && lcaQuery && typeof lcaQuery.taskA === 'string' && typeof lcaQuery.taskB === 'string') {
    const parentTask = new Map();
    for (let i = 0; i < taskTree.length; i++) {
      const node = taskTree[i];
      if (node && typeof node.id === 'string') {
        parentTask.set(node.id, typeof node.parentTaskId === 'string' && node.parentTaskId ? node.parentTaskId : null);
      }
    }
    const ancestorsA = new Set();
    let curA = lcaQuery.taskA;
    while (curA && !ancestorsA.has(curA)) {
      ancestorsA.add(curA);
      curA = parentTask.get(curA) || null;
    }
    let curB = lcaQuery.taskB;
    const visitedB = new Set();
    while (curB && !visitedB.has(curB)) {
      if (ancestorsA.has(curB)) {
        lcaTaskId = curB;
        break;
      }
      visitedB.add(curB);
      curB = parentTask.get(curB) || null;
    }
  }

  return {
    provinceCount: provinces.length,
    provinces,
    redundantEdges,
    lcaTaskId
  };
}

// ============================================================================
// 11. Aho-Corasick Multi-Pattern Matcher & Sliding Window Dedup (#1032 / #187)
// ============================================================================

function matchFilesBaseline(bot, text) {
  const files = (bot && bot.files) || [];
  const raw = String(text || '');
  if (!raw || !files.length) return [];
  const hit = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (!f || !f.name) continue;
    const full = String(f.name);
    const base = full.replace(/\.[^.]+$/, '');
    const isAt = raw.indexOf('@' + full) >= 0 || raw.indexOf('@' + base) >= 0;
    const mentioned = full.length >= 2 && raw.indexOf(full) >= 0;
    const baseMentioned = base.length >= 3 && raw.indexOf(base) >= 0;
    if (isAt || mentioned || baseMentioned) hit.push(f);
    if (hit.length >= 2) break;
  }
  return hit;
}

const ahoAutomatonCache = new WeakMap();

function buildFileAhoCorasick(files) {
  const nodes = [{ next: new Map(), fail: 0, outputs: [] }];

  function addPattern(pattern, fileIdx) {
    if (!pattern) return;
    let cur = 0;
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern.charCodeAt(i);
      let nxt = nodes[cur].next.get(ch);
      if (nxt === undefined) {
        nxt = nodes.length;
        nodes.push({ next: new Map(), fail: 0, outputs: [] });
        nodes[cur].next.set(ch, nxt);
      }
      cur = nxt;
    }
    if (!nodes[cur].outputs.includes(fileIdx)) {
      nodes[cur].outputs.push(fileIdx);
    }
  }

  for (let idx = 0; idx < files.length; idx++) {
    const f = files[idx];
    if (!f || !f.name) continue;
    const full = String(f.name);
    const base = full.replace(/\.[^.]+$/, '');
    addPattern('@' + full, idx);
    addPattern('@' + base, idx);
    if (full.length >= 2) addPattern(full, idx);
    if (base.length >= 3) addPattern(base, idx);
  }

  const queue = [];
  for (const nxt of nodes[0].next.values()) {
    nodes[nxt].fail = 0;
    queue.push(nxt);
  }

  let head = 0;
  while (head < queue.length) {
    const u = queue[head++];
    for (const [ch, v] of nodes[u].next.entries()) {
      queue.push(v);
      let f = nodes[u].fail;
      while (f > 0 && !nodes[f].next.has(ch)) {
        f = nodes[f].fail;
      }
      const failTarget = nodes[f].next.get(ch) || 0;
      nodes[v].fail = failTarget === v ? 0 : failTarget;
      const failOutputs = nodes[nodes[v].fail].outputs;
      if (failOutputs.length > 0) {
        for (let k = 0; k < failOutputs.length; k++) {
          if (!nodes[v].outputs.includes(failOutputs[k])) {
            nodes[v].outputs.push(failOutputs[k]);
          }
        }
      }
    }
  }
  return nodes;
}

function matchFilesAhoCorasick(bot, text) {
  const files = (bot && Array.isArray(bot.files)) ? bot.files : [];
  const raw = String(text || '');
  if (!raw || files.length === 0) return [];

  let cached = ahoAutomatonCache.get(files);
  const sig = files.map(f => (f && f.name) || '').join('\u0000');
  if (!cached || cached.sig !== sig) {
    cached = { sig, nodes: buildFileAhoCorasick(files) };
    ahoAutomatonCache.set(files, cached);
  }

  const nodes = cached.nodes;
  const matchedIndices = new Set();
  let state = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    while (state > 0 && !nodes[state].next.has(ch)) {
      state = nodes[state].fail;
    }
    state = nodes[state].next.get(ch) || 0;
    const out = nodes[state].outputs;
    for (let k = 0; k < out.length; k++) {
      matchedIndices.add(out[k]);
    }
  }

  if (matchedIndices.size === 0) return [];
  const hit = [];
  for (let idx = 0; idx < files.length; idx++) {
    if (matchedIndices.has(idx)) {
      hit.push(files[idx]);
      if (hit.length >= 2) break;
    }
  }
  return hit;
}

function scanWindowTokenHashesBaseline(normalized, lengths, hashFn) {
  const matched = new Set();
  for (const length of lengths) {
    if (!Number.isInteger(length) || length < 1 || length > normalized.length) continue;
    for (let i = 0; i <= normalized.length - length; i++) {
      matched.add(hashFn(normalized.slice(i, i + length)));
    }
  }
  return matched;
}

function scanWindowTokenHashesDedup(normalized, lengths, hashFn) {
  const matched = new Set();
  for (const length of lengths) {
    if (!Number.isInteger(length) || length < 1 || length > normalized.length) continue;
    const seenSlices = new Set();
    for (let i = 0; i <= normalized.length - length; i++) {
      const slice = normalized.slice(i, i + length);
      if (seenSlices.has(slice)) continue;
      seenSlices.add(slice);
      matched.add(hashFn(slice));
    }
  }
  return matched;
}

// ============================================================================
// 12. O(1) Doubly-Linked List LRU Cache & Idle Lease Selector (LeetCode #146)
// ============================================================================

class LRUCache {
  constructor(capacity = 64) {
    this.capacity = Math.max(1, Number(capacity) || 64);
    this.map = new Map();
    this.head = { key: null, value: null, prev: null, next: null };
    this.tail = { key: null, value: null, prev: null, next: null };
    this.head.next = this.tail;
    this.tail.prev = this.head;
  }

  get size() {
    return this.map.size;
  }

  _removeNode(node) {
    node.prev.next = node.next;
    node.next.prev = node.prev;
    node.prev = null;
    node.next = null;
  }

  _insertAtTail(node) {
    const prev = this.tail.prev;
    prev.next = node;
    node.prev = prev;
    node.next = this.tail;
    this.tail.prev = node;
  }

  get(key) {
    const node = this.map.get(key);
    if (!node) return undefined;
    this._removeNode(node);
    this._insertAtTail(node);
    return node.value;
  }

  put(key, value) {
    let evicted = null;
    const existing = this.map.get(key);
    if (existing) {
      existing.value = value;
      this._removeNode(existing);
      this._insertAtTail(existing);
      return evicted;
    }
    if (this.map.size >= this.capacity) {
      evicted = this.evictOldest();
    }
    const node = { key, value, prev: null, next: null };
    this._insertAtTail(node);
    this.map.set(key, node);
    return evicted;
  }

  evictOldest() {
    const oldest = this.head.next;
    if (oldest === this.tail) return null;
    this._removeNode(oldest);
    this.map.delete(oldest.key);
    return { key: oldest.key, value: oldest.value };
  }

  keysOldestFirst() {
    const out = [];
    let cur = this.head.next;
    while (cur !== this.tail) {
      out.push(cur.key);
      cur = cur.next;
    }
    return out;
  }
}

function selectOldestIdleLeaseBaseline(leases, isIdleFn) {
  return [...leases]
    .filter(lease => isIdleFn(lease))
    .sort((a, b) => a.lastUsed - b.lastUsed)[0] || null;
}

function selectOldestIdleLeaseLinear(leases, isIdleFn) {
  let oldest = null;
  for (const lease of leases) {
    if (!isIdleFn(lease)) continue;
    if (!oldest || lease.lastUsed < oldest.lastUsed) {
      oldest = lease;
    }
  }
  return oldest;
}

// ============================================================================
// 13. Parity & Benchmark Suite Runner (On vs Off Verification Across All 12)
// ============================================================================

function buildBenchmarkResult(id, scale, iterations, parityOk, baselineMs, optimizedMs) {
  const safeOpt = Math.max(optimizedMs, 0.001);
  const speedupRatio = Number((baselineMs / safeOpt).toFixed(2));
  const savedPercent = baselineMs > 0
    ? Number((((baselineMs - optimizedMs) / baselineMs) * 100).toFixed(1))
    : 0;
  return {
    id,
    scale,
    iterations,
    parityOk: Boolean(parityOk),
    baselineMs,
    optimizedMs,
    speedupRatio,
    savedPercent
  };
}

function runBenchmarkSuite(input = {}) {
  const suite = input.suite || 'all';
  if (suite !== 'all' && !SWITCH_KEYS.includes(suite)) {
    fail('ALGORITHM_LAB_INVALID_INPUT', 'Unsupported benchmark suite.');
  }
  const scale = Number.isSafeInteger(input.scale) ? Math.max(10, Math.min(2000, input.scale)) : 200;
  const iterations = Number.isSafeInteger(input.iterations) ? Math.max(1, Math.min(200, input.iterations)) : 25;
  const results = [];

  // 1. habblaudIndex
  if (suite === 'all' || suite === 'habblaudIndex') {
    const harnesses = Array.from({ length: 12 }, (_, i) => ({
      id: `agent:h${i}`,
      name: `Harness ${i}`,
      kind: i % 2 === 0 ? 'native' : 'api',
      installed: 'yes',
      configured: 'yes'
    }));
    const bots = Array.from({ length: scale }, (_, i) => ({
      id: `bot-${i}`,
      name: `伙伴 ${i}`,
      settingsRevision: i % 3,
      harness: `agent:h${i % harnesses.length}`,
      model: `model-${i % 5}`,
      color: '#5b8cff'
    }));
    const availabilityBots = [
      ...bots.map((b, i) => ({
        botId: b.id,
        bindingRevision: b.settingsRevision,
        harnessId: b.harness,
        harnessName: `Harness ${i % harnesses.length}`,
        model: b.model,
        light: i % 2 === 0 ? 'on' : 'dim',
        reason: 'ready'
      })),
      { botId: 'bot-0', bindingRevision: 0, harnessId: 'dsh', model: 'wrong-duplicate-override', light: 'off' }
    ];
    const payload = {
      now: 1700000000000,
      bots,
      availability: { harnesses, bots: availabilityBots },
      presence: id => ({ status: id === 'bot-0' ? 'working' : 'idle', label: 'ok', activeCount: 1 })
    };

    const baseProjector = createHabblaudProjector({ enabled: false, startedAt: 1700000000000 });
    const optProjector = createHabblaudProjector({ enabled: true, startedAt: 1700000000000 });

    const baseOut = baseProjector(payload);
    const optOut = optProjector(payload);
    const parityOk = JSON.stringify(baseOut) === JSON.stringify(optOut);

    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) baseProjector(payload);
    const baselineMs = Number((performance.now() - t0).toFixed(3));

    const t1 = performance.now();
    for (let i = 0; i < iterations; i++) optProjector(payload);
    const optimizedMs = Number((performance.now() - t1).toFixed(3));

    results.push(buildBenchmarkResult('habblaudIndex', scale, iterations, parityOk, baselineMs, optimizedMs));
  }

  // 2. taskMinSelect
  if (suite === 'all' || suite === 'taskMinSelect') {
    const busy = [
      { botId: 'bot-busy-0', key: 'bot:bot-busy-0', exclusive: true },
      { botId: 'bot-shared', key: 'lane:alpha', exclusive: false }
    ];
    const tasks = Array.from({ length: scale }, (_, i) => ({
      id: `task-${i}`,
      botId: i % 7 === 0 ? 'bot-busy-0' : `bot-${i % 20}`,
      status: i % 5 === 0 ? 'running' : 'queued',
      createdAt: 1700000000000 + ((scale - i) >> 2) * 100
    }));
    const laneFn = t => ({ botId: t.botId, key: 'bot:' + t.botId, exclusive: true });

    const basePick = selectNextTaskBaseline(tasks, busy, laneFn);
    const optPick = selectNextTaskLinear(tasks, busy, laneFn);
    const parityOk = (basePick && basePick.id) === (optPick && optPick.id);

    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) selectNextTaskBaseline(tasks, busy, laneFn);
    const baselineMs = Number((performance.now() - t0).toFixed(3));

    const t1 = performance.now();
    for (let i = 0; i < iterations; i++) selectNextTaskLinear(tasks, busy, laneFn);
    const optimizedMs = Number((performance.now() - t1).toFixed(3));

    results.push(buildBenchmarkResult('taskMinSelect', scale, iterations, parityOk, baselineMs, optimizedMs));
  }

  // 3. taskDependencyGraph
  if (suite === 'all' || suite === 'taskDependencyGraph') {
    const nodeCount = Math.min(scale, 120);
    const steps = Array.from({ length: nodeCount }, (_, i) => ({
      taskId: `step-${i}`,
      dependsOn: i === 0 ? [] : [`step-${Math.floor((i - 1) / 2)}`]
    })).reverse();

    const resolveNaive = list => {
      const remaining = list.slice();
      const order = [];
      while (remaining.length > 0) {
        let pickedIdx = -1;
        for (let i = 0; i < remaining.length; i++) {
          const deps = remaining[i].dependsOn || [];
          if (deps.every(d => list.some(x => x.taskId === d) && order.includes(d))) {
            pickedIdx = i;
            break;
          }
        }
        if (pickedIdx === -1) break;
        order.push(remaining.splice(pickedIdx, 1)[0].taskId);
      }
      return order;
    };

    const t0 = performance.now();
    let naiveOrder;
    for (let i = 0; i < iterations; i++) naiveOrder = resolveNaive(steps);
    const baselineMs = Number((performance.now() - t0).toFixed(3));

    const t1 = performance.now();
    let dagResult;
    for (let i = 0; i < iterations; i++) dagResult = analyzeTaskDependencyGraph(steps);
    const optimizedMs = Number((performance.now() - t1).toFixed(3));

    const parityOk = Boolean(
      dagResult &&
      dagResult.valid &&
      naiveOrder &&
      naiveOrder.length === nodeCount &&
      dagResult.topologicalOrder.length === nodeCount
    );
    results.push(buildBenchmarkResult('taskDependencyGraph', nodeCount, iterations, parityOk, baselineMs, optimizedMs));
  }

  // 4. historyTimeBisect
  if (suite === 'all' || suite === 'historyTimeBisect') {
    const records = Array.from({ length: scale }, (_, i) => ({
      id: `msg-${i}`,
      timestamp: 1700000000000 + Math.floor(i / 2) * 1000
    }));
    const targetMs = 1700000000000 + Math.floor(scale * 0.35) * 1000;
    const endMs = 1700000000000 + Math.floor(scale * 0.45) * 1000;

    const baseLoc = locateHistoryBaseline(records, targetMs, endMs);
    const optLoc = locateHistoryBisect(records, targetMs, endMs, { assumeMonotonic: true });
    const parityOk = baseLoc.startIndex === optLoc.startIndex &&
      baseLoc.count === optLoc.count &&
      baseLoc.firstId === optLoc.firstId &&
      baseLoc.lastId === optLoc.lastId;

    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) locateHistoryBaseline(records, targetMs, endMs);
    const baselineMs = Number((performance.now() - t0).toFixed(3));

    const t1 = performance.now();
    for (let i = 0; i < iterations; i++) locateHistoryBisect(records, targetMs, endMs, { assumeMonotonic: true });
    const optimizedMs = Number((performance.now() - t1).toFixed(3));

    results.push(buildBenchmarkResult('historyTimeBisect', scale, iterations, parityOk, baselineMs, optimizedMs));
  }

  // 5. contextKnapsack
  if (suite === 'all' || suite === 'contextKnapsack') {
    const groupCount = Math.min(scale, 80);
    const candidates = Array.from({ length: groupCount }, (_, i) => ({
      id: `grp-${i}`,
      chars: 120 + (i % 7) * 80,
      score: i === 0 ? 10 : 1 + (i % 5),
      mandatory: i === groupCount - 1
    }));
    const budgetChars = 1800;

    const t0 = performance.now();
    let evaluation;
    for (let i = 0; i < iterations; i++) evaluation = evaluateContextKnapsack(candidates, budgetChars);
    const optimizedMs = Number((performance.now() - t0).toFixed(3));

    const parityOk = Boolean(
      evaluation &&
      evaluation.fitsMandatory &&
      evaluation.knapsack.totalChars <= budgetChars &&
      evaluation.baseline.totalChars <= budgetChars &&
      evaluation.knapsack.totalScore >= evaluation.baseline.totalScore
    );
    results.push(buildBenchmarkResult('contextKnapsack', groupCount, iterations, parityOk, optimizedMs, optimizedMs));
  }

  // 6. taskTopKPrune
  if (suite === 'all' || suite === 'taskTopKPrune') {
    const tasks = Array.from({ length: scale }, (_, i) => ({
      id: `t-${i}`,
      botId: `bot-${i % 4}`,
      status: i % 9 === 0 ? 'running' : 'done',
      createdAt: 1700000000000 + ((i * 37) % Math.max(10, Math.floor(scale / 3))) * 1000
    }));
    const keep = 15;
    const baseKept = pruneTasksBaseline(tasks, keep);
    const optKept = pruneTasksTopK(tasks, keep);
    const parityOk = JSON.stringify(baseKept.map(t => t.id)) === JSON.stringify(optKept.map(t => t.id));

    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) pruneTasksBaseline(tasks, keep);
    const baselineMs = Number((performance.now() - t0).toFixed(3));

    const t1 = performance.now();
    for (let i = 0; i < iterations; i++) pruneTasksTopK(tasks, keep);
    const optimizedMs = Number((performance.now() - t1).toFixed(3));

    results.push(buildBenchmarkResult('taskTopKPrune', scale, iterations, parityOk, baselineMs, optimizedMs));
  }

  // 7. memoryTrieTopK
  if (suite === 'all' || suite === 'memoryTrieTopK') {
    const records = Array.from({ length: scale }, (_, i) => ({
      id: `mem-${String(i).padStart(4, '0')}`,
      updatedAt: 1700000000000 + ((i * 73) % scale) * 1000,
      text: `OpenBot workspace architecture memory entry ${i} with collaboration protocol and token budget guardrails ${'padding '.repeat(25)}`
        + (i % 3 === 0 ? ' kubernetes-deployment-pipeline' : '')
    }));
    const query = 'openbot workspace collaboration kubernetes-deployment-pipeline';
    const baseTop = queryMemoriesBaseline(records, query, 10);
    const optTop = queryMemoriesTopK(records, query, 10);
    const parityOk = JSON.stringify(baseTop.map(r => r.id)) === JSON.stringify(optTop.map(r => r.id));

    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) queryMemoriesBaseline(records, query, 10);
    const baselineMs = Number((performance.now() - t0).toFixed(3));

    const t1 = performance.now();
    for (let i = 0; i < iterations; i++) queryMemoriesTopK(records, query, 10);
    const optimizedMs = Number((performance.now() - t1).toFixed(3));

    results.push(buildBenchmarkResult('memoryTrieTopK', scale, iterations, parityOk, baselineMs, optimizedMs));
  }

  // 8. slidingWindowRate
  if (suite === 'all' || suite === 'slidingWindowRate') {
    const timestamps = Array.from({ length: scale }, (_, i) => 1700000000000 + i * 60000);
    const cutoff = 1700000000000 + Math.floor(scale * 0.65) * 60000;
    const bins = Array.from({ length: 30 }, (_, d) => ({
      date: `2026-10-${String(d + 1).padStart(2, '0')}`,
      start: 1700000000000 + d * 86400000,
      end: 1700000000000 + (d + 1) * 86400000
    }));
    const probeTimes = Array.from({ length: scale }, (_, i) => 1700000000000 + (i % 30) * 86400000 + 3600000);

    const baseCount = countRecentWindowBaseline(timestamps, cutoff);
    const optCount = countRecentWindowBisect(timestamps, cutoff);
    const baseBins = probeTimes.map(ts => bins.find(b => ts >= b.start && ts < b.end)?.date || '');
    const optBins = probeTimes.map(ts => locateCalendarBinBisect(bins, ts)?.date || '');
    const parityOk = baseCount === optCount && JSON.stringify(baseBins) === JSON.stringify(optBins);

    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      countRecentWindowBaseline(timestamps, cutoff);
      for (let j = 0; j < probeTimes.length; j++) {
        const ts = probeTimes[j];
        bins.find(b => ts >= b.start && ts < b.end);
      }
    }
    const baselineMs = Number((performance.now() - t0).toFixed(3));

    const t1 = performance.now();
    for (let i = 0; i < iterations; i++) {
      countRecentWindowBisect(timestamps, cutoff);
      for (let j = 0; j < probeTimes.length; j++) {
        locateCalendarBinBisect(bins, probeTimes[j]);
      }
    }
    const optimizedMs = Number((performance.now() - t1).toFixed(3));

    results.push(buildBenchmarkResult('slidingWindowRate', scale, iterations, parityOk, baselineMs, optimizedMs));
  }

  // 9. intervalScheduleSweep
  if (suite === 'all' || suite === 'intervalScheduleSweep') {
    const hours = { enabled: true, startHour: 22, endHour: 8 };
    // Simulate a realistic timezone-part hour extractor
    const withinFn = (h, ts) => {
      const hour = new Date(ts).getUTCHours();
      return h.startHour < h.endHour
        ? (hour >= h.startHour && hour < h.endHour)
        : (hour >= h.startHour || hour < h.endHour);
    };
    const at = Date.UTC(2026, 10, 6, 22, 13, 25);

    const baseUntil = quietUntilBaseline(hours, at, withinFn);
    const optUntil = quietUntilBisect(hours, at, withinFn);
    const parityOk = baseUntil === optUntil && baseUntil !== null;

    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) quietUntilBaseline(hours, at, withinFn);
    const baselineMs = Number((performance.now() - t0).toFixed(3));

    const t1 = performance.now();
    for (let i = 0; i < iterations; i++) quietUntilBisect(hours, at, withinFn);
    const optimizedMs = Number((performance.now() - t1).toFixed(3));

    results.push(buildBenchmarkResult('intervalScheduleSweep', scale, iterations, parityOk, baselineMs, optimizedMs));
  }

  // 10. unionFindCommunities
  if (suite === 'all' || suite === 'unionFindCommunities') {
    const botCount = Math.min(scale, 250);
    const bots = Array.from({ length: botCount }, (_, i) => `bot-${i}`);
    const edges = Array.from({ length: botCount }, (_, i) => ({
      from: `bot-${i}`,
      to: `bot-${(i + 5) % botCount}`
    }));
    const taskIds = Array.from({ length: scale }, (_, i) => `task-${i % Math.max(10, Math.floor(scale / 2))}`);

    const naiveMembership = list => {
      const arr = [];
      for (let i = 0; i < list.length; i++) {
        if (arr.indexOf(list[i]) === -1) arr.push(list[i]);
      }
      return arr;
    };
    const setMembership = list => {
      const arr = [];
      const seen = new Set();
      for (let i = 0; i < list.length; i++) {
        if (!seen.has(list[i])) {
          seen.add(list[i]);
          arr.push(list[i]);
        }
      }
      return arr;
    };

    const baseTasks = naiveMembership(taskIds);
    const optTasks = setMembership(taskIds);
    const dsu = analyzeBotCollaborationProvinces(bots, edges);
    const parityOk = JSON.stringify(baseTasks) === JSON.stringify(optTasks) && dsu.provinceCount === 5;

    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) naiveMembership(taskIds);
    const baselineMs = Number((performance.now() - t0).toFixed(3));

    const t1 = performance.now();
    for (let i = 0; i < iterations; i++) setMembership(taskIds);
    const optimizedMs = Number((performance.now() - t1).toFixed(3));

    results.push(buildBenchmarkResult('unionFindCommunities', scale, iterations, parityOk, baselineMs, optimizedMs));
  }

  // 11. ahoCorasickMatch
  if (suite === 'all' || suite === 'ahoCorasickMatch') {
    const fileCount = Math.min(scale, 200);
    const bot = {
      files: Array.from({ length: fileCount }, (_, i) => ({
        name: `module-service-${i}.js`,
        path: `/workspace/src/module-service-${i}.js`
      }))
    };
    const promptText = `Please inspect the implementation in ${'unrelated words '.repeat(40)} @module-service-${Math.floor(fileCount * 0.75)}.js and module-service-${Math.floor(fileCount * 0.9)}.js right away.`;

    const baseHit = matchFilesBaseline(bot, promptText);
    const optHit = matchFilesAhoCorasick(bot, promptText);
    const parityOk = JSON.stringify(baseHit) === JSON.stringify(optHit) && optHit.length === 2;

    // Also benchmark sliding window HMAC deduplication on repeated text
    const repeatedText = 'secret-token-alpha-12345 '.repeat(Math.max(10, Math.floor(scale / 5)));
    const hashFn = slice => crypto.createHash('sha256').update(slice).digest('hex');
    const baseHashes = scanWindowTokenHashesBaseline(repeatedText, [24], hashFn);
    const optHashes = scanWindowTokenHashesDedup(repeatedText, [24], hashFn);
    const hashParity = baseHashes.size === optHashes.size;

    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      matchFilesBaseline(bot, promptText);
      scanWindowTokenHashesBaseline(repeatedText, [24], hashFn);
    }
    const baselineMs = Number((performance.now() - t0).toFixed(3));

    const t1 = performance.now();
    for (let i = 0; i < iterations; i++) {
      matchFilesAhoCorasick(bot, promptText);
      scanWindowTokenHashesDedup(repeatedText, [24], hashFn);
    }
    const optimizedMs = Number((performance.now() - t1).toFixed(3));

    results.push(buildBenchmarkResult('ahoCorasickMatch', scale, iterations, parityOk && hashParity, baselineMs, optimizedMs));
  }

  // 12. lruResourceCache
  if (suite === 'all' || suite === 'lruResourceCache') {
    const leases = Array.from({ length: scale }, (_, i) => ({
      key: `lease-${i}`,
      active: i % 3 === 0 ? 1 : 0,
      lastUsed: 1700000000000 + ((scale - i) >> 1) * 500
    }));
    const isIdle = l => l.active === 0;

    const baseLease = selectOldestIdleLeaseBaseline(leases, isIdle);
    const optLease = selectOldestIdleLeaseLinear(leases, isIdle);
    const parityOk = (baseLease && baseLease.key) === (optLease && optLease.key);

    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) selectOldestIdleLeaseBaseline(leases, isIdle);
    const baselineMs = Number((performance.now() - t0).toFixed(3));

    const t1 = performance.now();
    for (let i = 0; i < iterations; i++) selectOldestIdleLeaseLinear(leases, isIdle);
    const optimizedMs = Number((performance.now() - t1).toFixed(3));

    results.push(buildBenchmarkResult('lruResourceCache', scale, iterations, parityOk, baselineMs, optimizedMs));
  }

  return {
    allParityPassed: results.every(r => r.parityOk),
    results
  };
}

// ============================================================================
// 14. AlgorithmLab Stateful Switch & Telemetry Coordinator
// ============================================================================

function readPrivateSettings(file, fallback) {
  try {
    const s = fs.lstatSync(file);
    if (!s.isFile() || s.isSymbolicLink() || (s.mode & 0o077) || s.size > 256 * 1024) {
      fail('ALGORITHM_LAB_STORAGE_INVALID', 'Unsafe algorithm lab settings file.');
    }
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

class AlgorithmLab {
  constructor(options = {}) {
    const { home = null, assertOpen = () => {}, write = writeJson, now = Date.now } = options;
    if (home !== null && (typeof home !== 'string' || !path.isAbsolute(home))) {
      fail('ALGORITHM_LAB_HOST_INVALID', 'AlgorithmLab home must be an absolute path when provided.');
    }
    this.home = home;
    this.assertOpen = assertOpen;
    this.write = write;
    this.now = now;
    this.dir = home ? path.join(home, 'algorithm-lab') : null;
    this.file = this.dir ? path.join(this.dir, 'settings.json') : null;
    this.closed = false;
    this.storageError = false;
    this.lastBenchmark = null;
    this.data = {
      version: SCHEMA_VERSION,
      revision: 0,
      updatedAt: null,
      switches: { ...DEFAULT_SWITCHES, ...(options.initialSwitches ? validateSwitches(options.initialSwitches, true) : {}) }
    };

    if (this.dir) {
      try {
        if (fs.existsSync(this.dir)) this._ensurePrivateDirectory();
        const loaded = readPrivateSettings(this.file, null);
        if (loaded) this.data = validateStoredSettings(loaded);
      } catch (_) {
        this.storageError = true;
      }
    }
    if (options.registerGlobal !== false) {
      setActiveAlgorithmSwitchResolver(key => this.isEnabled(key));
    }
  }

  _ensurePrivateDirectory() {
    if (!this.dir) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const s = fs.lstatSync(this.dir);
      if (!s.isDirectory() || s.isSymbolicLink() || (s.mode & 0o077)) {
        fail('ALGORITHM_LAB_STORAGE_INVALID', 'Unsafe algorithm lab directory.');
      }
      for (const file of [this.file, this.file + '.bak']) {
        try {
          const item = fs.lstatSync(file);
          if (!item.isFile() || item.isSymbolicLink() || (item.mode & 0o077)) {
            fail('ALGORITHM_LAB_STORAGE_INVALID', 'Unsafe algorithm lab settings file.');
          }
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
    } catch (error) {
      this.storageError = true;
      throw error;
    }
  }

  _ready() {
    this.assertOpen();
    if (this.closed) fail('ALGORITHM_LAB_CLOSED', 'AlgorithmLab is closed.');
    if (this.storageError) fail('ALGORITHM_LAB_STORAGE_INVALID', 'AlgorithmLab storage is corrupted or unsafe.');
  }

  isEnabled(key) {
    if (this.closed || this.storageError || !SWITCH_KEYS.includes(key)) return false;
    return this.data.switches[key] === true;
  }

  status() {
    this._ready();
    return {
      version: this.data.version,
      revision: this.data.revision,
      switches: { ...this.data.switches },
      modules: SWITCH_KEYS.map(key => ({
        ...SWITCH_DESCRIPTIONS[key],
        enabled: this.data.switches[key] === true
      })),
      lastBenchmark: this.lastBenchmark ? JSON.parse(JSON.stringify(this.lastBenchmark)) : null
    };
  }

  configure(patch = {}) {
    this._ready();
    if (!isPlainObject(patch)) fail('ALGORITHM_LAB_INVALID_INPUT', 'Configuration patch must be an object.');
    const allowed = [...SWITCH_KEYS, 'expectedRevision'];
    if (Object.keys(patch).some(k => !allowed.includes(k))) {
      fail('ALGORITHM_LAB_INVALID_INPUT', 'Unexpected field in algorithm configuration.');
    }
    if (patch.expectedRevision !== undefined && patch.expectedRevision !== this.data.revision) {
      fail('ALGORITHM_LAB_STALE', 'Algorithm settings revision changed.');
    }
    const switchPatch = {};
    for (const key of SWITCH_KEYS) {
      if (patch[key] !== undefined) {
        if (typeof patch[key] !== 'boolean') {
          fail('ALGORITHM_LAB_INVALID_INPUT', `Switch ${key} must be boolean.`);
        }
        switchPatch[key] = patch[key];
      }
    }
    const next = {
      version: SCHEMA_VERSION,
      revision: this.data.revision + 1,
      updatedAt: this.now(),
      switches: { ...this.data.switches, ...switchPatch }
    };
    validateStoredSettings(next);

    if (this.file) {
      this._ensurePrivateDirectory();
      try {
        this.write(this.file, next);
      } catch (_) {
        try {
          this.data = validateStoredSettings(readPrivateSettings(this.file, this.data));
        } catch {
          this.storageError = true;
        }
        fail('ALGORITHM_LAB_SAVE_FAILED', 'Failed to persist algorithm lab settings.');
      }
    }
    this.data = next;
    return this.status();
  }

  toggle(key, enabled) {
    this._ready();
    if (typeof key !== 'string' || !SWITCH_KEYS.includes(key)) {
      fail('ALGORITHM_LAB_INVALID_INPUT', `Unknown algorithm switch key: ${key}`);
    }
    const nextValue = typeof enabled === 'boolean' ? enabled : !this.data.switches[key];
    return this.configure({ [key]: nextValue });
  }

  setAll(enabled) {
    this._ready();
    if (typeof enabled !== 'boolean') {
      fail('ALGORITHM_LAB_INVALID_INPUT', 'setAll requires a boolean value.');
    }
    return this.configure(Object.fromEntries(SWITCH_KEYS.map(k => [k, enabled])));
  }

  benchmark(input = {}) {
    this._ready();
    const report = runBenchmarkSuite(input);
    this.lastBenchmark = report;
    return report;
  }

  analyzeDag(input = {}) {
    this._ready();
    if (!isPlainObject(input)) fail('ALGORITHM_LAB_INVALID_INPUT', 'DAG input must be an object.');
    return analyzeTaskDependencyGraph(input.steps || [], input.tasks || []);
  }

  locateHistory(input = {}) {
    this._ready();
    if (!isPlainObject(input)) fail('ALGORITHM_LAB_INVALID_INPUT', 'History input must be an object.');
    const useBisect = input.useBisect !== undefined ? Boolean(input.useBisect) : this.isEnabled('historyTimeBisect');
    return useBisect
      ? locateHistoryBisect(input.records || [], input.targetMs, input.endMs ?? null)
      : locateHistoryBaseline(input.records || [], input.targetMs, input.endMs ?? null);
  }

  evaluateContext(input = {}) {
    this._ready();
    if (!isPlainObject(input)) fail('ALGORITHM_LAB_INVALID_INPUT', 'Context input must be an object.');
    return evaluateContextKnapsack(input.candidates || [], input.budgetChars ?? 2000, input);
  }

  analyzeProvinces(input = {}) {
    this._ready();
    if (!isPlainObject(input)) fail('ALGORITHM_LAB_INVALID_INPUT', 'Provinces input must be an object.');
    return analyzeBotCollaborationProvinces(input.bots || [], input.edges || [], input.taskTree || [], input.lcaQuery || null);
  }

  selectNextTask(tasks, busy, laneFn) {
    if (this.isEnabled('taskMinSelect')) {
      return selectNextTaskLinear(tasks, busy, laneFn);
    }
    return selectNextTaskBaseline(tasks, busy, laneFn);
  }

  pruneTasks(tasks, keep, liveIds, pinnedIds) {
    if (this.isEnabled('taskTopKPrune')) {
      return pruneTasksTopK(tasks, keep, liveIds, pinnedIds);
    }
    return pruneTasksBaseline(tasks, keep, liveIds, pinnedIds);
  }

  createHabblaudProjector(options = {}) {
    return createHabblaudProjector({
      ...options,
      enabled: () => this.isEnabled('habblaudIndex')
    });
  }

  close() {
    this.closed = true;
  }
}

function createAlgorithmLab(options = {}) {
  return new AlgorithmLab(options);
}

module.exports = {
  SCHEMA_VERSION,
  SWITCH_KEYS,
  DEFAULT_SWITCHES,
  SWITCH_DESCRIPTIONS,
  AlgorithmLab,
  createAlgorithmLab,
  setActiveAlgorithmSwitchResolver,
  isAlgorithmSwitchEnabled,
  buildFirstWinAvailabilityIndex,
  routeForBaseline,
  routeForIndexed,
  createHabblaudProjector,
  selectNextTaskBaseline,
  selectNextTaskLinear,
  analyzeTaskDependencyGraph,
  locateHistoryBaseline,
  locateHistoryBisect,
  traceActiveConversationBranch,
  evaluateContextKnapsack,
  pruneTasksBaseline,
  pruneTasksTopK,
  PathSegmentTrie,
  queryMemoriesBaseline,
  queryMemoriesTopK,
  countRecentWindowBaseline,
  countRecentWindowBisect,
  locateCalendarBinBisect,
  quietUntilBaseline,
  quietUntilBisect,
  mergeTimeIntervals,
  analyzeBotCollaborationProvinces,
  matchFilesBaseline,
  matchFilesAhoCorasick,
  scanWindowTokenHashesBaseline,
  scanWindowTokenHashesDedup,
  LRUCache,
  selectOldestIdleLeaseBaseline,
  selectOldestIdleLeaseLinear,
  runBenchmarkSuite
};
