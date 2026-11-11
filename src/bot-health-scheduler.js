'use strict';

// Scheduled and activity-triggered health probes for the health center.
//
// Real model probes cost provider quota, so this scheduler ships disabled.
// Nothing runs until the user turns it on; when it is on, the scheduler only
// checks Bots whose receipt is due, never exceeds the per-cycle or per-day
// budget, never overlaps more than `concurrency` probes, and backs off after
// thrown failures. Probes with recent activity are labelled `proactive`,
// timer-driven probes `scheduled`; both are honest history sources.

const path = require('path');
const { readJson, writeJson, validBotId } = require('./persistence');

const SCHEMA_VERSION = 1;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const ACTIVITY_WINDOW_MS = 24 * 60 * MINUTE_MS;
const MAX_TRACKED_ATTEMPTS = 500;
const ATTEMPT_RETENTION_MS = 7 * DAY_MS;
// If the app was closed across a due interval, do not probe during the first
// seconds of startup; wait one short grace period so the window and profile
// recovery are settled first.
const STARTUP_GRACE_MS = 60 * 1000;

const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  intervalMinutes: 360,
  minGapMinutes: 120,
  maxPerCycle: 2,
  dailyBudget: 6,
  concurrency: 1,
  backoffBaseMinutes: 15,
  backoffMaxMinutes: 240,
});

const LIMITS = Object.freeze({
  intervalMinutes: [15, 24 * 60],
  minGapMinutes: [15, 24 * 60],
  maxPerCycle: [1, 5],
  dailyBudget: [1, 24],
  concurrency: [1, 2],
  backoffBaseMinutes: [5, 120],
  backoffMaxMinutes: [15, 480],
});

const NUMERIC_KEYS = Object.freeze(Object.keys(LIMITS));
const STATUS_RANK = Object.freeze({
  unhealthy: 0, degraded: 1, stale: 2, unverified: 3, unchecked: 4, healthy: 5,
});

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function num(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function localDayKey(at) {
  const date = new Date(at);
  const pad = (value) => String(value).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

function clampNumber(key, value, base) {
  if (value === undefined) return base;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('invalid ' + key);
  const [min, max] = LIMITS[key];
  return Math.min(max, Math.max(min, Math.round(value)));
}

// Strict mode rejects unknown keys so an IPC typo cannot silently change an
// unrelated probe setting; load mode only sanitizes what is on disk.
function normalizeConfig(raw, base = DEFAULT_CONFIG, strict = false) {
  const source = asObject(raw);
  const keys = Object.keys(source);
  if (strict && keys.some((key) => key !== 'enabled' && !NUMERIC_KEYS.includes(key))) {
    throw new Error('unknown probe setting');
  }
  const out = { enabled: base.enabled };
  if (source.enabled !== undefined) {
    if (typeof source.enabled !== 'boolean') throw new Error('invalid enabled');
    out.enabled = source.enabled;
  }
  for (const key of NUMERIC_KEYS) out[key] = clampNumber(key, source[key], base[key]);
  if (out.backoffMaxMinutes < out.backoffBaseMinutes) {
    out.backoffMaxMinutes = Math.min(LIMITS.backoffMaxMinutes[1], out.backoffBaseMinutes);
  }
  return out;
}

function backoffMs(failures, config) {
  const count = Math.max(1, Math.min(16, Math.trunc(failures)));
  const base = config.backoffBaseMinutes * MINUTE_MS;
  return Math.min(config.backoffMaxMinutes * MINUTE_MS, base * Math.pow(2, count - 1));
}

function statusRank(row) {
  return STATUS_RANK[String(row && row.status || '')] ?? 9;
}

// Pure planner: returns the probes this cycle may start, worst first, capped by
// the per-cycle limit and the remaining daily budget. Any skipped Bot gets a
// machine-readable reason for tests and the public state summary.
function planCycle(input) {
  const source = asObject(input);
  const rows = Array.isArray(source.rows) ? source.rows : [];
  const now = num(source.now) || Date.now();
  const config = normalizeConfig(source.config, DEFAULT_CONFIG, false);
  const spentToday = num(source.spentToday);
  const attempts = asObject(source.attempts);
  const remaining = Math.max(0, config.dailyBudget - spentToday);
  const cap = Math.min(config.maxPerCycle, remaining);
  const minGapMs = config.minGapMinutes * MINUTE_MS;
  const picked = [];
  const skipped = [];
  const candidates = [];

  for (const row of rows) {
    const botId = String(row && row.id || '');
    if (!validBotId(botId)) { skipped.push({ botId, reason: 'invalid_bot' }); continue; }
    if (row.external === true || !row.identityKey) { skipped.push({ botId, reason: 'no_model_identity' }); continue; }
    if (row.status === 'checking') { skipped.push({ botId, reason: 'checking' }); continue; }
    const restUntil = num(row.restUntil);
    if (restUntil > now) { skipped.push({ botId, reason: 'cooling' }); continue; }
    const checkedAt = num(row.checkedAt);
    const expiresAt = num(row.expiresAt);
    const due = !checkedAt || checkedAt > now || expiresAt <= now ||
      ['stale', 'unchecked', 'unverified'].includes(String(row.status || ''));
    if (!due) { skipped.push({ botId, reason: 'fresh' }); continue; }
    const lastAttemptAt = Math.max(checkedAt, num(attempts[botId]));
    if (lastAttemptAt && now - lastAttemptAt < minGapMs) {
      skipped.push({ botId, reason: 'min_gap' });
      continue;
    }
    const lastActiveAt = num(asObject(row.usage).lastActiveAt);
    const recentActivity = lastActiveAt > checkedAt && now - lastActiveAt <= ACTIVITY_WINDOW_MS;
    candidates.push({
      botId,
      source: recentActivity ? 'proactive' : 'scheduled',
      reason: recentActivity ? 'recent-activity' : 'receipt-due',
      checkedAt,
      rank: statusRank(row),
    });
  }

  candidates.sort((a, b) => (a.rank - b.rank) || (a.checkedAt - b.checkedAt) || a.botId.localeCompare(b.botId));
  for (const candidate of candidates) {
    if (picked.length >= cap) { skipped.push({ botId: candidate.botId, reason: 'budget' }); continue; }
    picked.push(candidate);
  }
  return { picked, skipped, remaining };
}

function cleanAttempts(raw, now) {
  const out = {};
  const cutoff = now - ATTEMPT_RETENTION_MS;
  const entries = Object.entries(asObject(raw))
    .filter(([botId, at]) => validBotId(botId) && Number.isFinite(at) && at > cutoff)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_TRACKED_ATTEMPTS);
  for (const [botId, at] of entries) out[botId] = Math.trunc(at);
  return out;
}

function cleanState(raw, now) {
  const source = asObject(raw);
  return {
    dayKey: typeof source.dayKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(source.dayKey)
      ? source.dayKey : localDayKey(now),
    spentToday: Math.min(1000, Math.trunc(num(source.spentToday))),
    failures: Math.min(64, Math.trunc(num(source.failures))),
    backoffUntil: Math.trunc(num(source.backoffUntil)),
    lastRunAt: Math.trunc(num(source.lastRunAt)),
    lastSummary: asObject(source.lastSummary),
    attempts: cleanAttempts(source.attempts, now),
  };
}

class BotHealthScheduler {
  constructor(options = {}) {
    const dir = typeof options.dir === 'string' && path.isAbsolute(options.dir) ? options.dir : '';
    this.file = dir ? path.join(dir, 'bot-health-scheduler.json') : '';
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.listBots = typeof options.listBots === 'function' ? options.listBots : async () => [];
    this.checkBot = typeof options.checkBot === 'function' ? options.checkBot : async () => ({ ok: false });
    this.persist = typeof options.persist === 'function' ? options.persist : writeJson;
    this.setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
    this.clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;
    this.warning = '';
    this.running = false;
    this.timer = null;
    this.nextRunAt = 0;
    const loaded = this.file
      ? readJson(this.file, { version: SCHEMA_VERSION, config: DEFAULT_CONFIG, state: {} }, (doc) =>
        Boolean(doc) && doc.version === SCHEMA_VERSION && doc.config && typeof doc.config === 'object')
      : { value: { version: SCHEMA_VERSION, config: DEFAULT_CONFIG, state: {} }, warning: '' };
    this.warning = loaded.warning || '';
    let config;
    try { config = normalizeConfig(loaded.value.config, DEFAULT_CONFIG, false); }
    catch (_) { config = { ...DEFAULT_CONFIG }; this.warning = this.warning || '自动检测设置无效，已回到默认关闭状态。'; }
    // A corrupt primary file may have been recovered from .bak. Resuming paid
    // probes on the user's behalf after a recovery is not safe: stay off until
    // the user turns the toggle on again.
    if (loaded.warning) {
      config.enabled = false;
      this.warning = loaded.warning + ' 自动检测已保持关闭，请重新确认后再开启。';
    }
    this.config = config;
    this.state = cleanState(loaded.value.state, this.now());
  }

  currentTime() {
    const value = Number(this.now());
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now();
  }

  rollDay(now) {
    const key = localDayKey(now);
    if (this.state.dayKey === key) return false;
    this.state.dayKey = key;
    this.state.spentToday = 0;
    return true;
  }

  save() {
    if (!this.file) return;
    try {
      this.persist(this.file, {
        version: SCHEMA_VERSION,
        config: this.config,
        state: {
          dayKey: this.state.dayKey,
          spentToday: this.state.spentToday,
          failures: this.state.failures,
          backoffUntil: this.state.backoffUntil,
          lastRunAt: this.state.lastRunAt,
          lastSummary: this.state.lastSummary,
          attempts: this.state.attempts,
        },
      });
    } catch (error) {
      this.warning = '自动检测状态无法保存：' + String(error && error.message || '').slice(0, 120);
    }
  }

  publicState() {
    const now = this.currentTime();
    const dailyBudget = this.config.dailyBudget;
    return {
      ok: true,
      enabled: this.config.enabled === true,
      running: this.running,
      config: { ...this.config },
      spentToday: this.rollDay(now) ? 0 : this.state.spentToday,
      remainingToday: Math.max(0, dailyBudget - this.state.spentToday),
      dailyBudget,
      lastRunAt: this.state.lastRunAt || 0,
      lastSummary: this.state.lastSummary || {},
      backoffUntil: this.state.backoffUntil || 0,
      nextRunAt: this.config.enabled ? this.nextRunAt : 0,
      warning: this.warning || '',
      at: now,
    };
  }

  configure(patch) {
    let next;
    try {
      next = normalizeConfig(patch, this.config, true);
    } catch (error) {
      return { ok: false, message: '自动检测设置无效：' + String(error && error.message || '') };
    }
    const wasEnabled = this.config.enabled;
    const intervalChanged = next.intervalMinutes !== this.config.intervalMinutes;
    this.config = next;
    this.save();
    if (next.enabled && (!wasEnabled || (intervalChanged && this.timer !== null))) this.schedule();
    if (!next.enabled && this.timer !== null) this.stop();
    return this.publicState();
  }

  stop() {
    if (this.timer !== null) {
      try { this.clearTimer(this.timer); } catch (_) {}
    }
    this.timer = null;
    this.nextRunAt = 0;
  }

  schedule(delayMs) {
    this.stop();
    if (!this.config.enabled) return;
    const intervalMs = this.config.intervalMinutes * MINUTE_MS;
    let wait;
    if (Number.isFinite(delayMs) && delayMs >= 0) wait = delayMs;
    else if (this.state.lastRunAt > 0) {
      const elapsed = Math.max(0, this.currentTime() - this.state.lastRunAt);
      wait = elapsed >= intervalMs ? STARTUP_GRACE_MS : intervalMs - elapsed;
    } else wait = intervalMs;
    this.nextRunAt = this.currentTime() + wait;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.tick('scheduled').catch(() => {}).then(() => {
        if (this.config.enabled && this.timer === null) this.schedule();
      });
    }, wait);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
  }

  start() {
    if (!this.config.enabled) return this.publicState();
    this.schedule();
    return this.publicState();
  }

  async runOne(item) {
    const now = this.currentTime();
    this.state.attempts[item.botId] = now;
    this.state.spentToday += 1;
    this.save();
    let result;
    try {
      result = await this.checkBot({ botId: item.botId, source: item.source, triggerReason: item.reason });
    } catch (error) {
      return { botId: item.botId, source: item.source, ok: false, thrown: true,
        message: String(error && error.message || '').slice(0, 200) };
    }
    const health = asObject(result && result.health);
    // Only a cached receipt is free. A real 429/5xx probe also reports
    // `cooling` after setting restUntil, but it still spent provider quota and
    // must consume the daily budget.
    if (health.skipped === true) {
      this.state.spentToday = Math.max(0, this.state.spentToday - 1);
    }
    // A failed probe gets a per-Bot backoff on top of the minimum gap. Provider
    // errors are returned as health rows, not thrown, so this is the only place
    // that prevents a failing Bot from being retried immediately.
    if (result && result.ok === false && health.skipped !== true) {
      this.state.attempts[item.botId] = this.currentTime() + backoffMs(1, this.config);
    }
    return {
      botId: item.botId,
      source: item.source,
      ok: Boolean(result && result.ok === true),
      status: String(health.status || ''),
    };
  }

  async runPool(items) {
    const results = [];
    let cursor = 0;
    const width = Math.max(1, Math.min(this.config.concurrency, items.length));
    const worker = async () => {
      while (cursor < items.length) {
        const item = items[cursor];
        cursor += 1;
        results.push(await this.runOne(item));
      }
    };
    await Promise.all(Array.from({ length: width }, worker));
    return results;
  }

  // `force` starts a cycle even when the toggle is off; only tests and explicit
  // internal callers use it. The UI always goes through the enabled toggle.
  async tick(trigger = 'scheduled', options = {}) {
    if (this.running) return { ok: false, skipped: 'running' };
    const now = this.currentTime();
    this.rollDay(now);
    if (!this.config.enabled && options.force !== true) return { ok: false, skipped: 'disabled' };
    if (this.state.backoffUntil > now) {
      return { ok: false, skipped: 'backoff', backoffUntil: this.state.backoffUntil };
    }
    this.running = true;
    let rows = [];
    try { rows = await this.listBots(); }
    catch (_) { rows = []; }
    const plan = planCycle({
      rows, now, config: this.config, spentToday: this.state.spentToday, attempts: this.state.attempts,
    });
    let checked = [];
    if (plan.picked.length) checked = await this.runPool(plan.picked);
    this.running = false;
    const thrown = checked.filter((row) => row.thrown);
    if (thrown.length) {
      this.state.failures = Math.min(64, this.state.failures + 1);
      this.state.backoffUntil = this.currentTime() + backoffMs(this.state.failures, this.config);
    } else {
      this.state.failures = 0;
      this.state.backoffUntil = 0;
    }
    this.state.lastRunAt = this.currentTime();
    this.state.lastSummary = {
      at: this.state.lastRunAt,
      trigger: String(trigger || 'scheduled').slice(0, 24),
      checked: checked.map((row) => ({ botId: row.botId, source: row.source, status: row.status || '' })),
      skipped: plan.skipped.length,
      spentToday: this.state.spentToday,
    };
    this.state.attempts = cleanAttempts(this.state.attempts, this.currentTime());
    this.save();
    return {
      ok: thrown.length === 0,
      at: this.state.lastRunAt,
      trigger,
      checked,
      skipped: plan.skipped,
      spentToday: this.state.spentToday,
      backoffUntil: this.state.backoffUntil,
    };
  }
}

module.exports = {
  BotHealthScheduler,
  DEFAULT_CONFIG,
  LIMITS,
  normalizeConfig,
  planCycle,
  backoffMs,
  localDayKey,
};
