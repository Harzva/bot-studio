'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { createCodexHistoryAdapter } = require('./codex-history/index.cjs');
const { redactSecrets } = require('./agent-memory-migration');
const PROJECT_DIRECTORY_BUDGET_MS = 11000;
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
      else if (method === 'previewSources') result = { sources: adapter.previewSources() };
      else if (method === 'listSessionPreview') result = adapter.listSessionPreview(input.sourceId);
      else if (method === 'listProjects') result = await adapter.listProjects(input.sourceId);
      else if (method === 'listThreads') result = await adapter.listThreads(input.sourceId, { projectId: input.projectId ?? null, archived: input.archived ?? false, query: input.query || '', cursor: input.cursor, limit: input.limit || 30 });
      else if (method === 'readThread') result = await adapter.readThread(input.sourceId, input.threadId, { cursor: input.cursor, limit: input.limit || 30 });
      else if (method === 'inspectThread' && typeof adapter.inspectThread === 'function') result = await adapter.inspectThread(input.sourceId, input.threadId);
      else if (method === 'projectDirectories') result = adapter.projectDirectories(input.sourceIds, Date.now() + PROJECT_DIRECTORY_BUDGET_MS);
      else if (method === 'projectSessions' && typeof adapter.projectSessions === 'function') {
        result = adapter.projectSessions(input.cwd);
        for (const session of result.sessions) {
          session.title = redactSecrets(session.title).text
            .replace(/(?:\/(?:Users|Volumes|home|private\/var)\/|[A-Za-z]:\\(?:Users|Documents and Settings)\\)[^\r\n\t"'<>|`，。； )]+/gi, '[本机路径]')
            .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
            .trim().slice(0, 160) || 'Codex 会话';
        }
      } else if (method === 'resolveNativeThread' && typeof adapter.resolveNativeThread === 'function') {
        result = await adapter.resolveNativeThread(input.nativeThreadId);
      } else throw Object.assign(new Error('不支持的历史读取操作'), { code: 'CODEX_HISTORY_INVALID_REQUEST' });
      if (Buffer.byteLength(JSON.stringify(result)) > 8 * 1024 * 1024) throw Object.assign(new Error('本页历史过大，请减少分页大小'), { code: 'CODEX_HISTORY_PAGE_TOO_LARGE' });
      parentPort.postMessage({ id, result });
    } catch (error) {
      parentPort.postMessage({ id, error: { code: error.code || 'CODEX_HISTORY_FAILED', message: error.code?.startsWith('CODEX_HISTORY_') ? error.message : '无法读取智能体历史，请检查来源格式与状态' } });
    }
  }).catch(() => {});
});
