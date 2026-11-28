'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { readJson, writeJson } = require('./persistence');

const TTL_MS = 30 * 60_000;
const GIB = 1024 ** 3;
const states = new Set(['healthy', 'degraded', 'unhealthy', 'unverified']);
const reasons = new Set(['home_size', 'session_store', 'session_volume', 'home_unavailable', 'home_changed', 'runtime_unavailable']);
const unknown = Object.freeze({ status: 'unverified', score: null, checkedAt: null, bottleneck: '' });

function agentIdentity({ executorId, hostId, homeIdentity }) {
  if (!executorId?.startsWith('agent:') || !hostId || !homeIdentity) return '';
  return createHash('sha256').update(JSON.stringify([executorId, hostId, homeIdentity])).digest('hex');
}

function receipt(value) {
  if (!states.has(value?.status) || !Number.isSafeInteger(value.checkedAt) || value.checkedAt <= 0) return null;
  if (value.status === 'unhealthy' && !['home_unavailable', 'home_changed', 'runtime_unavailable'].includes(value.bottleneck)) return null;
  const result = { status: value.status, checkedAt: value.checkedAt,
    score: Number.isInteger(value.score) && value.score >= 0 && value.score <= 100 ? value.score : null,
    bottleneck: reasons.has(value.bottleneck) ? value.bottleneck : '',
    partial: value.partial === true };
  for (const key of ['homeBytes', 'sessionStoreBytes', 'sessionCount']) {
    if (Number.isSafeInteger(value[key]) && value[key] >= 0) result[key] = value[key];
  }
  return result;
}

function healthDecision(health, active) {
  if (health.status === 'unhealthy') return 'blocked';
  if (health.status === 'degraded') return active > 0 ? 'busy' : 'constrained';
  return health.status === 'healthy' ? 'allowed' : 'allowed_recheck';
}

class AgentHealthRegistry {
  constructor(dir, { now = Date.now, writable = () => true } = {}) {
    this.file = path.join(dir, 'agent-health-resources.json');
    this.now = now;
    this.writable = writable;
    this.pending = new Map();
    const { value } = readJson(this.file, { version: 2, entries: {} }, doc =>
      doc?.version === 2 && doc.entries && typeof doc.entries === 'object' && !Array.isArray(doc.entries));
    this.entries = Object.fromEntries(Object.entries(value.entries).filter(([key]) => /^[a-f0-9]{64}$/.test(key))
      .map(([key, value]) => [key, receipt(value)]).filter(([, value]) => value));
  }

  inspect(key) {
    const saved = this.entries[key];
    const now = this.now();
    if (!saved || now < saved.checkedAt || now - saved.checkedAt >= TTL_MS) return { ...unknown };
    return { ...saved };
  }

  probe(key, observe, { force = false } = {}) {
    if (!key) return Promise.resolve({ ...unknown });
    const prior = this.inspect(key);
    if (!force && prior.checkedAt) return Promise.resolve(prior);
    if (this.pending.has(key)) return this.pending.get(key);
    const pending = Promise.resolve().then(observe).then(value => {
      const next = receipt({ ...value, checkedAt: this.now() });
      if (!next || !this.writable()) return this.inspect(key);
      const entries = Object.fromEntries(Object.entries({ ...this.entries, [key]: next })
        .sort(([, a], [, b]) => b.checkedAt - a.checkedAt).slice(0, 128));
      writeJson(this.file, { version: 2, entries });
      this.entries = entries;
      return next;
    }).catch(() => this.inspect(key)).finally(() => this.pending.delete(key));
    this.pending.set(key, pending);
    return pending;
  }
}

async function measureCodexHome(root) {
  const rootStat = await fs.promises.stat(root);
  if (!rootStat.isDirectory() || root === path.parse(root).root) return unknown;
  const stack = [''];
  const deadline = performance.now() + 1100;
  let visited = 0, homeBytes = 0, sessionStoreBytes = 0, sessionCount = 0, partial = false;
  const storeFile = /(?:\.sqlite3?|\.db)(?:-wal|-shm)?$/i;
  while (stack.length && !partial) {
    const relative = stack.pop();
    try {
      const directory = path.join(root, relative);
      if (await fs.promises.realpath(directory) !== directory) { partial = true; break; }
      const entries = await fs.promises.opendir(directory);
      for await (const entry of entries) {
        if (++visited > 25_000 || performance.now() > deadline) { partial = true; break; }
        const item = path.join(relative, entry.name);
        const stat = await fs.promises.lstat(path.join(root, item));
        if (stat.isSymbolicLink() || stat.dev !== rootStat.dev) continue;
        if (stat.isDirectory()) stack.push(item);
        if (!stat.isFile()) continue;
        homeBytes += stat.size;
        if (storeFile.test(entry.name)) sessionStoreBytes += stat.size;
        if (/^(sessions|archived_sessions)[/\\]/.test(item) && /^rollout-.*\.jsonl$/.test(entry.name)) {
          sessionStoreBytes += stat.size;
          sessionCount++;
        }
      }
    } catch (_) { partial = true; }
  }
  const metrics = [
    ['home_size', homeBytes / GIB, 2, 8],
    ['session_store', sessionStoreBytes / GIB, 1, 4],
    ['session_volume', sessionCount, 1_000, 10_000],
  ];
  const graded = metrics.map(([key, value, warn, max]) =>
    [key, Math.round(100 - 60 * Math.max(0, Math.min(1, (value - warn) / (max - warn))))]);
  const [bottleneck, score] = graded.sort((a, b) => a[1] - b[1])[0];
  const pressured = metrics.some(([, value, warn]) => value > warn);
  return { status: pressured ? 'degraded' : 'unverified',
    score: !pressured && partial ? null : score, bottleneck: pressured ? bottleneck : '',
    partial, homeBytes, sessionStoreBytes, sessionCount };
}

module.exports = { AgentHealthRegistry, agentIdentity, healthDecision, measureCodexHome };
