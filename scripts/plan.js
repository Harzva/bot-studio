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
 *   node scripts/plan.js check               # 校验台账（重复 id / 环 / 缺证据）
 *   node scripts/plan.js claim <id>          # 开工：todo → doing
 *   node scripts/plan.js done  <id> --evidence="单元 800/800; docs/x.md"
 *   node scripts/plan.js block <id> --reason="需要企业微信应用凭证"
 *
 * 退出码：check 不通过 = 1；claim/done/block 被拒绝 = 1；正常 = 0。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_FILE = path.join(__dirname, '..', 'docs', 'long-term-plan.json');
const STATUSES = ['todo', 'doing', 'done', 'blocked'];
const PRIORITIES = ['P0', 'P1', 'P2'];
const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2 };
const SIZES = ['S', 'M', 'L'];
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

/** 可以开工的条目：todo + 依赖都已 done，按 P0→P2、再按文件里的顺序。 */
function ready(plan) {
  const index = new Map();
  (plan.items || []).forEach((item, i) => index.set(item, i));
  return (plan.items || [])
    .filter((item) => isReady(plan, item))
    .sort((a, b) => {
      const p = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      return p !== 0 ? p : index.get(a) - index.get(b);
    });
}

function next(plan, limit) {
  const list = ready(plan);
  const n = Math.max(1, limit || 3);
  return { top: list[0] || null, candidates: list.slice(1, n) };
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
  if (item.status === 'doing') return item;
  if (!isReady(plan, item)) {
    const waiting = (item.dependsOn || []).filter((dep) => !doneIds(plan).has(dep));
    throw new Error(id + ' 还没解锁，等：' + (waiting.join(', ') || '未知'));
  }
  const other = (plan.items || []).find((i) => i.status === 'doing');
  if (other) throw new Error('已经有一条在做：' + other.id + '（同一时间只推一条，避免两头都改一半）');
  item.status = 'doing';
  item.claimedAt = now || new Date().toISOString();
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

function formatItem(item, extra) {
  const bits = [item.id, '·', item.title, '(' + item.priority + (item.size ? '/' + item.size : '') + ')'];
  let out = bits.join(' ');
  if (extra) out += '\n  ' + extra;
  if (item.acceptance) out += '\n  验收：' + item.acceptance;
  if (item.ref) out += '\n  参考：' + item.ref;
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

  if (args.cmd === 'list') {
    const c = counts(plan);
    console.log('长期计划 ' + c.total + ' 项（todo ' + c.todo + ' · doing ' + c.doing + ' · done ' + c.done + ' · blocked ' + c.blocked + '）');
    (plan.items || []).forEach((item) => {
      const mark = item.status === 'done' ? '✓' : item.status === 'doing' ? '▶' : item.status === 'blocked' ? '■' : '○';
      console.log(mark + ' ' + item.priority + ' ' + item.id + ' — ' + item.title);
      if (item.status === 'blocked' && item.blockedReason) console.log('    blocked：' + item.blockedReason);
    });
    return 0;
  }

  if (args.cmd === 'claim' || args.cmd === 'done' || args.cmd === 'block') {
    if (!args.id) throw new Error(args.cmd + ' 需要条目 id');
  }

  if (args.cmd === 'claim') {
    const item = claim(plan, args.id);
    save(plan, file);
    console.log('已开工：' + item.id + ' — ' + item.title);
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
  const pick = next(plan, args.flags.limit ? Number(args.flags.limit) : 3);
  const c = counts(plan);
  if (args.flags.json) {
    console.log(JSON.stringify({ counts: c, top: pick.top, candidates: pick.candidates, ready: ready(plan).map((i) => i.id) }, null, 2));
    return 0;
  }
  console.log('长期计划 ' + c.total + ' 项（todo ' + c.todo + ' · doing ' + c.doing + ' · done ' + c.done + ' · blocked ' + c.blocked + '）');
  if (!pick.top) {
    console.log('没有可开工的条目：全部 todo 都被依赖卡住，或只剩下 blocked。');
    console.log('可以做的只有两件：把 blocked 的原因说清楚，或往 docs/long-term-plan.json 加新条目。');
    return 0;
  }
  console.log('\n下一条：' + formatItem(pick.top));
  if (pick.candidates.length) {
    console.log('\n这一条如果中途发现做不了，按顺序退到：');
    pick.candidates.forEach((item, i) => console.log(' ' + (i + 2) + '. ' + formatItem(item)));
  }
  return 0;
}

module.exports = { load, save, validate, ready, next, counts, claim, done, block, isReady, DEFAULT_FILE };

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(String(e.message || e));
    process.exit(1);
  }
}
