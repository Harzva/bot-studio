'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { createCodexHistoryAdapter } = require('./codex-history/index.cjs');
const adapter = workerData.homes.some(home => home.runtime)
  ? require('./agent-history-adapter').createAgentHistoryAdapter({ homes: workerData.homes, snapshotRoot: workerData.snapshotRoot })
  : createCodexHistoryAdapter({ homes: workerData.homes, snapshotRoot: workerData.snapshotRoot });
let queue = Promise.resolve();
parentPort.on('message', message => {
  queue = queue.then(async () => {
    const { id, method, input } = message;
    try {
      let result;
      if (method === 'discoverSources') result = { sources: await adapter.discoverSources() };
      else if (method === 'listProjects') result = await adapter.listProjects(input.sourceId);
      else if (method === 'listThreads') result = await adapter.listThreads(input.sourceId, { projectId: input.projectId ?? null, archived: input.archived ?? false, query: input.query || '', cursor: input.cursor, limit: input.limit || 30 });
      else if (method === 'readThread') result = await adapter.readThread(input.sourceId, input.threadId, { cursor: input.cursor, limit: input.limit || 30 });
      else if (method === 'inspectThread' && typeof adapter.inspectThread === 'function') result = await adapter.inspectThread(input.sourceId, input.threadId);
      else throw Object.assign(new Error('不支持的历史读取操作'), { code: 'CODEX_HISTORY_INVALID_REQUEST' });
      if (Buffer.byteLength(JSON.stringify(result)) > 8 * 1024 * 1024) throw Object.assign(new Error('本页历史过大，请减少分页大小'), { code: 'CODEX_HISTORY_PAGE_TOO_LARGE' });
      parentPort.postMessage({ id, result });
    } catch (error) {
      parentPort.postMessage({ id, error: { code: error.code || 'CODEX_HISTORY_FAILED', message: error.code?.startsWith('CODEX_HISTORY_') ? error.message : '无法读取智能体历史，请检查来源格式与状态' } });
    }
  }).catch(() => {});
});
