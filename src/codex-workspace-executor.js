'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodexAppServerClient } = require('./codex-app-server');
const { sha } = require('./unified-provenance');
const { normalizeMcpServers, checkBeforeExecute } = require('./agents');
const { resolveCodexCliLaunch, executable } = require('./codex-runtime-resolver');
const { executorFileIdentity } = require('./executor-file-identity');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

function validateCodexHome(value) {
  if (!value || typeof value.id !== 'string' || !/^[a-f0-9]{12}$/.test(value.id) || typeof value.path !== 'string' || !path.isAbsolute(value.path) ||
      typeof value.identity !== 'string' || !/^\d+:\d+$/.test(value.identity) ||
      value.credentialStore !== undefined && value.credentialStore !== 'file') fail('CODEX_HOME_INVALID', '请选择有效的 Codex 账号目录');
  let canonical, stat;
  try { canonical = fs.realpathSync(value.path); stat = fs.statSync(canonical); }
  catch (_) { fail('CODEX_HOME_CHANGED', 'Codex 账号目录已不可用，请重新接入'); }
  if (canonical !== value.path || !stat.isDirectory() || stat.uid !== process.getuid() || `${stat.dev}:${stat.ino}` !== value.identity) fail('CODEX_HOME_CHANGED', 'Codex 账号目录已变化，请重新接入');
  return { id: value.id, path: canonical, identity: value.identity, ...(value.credentialStore ? { credentialStore: value.credentialStore } : {}) };
}
function codexHomeEnvironment(base, home) {
  return require('./codex-home-servers').homeServerEnv(base, home);
}
function stableMcpIdentity(options) {
  const servers = normalizeMcpServers(options.mcpServers);
  const observation = options.appObservationSessionIdentity ? require('./app-observation-tools').appObservationSessionIdentity(options.appObservationSessionIdentity, servers.filter(s => s.name === 'app_observation')) : null;
  const settings = options.nativeSettingsSessionIdentity ? require('./native-settings-tools').nativeSettingsSessionIdentity(options.nativeSettingsSessionIdentity, servers.filter(s => s.name === 'openbot_settings')) : null;
  const phone = options.androidPhoneSessionIdentity ? require('./android-device-tools').androidPhoneSessionIdentity(options.androidPhoneSessionIdentity, servers.filter(s => s.name === 'android_phone')) : null;
  const computer = options.macComputerSessionIdentity ? require('./mac-computer-tools').macComputerSessionIdentity(options.macComputerSessionIdentity, servers.filter(s => s.name === 'openbot_computer')) : null;
  if (servers.some(s => s.name === 'openbot_computer') && !computer) fail('MAC_COMPUTER_AUTHORITY_REQUIRED', 'Mac 工具缺少本轮宿主会话授权');
  // Only a live host-branded lease can replace its exact, verified transport
  // with stable scope. Unbranded configurations retain their full fingerprint.
  return servers.map(s => s.name === 'app_observation' && observation ? observation : s.name === 'openbot_settings' && settings ? settings : s.name === 'android_phone' && phone ? phone : s.name === 'openbot_computer' && computer ? computer : s);
}
// Keep an explicit App Server binary; never rediscover another installation.
// Snapshot the paired helper and, when present, its same-bundle wrapper too.
function explicitRuntime(binary, env) {
  const launch = resolveCodexCliLaunch({ bin: binary, env });
  if (!launch) fail('CODEX_SOURCE_CHANGED', '指定的 Codex 执行程序已不可用，未切换其他安装');
  const components = [...launch.identityPaths];
  if (launch.helperPath && path.basename(path.dirname(launch.pathPrefix)) === 'codex-cli') {
    const wrapper = path.join(launch.pathPrefix, 'codex');
    if (executable(wrapper)) components.push(wrapper);
  }
  const identities = [...new Map(components.map(file => { const pin = executorFileIdentity(file); return [pin.path, pin]; })).values()]
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { env: launch.env, identities, pathPrefix: launch.pathPrefix };
}
// NativeSessionLink is the durable authority; this adapter owns only this turn's
// process. Reopening the app never sends a prompt or guesses a missing receipt.
async function runCodexWorkspaceTurn(options) {
  const { continuation, previousLink, bin, cwd, signal, beforeExecute, onSession, onDispatch, prompt, onPermission } = options;
  const explicit = options.codexHome !== undefined ? validateCodexHome(options.codexHome) : null;
  const authorization = require('./codex-plan-runtime').planRuntime(options.runtimeAuthorization, explicit);
  const runEnv = options.env || process.env;
  const requestedHome = explicit?.path || continuation?.home || runEnv.CODEX_HOME || path.join(os.homedir(), '.codex');
  if (explicit && continuation && (continuation.home !== explicit.path || continuation.homeIdentity !== explicit.identity)) fail('CODEX_SOURCE_CHANGED', 'Codex 接续账号目录不匹配');
  const home = fs.realpathSync(requestedHome), homeStat = fs.statSync(home), binary = fs.realpathSync(bin), binaryStat = fs.statSync(binary);
  if (!homeStat.isDirectory() || homeStat.uid !== process.getuid() || continuation && (home !== continuation.home || [homeStat.dev, homeStat.ino].join(':') !== continuation.homeIdentity)) fail('CODEX_SOURCE_CHANGED', 'Codex 来源目录已变化，请重新接入');
  const canonicalCwd = fs.realpathSync(cwd), cwdStat = fs.statSync(canonicalCwd);
  if (!cwdStat.isDirectory()) fail('CODEX_CWD_INVALID', '工作目录无效');
  const finalHomeEnv = explicit ? codexHomeEnvironment(runEnv, home) : { ...runEnv, CODEX_HOME: home };
  const runtime = explicitRuntime(binary, finalHomeEnv);
  const stableMcp = stableMcpIdentity(options);
  const environmentIdentity = sha({ home, identity: [homeStat.dev, homeStat.ino], binary, binaryIdentity: [binaryStat.dev, binaryStat.ino, binaryStat.size, binaryStat.mtimeMs], cwd,
    ...(runtime.identities.length > 1 ? { pairedRuntimeIdentity: runtime.identities } : {}),
    ...(explicit ? { homeId: explicit.id, cwdIdentity: [cwdStat.dev, cwdStat.ino], credentialStore: explicit.credentialStore || null } : {}),
    ...(authorization ? { authKind: authorization.authKind, authorizationIdentity: authorization.authorizationIdentity } : {}),
    ...(stableMcp.length ? { mcpServers: stableMcp } : {}) });
  if (previousLink && previousLink.nativeEnvironmentIdentity !== environmentIdentity) fail('CODEX_SESSION_ENVIRONMENT_CHANGED', 'Codex 执行程序、账号目录或项目目录已变化；未自动恢复，请重新建立接续');
  const guard = () => {
    if (signal?.aborted) fail('ABORTED', '已停止');
    checkBeforeExecute({ signal, beforeExecute });
    authorization?.guard();
    stableMcpIdentity(options); // Revalidate this turn's live tool authority before every dispatch.
    if (explicit) validateCodexHome(explicit);
    const currentRuntime = explicitRuntime(binary, finalHomeEnv);
    if (JSON.stringify(currentRuntime.identities) !== JSON.stringify(runtime.identities) || currentRuntime.pathPrefix !== runtime.pathPrefix)
      fail('CODEX_SOURCE_CHANGED', 'Codex 配套执行程序已变化，未切换其他安装');
    const current = fs.statSync(home), executable = fs.statSync(binary), currentCwd = fs.statSync(canonicalCwd);
    if (fs.realpathSync(bin) !== binary || fs.realpathSync(cwd) !== canonicalCwd || currentCwd.dev !== cwdStat.dev || currentCwd.ino !== cwdStat.ino || fs.realpathSync(requestedHome) !== home || current.dev !== homeStat.dev || current.ino !== homeStat.ino ||
        executable.dev !== binaryStat.dev || executable.ino !== binaryStat.ino || executable.size !== binaryStat.size || executable.mtimeMs !== binaryStat.mtimeMs) fail('CODEX_SOURCE_CHANGED', 'Codex 执行来源已变化');
  };
  guard();
  const client = new CodexAppServerClient({ bin: binary, cwd, env: runtime.env, beforeExecute: guard,
    credentialStore: explicit?.credentialStore, mcpServers: options.mcpServers, macComputerSessionIdentity: options.macComputerSessionIdentity, runtimeAuthorization: authorization,
    onStatus: options.onStatus,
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
    await onSession?.(evidence(attached));
    signal?.removeEventListener('abort', stopAttaching);
    const result = await client.runTurn({ text: prompt, signal, beforeExecute: guard, onDispatch,
      onDelta: options.onDelta, ...(options.effort ? { effort: options.effort } : {}) });
    guard();
    if (authorization && result.nativeTurnStatus === 'completed') authorization.markUsed();
    return evidence(result);
  } catch (error) {
    if (error.code === 'CODEX_THREAD_BUSY') error.message = '该会话正由另一处 Codex 持有。请使用原客户端继续，或返回历史创建分支；本次没有发送任务。';
    if (authorization && error.code === 'CODEX_TURN_FAILED') {
      const reason = error.nativeError;
      if (['usageLimitExceeded', 'sessionBudgetExceeded'].includes(reason?.code)) error.message = 'ChatGPT 订阅服务报告已达到使用限制。请在设置 → 应用连接 → Codex 多账号中打开“管理用量”查看；本次没有自动重试。';
      else if (reason?.code === 'rateLimitExceeded' || reason?.httpStatusCode === 429) error.message = 'ChatGPT 订阅请求暂时受限。请稍后手动重试，或在 Codex 多账号中打开“管理用量”查看。';
      else if (reason?.code === 'unauthorized' || reason?.httpStatusCode === 401) error.message = 'ChatGPT 授权未被服务接受。请在 Codex 多账号中重新登录后再试。';
      else error.message = 'ChatGPT 订阅请求失败，本次没有自动重试。请检查该 Home 的授权状态。';
    }
    if (authorization && ['CHATGPT_CONFIG_UNSAFE', 'CHATGPT_CONFIG_CHANGED'].includes(error.code)) error.message = '此 Home 或项目的 Codex 配置不符合订阅执行要求，或在检查后发生了变化；任务未发送。请检查配置后重试。';
    if (error.nativeEvidence?.sessionId) error.nativeEvidence = evidence(error.nativeEvidence);
    throw error;
  } finally { signal?.removeEventListener('abort', stopAttaching); await client.close(); }
}

module.exports = { runCodexWorkspaceTurn, validateCodexHome, codexHomeEnvironment };
