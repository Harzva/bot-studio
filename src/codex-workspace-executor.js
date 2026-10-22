'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodexAppServerClient } = require('./codex-app-server');
const { sha } = require('./unified-provenance');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

// NativeSessionLink is the durable authority; this adapter owns only this turn's
// process. Reopening the app never sends a prompt or guesses a missing receipt.
async function runCodexWorkspaceTurn(options) {
  const { continuation, previousLink, bin, cwd, signal, beforeExecute, onSession, onDispatch, prompt, onPermission } = options;
  const requestedHome = continuation?.home || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const home = fs.realpathSync(requestedHome), homeStat = fs.statSync(home), binary = fs.realpathSync(bin), binaryStat = fs.statSync(binary);
  if (!homeStat.isDirectory() || homeStat.uid !== process.getuid() || continuation && (home !== continuation.home || [homeStat.dev, homeStat.ino].join(':') !== continuation.homeIdentity)) fail('CODEX_SOURCE_CHANGED', 'Codex 来源目录已变化，请重新接入');
  const environmentIdentity = sha({ home, identity: [homeStat.dev, homeStat.ino], binary, binaryIdentity: [binaryStat.dev, binaryStat.ino, binaryStat.size, binaryStat.mtimeMs], cwd });
  if (previousLink && previousLink.nativeEnvironmentIdentity !== environmentIdentity) fail('CODEX_SESSION_ENVIRONMENT_CHANGED', 'Codex 执行程序、账号目录或项目目录已变化；未自动恢复，请重新建立接续');
  const guard = () => {
    if (signal?.aborted) fail('ABORTED', '已停止');
    beforeExecute();
    const current = fs.statSync(home), executable = fs.statSync(binary);
    if (fs.realpathSync(requestedHome) !== home || current.dev !== homeStat.dev || current.ino !== homeStat.ino ||
        executable.dev !== binaryStat.dev || executable.ino !== binaryStat.ino || executable.size !== binaryStat.size || executable.mtimeMs !== binaryStat.mtimeMs) fail('CODEX_SOURCE_CHANGED', 'Codex 执行来源已变化');
  };
  guard();
  const client = new CodexAppServerClient({ bin: binary, cwd, env: { ...process.env, CODEX_HOME: home }, beforeExecute: guard,
    onPermission: (params, operation) => onPermission?.({
      options: [{ optionId: 'accept', kind: 'allow_once' }],
      toolCall: { toolCallId: params.itemId, title: params.method === 'item/fileChange/requestApproval' ? 'Codex 请求修改文件' : 'Codex 请求运行命令',
        kind: params.method, locations: [{ command: params.command || null, cwd: params.cwd || cwd, reason: params.reason || null, grantRoot: params.grantRoot || null }] }
    }, operation) });
  const mode = previousLink ? 'resume' : continuation?.mode || 'start';
  const threadId = previousLink?.nativeSessionId || continuation?.nativeThreadId;
  const evidence = result => ({ ...result, environmentIdentity, sessionEvidence: 'codex-app-server-thread-response',
    adapterState: { capabilities: { loadSession: true }, session: { id: result.sessionId } } });
  // Stop also owns initialization/resume, before runTurn installs its own
  // interrupt handler. A stalled handshake must not hold app shutdown open.
  const stopAttaching = () => { client.close().catch(() => {}); };
  signal?.addEventListener('abort', stopAttaching, { once: true });
  try {
    guard();
    const attached = await client.attach({ mode, ...(threadId ? { threadId } : {}), cwd, ...(options.model ? { model: options.model } : {}) });
    guard();
    // Commit the native binding before turn/start; an uncertain commit prevents
    // dispatch and remains inspectable through the existing Run outbox.
    await onSession(evidence(attached));
    signal?.removeEventListener('abort', stopAttaching);
    const result = await client.runTurn({ text: prompt, signal, beforeExecute: guard, onDispatch,
      onDelta: options.onDelta, ...(options.effort ? { effort: options.effort } : {}) });
    return evidence(result);
  } catch (error) {
    if (error.code === 'CODEX_THREAD_BUSY') error.message = '该会话正由另一处 Codex 持有。请使用原客户端继续，或返回历史创建分支；本次没有发送任务。';
    if (error.nativeEvidence?.sessionId) error.nativeEvidence = evidence(error.nativeEvidence);
    throw error;
  } finally { signal?.removeEventListener('abort', stopAttaching); await client.close(); }
}

module.exports = { runCodexWorkspaceTurn };
