/**
 * 用量记账：谁、什么时候、用了多少 token、按已知价格算多少钱。
 *
 * 三条口径（写死在这里，界面只管显示）：
 * 1. **只记真的发出去的调用。** 每一轮模型请求记一条；模型没返回 usage 就记「未计量」，
 *    不拿估算值凑数 —— 账单上的数字只有两种：量到的，和没量到的。
 * 2. **钱只按用户自己填的价格算。** 价格是按百万 token 填的（元），没填就是 `null`
 *    （界面显示「金额未设置」），绝不内置某家厂商的价目表假装准确。
 * 3. **记账跟着 bot 走，也跟日期走。** 今日 / 累计 / 单个 bot 三个口径；
 *    只保留最近 90 天日明细，累计数不清零（累计是「这个实例从装到现在」）。
 *
 * 落盘 `usage.json`（0600，走 persistence 的原子写 + .bak）。账本损坏时回到空账，
 * 并把警告挂到 `lastError`，由调用方决定要不要说 —— 不静默吞掉。
 */
'use strict';

const path = require('path');
const { readJson, writeJson, validBotId } = require('./persistence');

const VERSION = 1;
const KEEP_DAYS = 90;
const KINDS = ['chat', 'tools', 'summary', 'channel', 'agent', 'other'];

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * 供应商的 usage 有几种写法（OpenAI 用 prompt/completion，Anthropic 系用 input/output）。
 * 拿不到任何一个数字就当没量到：返回 null，不返回 0。
 */
function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const prompt = num(raw.prompt_tokens != null ? raw.prompt_tokens : raw.input_tokens);
  const completion = num(raw.completion_tokens != null ? raw.completion_tokens : raw.output_tokens);
  const total = num(raw.total_tokens);
  if (prompt == null && completion == null && total == null) return null;
  const p = prompt || 0;
  const c = completion || 0;
  const t = total != null ? total : p + c;
  // 全 0 不是「这一轮免费」，是网关没填；当成没量到更诚实。
  if (t <= 0 && p <= 0 && c <= 0) return null;
  return { prompt_tokens: p, completion_tokens: c, total_tokens: t };
}

/** 价格按「元 / 百万 token」；缺一个就用另一个，两个都没有就是没设价格。 */
function ratesFrom(source) {
  const s = source || {};
  const inRate = num(s.priceIn);
  const outRate = num(s.priceOut);
  if (inRate == null && outRate == null) return null;
  return { in: inRate || 0, out: outRate || 0, unit: 1e6, currency: 'CNY' };
}

function costOf(usage, rates) {
  const u = normalizeUsage(usage);
  if (!u || !rates) return null;
  const unit = rates.unit || 1e6;
  const raw = (u.prompt_tokens * (rates.in || 0) + u.completion_tokens * (rates.out || 0)) / unit;
  return Math.round(raw * 1e6) / 1e6;
}

function formatTokens(n) {
  const v = Number(n) || 0;
  if (v < 10000) return String(v);
  if (v < 1e8) return trim((v / 1e4).toFixed(1)) + ' 万';
  return trim((v / 1e8).toFixed(2)) + ' 亿';
}

function trim(text) {
  return String(text).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

function formatCost(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  if (value === 0) return '¥0';
  if (value < 0.01) return '¥' + value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return '¥' + value.toFixed(2);
}

function emptyBucket() {
  return {
    prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
    calls: 0, measured: 0, unmeasured: 0,
    cost: 0, costed: 0, unpriced: 0,
    kinds: {}
  };
}

function emptyData() {
  return { version: VERSION, days: {}, bots: {}, total: emptyBucket() };
}

function dayKey(at) {
  const d = new Date(typeof at === 'number' && Number.isFinite(at) ? at : Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function mergeBucket(bucket, patch) {
  bucket.prompt_tokens += patch.prompt_tokens;
  bucket.completion_tokens += patch.completion_tokens;
  bucket.total_tokens += patch.total_tokens;
  bucket.calls += patch.calls;
  bucket.measured += patch.measured;
  bucket.unmeasured += patch.unmeasured;
  bucket.cost = Math.round((bucket.cost + patch.cost) * 1e6) / 1e6;
  bucket.costed += patch.costed;
  bucket.unpriced += patch.unpriced;
  Object.keys(patch.kinds).forEach((kind) => {
    bucket.kinds[kind] = (bucket.kinds[kind] || 0) + patch.kinds[kind];
  });
  return bucket;
}

/** 账本上「这一格」的对外视图：钱和 token 都要带上「有没有量全」的标记。 */
function bucketView(bucket) {
  const b = bucket || emptyBucket();
  const view = {
    calls: b.calls,
    measured: b.measured,
    unmeasured: b.unmeasured,
    prompt_tokens: b.prompt_tokens,
    completion_tokens: b.completion_tokens,
    total_tokens: b.total_tokens,
    cost: b.costed > 0 ? b.cost : null,
    costPartial: b.unpriced > 0 || b.unmeasured > 0
  };
  view.label = labelOf(view);
  return view;
}

/**
 * 一句话说清今天花了多少。宁可说「未计量」，也不把 0 说成「没花钱」。
 */
function labelOf(view) {
  const v = view || {};
  if (!v.calls) return '今天还没有模型调用';
  if (!v.measured) return v.calls + ' 次调用 · 未计量';
  const parts = [formatTokens(v.total_tokens) + ' tokens'];
  if (v.cost != null) parts.push(formatCost(v.cost) + (v.costPartial ? '（部分未计价）' : ''));
  else parts.push('金额未设置');
  if (v.unmeasured > 0) parts.push(v.unmeasured + ' 次未计量');
  return parts.join(' · ');
}

function sanitize(data) {
  const fit = (bucket) => {
    const out = emptyBucket();
    if (!bucket || typeof bucket !== 'object') return out;
    ['prompt_tokens', 'completion_tokens', 'total_tokens', 'calls', 'measured', 'unmeasured', 'costed', 'unpriced'].forEach((key) => {
      const v = num(bucket[key]);
      out[key] = v || 0;
    });
    out.cost = num(bucket.cost) || 0;
    if (bucket.kinds && typeof bucket.kinds === 'object') {
      KINDS.forEach((kind) => { const v = num(bucket.kinds[kind]); if (v) out.kinds[kind] = v; });
    }
    return out;
  };
  const out = emptyData();
  if (!data || typeof data !== 'object') return out;
  if (data.days && typeof data.days === 'object') {
    Object.keys(data.days).forEach((key) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return;
      out.days[key] = fit(data.days[key]);
    });
  }
  if (data.bots && typeof data.bots === 'object') {
    Object.keys(data.bots).forEach((id) => { if (validBotId(id)) out.bots[id] = fit(data.bots[id]); });
  }
  out.total = fit(data.total);
  return out;
}

class UsageLedger {
  constructor(dir, opts) {
    this.dir = dir;
    this.file = path.join(dir, 'usage.json');
    this.now = (opts && typeof opts.now === 'function') ? opts.now : () => Date.now();
    this.lastError = '';
    const read = readJson(this.file, emptyData(), (v) => !!v && typeof v === 'object' && !Array.isArray(v));
    this.lastError = read.warning || '';
    this.data = sanitize(read.value);
  }

  _persist() {
    try { writeJson(this.file, this.data); return true; }
    catch (e) { this.lastError = '用量账本写入失败：' + e.message; return false; }
  }

  /**
   * @param {object} entry {botId, kind, model, usage, rates, at, reason}
   * @returns {{measured:boolean, usage:object|null, cost:number|null, reason:string}}
   */
  record(entry) {
    const e = entry || {};
    const at = typeof e.at === 'number' && Number.isFinite(e.at) ? e.at : this.now();
    const kind = KINDS.includes(e.kind) ? e.kind : 'other';
    const usage = normalizeUsage(e.usage);
    const measured = !!usage;
    const cost = measured ? costOf(usage, e.rates) : null;
    const patch = {
      prompt_tokens: measured ? usage.prompt_tokens : 0,
      completion_tokens: measured ? usage.completion_tokens : 0,
      total_tokens: measured ? usage.total_tokens : 0,
      calls: 1,
      measured: measured ? 1 : 0,
      unmeasured: measured ? 0 : 1,
      cost: cost == null ? 0 : cost,
      costed: cost == null ? 0 : 1,
      unpriced: (measured && cost == null) ? 1 : 0,
      kinds: { [kind]: 1 }
    };

    const day = dayKey(at);
    if (!this.data.days[day]) this.data.days[day] = emptyBucket();
    mergeBucket(this.data.days[day], patch);
    const botId = validBotId(e.botId) ? e.botId : '';
    if (botId) {
      if (!this.data.bots[botId]) this.data.bots[botId] = emptyBucket();
      mergeBucket(this.data.bots[botId], patch);
    }
    mergeBucket(this.data.total, patch);
    this._trim();
    this._persist();
    return { measured, usage, cost, reason: measured ? '' : String(e.reason || 'no-usage') };
  }

  _trim() {
    const days = Object.keys(this.data.days).sort();
    const drop = days.length - KEEP_DAYS;
    for (let i = 0; i < drop; i++) delete this.data.days[days[i]];
  }

  /**
   * @param {object} opts {botId, now}
   */
  summary(opts) {
    const o = opts || {};
    const now = typeof o.now === 'number' ? o.now : this.now();
    const today = dayKey(now);
    const recent = Object.keys(this.data.days).sort().slice(-14).map((day) => ({
      day,
      ...bucketView(this.data.days[day])
    }));
    const botId = validBotId(o.botId) ? o.botId : '';
    return {
      ok: true,
      day: today,
      today: bucketView(this.data.days[today]),
      total: bucketView(this.data.total),
      bot: botId ? bucketView(this.data.bots[botId]) : null,
      recent,
      version: VERSION
    };
  }

  /** 只读快照（测试与诊断用，调用方改不动账本） */
  snapshot() {
    return clone(this.data);
  }
}

module.exports = {
  UsageLedger, VERSION, KEEP_DAYS, KINDS,
  normalizeUsage, ratesFrom, costOf, formatTokens, formatCost, labelOf, bucketView, dayKey
};
