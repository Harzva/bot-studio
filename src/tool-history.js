'use strict';

const path = require('path');
const crypto = require('crypto');
const { readJson, writeJson } = require('./persistence');

// Keep decisions and identifiers, not tool payloads, screenshots or prompts.
const OMIT = /token|secret|password|api.?key|authorization|credential|dataurl|content|instruction|persona|profile|^text$/i;
function cleanArgs(value, depth = 0) {
  if (depth > 3) return '[省略]';
  if (Array.isArray(value)) return value.slice(0, 20).map(v => cleanArgs(v, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).slice(0, 30).map(([k, v]) => [k,
      OMIT.test(k) ? '[内容未保存]' : cleanArgs(v, depth + 1)]));
  }
  if (typeof value === 'string') {
    if (/^data:/i.test(value)) return '[图像未保存]';
    if (/^https?:/i.test(value)) {
      try { const u = new URL(value); return u.origin + u.pathname; } catch (_) { return '[网址]'; }
    }
    return value.slice(0, 160);
  }
  return value;
}

function usageCounts(usage) {
  const u = usage || {};
  const count = v => Number.isFinite(v) && v >= 0 ? v : 0;
  const input = count(u.prompt_tokens ?? u.input_tokens);
  const output = count(u.completion_tokens ?? u.output_tokens);
  return { prompt_tokens: input, completion_tokens: output, total_tokens: count(u.total_tokens) || input + output };
}

class ToolHistory {
  constructor(dir) {
    this.file = path.join(dir, 'tool-history.json');
    const result = readJson(this.file, { version: 1, runs: [], events: [] }, d => d && d.version === 1 && Array.isArray(d.runs) && Array.isArray(d.events));
    this.warning = result.warning || '';
    this.data = result.value;
    let recovered = false;
    this.data.runs.forEach(run => {
      if (['running', 'paused', 'approval'].includes(run.status)) {
        run.status = 'interrupted'; run.stop = 'restart'; run.endedAt = Date.now(); recovered = true;
      }
    });
    if (recovered) this.persist();
  }
  persist() {
    this.data.runs = this.data.runs.slice(-300);
    this.data.events = this.data.events.slice(-3000);
    writeJson(this.file, this.data);
  }
  begin({ id, botId, model, engine, engineVersion, adapterVersion }) {
    const run = { id, botId, model: String(model || '').slice(0, 120), status: 'running', startedAt: Date.now(), usage: null };
    if (engine) run.engine = String(engine).slice(0, 40);
    if (engineVersion) run.engineVersion = String(engineVersion).slice(0, 40);
    if (adapterVersion) run.adapterVersion = String(adapterVersion).slice(0, 40);
    this.data.runs.push(run); this.persist(); return run;
  }
  record(event) {
    const e = { id: crypto.randomUUID(), at: Date.now() };
    for (const key of ['runId', 'botId', 'type', 'name', 'title', 'risk', 'decision', 'code', 'approvalId', 'label', 'status', 'summary']) {
      if (event[key] != null) e[key] = String(event[key]).slice(0, 160);
    }
    if (event.callId || event.id) e.callId = String(event.callId || event.id).slice(0, 160);
    if (event.actionApplied != null) e.actionApplied = !!event.actionApplied;
    if (event.requiresObservation != null) e.requiresObservation = !!event.requiresObservation;
    // 动作预算的越界要留下「为什么」，否则「可撤可查」只是口号。理由同样按既有规则裁剪。
    if (event.escalated != null) e.escalated = !!event.escalated;
    if (event.reason != null) e.reason = cleanArgs(String(event.reason));
    for (const key of ['inputRevision', 'observedRevision', 'paintSequence']) {
      const value = event.data && event.data[key];
      if (Number.isSafeInteger(value) && value >= 0) e[key] = value;
    }
    if (event.ok != null) e.ok = !!event.ok;
    if (event.args) e.args = cleanArgs(event.args);
    this.data.events.push(e); this.persist(); return e;
  }
  status(id, status) {
    const run = this.data.runs.find(r => r.id === id);
    if (run) { run.status = status; this.persist(); }
  }
  updateUsage(id, usage) {
    const run = this.data.runs.find(r => r.id === id);
    if (run) { run.usage = usageCounts(usage); this.persist(); }
  }
  finish(id, { status = 'done', stop = '', usage = null, steps = 0, budget = null, postcondition: verdict = null } = {}) {
    const run = this.data.runs.find(r => r.id === id);
    if (run) {
      Object.assign(run, { status, stop, endedAt: Date.now(), steps, usage: usage ? usageCounts(usage) : run.usage || null });
      // 只存总量与每类动作的次数，不存参数：账单要能复核「做了几个动作」。
      if (budget && typeof budget === 'object') {
        const total = Number(budget.used);
        if (Number.isSafeInteger(total) && total >= 0) {
          run.actions = total;
          if (Number.isFinite(Number(budget.total))) run.actionLimit = Number(budget.total);
        }
      }
      // 「核对过没有、过没过」比「模型说自己做完了」可信：只存结论与一句话，不存页面内容。
      if (verdict && typeof verdict === 'object' && verdict.status) {
        run.postcondition = { status: String(verdict.status).slice(0, 20), summary: String(verdict.summary || '').slice(0, 300) };
      }
      this.persist();
    }
    return run;
  }
  list({ botId = '', limit = 80 } = {}) {
    const n = Math.max(1, Math.min(Number(limit) || 80, 200));
    const runs = this.data.runs.filter(r => !botId || r.botId === botId);
    const usage = runs.reduce((a, r) => {
      const u = usageCounts(r.usage);
      for (const k of Object.keys(u)) a[k] += u[k];
      if (r.usage) a.measuredRuns++;
      return a;
    }, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, measuredRuns: 0, cost: null });
    return { runs: runs.slice(-n).reverse(), events: this.data.events.filter(e => !botId || e.botId === botId).slice(-n).reverse(), usage };
  }
}
module.exports = { ToolHistory, cleanArgs, usageCounts };
