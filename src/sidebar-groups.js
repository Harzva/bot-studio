/**
 * 侧栏分组 —— 纯逻辑，无 DOM、无 IO，主进程与渲染层共用。
 *
 * 分组只做一件事：把机器人列表分成几段，方便人找。它**不引入**项目 / 文件 / 记录这些
 * 维度（左侧导航只管理机器人），也不改变机器人本身的归属：一个 bot 的组只有 `groupId`
 * 一个字段，删组不删 bot。
 *
 * 四条口径，都写在函数里而不是界面里：
 *
 *   1. 主 bot 永远排在最上面，**不属于任何分组**。即使它的 groupId 还留着（比如先分组、
 *      后设它当主 bot），渲染时也不进组 —— 主 bot 的位置不该被分组挤走。
 *   2. 没有分组时，列表与没有这个功能完全一致（只是主 bot 在最前）。分组是可选动作。
 *   3. 组内按「最近活跃」排序：取最后一条消息的时间，没有消息就用 createdAt。
 *      未分组那段保持原有顺序，不因为加了分组就悄悄重排。
 *   4. 组名唯一（不区分大小写）、去首尾空白、最长 24 字，最多 20 个组。
 *      删组时组里的 bot 回落到未分组，一个都不丢。
 *   5. 拖拽只做两件事：换组、调组顺序。组的顺序就是数组顺序（落盘的就是它），
 *      **组内顺序仍然按最近活跃**，不因为拖进来就多一个「手动排位」的字段 —— 少一个
 *      会跟活跃排序互相打架的状态。
 *
 * 用法（Node）：const groups = require('./sidebar-groups')
 * 用法（浏览器）：<script src="../src/sidebar-groups.js"> → window.OpenBotSidebarGroups
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenBotSidebarGroups = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var MAX_GROUPS = 20;
  var MAX_NAME = 24;
  var ID_RE = /^g[A-Za-z0-9_-]{0,39}$/;

  function validId(value) {
    return typeof value === 'string' && ID_RE.test(value);
  }

  function cleanName(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  }

  function sameName(a, b) {
    return cleanName(a).toLowerCase() === cleanName(b).toLowerCase();
  }

  /** 一条时间戳：最后一条消息，没有就用创建时间。看不懂的一律当 0，不猜。 */
  function recency(bot) {
    if (!bot) return 0;
    var last = Number(bot.createdAt) || 0;
    var messages = Array.isArray(bot.messages) ? bot.messages : [];
    for (var i = 0; i < messages.length; i++) {
      var ts = Number(messages[i] && messages[i].ts);
      if (Number.isFinite(ts) && ts > last) last = ts;
    }
    var jarvis = bot.jarvis && Array.isArray(bot.jarvis.messages) ? bot.jarvis.messages : [];
    for (var j = 0; j < jarvis.length; j++) {
      var jts = Number(jarvis[j] && jarvis[j].ts);
      if (Number.isFinite(jts) && jts > last) last = jts;
    }
    return last;
  }

  /** 把任意快照里的 groups 洗成能用的形状：坏条目丢掉，重名保留第一个。 */
  function normalize(raw) {
    var list = Array.isArray(raw) ? raw : [];
    var out = [];
    var seenIds = Object.create(null);
    var seenNames = Object.create(null);
    list.forEach(function (item) {
      if (!item || typeof item !== 'object') return;
      if (!validId(item.id) || seenIds[item.id]) return;
      var name = cleanName(item.name);
      if (!name) return;
      var key = name.toLowerCase();
      if (seenNames[key]) return;
      if (out.length >= MAX_GROUPS) return;
      seenIds[item.id] = true;
      seenNames[key] = true;
      out.push({ id: item.id, name: name, collapsed: item.collapsed === true });
    });
    return out;
  }

  /** bot 实际落在哪一组：组不存在（被删了）就当未分组，不报错、不丢 bot。 */
  function groupIdOf(bot, groups) {
    if (!bot || typeof bot.groupId !== 'string') return null;
    var hit = (groups || []).some(function (g) { return g.id === bot.groupId; });
    return hit ? bot.groupId : null;
  }

  function sortedBots(bots) {
    return bots.map(function (bot, index) { return { bot: bot, index: index }; })
      .sort(function (a, b) {
        var diff = recency(b.bot) - recency(a.bot);
        return diff !== 0 ? diff : a.index - b.index;
      })
      .map(function (item) { return item.bot; });
  }

  /**
   * 侧栏该长什么样。返回的是一段一段的，渲染层照着画，不再自己判断顺序。
   *
   *   [{ kind:'primary', bot }]                          主 bot（有才给）
   *   [{ kind:'group', id, name, collapsed, bots }]      每个分组，空的也给（否则新组会消失）
   *   [{ kind:'ungrouped', bots }]                       未分组的，有才给
   */
  function layout(input) {
    var opts = input || {};
    var bots = (Array.isArray(opts.bots) ? opts.bots : []).filter(function (b) { return b && b.id; });
    var groups = normalize(opts.groups);
    var primaryId = typeof opts.primaryBotId === 'string' ? opts.primaryBotId : '';
    var primary = bots.filter(function (b) { return b.id === primaryId; })[0] || null;
    var rest = bots.filter(function (b) { return !primary || b.id !== primary.id; });

    var byGroup = Object.create(null);
    groups.forEach(function (g) { byGroup[g.id] = []; });
    var ungrouped = [];
    rest.forEach(function (bot) {
      var gid = groupIdOf(bot, groups);
      if (gid) byGroup[gid].push(bot);
      else ungrouped.push(bot);
    });

    var sections = [];
    if (primary) sections.push({ kind: 'primary', bot: primary });
    groups.forEach(function (g) {
      sections.push({ kind: 'group', id: g.id, name: g.name, collapsed: g.collapsed, bots: sortedBots(byGroup[g.id]) });
    });
    // 未分组永远有位置（列表就是它），但**只有存在分组时**才需要「未分组」这个标题：
    // 一个组都没有的时候，那正是加分组之前的普通列表，不该多出一个段名。
    if (ungrouped.length) sections.push({ kind: 'ungrouped', labeled: groups.length > 0, bots: ungrouped });
    return sections;
  }

  /** 当前应该显示几段、有没有分组 —— 渲染层用它决定要不要画组头。 */
  function hasGroups(groups) {
    return normalize(groups).length > 0;
  }

  function newId(existing, seed) {
    var base = 'g' + Math.floor(Number(seed) || Date.now()).toString(36);
    var taken = Object.create(null);
    (existing || []).forEach(function (g) { if (g && g.id) taken[g.id] = true; });
    var id = base;
    var n = 1;
    while (taken[id]) { id = base + '-' + (n++); }
    return id;
  }

  function create(groups, name, opts) {
    var list = normalize(groups);
    var clean = cleanName(name);
    if (!clean) return { ok: false, message: '分组名不能为空', groups: list };
    if (list.length >= MAX_GROUPS) return { ok: false, message: '最多 ' + MAX_GROUPS + ' 个分组', groups: list };
    if (list.some(function (g) { return sameName(g.name, clean); })) {
      return { ok: false, message: '已经有叫「' + clean + '」的分组了', groups: list };
    }
    var group = { id: newId(list, opts && opts.seed), name: clean, collapsed: false };
    return { ok: true, groups: list.concat([group]), group: group };
  }

  function rename(groups, id, name) {
    var list = normalize(groups);
    var target = list.filter(function (g) { return g.id === id; })[0];
    if (!target) return { ok: false, message: '分组不存在', groups: list };
    var clean = cleanName(name);
    if (!clean) return { ok: false, message: '分组名不能为空', groups: list };
    if (list.some(function (g) { return g.id !== id && sameName(g.name, clean); })) {
      return { ok: false, message: '已经有叫「' + clean + '」的分组了', groups: list };
    }
    return {
      ok: true,
      groups: list.map(function (g) { return g.id === id ? { id: g.id, name: clean, collapsed: g.collapsed } : g; })
    };
  }

  /** 删组只删组：组里的 bot 回落到未分组（groupId 清空），一个都不删。 */
  function remove(groups, bots, id) {
    var list = normalize(groups);
    var existed = list.some(function (g) { return g.id === id; });
    var nextGroups = list.filter(function (g) { return g.id !== id; });
    var nextBots = (Array.isArray(bots) ? bots : []).map(function (bot) {
      if (!bot || bot.groupId !== id) return bot;
      return Object.assign({}, bot, { groupId: null });
    });
    return { ok: existed, groups: nextGroups, bots: nextBots, message: existed ? '' : '分组不存在' };
  }

  /** 折叠只是显示状态，随快照落盘，重启后还是收着的。 */
  function setCollapsed(groups, id, collapsed) {
    return normalize(groups).map(function (g) {
      return g.id === id ? { id: g.id, name: g.name, collapsed: collapsed === true } : g;
    });
  }

  /** 把 bot 放进组（或 groupId=null 拿出来）。组不存在就拒绝，不静默塞进一个空组。 */
  function assignable(groupId, groups) {
    if (groupId == null || groupId === '') return { ok: true, groupId: null };
    var hit = normalize(groups).some(function (g) { return g.id === groupId; });
    return hit ? { ok: true, groupId: groupId } : { ok: false, groupId: null, message: '分组不存在' };
  }

  /**
   * 拖一个机器人到某个分组（或拖出来）—— 只给判定，**不返回新数组**。
   *
   * 为什么不下发新对象：正在跑的那轮回复可能还握着这个 bot 的引用，换掉对象会让它的
   * 回写落到一个已经不在 state 里的副本上（消息就丢了）。所以这里只说「该改成什么」，
   * 由调用方就地写 `bot.groupId` —— 与删组同一套口径。
   *
   * 返回 { ok, changed, groupId, from, message }：
   *   - 主 bot 拒绝（它常驻最上面，不属于任何分组）；
   *   - 目标组必须存在，否则拒绝而不是静默塞进未分组；
   *   - 已经在那一组：ok=true 但 changed=false —— 这不是失败，只是没什么可写盘的。
   */
  function moveBot(bots, opts) {
    var o = opts || {};
    var list = Array.isArray(bots) ? bots : [];
    var target = list.filter(function (b) { return b && b.id === o.botId; })[0];
    if (!target) return { ok: false, changed: false, groupId: null, from: null, message: '机器人不存在' };
    if (o.primaryBotId && target.id === o.primaryBotId) {
      return { ok: false, changed: false, groupId: null, from: null, message: '主 bot 常驻最上面，不参与分组' };
    }
    var allowed = assignable(o.groupId, o.groups);
    if (!allowed.ok) return { ok: false, changed: false, groupId: null, from: null, message: allowed.message };
    var from = groupIdOf(target, o.groups);
    return { ok: true, changed: from !== allowed.groupId, groupId: allowed.groupId, from: from, message: '' };
  }

  /**
   * 把分组挪到新位置。`toIndex` 是**把被拖动的那个拿掉之后**的下标（0..剩下的长度），
   * 这样界面算落点时不用自己减去一项，也就不会算错一格。
   *
   * 越界夹到端点而不报错：手指划出列表是常事，不该算失败；真正该报错的是「这个组不存在」。
   */
  function moveGroup(groups, id, toIndex) {
    var list = normalize(groups);
    var from = -1;
    for (var i = 0; i < list.length; i++) { if (list[i].id === id) { from = i; break; } }
    if (from < 0) return { ok: false, changed: false, groups: list, from: -1, to: -1, message: '分组不存在' };
    var rest = list.filter(function (g) { return g.id !== id; });
    var raw = Math.round(Number(toIndex));
    var to = Number.isFinite(raw) ? Math.max(0, Math.min(rest.length, raw)) : from;
    var next = rest.slice();
    next.splice(to, 0, list[from]);
    return { ok: true, changed: to !== from, groups: next, from: from, to: to, message: '' };
  }

  /**
   * 拖到哪两个组之间：给定「其余组头」的上下边界与指针 y，返回插入下标（0..n）。
   * 落在某个组头的上半 → 插到它前面；下半 → 它后面；都在下方 → 末尾。
   *
   * `rects` 必须是当前顺序、且**不含被拖动的那个组**（否则每算一次就偏一格）。
   * 拿不到坐标（残缺数据 / 指针在列表外）时给末尾，不抛异常。
   */
  function dropIndex(rects, y) {
    var list = Array.isArray(rects) ? rects : [];
    var point = Number(y);
    if (!Number.isFinite(point)) return list.length;
    for (var i = 0; i < list.length; i++) {
      var r = list[i] || {};
      var top = Number(r.top);
      if (!Number.isFinite(top)) top = 0;
      var bottom = Number(r.bottom);
      if (!Number.isFinite(bottom)) bottom = top;
      if (point < top + (bottom - top) / 2) return i;
    }
    return list.length;
  }

  return {
    MAX_GROUPS: MAX_GROUPS,
    MAX_NAME: MAX_NAME,
    normalize: normalize,
    groupIdOf: groupIdOf,
    recency: recency,
    layout: layout,
    hasGroups: hasGroups,
    newId: newId,
    create: create,
    rename: rename,
    remove: remove,
    setCollapsed: setCollapsed,
    assignable: assignable,
    moveBot: moveBot,
    moveGroup: moveGroup,
    dropIndex: dropIndex
  };
});
