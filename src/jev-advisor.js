'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJson, validBotId } = require('./persistence');
const { MODEL, FEATURES, failure, hash, createClient, evaluate } = require('./jev-client');
const { providers } = require('./classifier-providers');
const { validateProfile, evaluateProfile } = require('./classifier-client');
const defaults = () => ({ version: 1, revision: 0, model: MODEL, apiKey: '', enabled: false,
  features: { memory: true, routing: true, quality: true }, bots: {} });
function exact(value, keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).some(k => !keys.includes(k))) throw failure('JEV_INPUT_INVALID');
}
function features(value) {
  exact(value, FEATURES);
  if (FEATURES.some(key => typeof value[key] !== 'boolean')) throw failure('JEV_INPUT_INVALID');
  return { ...value };
}
function validate(data) {
  exact(data, ['version', 'revision', 'model', 'apiKey', 'enabled', 'features', 'bots', 'classifiers', 'classifierId']);
  if (data.version !== 1 || data.model !== MODEL || !Number.isSafeInteger(data.revision) || data.revision < 0 ||
      typeof data.enabled !== 'boolean' || typeof data.apiKey !== 'string' || data.apiKey.length > 512 || /\s/.test(data.apiKey)) throw failure('JEV_SETTINGS_INVALID');
  features(data.features);
  if (!data.bots || Object.getPrototypeOf(data.bots) !== Object.prototype || Object.keys(data.bots).length > 500) throw failure('JEV_SETTINGS_INVALID');
  for (const [id, value] of Object.entries(data.bots)) {
    exact(value, ['mode', 'features', 'classifierId']);
    if (!validBotId(id) || !['off', 'custom'].includes(value.mode)) throw failure('JEV_SETTINGS_INVALID');
    features(value.features);
  }
  if (data.classifiers !== undefined) {
    if (!Array.isArray(data.classifiers) || data.classifiers.length > 50) throw failure('CLASSIFIER_INPUT_INVALID');
    data.classifiers.forEach(validateProfile);
    if (new Set(data.classifiers.map(p => p.id)).size !== data.classifiers.length) throw failure('CLASSIFIER_INPUT_INVALID');
  }
  const ids = ['jev', ...(data.classifiers || []).map(p => p.id)];
  if (data.classifierId !== undefined && !ids.includes(data.classifierId)) throw failure('CLASSIFIER_NOT_FOUND');
  for (const v of Object.values(data.bots)) if (v.classifierId !== undefined && !ids.includes(v.classifierId)) throw failure('CLASSIFIER_NOT_FOUND');
  return data;
}
function readPrivate(file, fallback) {
  try {
    const s = fs.lstatSync(file);
    if (!s.isFile() || s.isSymbolicLink() || s.mode & 0o077 || s.size > 2 * 1024 * 1024) throw failure('JEV_STORAGE_INVALID');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
class JevAdvisor {
  constructor({ home, getState, assertOpen = () => {}, clientFactory = createClient, profileEvaluator = evaluateProfile, write = writeJson }) {
    if (!path.isAbsolute(home) || typeof getState !== 'function') throw failure('JEV_HOST_INVALID');
    Object.assign(this, { getState, assertOpen, clientFactory, profileEvaluator, write });
    this.dir = path.join(home, 'jev-advisor'); this.file = path.join(this.dir, 'settings.json');
    this.recordsFile = path.join(this.dir, 'receipts.json');
    this.data = defaults(); this.records = []; this.pending = new Map(); this.seen = new Set(); this.closed = false;
    this.storageError = false; this.hourCalls = []; this.dropped = 0;
    try {
      if (fs.existsSync(this.dir)) this.privateDirectory();
      this.data = validate(readPrivate(this.file, defaults()));
      const records = readPrivate(this.recordsFile, []);
      if (!Array.isArray(records) || records.length > 100) throw failure('JEV_STORAGE_INVALID');
      // Stored receipts are displayed as text; never interpreted as instructions.
      this.records = records.filter(r => r && typeof r.id === 'string' && r.mode === 'advisory');
      for (const r of this.records) if (r.eventDigest) this.seen.add(r.eventDigest);
    } catch { this.storageError = true; }
  }
  privateDirectory() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const s = fs.lstatSync(this.dir);
    if (!s.isDirectory() || s.isSymbolicLink() || s.mode & 0o077) throw failure('JEV_STORAGE_INVALID');
    for (const file of [this.file, this.recordsFile, this.file + '.bak', this.recordsFile + '.bak']) {
      try { const item = fs.lstatSync(file); if (!item.isFile() || item.isSymbolicLink() || item.mode & 0o077) throw failure('JEV_STORAGE_INVALID'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  ready() {
    this.assertOpen();
    if (this.closed) throw failure('JEV_CLOSED');
    if (this.storageError) throw failure('JEV_STORAGE_INVALID');
  }
  bots() { return (this.getState()?.bots || []).filter(b => b && validBotId(b.id) && b.executionLocation !== 'node' && !b.hidden); }
  bot(id) { const bot = this.bots().find(b => b.id === id); if (!bot) throw failure('JEV_BOT_UNAVAILABLE'); return bot; }
  effective(id) {
    const override = this.data.bots[id];
    return { enabled: override?.mode === 'off' ? false : override?.mode === 'custom' ? true : this.data.enabled,
      features: override?.mode === 'custom' ? override.features : this.data.features,
      classifierId: override?.mode === 'custom' ? override.classifierId || this.data.classifierId || 'jev' : this.data.classifierId || 'jev' };
  }
  status() {
    this.ready();
    const { apiKey, classifiers, ...settings } = this.data;
    const profiles = (classifiers || []).map(({ apiKey, ...p }) => ({ ...p, hasKey: !!apiKey }));
    return { ok: true, settings: structuredClone(settings), hasKey: !!apiKey, model: MODEL, mode: 'advisory',
      providers: structuredClone(providers), classifiers: [{ id: 'jev', name: 'JEV', provider: 'typesafe', model: MODEL, hasKey: !!apiKey, logo: 'assets/classifier-logos/typesafe.png' }, ...profiles],
      bots: this.bots().map(b => ({ id: b.id, name: String(b.name || b.id), effective: this.effective(b.id) })),
      recent: structuredClone(this.records.slice(-20).reverse()), pending: this.pending.size, dropped: this.dropped };
  }
  save(input) {
    this.ready(); exact(input, ['revision', 'target', 'enabled', 'features', 'mode', 'apiKey', 'clearKey', 'classifierId']);
    if (input.revision !== this.data.revision) throw failure('JEV_SETTINGS_CHANGED');
    const next = structuredClone(this.data);
    if (input.target === 'global') {
      if (typeof input.enabled !== 'boolean' || input.mode !== undefined ||
          (input.clearKey !== undefined && typeof input.clearKey !== 'boolean') ||
          (input.apiKey !== undefined && typeof input.apiKey !== 'string')) throw failure('JEV_INPUT_INVALID');
      next.enabled = input.enabled; next.features = features(input.features);
      if (input.classifierId !== undefined) next.classifierId = input.classifierId;
      next.apiKey = input.clearKey ? '' : input.apiKey?.trim() || next.apiKey;
    } else {
      this.bot(input.target);
      if (input.enabled !== undefined || input.apiKey !== undefined || input.clearKey !== undefined || !['inherit', 'off', 'custom'].includes(input.mode)) throw failure('JEV_INPUT_INVALID');
      if (input.mode === 'inherit') delete next.bots[input.target];
      else next.bots[input.target] = { mode: input.mode, features: features(input.features), ...(input.classifierId !== undefined ? { classifierId: input.classifierId } : {}) };
    }
    next.revision++; validate(next); this.privateDirectory();
    try { this.write(this.file, next); }
    catch {
      // Atomic rename can succeed before a later chmod/fs error. Reconcile it.
      try { this.data = validate(readPrivate(this.file, this.data)); } catch { this.storageError = true; }
      this.abortPending(); throw failure('JEV_SAVE_FAILED');
    }
    this.data = next; this.abortPending();
    // Explicit removal must not leave the previous credential in our backup.
    if (input.target === 'global' && input.clearKey && fs.existsSync(this.file + '.bak')) fs.unlinkSync(this.file + '.bak');
    return this.status();
  }
  abortPending() { for (const value of this.pending.values()) value.controller.abort(); }
  clear() {
    this.ready(); this.abortPending(); this.privateDirectory(); this.write(this.recordsFile, []);
    this.records = [];
    if (fs.existsSync(this.recordsFile + '.bak')) fs.unlinkSync(this.recordsFile + '.bak');
    return this.status();
  }
  profile(id = this.data.classifierId || 'jev') {
    if (id === 'jev') return null;
    const p = (this.data.classifiers || []).find(p => p.id === id);
    if (!p) throw failure('CLASSIFIER_NOT_FOUND');
    return p;
  }
  async evaluateFor(id, request, active, signal) {
    const profile = this.profile(id);
    if (profile) return this.profileEvaluator(profile, request, active, signal);
    return { ...await evaluate(this.clientFactory({ apiKey: this.data.apiKey }), request, active, signal), classifierId: 'jev', classifierName: 'JEV', provider: 'typesafe' };
  }
  classifierSave(input) {
    this.ready(); exact(input, ['revision','id','name','provider','endpoint','model','instructions','threshold','apiKey','clearKey']);
    if (input.revision !== this.data.revision) throw failure('JEV_SETTINGS_CHANGED');
    if (input.id === 'jev') throw failure('CLASSIFIER_BUILTIN');
    if (input.clearKey !== undefined && typeof input.clearKey !== 'boolean') throw failure('CLASSIFIER_INPUT_INVALID');
    if (input.apiKey !== undefined && typeof input.apiKey !== 'string') throw failure('CLASSIFIER_INPUT_INVALID');
    const next = structuredClone(this.data), list = next.classifiers ||= [];
    const old = input.id ? list.find(p => p.id === input.id) : null;
    if (input.id && !old) throw failure('CLASSIFIER_NOT_FOUND');
    // A credential cannot silently follow an edited destination to another origin/path.
    const destinationChanged = old && (old.provider !== input.provider || old.endpoint !== input.endpoint);
    const profile = { id: old?.id || 'classifier_' + crypto.randomUUID(), name: input.name, provider: input.provider,
      endpoint: input.endpoint, model: input.model, instructions: input.instructions || '', threshold: input.threshold ?? 0.7,
      apiKey: input.clearKey ? '' : input.apiKey?.trim() || (destinationChanged ? '' : old?.apiKey || '') };
    validateProfile(profile);
    if (old) list[list.indexOf(old)] = profile; else list.push(profile);
    next.revision++; validate(next); this.commitProfiles(next);
    return this.status();
  }
  classifierRemove(input) {
    this.ready(); exact(input, ['revision','id']);
    if (input.revision !== this.data.revision) throw failure('JEV_SETTINGS_CHANGED');
    if (input.id === 'jev') throw failure('CLASSIFIER_BUILTIN');
    if (typeof input.id !== 'string') throw failure('CLASSIFIER_INPUT_INVALID');
    this.profile(input.id);
    if ((this.data.classifierId || 'jev') === input.id || Object.values(this.data.bots).some(p => p.classifierId === input.id)) throw failure('CLASSIFIER_IN_USE');
    const next = structuredClone(this.data); next.classifiers = next.classifiers.filter(p => p.id !== input.id); next.revision++;
    this.commitProfiles(next); return this.status();
  }
  commitProfiles(next) {
    this.privateDirectory();
    try { this.write(this.file, next); }
    catch {
      try {
        this.data = validate(readPrivate(this.file, this.data));
        if (this.data.revision === next.revision && fs.existsSync(this.file + '.bak')) fs.unlinkSync(this.file + '.bak');
      } catch { this.storageError = true; }
      this.abortPending(); throw failure('JEV_SAVE_FAILED');
    }
    this.data = next; this.abortPending();
    // Profile replacement/removal must not retain stale credentials in backups.
    try { if (fs.existsSync(this.file + '.bak')) fs.unlinkSync(this.file + '.bak'); }
    catch { this.storageError = true; throw failure('JEV_STORAGE_INVALID'); }
  }
  async probe(input = {}) {
    this.ready();
    exact(input, ['classifierId']);
    const selectedId = input.classifierId || this.data.classifierId || 'jev';
    const profile = this.profile(selectedId);
    if (!(profile ? profile.apiKey || profile.provider === 'custom' : this.data.apiKey)) return { ok: false, code: 'JEV_KEY_REQUIRED' };
    if (this.pending.size >= 2) return { ok: false, code: 'JEV_BUDGET_LIMIT' };
    const controller = new AbortController(), id = crypto.randomUUID(), revision = this.data.revision;
    this.pending.set(id, { controller });
    try {
      const result = await this.evaluateFor(selectedId,
        { text: '请把这一句话翻译成英文：今天的工作已经完成。' }, ['routing'], controller.signal);
      this.ready();
      if (controller.signal.aborted || revision !== this.data.revision) return { ok: false, code: 'JEV_CANCELLED' };
      return { ok: true, model: result.model, latencyMs: result.latencyMs, usage: result.usage, estimatedCostUsd: result.estimatedCostUsd };
    } catch (error) { return { ok: false, code: profile?.provider === 'tierflow' && error.status === 404 ? 'CLASSIFIER_SERVICE_UNAVAILABLE' : 'JEV_PROBE_FAILED' }; }
    finally { this.pending.delete(id); }
  }
  persist(receipt) {
    this.ready(); this.privateDirectory();
    const next = [...this.records, receipt].slice(-100);
    this.write(this.recordsFile, next); this.records = next;
  }
  async advise(input, options = {}) {
    this.ready(); exact(input, ['botId', 'text', 'output', 'evidence', 'features', 'eventId']);
    const bot = this.bot(input.botId), policy = this.effective(bot.id);
    if (!policy.enabled) return { ok: true, skipped: 'disabled' };
    const profile = this.profile(policy.classifierId);
    if (!(profile ? profile.apiKey || profile.provider === 'custom' : this.data.apiKey)) return { ok: false, code: 'JEV_KEY_REQUIRED' };
    const selected = input.features || ['memory', 'routing'];
    if (!Array.isArray(selected) || selected.length > 3 || selected.some(k => !FEATURES.includes(k))) throw failure('JEV_INPUT_INVALID');
    const supported = profile ? providers.find(p => p.id === profile.provider).capabilities : FEATURES;
    const active = [...new Set(selected)].filter(key => policy.features[key] && supported.includes(key));
    if (!active.length) return { ok: true, skipped: 'disabled' };
    const eventDigest = input.eventId ? hash([bot.id, input.eventId, active]) : '';
    if (eventDigest && this.seen.has(eventDigest)) return { ok: true, skipped: 'duplicate' };
    this.hourCalls = this.hourCalls.filter(ts => ts > Date.now() - 3600000);
    if (this.pending.size >= 2 || this.hourCalls.length >= 60) { this.dropped++; return { ok: false, code: 'JEV_BUDGET_LIMIT' }; }
    const existingMemories = [bot.memory?.profile, ...(bot.memory?.journal || []).slice(-11).map(j => j.text)]
      .filter(v => typeof v === 'string' && v.trim()).map(v => v.slice(0, 1200));
    const request = { text: input.text, output: input.output, evidence: input.evidence, existingMemories };
    const id = crypto.randomUUID(), controller = new AbortController(), revision = this.data.revision;
    if (options.signal?.aborted) return { ok: false, code: 'JEV_CANCELLED' };
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const started = Date.now(); this.pending.set(id, { controller }); this.hourCalls.push(started);
    if (eventDigest) { this.seen.add(eventDigest); if (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value); }
    const base = { id, botId: bot.id, eventDigest, createdAt: started, mode: 'advisory', configRevision: revision, features: active, classifierId: policy.classifierId, provider: profile?.provider || 'typesafe', model: profile?.model || MODEL };
    try {
      const result = await this.evaluateFor(policy.classifierId, request, active, signal);
      this.ready(); this.bot(bot.id);
      if (signal.aborted || revision !== this.data.revision || !this.effective(bot.id).enabled) return { ok: false, code: 'JEV_CANCELLED' };
      const receipt = { ...base, ...result, ok: true };
      this.persist(receipt); return { ok: true, receipt };
    } catch (error) {
      const code = signal.aborted || this.closed || revision !== this.data.revision ? 'JEV_CANCELLED'
        : error.code === 'JEV_RESPONSE_INVALID' ? error.code : error.status === 401 ? 'JEV_AUTH_FAILED'
        : profile?.provider === 'tierflow' && error.status === 404 ? 'CLASSIFIER_SERVICE_UNAVAILABLE'
        : [429, 529].includes(error.status) ? 'JEV_RATE_LIMITED'
        : error.name === 'APITimeoutError' ? 'JEV_TIMEOUT' : 'JEV_UNAVAILABLE';
      if (code !== 'JEV_CANCELLED') {
        try { this.persist({ ...base, ok: false, code, latencyMs: Date.now() - started, usage: null, estimatedCostUsd: null }); }
        catch { this.storageError = true; }
      }
      return { ok: false, code };
    } finally { this.pending.delete(id); }
  }
  observeMessage(botId, text, eventId) {
    // Best effort, no queue, no startup replay, no effect on chat/dispatch latency.
    void this.advise({ botId, text, eventId, features: ['memory', 'routing'] }).catch(() => {});
  }
  observeTask(task) {
    if (!task || task.status !== 'done' || task.resultPending) return;
    const evidence = task.completionStatus ? '宿主完成状态：' + task.completionStatus : '';
    void this.advise({ botId: task.botId, text: String(task.instruction || task.title || '').slice(0, 6000),
      output: String(task.output || '').slice(0, 12000), evidence, eventId: 'result:' + task.id,
      features: ['quality'] }).catch(() => {});
  }
  async close() { this.closed = true; this.abortPending(); }
}
module.exports = { JevAdvisor, defaults, validate, readPrivate };
