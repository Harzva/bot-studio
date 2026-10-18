'use strict';
/**
 * 完成条件（业务后置条件）。
 *
 * 动作预算只回答「这一下有没有改变画面」，回答不了「这单到底成没成」。
 * 这里补的是后半句：收工前声明「做完应该看到什么」，运行时拿页面证据去核对
 * （地址 / 标题 / 可见文字 / 元素 / 画面变化），结果只有三种。
 *
 * 三条硬口径：
 * 1. 拿不到证据就是 unverified（没核对），绝不当成 met（成立）。
 *    读不到页面文字时说「没核对成」，不说「页面上没有」。
 * 2. 多个字段是「同时成立」（AND），不是任一成立。
 * 3. 核对是只读的：不点击、不输入、不导航，也不改变屏幕的输入版本。
 *    否则「检查一下」本身就会变成一次动作，预算和闸门全乱。
 */

const LIMITS = { selectors: 6, selectorChars: 200, needles: 8, needleChars: 120, patternChars: 300 };

const STATUS = { MET: 'met', UNMET: 'unmet', UNKNOWN: 'unknown' };
const VERDICT = { MET: 'met', UNMET: 'unmet', UNVERIFIED: 'unverified' };
const FIELDS = ['url', 'title', 'text', 'absent', 'selector', 'hidden', 'changed'];

function failure(message, code) {
  const error = new Error(message);
  error.code = code || 'BAD_CONDITION';
  return error;
}

function clip(text, max) {
  const value = String(text == null ? '' : text);
  return value.length > max ? value.slice(0, max) + '…' : value;
}

function oneLine(text, max) {
  return clip(String(text == null ? '' : text).replace(/\s+/g, ' ').trim(), max);
}

function pattern(value, name) {
  const source = String(value == null ? '' : value).trim();
  if (!source) throw failure(name + '不能为空');
  if (source.length > LIMITS.patternChars) throw failure(name + '太长了（最多 ' + LIMITS.patternChars + ' 个字符）');
  try { return new RegExp(source, 'i'); } catch (e) { throw failure(name + '不是合法的正则：' + e.message); }
}

function needles(value, name) {
  const list = Array.isArray(value) ? value : [value];
  if (!list.length) throw failure(name + '至少要有一项');
  if (list.length > LIMITS.needles) throw failure(name + '最多 ' + LIMITS.needles + ' 项');
  const out = [];
  for (const item of list) {
    const text = String(item == null ? '' : item).trim();
    if (!text) throw failure(name + '里有空项');
    if (text.length > LIMITS.needleChars) throw failure(name + '里的某一项太长（最多 ' + LIMITS.needleChars + ' 个字符）');
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

function selectorName(value, name) {
  const text = String(value == null ? '' : value).trim();
  if (!text) throw failure(name + '不能为空');
  if (text.length > LIMITS.selectorChars) throw failure(name + '太长（最多 ' + LIMITS.selectorChars + ' 个字符）');
  return text;
}

/**
 * 把模型写的条件收敛成可核对的规格。
 * 空值（undefined / null / ''）视为「没写这项」，不视为「要求为空」。
 */
function normalize(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw failure('条件要写成对象，字段见工具说明');
  const keys = Object.keys(raw).filter((key) => raw[key] !== undefined && raw[key] !== null && raw[key] !== '');
  if (!keys.length) throw failure('至少要给一个条件：' + FIELDS.join('、'));
  const unknown = keys.filter((key) => !FIELDS.includes(key));
  if (unknown.length) throw failure('不认识的条件字段：' + unknown.join('、') + '（可用：' + FIELDS.join('、') + '）');
  const spec = {};
  if (keys.includes('url')) spec.url = pattern(raw.url, 'url ');
  if (keys.includes('title')) spec.title = pattern(raw.title, 'title ');
  if (keys.includes('text')) spec.text = needles(raw.text, 'text ');
  if (keys.includes('absent')) spec.absent = needles(raw.absent, 'absent ');
  if (keys.includes('selector')) spec.selector = selectorName(raw.selector, 'selector ');
  if (keys.includes('hidden')) spec.hidden = selectorName(raw.hidden, 'hidden ');
  if (keys.includes('changed')) {
    if (raw.changed !== true) throw failure('changed 只用来确认「画面确实变了」；不想核对这项就别写这个字段');
    spec.changed = true;
  }
  if (spec.selector && spec.hidden && spec.selector === spec.hidden) throw failure('selector 与 hidden 不能是同一个元素');
  return spec;
}

/** 给人看的一句话条件清单（界面/审计用，不塞进模型上下文） */
function describe(spec) {
  if (!spec || typeof spec !== 'object') return [];
  const out = [];
  if (spec.url) out.push('地址匹配 /' + spec.url.source + '/');
  if (spec.title) out.push('标题匹配 /' + spec.title.source + '/');
  for (const text of spec.text || []) out.push('页面上出现「' + text + '」');
  for (const text of spec.absent || []) out.push('页面上不出现「' + text + '」');
  if (spec.selector) out.push('元素 ' + spec.selector + ' 存在且可见');
  if (spec.hidden) out.push('元素 ' + spec.hidden + ' 不存在或不可见');
  if (spec.changed) out.push('画面与本轮开始时不同');
  return out;
}

/** 需不需要页面文字（不需要就不去读，少一次越权读取） */
function needsText(spec) {
  return !!spec && ((spec.text || []).length > 0 || (spec.absent || []).length > 0);
}

/** 需要核对的元素（去重，最多 LIMITS.selectors 个） */
function selectorsFor(spec) {
  if (!spec) return [];
  return [...new Set([spec.selector, spec.hidden].filter(Boolean))].slice(0, LIMITS.selectors);
}

function elementLookup(elements) {
  const map = new Map();
  if (Array.isArray(elements)) for (const item of elements) if (item && item.selector) map.set(String(item.selector), item);
  else if (elements && typeof elements === 'object') for (const key of Object.keys(elements)) map.set(key, elements[key] || {});
  return map;
}

/**
 * 核对：spec 是 normalize 的产物，evidence 是页面证据。
 * evidence = { url, title, text, truncated, elements, changed }
 *   text 为 null 表示拿不到页面文字；changed 为 null 表示还没截到可比较的画面。
 * 返回 { ok, status, results, unmet, unknown, summary }。
 */
function check(spec, evidence) {
  if (!spec || typeof spec !== 'object') throw failure('没有要核对的条件');
  const ev = evidence || {};
  const results = [];
  const add = (field, status, expected, detail) => results.push({ field, status, expected, detail });

  if (spec.url) {
    const expected = '地址匹配 /' + spec.url.source + '/';
    if (!ev.url) add('url', STATUS.UNKNOWN, expected, '没有拿到当前地址');
    else if (spec.url.test(String(ev.url))) add('url', STATUS.MET, expected, '当前地址：' + clip(ev.url, 160));
    else add('url', STATUS.UNMET, expected, '当前地址是 ' + clip(ev.url, 160));
  }
  if (spec.title) {
    const expected = '标题匹配 /' + spec.title.source + '/';
    if (typeof ev.title !== 'string') add('title', STATUS.UNKNOWN, expected, '没有拿到页面标题');
    else if (spec.title.test(ev.title)) add('title', STATUS.MET, expected, '当前标题：' + clip(ev.title, 120));
    else add('title', STATUS.UNMET, expected, '当前标题是「' + clip(ev.title, 120) + '」');
  }

  const text = typeof ev.text === 'string' ? ev.text : null;
  const truncated = !!ev.truncated;
  const excerpt = () => text == null ? '' : '（页面开头：' + oneLine(text, 160) + '）';
  for (const needle of spec.text || []) {
    const expected = '页面上出现「' + needle + '」';
    if (text == null) add('text', STATUS.UNKNOWN, expected, '这个屏幕读不到页面文字，无法确认');
    else if (text.includes(needle)) add('text', STATUS.MET, expected, '页面文字里有「' + needle + '」');
    else if (truncated) add('text', STATUS.UNKNOWN, expected, '页面文字太长已被截断，不能确认没有「' + needle + '」');
    else add('text', STATUS.UNMET, expected, '页面文字里没有「' + needle + '」' + excerpt());
  }
  for (const needle of spec.absent || []) {
    const expected = '页面上不出现「' + needle + '」';
    if (text == null) add('absent', STATUS.UNKNOWN, expected, '这个屏幕读不到页面文字，无法确认');
    else if (text.includes(needle)) add('absent', STATUS.UNMET, expected, '页面上仍然有「' + needle + '」' + excerpt());
    else if (truncated) add('absent', STATUS.UNKNOWN, expected, '页面文字太长已被截断，不能确认没有「' + needle + '」');
    else add('absent', STATUS.MET, expected, '页面文字里没有「' + needle + '」');
  }

  const lookup = elementLookup(ev.elements);
  if (spec.selector) {
    const expected = '元素 ' + spec.selector + ' 存在且可见';
    const item = lookup.get(spec.selector);
    if (!item) add('selector', STATUS.UNKNOWN, expected, '没有读到这个元素的状态');
    else if (item.error) add('selector', STATUS.UNKNOWN, expected, '选择器在页面上无法求值：' + oneLine(item.error, 120));
    else if (!item.exists) add('selector', STATUS.UNMET, expected, '元素不存在' + (text == null ? '' : excerpt()));
    else if (!item.visible) add('selector', STATUS.UNMET, expected, '元素在页面上但不可见');
    else add('selector', STATUS.MET, expected, '元素可见，文字：' + oneLine(item.text, 80));
  }
  if (spec.hidden) {
    const expected = '元素 ' + spec.hidden + ' 不存在或不可见';
    const item = lookup.get(spec.hidden);
    if (!item) add('hidden', STATUS.UNKNOWN, expected, '没有读到这个元素的状态');
    else if (item.error) add('hidden', STATUS.UNKNOWN, expected, '选择器在页面上无法求值：' + oneLine(item.error, 120));
    else if (!item.exists) add('hidden', STATUS.MET, expected, '元素不在页面上');
    else if (!item.visible) add('hidden', STATUS.MET, expected, '元素在但不可见');
    else add('hidden', STATUS.UNMET, expected, '元素仍然可见');
  }
  if (spec.changed) {
    const expected = '画面与本轮开始时不同';
    if (ev.changed === true) add('changed', STATUS.MET, expected, '画面确实变了');
    else if (ev.changed === false) add('changed', STATUS.UNMET, expected, '画面与本轮开始时一样');
    else add('changed', STATUS.UNKNOWN, expected, '本轮还没有可比较的画面');
  }

  const unmet = results.filter((item) => item.status === STATUS.UNMET);
  const unknown = results.filter((item) => item.status === STATUS.UNKNOWN);
  const status = unmet.length ? VERDICT.UNMET : (unknown.length ? VERDICT.UNVERIFIED : VERDICT.MET);
  return { ok: status === VERDICT.MET, status, results, unmet, unknown, summary: summarize(status, results, unmet, unknown) };
}

function summarize(status, results, unmet, unknown) {
  const all = results || [];
  const failed = unmet || all.filter((item) => item.status === STATUS.UNMET);
  const blind = unknown || all.filter((item) => item.status === STATUS.UNKNOWN);
  if (status === VERDICT.MET) return '核对通过：' + all.length + ' 项条件都成立（' + all.map((item) => item.expected).join('；') + '）';
  if (status === VERDICT.UNMET) {
    return '条件不成立 ' + failed.length + '/' + all.length + ' 项：' + failed.map((item) => item.detail).join('；');
  }
  return '这些条件无法核对（不等于成立）：' + blind.map((item) => item.detail).join('；');
}

module.exports = { LIMITS, STATUS, VERDICT, FIELDS, normalize, check, summarize, describe, needsText, selectorsFor };
