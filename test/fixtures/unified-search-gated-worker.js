'use strict';
// Review-only scheduling seam: keep product source and SQLite transactions
// unchanged, but hold its next existing setImmediate reconciliation boundary.
const { parentPort, workerData } = require('node:worker_threads');
const originalImmediate = global.setImmediate;
let armed = false, release;
parentPort.on('message', message => {
  if (message.audit === 'arm') { armed = true; parentPort.postMessage({ audit: 'armed' }); }
  if (message.audit === 'release' && release) { const callback = release; release = null; originalImmediate(callback); }
});
global.setImmediate = (callback, ...args) => {
  if (!armed) return originalImmediate(callback, ...args);
  armed = false; release = () => callback(...args); parentPort.postMessage({ audit: 'held' });
};
require(workerData.source);
