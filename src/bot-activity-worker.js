'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { BotActivityLedger } = require('./bot-activity-ledger');
const { buildBotActivity } = require('./bot-activity-query');
const { acquireActivityWriterLease } = require('./bot-activity-lock');

// Snapshot/query startup remains zero-write. First mutation lazily owns the
// existing kernel gate; this queue preserves FIFO across asynchronous acquire.
const ledger = new BotActivityLedger(workerData);
let lease = null;
let queue = Promise.resolve();
async function ensureWriter() {
  if (lease) return;
  ledger._directory(true);
  lease = await acquireActivityWriterLease(ledger.dir);
  ledger.writerLease = lease;
}
async function mutate(operation, args) {
  try { await ensureWriter(); }
  catch (error) {
    ledger._fault(error.reason || 'writer-lease-refused', Date.now());
    return operation === 'begin' ? null : false;
  }
  return ledger[operation](...args);
}
parentPort.on('message', message => {
  queue = queue.then(async () => {
    const { sequence, operation, args } = message;
    try {
      let value;
      switch (operation) {
        case 'begin': value = await mutate(operation, args); break;
        case 'finish': value = await mutate(operation, args); break;
        case 'snapshot': value = ledger.snapshot(); break;
        case 'query': value = buildBotActivity(ledger.snapshot(), ...args); break;
        case 'close':
          if (lease) { await lease.release(); lease = null; }
          parentPort.postMessage({ sequence, value: true });
          parentPort.close();
          return;
        default: throw new Error('Unsupported activity operation');
      }
      parentPort.postMessage({ sequence, value });
    } catch (error) {
      parentPort.postMessage({ sequence, error: {
        message: error.code === 'BOT_ACTIVITY_INVALID_REQUEST' ? error.message : 'Bot activity unavailable',
        code: error.code === 'BOT_ACTIVITY_INVALID_REQUEST' ? error.code : ['begin', 'finish'].includes(operation) ? 'BOT_ACTIVITY_UNKNOWN' : 'BOT_ACTIVITY_UNAVAILABLE',
        outcome: ['begin', 'finish'].includes(operation) ? 'unknown' : 'unavailable', reason: error.reason || 'worker-operation',
      } });
    }
  });
});
