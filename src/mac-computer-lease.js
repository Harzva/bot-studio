'use strict';
const fail = (message, code) => Object.assign(new Error(message), { code });

/** Host-wide single writer. Owners are opaque object identities, never BOT/run strings.
 * Release is permitted only after that owner's native client has actually closed. */
function createMacComputerLease() {
  let owner = null, fused = null;
  const queue = [];
  const error = () => fail('Mac 原生清理未完成，已停止新的桌面操作。', 'MAC_COMPUTER_FUSED');
  function pump() {
    if (owner || fused) return;
    while (queue.length) {
      const entry = queue.shift();
      entry.signal?.removeEventListener('abort', entry.abort);
      if (entry.signal?.aborted) { entry.reject(fail('Mac 操作已取消。', 'ABORTED')); continue; }
      owner = entry.owner; entry.resolve(); return;
    }
  }
  function acquire(candidate, { signal, queue: wait = false } = {}) {
    if (!candidate || typeof candidate !== 'object') return Promise.reject(new TypeError('Opaque lease owner required'));
    if (fused) return Promise.reject(error());
    if (signal?.aborted) return Promise.reject(fail('Mac 操作已取消。', 'ABORTED'));
    if (owner === candidate) return Promise.resolve();
    if (!owner && !queue.length) { owner = candidate; return Promise.resolve(); }
    if (wait && typeof candidate.botId === 'string' && queue.some(entry => entry.owner.botId === candidate.botId)) return Promise.reject(fail('此 BOT 已有一个 Mac 排队请求。', 'MAC_COMPUTER_QUEUE_LIMIT'));
    if (!wait) return Promise.reject(fail('另一 BOT 回合正在使用此 Mac，请等待其结束或停止。', 'MAC_COMPUTER_BUSY'));
    return new Promise((resolve, reject) => {
      const entry = { owner: candidate, signal, resolve, reject };
      entry.abort = () => {
        const index = queue.indexOf(entry);
        if (index < 0) return;
        queue.splice(index, 1); signal?.removeEventListener('abort', entry.abort);
        reject(fail('Mac 排队操作已取消。', 'ABORTED')); pump();
      };
      queue.push(entry); signal?.addEventListener('abort', entry.abort, { once: true });
      if (signal?.aborted) entry.abort();
    });
  }
  return {
    acquire,
    owns: candidate => owner === candidate,
    assertAvailable() { if (fused) throw error(); },
    release(candidate) { if (owner !== candidate) throw fail('Mac 租约不属于当前原生会话。', 'MAC_COMPUTER_SCOPE'); owner = null; pump(); },
    fuse(cause) {
      if (!fused) fused = cause || new Error('Native cleanup unproven');
      for (const entry of queue.splice(0)) { entry.signal?.removeEventListener('abort', entry.abort); entry.reject(error()); }
    },
    get busy() { return !!owner || queue.length > 0 || !!fused; },
    get fused() { return !!fused; },
    get queued() { return queue.length; }
  };
}
module.exports = { createMacComputerLease };
