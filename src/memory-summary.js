'use strict';

const crypto = require('node:crypto');
const { personalMemoryRevision } = require('./personal-memory');
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const messages = rows => (Array.isArray(rows) ? rows : [])
  .filter(row => row && row.text && ['user', 'bot', 'assistant'].includes(row.role))
  .map(row => ({ role: row.role === 'user' ? 'user' : 'assistant', text: String(row.text) }));

// The renderer historically drops extra summarize response fields. Keep the
// authority in the host and bind its later text/upTo snapshot to the real input.
class MemorySummaryReceipts {
  constructor({ now = Date.now, max = 64, ttlMs = 300000 } = {}) {
    this.now = now; this.max = max; this.ttlMs = ttlMs;
    this.pending = new Map(); this.captures = new WeakSet();
  }
  capture(bot, source) {
    const capture = Object.freeze({ botId: bot.id, revision: personalMemoryRevision(bot.memory, bot.id),
      source: Object.freeze(messages(source).map(row => Object.freeze(row))), at: this.now() });
    this.captures.add(capture); return capture;
  }
  issue(capture, text, bot) {
    if (!this.captures.has(capture) || bot.id !== capture.botId || !capture.source.length ||
        this.now() - capture.at > this.ttlMs || personalMemoryRevision(bot.memory, bot.id) !== capture.revision ||
        typeof text !== 'string' || !text.trim()) return false;
    this.captures.delete(capture);
    this.prune();
    const id = crypto.randomUUID();
    this.pending.set(id, { ...capture, textDigest: digest(text) });
    while (this.pending.size > this.max) this.pending.delete(this.pending.keys().next().value);
    return true;
  }
  prune() {
    for (const [id, receipt] of this.pending) if (this.now() - receipt.at > this.ttlMs) this.pending.delete(id);
  }
  reconcile(incoming, previous) {
    this.prune(); const used = [], old = new Map((previous.bots || []).map(bot => [bot.id, bot]));
    const bots = incoming.bots.map(bot => {
      const prior = old.get(bot.id), revision = personalMemoryRevision(bot.memory, bot.id), summary = bot.summary;
      if (!summary) return bot;
      if (!summary.text) return { ...bot, summary: { text: '', upTo: 0, memoryRevision: revision, invalidated: true } };
      const history = messages(bot.messages), upTo = summary.upTo;
      const prefix = Number.isSafeInteger(upTo) && upTo > 0 && upTo <= history.length ? history.slice(0, upTo) : [];
      const previousSummary = prior?.summary;
      if (prefix.length && previousSummary?.text === summary.text && previousSummary.upTo === upTo &&
          (previousSummary.memoryRevision ?? 0) === revision &&
          (!previousSummary.sourceDigest || previousSummary.sourceDigest === digest(prefix))) {
        return { ...bot, summary: { ...previousSummary } };
      }
      for (const [id, receipt] of this.pending) {
        if (used.includes(id) || receipt.botId !== bot.id || receipt.revision !== revision ||
            receipt.textDigest !== digest(summary.text) || prefix.length < receipt.source.length ||
            digest(prefix.slice(-receipt.source.length)) !== digest(receipt.source)) continue;
        used.push(id);
        return { ...bot, summary: { text: summary.text, upTo, memoryRevision: revision, sourceDigest: digest(prefix) } };
      }
      // A missing/late/forged summary never blocks saving unrelated chat state.
      return { ...bot, summary: { text: '', upTo: 0, memoryRevision: revision, invalidated: true } };
    });
    return { state: { ...incoming, bots }, receiptIds: used };
  }
  committed(ids) { for (const id of ids) this.pending.delete(id); }
}

module.exports = { MemorySummaryReceipts };
