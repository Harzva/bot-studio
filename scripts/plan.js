#!/usr/bin/env node
/**
 * 长期计划台账（docs/long-term-plan.json）的读取、校验与推进。
 *
 * 为什么要有这个脚本：每小时的自动推进如果只读「上一轮的下一步」，很容易在同一批
 * 候选里打转 —— 上一轮写「下轮：A 或 B」，这一轮就可能又选 A，而 A 其实被外部条件
 * 卡住。台账把「有哪些长期目标、谁依赖谁、什么算做完、做完的证据在哪」写死在文件里，
 * 脚本只做一件事：按优先级和依赖算出**现在真的可以开工的那一条**。判断不写在提示词
 * 里，提示词只负责照做。
 *
 * 用法：
 *   node scripts/plan.js                     # 打印下一条 + 候选
 *   node scripts/plan.js --json              # 同上，机器可读
 *   node scripts/plan.js list                # 全部条目
 *   node scripts/plan.js stages              # 按 S1–S6 汇总，看哪一段没条目
 *   node scripts/plan.js check               # 校验台账（重复 id / 环 / 缺证据）
 *   node scripts/plan.js claim <id>          # 开工：todo → doing
 *   node scripts/plan.js begin               # 取运行锁（上一轮没结束时本轮直接退出）
 *   node scripts/plan.js end                 # 放运行锁（每轮收尾必做，成功失败都要）
 *   node scripts/plan.js note  <id> --text="做到哪了"   # 15 分钟一片的进度，不结项
 *   node scripts/plan.js done  <id> --evidence="单元 800/800; docs/x.md"
 *   node scripts/plan.js block <id> --reason="需要企业微信应用凭证"
 *
 * 退出码：check 不通过 = 1；claim/done/block 被拒绝 = 1；正常 = 0。
 *
 * 15 分钟一轮的约定：一条 M/L 条目要跨几轮，每轮只做一片，用 note 留进度；
 * doing 超过 staleMinutes（默认 20）没动，下一轮可以接手 —— 否则上一轮被进程
 * 杀掉之后，台账会被一条永远不结束的 doing 锁死。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_FILE = path.join(__dirname, '..', 'docs', 'long-term-plan.json');
const LOCK_FILE = path.join(__dirname, '..', '.loop.lock');
const STATUSES = ['todo', 'doing', 'done', 'blocked'];
const PRIORITIES = ['P0', 'P1', 'P2'];
const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2 };
const SIZES = ['S', 'M', 'L'];
const STAGES = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6'];
const STAGE_RANK = { S1: 1, S2: 2, S3: 3, S4: 4, S5: 5, S6: 6 };
const DEFAULT_STALE_MINUTES = 20;
const PATHY = /^(docs|releases|test|src|scripts|node)\//;

function repoRoot() {
  return path.resolve(__dirname, '..');
}

function load(file) {
  const target = file || DEFAULT_FILE;
  let raw;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch (e) {
    throw new Error('读不到计划文件：' + target);
  }
  let plan;
  try {
    plan = JSON.parse(raw);
  } catch (e) {
    throw new Error('计划文件不是合法 JSON：' + e.message);
  }
  return plan;
}

function save(plan, file) {
  const target = file || DEFAULT_FILE;
  plan.updatedAt = new Date().toISOString().slice(0, 10);
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(plan, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, target);
  return target;
}

function byId(plan) {
  const map = new Map();
  for (const item of plan.items || []) map.set(item.id, item);
  return map;
}

function doneIds(plan) {
  const set = new Set();
  for (const item of plan.items || []) if (item.status === 'done') set.add(item.id);
  return set;
}

function isReady(plan, item) {
  if (item.status !== 'todo') return false;
  const done = doneIds(plan);
  return (item.dependsOn || []).every((dep) => done.has(dep));
}

/** 可以开工的条目：todo + 依赖都已 done，按阶段 S1→S6、再按 P0→P2、最后按文件顺序。
 * 阶段优先于优先级，是因为 roadmap 的阶段是交付区间（S1 = 第 9–14 次），
 * 同一阶段里才用优先级决定先后。跳过整段去做后面的 P2，等于把路线图的顺序当装饰。
 */
function ready(plan, opts) {
  const index = new Map();
  (plan.items || []).forEach((item, i) => index.set(item, i));
  const stage = opts && opts.stage;
  return (plan.items || [])
    .filter((item) => isReady(plan, item))
    .filter((item) => !stage || item.stage === stage)
    .sort((a, b) => {
      const s = (STAGE_RANK[a.stage] || 9) - (STAGE_RANK[b.stage] || 9);
      if (s !== 0) return s;
      const p = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      return p !== 0 ? p : index.get(a) - index.get(b);
    });
}

function next(plan, limit, opts) {
  const list = ready(plan, opts);
  const n = Math.max(1, limit || 3);
  return { top: list[0] || null, candidates: list.slice(1, n) };
}

/** 正在做的那条：返回 {item, minutes}，没有就 null。 */
function doing(plan, now) {
  const item = (plan.items || []).find((i) => i && i.status === 'doing');
  if (!item) return null;
  const at = Date.parse(item.claimedAt || item.updatedAt || '');
  const ms = Number.isNaN(at) ? 0 : (now ? new Date(now).getTime() : Date.now()) - at;
  return { item, minutes: Math.max(0, Math.round(ms / 60000)) };
}

function staleMinutes(plan) {
  const n = Number(plan && plan.staleMinutes);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_STALE_MINUTES;
}

/** 积压太久、可以安全接手的 doing。 */
function stale(plan, now) {
  const cur = doing(plan, now);
  if (!cur) return null;
  return cur.minutes >= staleMinutes(plan) ? cur : null;
}

function counts(plan) {
  const out = { total: 0, todo: 0, doing: 0, done: 0, blocked: 0 };
  for (const item of plan.items || []) {
    out.total += 1;
    if (out[item.status] !== undefined) out[item.status] += 1;
  }
  return out;
}

function validate(plan) {
  const errors = [];
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    return ['计划根节点必须是对象'];
  }
  if (!Array.isArray(plan.items) || plan.items.length === 0) {
    return ['items 必须是非空数组'];
  }
  if (plan.changelog !== undefined && !Array.isArray(plan.changelog)) {
    errors.push('changelog 必须是数组');
  }
  (Array.isArray(plan.changelog) ? plan.changelog : []).forEach((c, i) => {
    if (!c || typeof c !== 'object') { errors.push('changelog[' + i + '] 不是对象'); return; }
    if (!c.action) errors.push('changelog[' + i + '] 缺 action');
    if (!c.reason) errors.push('changelog[' + i + '] 缺 reason（改计划必须留原因）');
    if (!c.at) errors.push('changelog[' + i + '] 缺 at');
  });

  const seen = new Set();
  const ids = new Set();
  (plan.items || []).forEach((item, i) => {
    const at = 'items[' + i + ']';
    if (!item || typeof item !== 'object') { errors.push(at + ' 不是对象'); return; }
    if (!item.id) errors.push(at + ' 缺 id');
    else if (!/^[a-z0-9][a-z0-9.-]*$/.test(item.id)) errors.push(at + ' 的 id 只能是小写字母数字、点与连字符：' + item.id);
    if (item.id && seen.has(item.id)) errors.push('id 重复：' + item.id);
    if (item.id) { seen.add(item.id); ids.add(item.id); }

    if (!item.title) errors.push((item.id || at) + ' 缺 title');
    if (!PRIORITIES.includes(item.priority)) errors.push((item.id || at) + ' 的 priority 必须是 P0/P1/P2');
    if (!STATUSES.includes(item.status)) errors.push((item.id || at) + ' 的 status 必须是 ' + STATUSES.join('/'));
    if (item.size && !SIZES.includes(item.size)) errors.push((item.id || at) + ' 的 size 必须是 S/M/L');
    if (item.stage && !STAGES.includes(item.stage)) errors.push((item.id || at) + ' 的 stage 必须是 ' + STAGES.join('/'));
    if (item.progress && !Array.isArray(item.progress)) errors.push((item.id || at) + ' 的 progress 必须是数组');
    if (!item.acceptance) errors.push((item.id || at) + ' 缺 acceptance（怎么算做完）');
    if (item.dependsOn && !Array.isArray(item.dependsOn)) errors.push((item.id || at) + ' 的 dependsOn 必须是数组');
    if (item.evidence && !Array.isArray(item.evidence)) errors.push((item.id || at) + ' 的 evidence 必须是数组');

    if (item.status === 'done') {
      if (!item.evidence || !item.evidence.length) errors.push((item.id || at) + ' 已 done 但没有 evidence');
      for (const ev of item.evidence || []) {
        if (typeof ev === 'string' && PATHY.test(ev) && !fs.existsSync(path.join(repoRoot(), ev))) {
          errors.push((item.id || at) + ' 的证据路径不存在：' + ev);
        }
      }
    }
    if (item.status === 'doing' && !item.claimedAt) errors.push((item.id || at) + ' 已 doing 但没有 claimedAt');
    if (item.status === 'blocked' && !item.blockedReason) errors.push((item.id || at) + ' 已 blocked 但没有 blockedReason');
    if (item.ref && typeof item.ref === 'string') {
      const file = item.ref.split('#')[0];
      if (!fs.existsSync(path.join(repoRoot(), file))) errors.push((item.id || at) + ' 的 ref 指向不存在的文件：' + item.ref);
    }
  });

  // 依赖必须存在，且不能成环。
  (plan.items || []).forEach((item) => {
    for (const dep of (item && item.dependsOn) || []) {
      if (!ids.has(dep)) errors.push((item.id || '?') + ' 依赖了不存在的条目：' + dep);
      if (item.id && dep === item.id) errors.push((item.id || '?') + ' 不能依赖自己');
    }
  });
  const state = new Map();
  const walk = (id, trail) => {
    if (state.get(id) === 'ok') return;
    if (state.get(id) === 'visiting') {
      errors.push('依赖成环：' + trail.concat(id).join(' → '));
      return;
    }
    state.set(id, 'visiting');
    const map = byId(plan);
    const item = map.get(id);
    for (const dep of (item && item.dependsOn) || []) {
      if (map.has(dep)) walk(dep, trail.concat(id));
    }
    state.set(id, 'ok');
  };
  for (const item of plan.items || []) if (item && item.id) walk(item.id, []);

  const doing = (plan.items || []).filter((item) => item && item.status === 'doing');
  if (doing.length > 1) {
    errors.push('同时有 ' + doing.length + ' 条 doing：' + doing.map((i) => i.id).join(', ') + '（先 done 或 block）');
  }

  return Array.from(new Set(errors));
}

function claim(plan, id, now) {
  const map = byId(plan);
  const item = map.get(id);
  if (!item) throw new Error('没有这条：' + id);
  if (item.status === 'done') throw new Error(id + ' 已经做完了');
  if (item.status === 'blocked') throw new Error(id + ' 是 blocked：' + (item.blockedReason || '没写原因'));
  if (item.status === 'doing') {
    item.claimedAt = now || new Date().toISOString();
    return item;
  }
  if (!isReady(plan, item)) {
    const waiting = (item.dependsOn || []).filter((dep) => !doneIds(plan).has(dep));
    throw new Error(id + ' 还没解锁，等：' + (waiting.join(', ') || '未知'));
  }
  const other = (plan.items || []).find((i) => i.status === 'doing');
  if (other) {
    const left = stale(plan, now);
    if (left && left.item.id === other.id) {
      throw new Error('上一条还在做且已 ' + left.minutes + ' 分钟没动：' + other.id +
        '。要么 `plan.js takeover ' + other.id + '` 接手它，要么先 done/block —— 15 分钟一轮不等于可以同时改两处');
    }
    throw new Error('已经有一条在做：' + other.id + '（同一时间只推一条，避免两头都改一半）');
  }
  item.status = 'doing';
  item.claimedAt = now || new Date().toISOString();
  return item;
}

/** 接手一条 stale 的 doing（上一轮被进程杀掉/超时）。 */
function takeover(plan, id, now) {
  const item = byId(plan).get(id);
  if (!item) throw new Error('没有这条：' + id);
  if (item.status !== 'doing') throw new Error(id + ' 不是 doing（当前 ' + item.status + '），直接 claim 即可');
  const cur = doing(plan, now);
  if (!cur || cur.item.id !== id) throw new Error('doing 状态与 ' + id + ' 不一致，先跑 check');
  if (cur.minutes < staleMinutes(plan)) {
    throw new Error(id + ' 才过了 ' + cur.minutes + ' 分钟（阈值 ' + staleMinutes(plan) + '），上一轮可能还在写文件，别抢');
  }
  item.claimedAt = now || new Date().toISOString();
  note(plan, id, '上一轮 ' + cur.minutes + ' 分钟未收尾，本轮接手', now);
  return item;
}

/** 记一条进度：不结项，只让下一轮知道做到哪。 */
function note(plan, id, text, now) {
  const item = byId(plan).get(id);
  if (!item) throw new Error('没有这条：' + id);
  const body = String(text || '').trim();
  if (!body) throw new Error('note 必须写内容（--text）');
  if (!Array.isArray(item.progress)) item.progress = [];
  item.progress.push({ at: now || new Date().toISOString(), text: body });
  if (item.progress.length > 12) item.progress = item.progress.slice(-12);
  item.updatedAt = now || new Date().toISOString();
  return item;
}

function done(plan, id, evidence, now) {
  const item = byId(plan).get(id);
  if (!item) throw new Error('没有这条：' + id);
  if (item.status === 'done') throw new Error(id + ' 已经做完了');
  const list = Array.isArray(evidence) ? evidence : String(evidence || '').split(';');
  const clean = list.map((s) => String(s).trim()).filter(Boolean);
  if (!clean.length) throw new Error('done 必须带证据（--evidence），没有证据的「做完」不算做完');
  item.status = 'done';
  item.evidence = clean;
  item.completedAt = now || new Date().toISOString();
  delete item.blockedReason;
  return item;
}

function block(plan, id, reason, now) {
  const item = byId(plan).get(id);
  if (!item) throw new Error('没有这条：' + id);
  if (item.status === 'done') throw new Error(id + ' 已经做完了，不能改成 blocked');
  const why = String(reason || '').trim();
  if (!why) throw new Error('blocked 必须写原因（--reason），否则下一条会再撞一次');
  item.status = 'blocked';
  item.blockedReason = why;
  item.blockedAt = now || new Date().toISOString();
  return item;
}

/** 时间统一按本地时区显示：文件里存 ISO（UTC），打给人看的要换回本地，
 *  否则早上七点改的计划会显示成前一天晚上十一点。 */
function fmtTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso || '').slice(0, 16).replace('T', ' ');
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/** 改计划也要留痕：中途发现「这条验收写错了」「这个缺口得单开一条」时，
 *  调整本身是对的，但必须能回答「谁在什么时候、为什么改了计划」。
 */
function logChange(plan, entry, now) {
  if (!Array.isArray(plan.changelog)) plan.changelog = [];
  plan.changelog.push(Object.assign({ at: now || new Date().toISOString() }, entry));
  if (plan.changelog.length > 50) plan.changelog = plan.changelog.slice(-50);
}

const AMENDABLE = ['title', 'acceptance', 'size', 'priority', 'stage', 'dependsOn', 'ref', 'track'];

/** 新开一条：发现了计划里没有的缺口。 */
function addItem(plan, spec, now) {
  const s = spec || {};
  const id = String(s.id || '').trim();
  if (!id) throw new Error('add 需要 --id');
  if (byId(plan).has(id)) throw new Error('已经有这条：' + id + '，要改内容用 amend');
  const reason = String(s.reason || '').trim();
  if (!reason) throw new Error('add 必须写 --reason：为什么计划里原来没有这一条');
  const item = {
    id,
    title: String(s.title || '').trim(),
    track: String(s.track || 'K/新增').trim(),
    stage: String(s.stage || '').trim(),
    priority: String(s.priority || '').trim(),
    size: String(s.size || 'M').trim(),
    status: 'todo',
    dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn : String(s.dependsOn || '').split(',').map((x) => x.trim()).filter(Boolean),
    acceptance: String(s.acceptance || '').trim(),
    ref: String(s.ref || '').trim()
  };
  if (!item.ref) delete item.ref;
  const beforeErrors = new Set(validate(plan));
  plan.items.push(item);
  const fresh = validate(plan).filter((e) => !beforeErrors.has(e));
  if (fresh.length) {
    plan.items.pop();
    throw new Error('新条目不合规：' + fresh.join(' / '));
  }
  logChange(plan, { action: 'add', id, reason }, now);
  return item;
}

/** 改一条：验收写错了、比预计大、顺序排错了、依赖挂错了。 */
function amendItem(plan, id, patch, reason, now) {
  const item = byId(plan).get(id);
  if (!item) throw new Error('没有这条：' + id);
  if (item.status === 'done') throw new Error(id + ' 已做完，不能改；发现验收不对就新开一条更正');
  const why = String(reason || '').trim();
  if (!why) throw new Error('amend 必须写 --reason：改了什么、为什么');
  const keys = Object.keys(patch || {}).filter((k) => patch[k] !== undefined);
  if (!keys.length) throw new Error('amend 至少改一个字段（' + AMENDABLE.join('/') + '）');
  const bad = keys.filter((k) => !AMENDABLE.includes(k));
  if (bad.length) throw new Error('不能改这些字段：' + bad.join(', ') + '（可改 ' + AMENDABLE.join('/') + '）');

  const before = JSON.parse(JSON.stringify(item));
  const beforeErrors = new Set(validate(plan));
  keys.forEach((k) => {
    if (k === 'dependsOn') {
      item.dependsOn = Array.isArray(patch[k]) ? patch[k] : String(patch[k]).split(',').map((x) => x.trim()).filter(Boolean);
    } else if (k === 'ref') {
      if (patch[k]) item.ref = String(patch[k]).trim(); else delete item.ref;
    } else {
      item[k] = String(patch[k]).trim();
    }
  });
  const fresh = validate(plan).filter((e) => !beforeErrors.has(e));
  if (fresh.length) {
    Object.keys(item).forEach((k) => delete item[k]);
    Object.assign(item, before);
    throw new Error('改完计划不自洽，已回滚：' + fresh.join(' / '));
  }
  item.adjustedAt = now || new Date().toISOString();
  logChange(plan, { action: 'amend', id, fields: keys, reason: why }, now);
  return item;
}

/** 运行锁：10 分钟一档的定时器不感知上一轮结束没有，两轮同时改同一批文件是
 *  最难查的状态。锁只做一件事：上一轮还在跑，本轮**立刻退出**（不做任何写入），
 *  下一档再来。锁超过 budget 分钟视为上一轮已死，可覆盖。
 */
function lockState(file, now) {
  const target = file || LOCK_FILE;
  let raw;
  try { raw = fs.readFileSync(target, 'utf8'); } catch (e) { return { held: false }; }
  let info = {};
  try { info = JSON.parse(raw); } catch (e) { info = {}; }
  const at = Date.parse(info.at || '');
  const minutes = Number.isNaN(at) ? Infinity : Math.max(0, Math.round(((now ? new Date(now).getTime() : Date.now()) - at) / 60000));
  return { held: true, minutes, pid: info.pid, note: info.note };
}

function beginLock(file, now, budgetMinutes) {
  const target = file || LOCK_FILE;
  const state = lockState(target, now);
  const budget = Number(budgetMinutes) || 12;
  if (state.held && state.minutes < budget) return { ok: false, holder: state, budget };
  fs.writeFileSync(target, JSON.stringify({
    at: now || new Date().toISOString(),
    pid: process.pid,
    note: state.held ? 'overran ' + state.minutes + 'm' : ''
  }) + '\n', 'utf8');
  return { ok: true, tookOver: !!state.held, budget };
}

function endLock(file) {
  try { fs.unlinkSync(file || LOCK_FILE); return true; } catch (e) { return false; }
}

/** 这一轮真正该干的事：有未超时的 doing 就接着它，否则取 ready 的第一条。
 *  分开返回 resume，是因为「接着做」和「开工」在提示词里是两条不同的指令，
 *  混在一起会让人一边读「下一条：X」一边去 claim X，然后被 claim 拒绝。
 */
function nextAction(plan, now, opts) {
  const cur = doing(plan, now);
  const left = stale(plan, now);
  if (cur && !left) return { resume: true, top: cur.item, minutes: cur.minutes, candidates: [] };
  const pick = next(plan, (opts && opts.limit) || 3, opts);
  return { resume: false, top: pick.top, minutes: 0, candidates: pick.candidates };
}

function formatItem(item, extra) {
  const bits = [item.id, '·', item.title,
    '(' + (item.stage ? item.stage + '/' : '') + item.priority + (item.size ? '/' + item.size : '') + ')'];
  let out = bits.join(' ');
  if (extra) out += '\n  ' + extra;
  if (item.acceptance) out += '\n  验收：' + item.acceptance;
  if (item.ref) out += '\n  参考：' + item.ref;
  if (Array.isArray(item.progress) && item.progress.length) {
    const last = item.progress[item.progress.length - 1];
    out += '\n  上一步：' + fmtTime(last.at) + ' ' + last.text;
  }
  return out;
}

/** 每阶段的条目数与可开工数 —— 用来发现「这一段只写在文档里，台账是空的」。 */
function stageSummary(plan) {
  const out = STAGES.map((id) => ({ stage: id, total: 0, todo: 0, doing: 0, done: 0, blocked: 0, ready: 0 }));
  const byStage = new Map(out.map((s) => [s.stage, s]));
  const readyIds = new Set(ready(plan).map((i) => i.id));
  for (const item of plan.items || []) {
    const row = byStage.get(item.stage);
    if (!row) continue;
    row.total += 1;
    if (row[item.status] !== undefined) row[item.status] += 1;
    if (readyIds.has(item.id)) row.ready += 1;
  }
  return out;
}

function parseArgs(argv) {
  const out = { cmd: 'next', id: null, flags: {} };
  const rest = [];
  for (const arg of argv) {
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) out.flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      else out.flags[arg.slice(2)] = true;
    } else {
      rest.push(arg);
    }
  }
  if (rest.length) out.cmd = rest[0];
  if (rest.length > 1) out.id = rest[1];
  return out;
}

function main(argv) {
  const args = parseArgs(argv);
  const file = args.flags.file || DEFAULT_FILE;
  const plan = load(file);

  if (args.cmd === 'check') {
    const errors = validate(plan);
    if (errors.length) {
      console.error('计划自检不通过（' + errors.length + '）：');
      errors.forEach((e) => console.error(' - ' + e));
      return 1;
    }
    const c = counts(plan);
    console.log('计划自检通过：' + c.total + ' 项（todo ' + c.todo + ' · doing ' + c.doing + ' · done ' + c.done + ' · blocked ' + c.blocked + '）');
    return 0;
  }

  if (args.cmd === 'stages') {
    const rows = stageSummary(plan);
    console.log('阶段     条目  todo  doing  done  blocked  现在能开工');
    rows.forEach((r) => {
      console.log([r.stage.padEnd(7), String(r.total).padStart(4), String(r.todo).padStart(5),
        String(r.doing).padStart(6), String(r.done).padStart(5), String(r.blocked).padStart(8),
        String(r.ready).padStart(10)].join(' '));
    });
    const empty = rows.filter((r) => r.total === 0).map((r) => r.stage);
    console.log(empty.length ? '没有台账条目的段：' + empty.join(', ') + '（文档里有方向、没有可执行条目 = 缺口）'
      : '六段都有可执行条目。');
    return 0;
  }

  if (args.cmd === 'list') {
    const c = counts(plan);
    console.log('长期计划 ' + c.total + ' 项（todo ' + c.todo + ' · doing ' + c.doing + ' · done ' + c.done + ' · blocked ' + c.blocked + '）');
    let stage = null;
    (plan.items || []).forEach((item) => {
      if (item.stage !== stage) { stage = item.stage; console.log('\n[' + stage + ']'); }
      const mark = item.status === 'done' ? '✓' : item.status === 'doing' ? '▶' : item.status === 'blocked' ? '■' : '○';
      console.log(mark + ' ' + item.priority + ' ' + item.id + ' — ' + item.title);
      if (item.status === 'blocked' && item.blockedReason) console.log('    blocked：' + item.blockedReason);
    });
    return 0;
  }

  if (args.cmd === 'begin') {
    const res = beginLock(args.flags.lock, null, args.flags.minutes);
    if (!res.ok) {
      console.log('BUSY：上一轮还在跑（' + res.holder.minutes + ' 分钟前取的锁，预算 ' + res.budget + ' 分钟）。');
      console.log('本轮不做任何写入，直接结束 —— 下一档再来。不要在这里抢文件，也不要调用 end（那把锁不是你的）。');
      return 3;
    }
    console.log('已取运行锁' + (res.tookOver ? '（上一轮超时，已覆盖）' : '') + '，单轮预算 ' + res.budget + ' 分钟。');
    return 0;
  }
  if (args.cmd === 'end') {
    console.log(endLock(args.flags.lock) ? '已放运行锁。' : '没有运行锁（可能上一轮已放或从未取）。');
    return 0;
  }

  if (args.cmd === 'changes') {
    const list = Array.isArray(plan.changelog) ? plan.changelog : [];
    if (!list.length) { console.log('还没有改过计划。'); return 0; }
    list.slice(-15).forEach((c) => {
      console.log(fmtTime(c.at) + '  ' + c.action + ' ' + (c.id || '') +
        (c.fields ? ' [' + c.fields.join(',') + ']' : '') + ' — ' + c.reason);
    });
    return 0;
  }

  if (args.cmd === 'add') {
    const item = addItem(plan, {
      id: args.flags.id,
      title: args.flags.title,
      track: args.flags.track,
      stage: args.flags.stage,
      priority: args.flags.priority,
      size: args.flags.size,
      dependsOn: args.flags.dependsOn,
      acceptance: args.flags.acceptance,
      ref: args.flags.ref,
      reason: args.flags.reason
    });
    save(plan, file);
    console.log('已新增：' + formatItem(item));
    return 0;
  }

  if (args.cmd === 'amend') {
    if (!args.id) throw new Error('amend 需要条目 id');
    const patch = {};
    AMENDABLE.forEach((k) => { if (args.flags[k] !== undefined) patch[k] = args.flags[k]; });
    const item = amendItem(plan, args.id, patch, args.flags.reason);
    save(plan, file);
    console.log('已调整：' + formatItem(item));
    return 0;
  }

  if (args.cmd === 'claim' || args.cmd === 'done' || args.cmd === 'block' ||
      args.cmd === 'note' || args.cmd === 'takeover') {
    if (!args.id) throw new Error(args.cmd + ' 需要条目 id');
  }

  if (args.cmd === 'claim') {
    const item = claim(plan, args.id);
    save(plan, file);
    console.log('已开工：' + item.id + ' — ' + item.title);
    return 0;
  }
  if (args.cmd === 'takeover') {
    const item = takeover(plan, args.id);
    save(plan, file);
    console.log('已接手：' + item.id + ' — ' + item.title);
    return 0;
  }
  if (args.cmd === 'note') {
    const item = note(plan, args.id, args.flags.text);
    save(plan, file);
    console.log('已记进度：' + item.id + '（' + item.progress.length + ' 条）');
    return 0;
  }
  if (args.cmd === 'done') {
    const item = done(plan, args.id, args.flags.evidence);
    save(plan, file);
    console.log('已登记完成：' + item.id + ' — ' + item.title);
    item.evidence.forEach((e) => console.log('  证据：' + e));
    return 0;
  }
  if (args.cmd === 'block') {
    const item = block(plan, args.id, args.flags.reason);
    save(plan, file);
    console.log('已登记阻塞：' + item.id + ' — ' + item.blockedReason);
    return 0;
  }

  // 默认：next
  const errors = validate(plan);
  if (errors.length) {
    console.error('计划自检不通过，先修计划再开工（' + errors.length + '）：');
    errors.forEach((e) => console.error(' - ' + e));
    return 1;
  }
  const stageFilter = args.flags.stage;
  const action = nextAction(plan, null, { stage: stageFilter, limit: args.flags.limit ? Number(args.flags.limit) : 3 });
  const pick = { top: action.top, candidates: action.candidates };
  const c = counts(plan);
  const cur = doing(plan);
  const left = stale(plan);
  if (args.flags.json) {
    console.log(JSON.stringify({
      counts: c,
      doing: cur ? { id: cur.item.id, minutes: cur.minutes, stale: !!left } : null,
      resume: action.resume,
      top: action.top,
      candidates: action.candidates,
      ready: ready(plan, { stage: stageFilter }).map((i) => i.id),
      stages: stageSummary(plan)
    }, null, 2));
    return 0;
  }
  console.log('长期计划 ' + c.total + ' 项（todo ' + c.todo + ' · doing ' + c.doing + ' · done ' + c.done + ' · blocked ' + c.blocked + '）');
  if (stageFilter) console.log('只看 ' + stageFilter + '：' + stageSummary(plan).filter((r) => r.stage === stageFilter)
    .map((r) => r.total + ' 项，' + r.ready + ' 项可开工').join(''));
  if (cur) {
    console.log('\n正在做：' + cur.item.id + '（' + cur.minutes + ' 分钟前开的）');
    if (left) {
      console.log('  已超过 ' + staleMinutes(plan) + ' 分钟没动 —— 上一轮可能被中断。');
      console.log('  接手它：node scripts/plan.js takeover ' + cur.item.id + '（不要另起一条）');
    } else {
      console.log('  上一轮还没收尾时，本轮接着它做，别另起一条。');
    }
  }
  if (!pick.top) {
    console.log('没有可开工的条目：全部 todo 都被依赖卡住，或只剩下 blocked。');
    console.log('可以做的只有两件：把 blocked 的原因说清楚，或往 docs/long-term-plan.json 加新条目。');
    return 0;
  }
  if (action.resume) {
    console.log('\n这一轮：接着做 ' + formatItem(pick.top) + '\n  （做一片就 note + 提交，别开新条目）');
    return 0;
  }
  console.log('\n下一条：' + formatItem(pick.top));
  if (pick.candidates.length) {
    console.log('\n这一条如果中途发现做不了，按顺序退到：');
    pick.candidates.forEach((item, i) => console.log(' ' + (i + 2) + '. ' + formatItem(item)));
  }
  return 0;
}

module.exports = {
  load, save, validate, ready, next, nextAction, counts, claim, done, block, note, takeover,
  addItem, amendItem, logChange, AMENDABLE,
  isReady, doing, stale, staleMinutes, stageSummary, lockState, beginLock, endLock,
  STAGES, DEFAULT_FILE, LOCK_FILE
};

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(String(e.message || e));
    process.exit(1);
  }
}
