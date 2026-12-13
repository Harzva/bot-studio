'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodexAppServerClient } = require('./codex-app-server');
const { CodexAppServerHostManager } = require('./codex-appserver-host');
const { CodexThreadSessionPool } = require('./codex-session-pool');
const { sha } = require('./unified-provenance');
const { normalizeMcpServers, checkBeforeExecute } = require('./agents');
const { resolveCodexCliLaunch, executable } = require('./codex-runtime-resolver');
const { executorFileIdentity } = require('./executor-file-identity');
const { classifyContextOverflow, recoveryEvidence } = require('./context-recovery');
const { sameDevInoIdentity } = require('./fs-identity');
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
  // For openbot_mcp, strip volatile per-turn delegation tokens / ephemeral ports
  // so environmentIdentity remains stable across JSON/structuredClone and turns.
  const { stableOpenBotMcpIdentity } = require('./delegation-guard');
  return servers.map(s => s.name === 'app_observation' && observation ? observation : s.name === 'openbot_settings' && settings ? settings : s.name === 'android_phone' && phone ? phone : s.name === 'openbot_computer' && computer ? computer : s.name === 'openbot_mcp' ? stableOpenBotMcpIdentity(s, options.openbotMcpSessionIdentity) : s);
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
const safeWarmValue = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value);
function resolveSkillInputs(options = {}) {
  const hasExplicit = options.explicitCodexSkills !== undefined && options.explicitCodexSkills !== null;
  const hasSkills = options.skills !== undefined && options.skills !== null;
  if (hasExplicit && !Array.isArray(options.explicitCodexSkills)) fail('CODEX_INPUT_INVALID', '无效的显式技能参数');
  if (hasSkills && !Array.isArray(options.skills)) fail('CODEX_INPUT_INVALID', '无效的技能参数');
  if (hasExplicit && options.explicitCodexSkills.length > 0) return options.explicitCodexSkills;
  if (hasSkills && options.skills.length > 0) return options.skills;
  return [];
}
function resolveExtraSkillRoots(options = {}) {
  if (options.extraSkillRoots === undefined || options.extraSkillRoots === null) return [];
  if (!Array.isArray(options.extraSkillRoots)) fail('CODEX_INPUT_INVALID', '无效的技能目录参数');
  return options.extraSkillRoots;
}
function warmKeyFor(environmentIdentity, warmIdentity, skillManifestHash) {
  if (!warmIdentity || typeof warmIdentity !== 'object' || Array.isArray(warmIdentity)) return null;
  if (!['spaceId', 'threadId', 'botRefId', 'sessionIdentitySha256'].every(key => safeWarmValue(warmIdentity[key]))) return null;
  const resolvedSkillManifestHash = safeWarmValue(skillManifestHash)
    ? skillManifestHash
    : (safeWarmValue(warmIdentity.skillManifestHash) ? warmIdentity.skillManifestHash : null);
  return sha({
    environmentIdentity,
    warmIdentity: {
      spaceId: warmIdentity.spaceId,
      threadId: warmIdentity.threadId,
      botRefId: warmIdentity.botRefId,
      sessionIdentitySha256: warmIdentity.sessionIdentitySha256,
      ...(safeWarmValue(warmIdentity.configIdentity) ? { configIdentity: warmIdentity.configIdentity } : {}),
      ...(safeWarmValue(warmIdentity.settingsIdentity) ? { settingsIdentity: warmIdentity.settingsIdentity } : {}),
      ...(resolvedSkillManifestHash ? { skillManifestHash: resolvedSkillManifestHash } : {})
    }
  });
}
// Resolve every execution-identity input before either a connection or a warm
// key exists. The returned guard re-validates all mutable sources per dispatch.
function resolveCodexWorkspaceContext(options = {}) {
  const { continuation, previousLink, bin, cwd } = options;
  const isolatedWorkspaceOnly = options.isolatedWorkspaceOnly === true;
  const isolatedWorkspaceOrigin = isolatedWorkspaceOnly ? options.isolatedWorkspaceOrigin : undefined;
  let originStat;
  if (isolatedWorkspaceOrigin !== undefined) {
    try {
      originStat = fs.lstatSync(isolatedWorkspaceOrigin);
      if (!originStat.isDirectory() || fs.realpathSync(isolatedWorkspaceOrigin) !== isolatedWorkspaceOrigin) throw new Error();
    } catch (_) {
      fail('CODEX_ISOLATION_OPTIONS_INVALID', '隔离工作树的主仓库身份无效。');
    }
  }
  if (isolatedWorkspaceOnly && (continuation || options.runtimeAuthorization || options.onPermission || options.onUserInput ||
      resolveSkillInputs(options).length > 0 || resolveExtraSkillRoots(options).length > 0 ||
      normalizeMcpServers(options.mcpServers).length > 0)) {
    fail('CODEX_ISOLATION_OPTIONS_INVALID', '隔离工作树执行不可注入外部工具、技能或额外权限。');
  }
  const rawSkillHash = options.skillManifestHash !== undefined ? options.skillManifestHash : options.warmIdentity?.skillManifestHash;
  if (rawSkillHash !== undefined && rawSkillHash !== null && rawSkillHash !== '' && !safeWarmValue(rawSkillHash)) {
    fail('CODEX_INPUT_INVALID', '无效的技能清单摘要');
  }
  const explicit = options.codexHome !== undefined ? validateCodexHome(options.codexHome) : null;
  const authorization = require('./codex-plan-runtime').planRuntime(options.runtimeAuthorization, explicit);
  const runEnv = options.env || process.env;
  const requestedHome = explicit?.path || continuation?.home || runEnv.CODEX_HOME || path.join(os.homedir(), '.codex');
  if (explicit && continuation) {
    let explicitStat;
    try { explicitStat = fs.lstatSync(explicit.path, { bigint: true }); }
    catch (_) { fail('CODEX_SOURCE_CHANGED', 'Codex 接续账号目录不匹配'); }
    if (continuation.home !== explicit.path || !sameDevInoIdentity(continuation.homeIdentity, explicitStat)) {
      fail('CODEX_SOURCE_CHANGED', 'Codex 接续账号目录不匹配');
    }
  }
  let home, homeStat, homeLstat, binary, binaryStat;
  try {
    home = fs.realpathSync(requestedHome);
    homeStat = fs.statSync(home);
    homeLstat = fs.lstatSync(home, { bigint: true });
    binary = fs.realpathSync(bin);
    binaryStat = fs.statSync(binary);
  } catch (_) {
    fail('CODEX_SOURCE_CHANGED', 'Codex 来源目录或执行程序不可用，请重新接入');
  }
  if (!homeStat.isDirectory() || homeStat.uid !== process.getuid() ||
      continuation && (home !== continuation.home || !sameDevInoIdentity(continuation.homeIdentity, homeLstat))) {
    fail('CODEX_SOURCE_CHANGED', 'Codex 来源目录已变化，请重新接入');
  }
  let canonicalCwd, cwdStat;
  try {
    canonicalCwd = fs.realpathSync(cwd);
    cwdStat = fs.statSync(canonicalCwd);
  } catch (_) {
    fail('CODEX_CWD_INVALID', '工作目录不存在或不可访问');
  }
  if (!cwdStat.isDirectory()) fail('CODEX_CWD_INVALID', '工作目录无效');
  if (continuation?.vaultAgentConnectionId && (!['resume', 'fork'].includes(continuation.mode) || continuation.cwd !== canonicalCwd ||
      previousLink && previousLink.nativeSessionId !== continuation.nativeThreadId)) fail('CODEX_SOURCE_CHANGED', '原 Codex 会话或工作树已变化');
  const finalHomeEnv = explicit || continuation?.vaultAgentConnectionId
    ? codexHomeEnvironment(runEnv, home)
    : { ...runEnv, CODEX_HOME: home };
  const runtime = explicitRuntime(binary, finalHomeEnv);
  const stableMcp = stableMcpIdentity(options);
  const sharedIdentityFields = {
    ...(isolatedWorkspaceOnly ? { isolatedWorkspaceOnly: true } : {}),
    ...(originStat ? { isolatedWorkspaceOrigin, originInode: originStat.ino } : {}),
    ...(authorization ? { authKind: authorization.authKind, authorizationIdentity: authorization.authorizationIdentity } : {}),
    ...(continuation?.vaultAgentConnectionId ? { vaultAgentConnectionId: continuation.vaultAgentConnectionId } : {}),
    ...(stableMcp.length ? { mcpServers: stableMcp } : {})
  };
  const legacyEnvironmentIdentity = sha({
    home, identity: [homeStat.dev, homeStat.ino], binary, binaryIdentity: [binaryStat.dev, binaryStat.ino, binaryStat.size, binaryStat.mtimeMs], cwd,
    ...(runtime.identities.length > 1 ? { pairedRuntimeIdentity: runtime.identities } : {}),
    ...(explicit ? { homeId: explicit.id, cwdIdentity: [cwdStat.dev, cwdStat.ino], credentialStore: explicit.credentialStore || null } : {}),
    ...sharedIdentityFields
  });
  const stableEnvironmentIdentity = process.platform === 'darwin'
    ? sha({
        home, identity: [homeStat.ino], binary, binaryIdentity: [binaryStat.ino, binaryStat.size, binaryStat.mtimeMs], cwd,
        ...(runtime.identities.length > 1
          ? { pairedRuntimeIdentity: runtime.identities.map(({ dev, ...rest }) => rest) }
          : {}),
        ...(explicit ? { homeId: explicit.id, cwdIdentity: [cwdStat.ino], credentialStore: explicit.credentialStore || null } : {}),
        ...sharedIdentityFields
      })
    : legacyEnvironmentIdentity;
  let environmentIdentity = stableEnvironmentIdentity;
  if (previousLink) {
    if (previousLink.nativeEnvironmentIdentity === stableEnvironmentIdentity) {
      environmentIdentity = stableEnvironmentIdentity;
    } else if (process.platform === 'darwin' && previousLink.nativeEnvironmentIdentity === legacyEnvironmentIdentity) {
      environmentIdentity = previousLink.nativeEnvironmentIdentity;
    } else {
      fail('CODEX_SESSION_ENVIRONMENT_CHANGED', 'Codex 执行程序、账号目录或项目目录已变化；未自动恢复，请重新建立接续');
    }
  }
  const guard = () => {
    if (options.signal?.aborted) fail('ABORTED', '已停止');
    checkBeforeExecute({ signal: options.signal, beforeExecute: options.beforeExecute });
    authorization?.guard();
    stableMcpIdentity(options); // Revalidate this turn's live tool authority before every dispatch.
    if (explicit) validateCodexHome(explicit);
    if (originStat) {
      try {
        const currentOrigin = fs.lstatSync(isolatedWorkspaceOrigin);
        if (!currentOrigin.isDirectory() || currentOrigin.dev !== originStat.dev || currentOrigin.ino !== originStat.ino ||
            fs.realpathSync(isolatedWorkspaceOrigin) !== isolatedWorkspaceOrigin) throw new Error();
      } catch (_) {
        fail('CODEX_SOURCE_CHANGED', '隔离工作树的主仓库身份已变化。');
      }
    }
    const currentRuntime = explicitRuntime(binary, finalHomeEnv);
    if (JSON.stringify(currentRuntime.identities) !== JSON.stringify(runtime.identities) || currentRuntime.pathPrefix !== runtime.pathPrefix)
      fail('CODEX_SOURCE_CHANGED', 'Codex 配套执行程序已变化，未切换其他安装');
    let current, currentExecutable, currentCwd, liveBin, liveCwd, liveHome;
    try {
      current = fs.statSync(home);
      currentExecutable = fs.statSync(binary);
      currentCwd = fs.statSync(canonicalCwd);
      liveBin = fs.realpathSync(bin);
      liveCwd = fs.realpathSync(cwd);
      liveHome = fs.realpathSync(requestedHome);
    } catch (_) {
      fail('CODEX_SOURCE_CHANGED', 'Codex 执行来源已变化');
    }
    if (liveBin !== binary || liveCwd !== canonicalCwd || currentCwd.dev !== cwdStat.dev || currentCwd.ino !== cwdStat.ino ||
        liveHome !== home || current.dev !== homeStat.dev || current.ino !== homeStat.ino ||
        currentExecutable.dev !== binaryStat.dev || currentExecutable.ino !== binaryStat.ino ||
        currentExecutable.size !== binaryStat.size || currentExecutable.mtimeMs !== binaryStat.mtimeMs) fail('CODEX_SOURCE_CHANGED', 'Codex 执行来源已变化');
  };
  guard();
  // A project Thread can use the default Home (no explicit descriptor). It
  // still needs a stable, non-secret Home scope for warm capacity/invalidation.
  const homeId = explicit?.id || sha({ home, identity: [homeStat.dev, homeStat.ino] }).slice(0, 12);
  return {
    explicit, authorization, home, homePath: home, homeIdentity: [homeStat.dev, homeStat.ino].join(':'),
    homeId, binary, canonicalCwd, cwd: options.cwd, cwdStat,
    runtime, stableMcp, environmentIdentity, guard, isolatedWorkspaceOnly, isolatedWorkspaceOrigin,
    warmKey: isolatedWorkspaceOnly ? null : warmKeyFor(environmentIdentity, options.warmIdentity, options.skillManifestHash),
    mode: previousLink ? 'resume' : continuation?.mode || 'start',
    threadId: previousLink?.nativeSessionId || continuation?.nativeThreadId || null,
    previousLink: previousLink || null
  };
}
function permissionHandler(options, context) {
  return (params, operation) => options.onPermission?.({
    options: [{ optionId: 'accept', kind: 'allow_once' }],
    toolCall: { toolCallId: params.itemId, title: params.method === 'item/fileChange/requestApproval' ? 'Codex 请求修改文件' : 'Codex 请求运行命令',
      kind: params.method, locations: [{ command: params.command || null, cwd: params.cwd || context.cwd, reason: params.reason || null, grantRoot: params.grantRoot || null }] }
  }, operation);
}
function makeClient(options, context, transport, onMetric) {
  return new CodexAppServerClient({
    bin: context.binary, cwd: context.cwd, env: context.runtime.env, beforeExecute: context.guard,
    credentialStore: context.explicit?.credentialStore, mcpServers: options.mcpServers,
    nativeSettingsSessionIdentity: options.nativeSettingsSessionIdentity,
    macComputerSessionIdentity: options.macComputerSessionIdentity, runtimeAuthorization: context.authorization,
    onStatus: options.onStatus, ...(transport ? { transport } : {}), ...(onMetric ? { onMetric } : {}),
    isolatedWorkspaceOnly: context.isolatedWorkspaceOnly, isolatedWorkspaceOrigin: context.isolatedWorkspaceOrigin,
    onPermission: context.isolatedWorkspaceOnly ? undefined : permissionHandler(options, context),
    onUserInput: typeof options.onUserInput === 'function' ? options.onUserInput : null
  });
}
function evidence(context, result) {
  return { ...result, environmentIdentity: context.environmentIdentity, sessionEvidence: 'codex-app-server-thread-response',
    adapterState: { capabilities: { loadSession: true }, session: { id: result.sessionId } } };
}
function hostContext(options, context) {
  return {
    bin: context.binary, env: context.runtime.env,
    home: { id: context.homeId, path: context.homePath, identity: context.homeIdentity },
    cwd: context.canonicalCwd, credentialStore: context.explicit?.credentialStore,
    runtimeAuthorization: context.authorization, mcpServers: options.mcpServers
  };
}
async function chooseBackend(options, context) {
  const host = options.appServerHost || codexWarmRuntime().host;
  let probe = null;
  try { probe = await host.probe(hostContext(options, context)); }
  catch (_) { probe = { backend: 'direct', reason: 'probe-error' }; }
  if (probe.backend === 'daemon') {
    let daemon = null;
    try { daemon = await host.ensureDaemon(hostContext(options, context)); }
    catch (_) { daemon = null; }
    if (daemon) return { backend: 'proxy', transport: { backend: 'proxy', socketPath: daemon.socketPath },
      hostStarted: daemon.startedNow === true, hostReused: daemon.startedNow !== true, reason: probe.reason };
  }
  return { backend: 'direct', transport: null, hostStarted: true, hostReused: false, reason: probe?.reason || 'probe-error' };
}
// A model change must not create a second lock for the same native thread.
// Keep the pool key stable and record what the owning client actually attached.
const warmAttachments = new WeakMap();
function warmConfigIdentity(context) {
  // Compare metadata only. Never read the contents of user configuration.
  const files = new Set([path.join(context.home, 'config.toml'), '/etc/codex/config.toml', '/etc/codex/requirements.toml']);
  for (let dir = context.canonicalCwd; ; dir = path.dirname(dir)) {
    files.add(path.join(dir, '.codex/config.toml'));
    if (path.dirname(dir) === dir) break;
  }
  return sha([...files].map(file => {
    try {
      const s = fs.statSync(file, { bigint: true });
      return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw Object.assign(new Error('CODEX_SOURCE_CHANGED'), { code: 'CODEX_SOURCE_CHANGED', outcomeUnknown: false });
    }
  }));
}
function checkWarmAttachment(lease, context) {
  const { client, thread, nativeThreadId, environmentIdentity } = lease.session;
  const proof = warmAttachments.get(client);
  if (!proof || proof.key !== context.warmKey || lease.key !== context.warmKey ||
      environmentIdentity !== context.environmentIdentity || proof.id !== nativeThreadId ||
      thread?.threadId !== proof.id || thread.sessionId !== proof.id ||
      client.thread?.threadId !== proof.id || client.thread.sessionId !== proof.id ||
      (context.mode === 'resume' ? proof.id !== context.threadId :
        client.everDispatched || thread.sessionMode !== context.mode || thread.sourceThreadId !== context.threadId)) {
    throw Object.assign(new Error('CODEX_THREAD_IDENTITY_MISMATCH'), { code: 'CODEX_THREAD_IDENTITY_MISMATCH', outcomeUnknown: false });
  }
  if (thread.configuredModel !== proof.configuredModel || client.thread.configuredModel !== proof.configuredModel ||
      client.modelPinned !== proof.modelPinned) {
    throw Object.assign(new Error('CODEX_MODEL_SOURCE_MISMATCH'), { code: 'CODEX_MODEL_SOURCE_MISMATCH', outcomeUnknown: false });
  }
  return proof;
}
function warmCreate(options, context, { onMetric, onAttached, fresh = false } = {}) {
  const extraSkillRoots = resolveExtraSkillRoots(options);
  return async () => {
    const config = warmConfigIdentity(context);
    const selection = fresh ? { backend: 'direct', transport: null, hostStarted: true, hostReused: false }
      : await chooseBackend(options, context);
    const client = makeClient(options, context, selection.transport, onMetric);
    const abortClose = () => { client.close().catch(() => {}); };
    options.signal?.addEventListener('abort', abortClose, { once: true });
    try {
      context.guard();
      const attached = await client.attach({ mode: context.mode, ...(context.threadId ? { threadId: context.threadId } : {}),
        cwd: context.cwd, ...(options.model ? { model: options.model } : {}), expectedModelProvider: options.expectedModelProvider,
        ...(extraSkillRoots.length ? { extraSkillRoots } : {}) });
      context.guard();
      warmAttachments.set(client, { key: context.warmKey, id: attached.threadId, model: options.model || null,
        configuredModel: attached.configuredModel, modelPinned: client.modelPinned, config });
      onAttached?.({ detachAbort: () => options.signal?.removeEventListener('abort', abortClose) });
      return {
        client, thread: attached, backend: selection.backend,
        environmentIdentity: context.environmentIdentity,
        nativeThreadId: attached.threadId,
        createdEmptyThread: context.mode === 'start',
        hostStarted: selection.hostStarted, hostReused: selection.hostReused,
        close: () => client.close()
      };
    } catch (error) {
      options.signal?.removeEventListener('abort', abortClose);
      await client.close().catch(() => {});
      throw error;
    }
  };
}
async function prewarmCodexWorkspaceThread(options = {}) {
  if (!options.sessionPool || typeof options.sessionPool.warm !== 'function' || !options.warmIdentity) {
    fail('CODEX_WARM_UNAVAILABLE', '暖会话未启用');
  }
  const context = resolveCodexWorkspaceContext(options);
  if (!context.warmKey) fail('CODEX_WARM_UNAVAILABLE', '暖会话缺少固定执行身份');
  const result = await options.sessionPool.warm({
    key: context.warmKey, homeId: context.homeId, visible: options.visible === true,
    meta: { ...options.warmIdentity, botRefId: options.warmIdentity.botRefId,
      ...(typeof options.botId === 'string' ? { botId: options.botId } : {}) },
    create: warmCreate(options, context)
  });
  return {
    status: result.status,
    backend: result.backend || null,
    reused: result.reused === true,
    ...(result.status === 'skipped' ? {} : { threadId: context.threadId || null }),
    ...(result.reason ? { reason: result.reason } : {})
  };
}
// NativeSessionLink is the durable authority; this adapter owns only this turn's
// connection. Reopening the app never sends a prompt or guesses a missing receipt.
async function runCodexWorkspaceTurn(options = {}) {
  const { signal, onSession, onDispatch, prompt } = options;
  const extraSkillRoots = resolveExtraSkillRoots(options);
  const explicitSkills = resolveSkillInputs(options);
  const context = resolveCodexWorkspaceContext(options);
  const continuation = options.continuation || null;
  const previousLink = options.previousLink || null;
  const authorization = context.authorization;
  if (options.verifyFallbackAccount && (authorization || !options.codexHome || !options.model ||
      options.expectedModelProvider !== 'openai' || typeof options.verifyFallbackAccount !== 'function')) {
    fail('CODEX_MODEL_SOURCE_MISMATCH', '备用账号必须使用已确认的 Codex 模型和账号。');
  }
  const pool = options.sessionPool && typeof options.sessionPool.acquire === 'function' ? options.sessionPool : null;
  const hasPerTurnMcpToken = normalizeMcpServers(options.mcpServers).some(
    s => s.name === 'openbot_mcp' && s.env.some(e => e.name === 'OPENBOT_DELEGATION_TOKEN')
  );
  // A pinned provider needs fresh attach evidence before the prompt is sent.
  const usePool = !!(pool && context.warmKey && !hasPerTurnMcpToken && options.expectedModelProvider === undefined);
  let lease = null;
  let warmAbortCleanup = null;
  let client = null;
  try {
    if (usePool) {
      const acquire = fresh => pool.acquire({
        key: context.warmKey, homeId: context.homeId,
        expectedNativeThreadId: context.mode === 'resume' ? context.threadId : null,
        visible: options.visible !== false,
        meta: { ...options.warmIdentity, ...(typeof options.botId === 'string' ? { botId: options.botId } : {}) },
        create: warmCreate(options, context, {
          fresh, onMetric: (name, value) => lease?.note(name, value),
          onAttached: info => { warmAbortCleanup = info.detachAbort; }
        })
      });
      lease = await acquire(false);
      let proof = checkWarmAttachment(lease, context);
      const stale = () => proof.model !== (options.model || null) || proof.config !== warmConfigIdentity(context);
      if (lease.reused && stale()) {
        // Only reattach before admitting a prompt. A dispatched turn, even one
        // with an unknown outcome, never enters this path for a retry.
        await lease.release({ outcome: 'failed', bound: false });
        lease = null;
        context.guard();
        lease = await acquire(true);
        proof = checkWarmAttachment(lease, context);
      }
      client = lease.session.client;
      // A warm client outlives the turn that created it. Its constructor guard
      // and host callbacks must not stay bound to that first turn's
      // signal/runId/taskId. Execution identity (MCP/auth) still comes from the
      // warm key and is never rebound per turn.
      client.beforeExecute = context.guard;
      client.onPermission = permissionHandler(options, context);
      client.onUserInput = typeof options.onUserInput === 'function' ? options.onUserInput : null;
      client.onStatus = options.onStatus;
      let result;
      try {
        warmAbortCleanup?.(); warmAbortCleanup = null;
        client.guard();
        const checkSelection = () => {
          checkWarmAttachment(lease, context);
          if (stale() || (options.model && (proof.configuredModel !== options.model || !proof.modelPinned))) {
            throw Object.assign(new Error('CODEX_MODEL_SOURCE_MISMATCH'), { code: 'CODEX_MODEL_SOURCE_MISMATCH', outcomeUnknown: false });
          }
        };
        checkSelection();
        await onSession?.(evidence(context, lease.session.thread));
        result = await client.runTurn({ text: prompt, nativeSettingsSessionIdentity: options.nativeSettingsSessionIdentity,
          ...(explicitSkills.length ? { skills: explicitSkills } : {}),
          ...(extraSkillRoots.length ? { extraSkillRoots } : {}),
          signal, beforeExecute: context.guard, onDispatch, beforeTurnAdmission: options.beforeTurnAdmission,
          beforeTurnStart: () => { options.beforeTurnStart?.(); checkSelection(); },
          onDelta: options.onDelta, ...(typeof options.onNotification === 'function' ? { onNotification: options.onNotification } : {}), ...(options.effort ? { effort: options.effort } : {}) });
        context.guard();
        if (context.authorization && result.nativeTurnStatus === 'completed') context.authorization.markUsed();
      } finally {
        client.onUserInput = null;
      }
      await lease.release({ outcome: 'completed', bound: true });
      return evidence(context, result);
    }
    client = makeClient(options, context, null, null);
    // Stop also owns initialization/resume, before runTurn installs its own
    // interrupt handler. A stalled handshake must not hold app shutdown open.
    const stopAttaching = () => { client.close().catch(() => {}); };
    signal?.addEventListener('abort', stopAttaching, { once: true });
    try {
      context.guard();
      if (options.verifyFallbackAccount) {
        // Use the same App Server that will receive the turn. A directory
        // can keep its inode across a logout and sign-in to another account.
        options.verifyFallbackAccount((await client.readAccount()).account);
        context.guard();
      }
      const attached = await client.attach({ mode: context.mode, ...(context.threadId ? { threadId: context.threadId } : {}),
        cwd: context.cwd, ...(options.model ? { model: options.model } : {}),
        expectedModelProvider: options.expectedModelProvider,
        ...(extraSkillRoots.length ? { extraSkillRoots } : {}) });
      context.guard();
      // Commit the native binding before turn/start; an uncertain commit prevents
      // dispatch and remains inspectable through the existing Run outbox.
      await onSession?.(evidence(context, attached));
      signal?.removeEventListener('abort', stopAttaching);
      const result = await client.runTurn({ text: prompt, nativeSettingsSessionIdentity: options.nativeSettingsSessionIdentity,
        ...(explicitSkills.length ? { skills: explicitSkills } : {}),
        ...(extraSkillRoots.length ? { extraSkillRoots } : {}),
        signal, beforeExecute: context.guard, onDispatch, beforeTurnAdmission: options.beforeTurnAdmission,
        beforeTurnStart: options.beforeTurnStart,
        onDelta: options.onDelta, ...(typeof options.onNotification === 'function' ? { onNotification: options.onNotification } : {}), ...(options.effort ? { effort: options.effort } : {}) });
      context.guard();
      if (context.authorization && result.nativeTurnStatus === 'completed') context.authorization.markUsed();
      return evidence(context, result);
    } finally {
      signal?.removeEventListener('abort', stopAttaching);
    }
  } catch (error) {
    // A cancel that never wrote turn/start has a known terminal outcome even
    // though the adapter reports only the signal code.
    if (error.code === 'ABORTED' && error.outcomeUnknown === undefined &&
        (!client || client.everDispatched !== true)) error.outcomeUnknown = false;
    if (lease) {
      if (error.outcomeUnknown === true) await lease.release({ outcome: 'unknown', bound: true });
      else if (error.code === 'CODEX_THREAD_BUSY') {
        if (!(await pool.invalidate(context.warmKey, 'busy'))) pool.noteInvalidation('busy');
      }
      else if (error.code === 'ABORTED' || error.nativeTurnStatus === 'interrupted') await lease.release({ outcome: 'interrupted', bound: true });
      else if (error.code === 'CODEX_TURN_FAILED' && error.outcomeUnknown === false) {
        const healthy = client && client.closed !== true && !client.terminalError;
        await lease.release({ outcome: 'failed', bound: true, reusable: healthy });
      } else await lease.release({ outcome: 'failed', bound: false });
    } else if (usePool && error.code === 'CODEX_THREAD_BUSY') {
      // acquire() reported an already active lease. Reject this caller only:
      // invalidating the key here would close the first Turn's live client.
      pool.noteInvalidation('busy');
    }
    if (error.code === 'CODEX_THREAD_BUSY') error.message = '该会话正由另一处 Codex 持有。请使用原客户端继续，或返回历史创建分支；本次没有发送任务。';
    if (context.authorization && error.code === 'CODEX_TURN_FAILED') {
      const reason = error.nativeError;
      if (['usageLimitExceeded', 'sessionBudgetExceeded'].includes(reason?.code)) error.message = 'ChatGPT 订阅服务报告已达到使用限制。请在设置 → 应用连接 → Codex 多账号中打开“管理用量”查看；本次没有自动重试。';
      else if (reason?.code === 'rateLimitExceeded' || reason?.httpStatusCode === 429) error.message = 'ChatGPT 订阅请求暂时受限。请稍后手动重试，或在 Codex 多账号中打开“管理用量”查看。';
      else if (reason?.code === 'unauthorized' || reason?.httpStatusCode === 401) error.message = 'ChatGPT 授权未被服务接受，请在 Codex 多账号中重新登录后再试。';
      else error.message = 'ChatGPT 订阅请求失败，本次没有自动重试。请检查该 Home 的授权状态。';
    } else if (error.code === 'CODEX_TURN_FAILED') {
      const reason = error.nativeError;
      if (reason?.code === 'unauthorized' || reason?.httpStatusCode === 401 || reason?.httpStatusCode === 403) {
        error.message = `CODEX_TURN_FAILED：当前 Codex Home 未登录或登录已失效（HTTP ${reason?.httpStatusCode || 401}）。请点击下方「Codex」或会话顶部切换其他已登录的 Home 账号，或导入自定义 Home 目录。`;
      } else if (['usageLimitExceeded', 'sessionBudgetExceeded'].includes(reason?.code)) {
        error.message = 'CODEX_TURN_FAILED：当前 Codex Home 账号额度已用尽。请点击下方「Codex」切换其他 Codex Home 账号，或稍后再试。';
      } else if (reason?.code === 'rateLimitExceeded' || reason?.httpStatusCode === 429) {
        error.message = 'CODEX_TURN_FAILED：当前 Codex Home 请求触发限流（HTTP 429）。请稍后重试或切换其他 Codex Home 账号。';
      }
    }
    if (context.authorization && ['CHATGPT_CONFIG_UNSAFE', 'CHATGPT_CONFIG_CHANGED'].includes(error.code)) error.message = '此 Home 或项目的 Codex 配置不符合订阅执行要求，或在检查后发生了变化；任务未发送。请检查配置后重试。';
    if (error.nativeEvidence?.sessionId) error.nativeEvidence = evidence(context, error.nativeEvidence);
    const overflow = classifyContextOverflow(error, { transport: 'appserver', structured: error.nativeError,
      terminal: error.outcomeUnknown === false && ['failed', 'interrupted'].includes(error.nativeTurnStatus) });
    if (overflow.matched) {
      error.contextRecovery = recoveryEvidence(overflow, { transport: 'appserver', terminal: overflow.terminal,
        nextSessionMode: 'new-codex-thread', detached: false, persistence: 'not-needed',
        previousNativeSessionId: previousLink?.nativeSessionId || continuation?.nativeThreadId || null,
        nativeTurnId: error.nativeEvidence?.turnId || null, nativeTurnStatus: error.nativeTurnStatus || null });
      error.message = overflow.terminal
        ? '上下文超限，本轮未重放，记录已保留；原生接续是否失效以运行详情为准。'
        : '上下文可能超限，但结果未确认；未自动重放，也未切换原生接续。请先核对本轮记录。';
    }
    throw error;
  } finally {
    warmAbortCleanup?.();
    if (!usePool && client) await client.close();
  }
}

let warmRuntime = null;
function codexWarmRuntime() {
  if (!warmRuntime) {
    const host = new CodexAppServerHostManager();
    const pool = new CodexThreadSessionPool();
    warmRuntime = {
      host,
      pool,
      close: async () => {
        const current = warmRuntime;
        try {
          await pool.closeAll('app-quit');
          await host.stopAllOwned();
        } finally {
          host.close();
          if (warmRuntime === current) warmRuntime = null;
        }
      }
    };
  }
  return warmRuntime;
}

module.exports = { runCodexWorkspaceTurn, resolveCodexWorkspaceContext, prewarmCodexWorkspaceThread,
  codexWarmRuntime, validateCodexHome, codexHomeEnvironment };
