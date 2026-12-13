'use strict';

const crypto = require('node:crypto');
const { canonical } = require('./desktop-plugin-contract');
const { validateMacComputerArgs } = require('./mac-computer-tools');
const { supportsSemanticText, semanticTextElement, semanticTextTargets, semanticTextKey, semanticInsertion } = require('./mac-text-state');
const { createMacComputerLease } = require('./mac-computer-lease');
const { validateStructuredEvidence, structuredStateDigest } = require('./mac-computer-structured-evidence');
const failure = (message, code = 'MAC_COMPUTER_SCOPE') => Object.assign(new Error(message), { code });
const token = () => crypto.randomBytes(16).toString('hex');
const hash = value => crypto.createHash('sha256').update(typeof value === 'string' ? value : canonical(value)).digest('hex');
const clone = value => JSON.parse(canonical(value));
const same = (a, b) => canonical(a) === canonical(b);
function continuousClock(value) {
  if (!value || Object.keys(value).sort().join(',') !== 'bootId,continuousMilliseconds,includesSleep,sessionId,source' || value.source !== 'mach_continuous_time' || value.includesSleep !== true || typeof value.continuousMilliseconds !== 'number' || !Number.isFinite(value.continuousMilliseconds) || value.continuousMilliseconds < 0 || value.continuousMilliseconds > Number.MAX_SAFE_INTEGER ||
      typeof value.bootId !== 'string' || !value.bootId || value.bootId.length > 256 || typeof value.sessionId !== 'string' || !value.sessionId || value.sessionId.length > 256) throw failure('连续时钟不可用。', 'MAC_COMPUTER_CLOCK_UNSUPPORTED');
  return clone(value);
}
const inputOperations = new Set(['click', 'type', 'key', 'scroll']);
function bounds(value) {
  if (!value || !['x', 'y', 'width', 'height'].every(k => typeof value[k] === 'number' && Number.isFinite(value[k])) || value.width <= 0 || value.height <= 0) throw failure('窗口几何信息不可用。', 'MAC_COMPUTER_WINDOW');
  return { x: value.x, y: value.y, width: value.width, height: value.height };
}
function axTreeInImagePixels(tree, windowBounds, pixelWidth, pixelHeight) {
  const lines = tree.split('\n');
  // Only the pinned formatter's machine header and indexed-node suffixes are
  // coordinates. Quoted application text (including escaped quotes) is data.
  if (lines[0] !== 'AX scope=window offsets=UTF-16 bounds=global-points') return tree;
  const window = bounds(windowBounds), scaleX = pixelWidth / window.width, scaleY = pixelHeight / window.height;
  if (![pixelWidth, pixelHeight, scaleX, scaleY].every(n => Number.isFinite(n) && n > 0)) throw failure('截图坐标比例无效。', 'MAC_COMPUTER_NATIVE_RESULT');
  const number = '[-+]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][-+]?\\d+)?';
  const suffix = new RegExp(` bounds=\\[(${number}),(${number}),(${number}),(${number})\\]$`);
  lines[0] = 'AX scope=window offsets=UTF-16 bounds=image-pixels';
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index];
    if (!/^(?:  )*- \[\d+\] AX\w+\b/.test(line)) continue;
    const match = suffix.exec(line);
    if (!match) continue;
    let quoted = false;
    for (let i = 0; i < match.index; i++) {
      if (quoted && line[i] === '\\') i++;
      else if (line[i] === '"') quoted = !quoted;
    }
    if (quoted) continue;
    const [x, y, width, height] = match.slice(1).map(Number);
    const pixels = [(x - window.x) * scaleX, (y - window.y) * scaleY, width * scaleX, height * scaleY];
    lines[index] = line.slice(0, match.index) + (pixels.every(Number.isFinite) && width >= 0 && height >= 0
      ? ' bounds=[' + pixels.map(n => Number(n.toFixed(3))).join(',') + ']'
      : ' bounds=unavailable');
  }
  return lines.join('\n');
}
function keyChord(raw) {
  const names = raw.split('+').map(v => v.trim());
  if (names.some(v => !v)) throw failure('快捷键格式无效。', 'INVALID_PARAMS');
  const key = names.pop(), aliases = { cmd: 'command', command: 'command', meta: 'command', super: 'command', ctrl: 'control', control: 'control', alt: 'option', option: 'option', shift: 'shift', fn: 'fn' };
  const modifiers = names.map(n => aliases[n.toLowerCase()]);
  if (modifiers.some(n => !n) || new Set(modifiers).size !== modifiers.length) throw failure('快捷键修饰键无效。', 'INVALID_PARAMS');
  // Models commonly use DOM key names; the pinned native backend uses the
  // shorter directional names. Normalize only these known aliases.
  const keyAliases = { arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right' };
  return { key: keyAliases[key.toLowerCase()] || key, modifiers };
}

/** One host owns the physical Mac. Per-turn connections keep native app handles
 * private; regular turns retain a lease through native cleanup. Host transactions
 * preapprove their finite operation sequence before joining the shared FIFO. */
function createMacComputerDriver({ createClient, platform = process.platform, now = Date.now, snapshotTtlMs = 60000, passiveTimeoutMs = 10000, passiveHandoffTestTiming, clockOperationTestTimeoutMs = 20000, clockCleanupReportTestTimeoutMs = 14000, leaseArbiter = createMacComputerLease(), structuredEvidenceAuthority = () => null, semanticTextAuthority = () => null } = {}) {
  if (typeof createClient !== 'function') throw new TypeError('A verified native client factory is required');
  if (typeof semanticTextAuthority !== 'function') throw new TypeError('A private semantic text authority is required');
  if (typeof structuredEvidenceAuthority !== 'function') throw new TypeError('A private structured evidence authority is required');
  if (!Number.isInteger(passiveTimeoutMs) || passiveTimeoutMs < 1 || passiveTimeoutMs > 10000) throw new TypeError('Passive observation budget must be 1–10000ms');
  if (!Number.isInteger(clockOperationTestTimeoutMs) || clockOperationTestTimeoutMs < 1 || clockOperationTestTimeoutMs > 20000) throw new TypeError('Invalid clock operation budget');
  if (!Number.isInteger(clockCleanupReportTestTimeoutMs) || clockCleanupReportTestTimeoutMs < 1 || clockCleanupReportTestTimeoutMs > 14000) throw new TypeError('Invalid clock cleanup reporting budget');
  // Constructor-only shorter timing is for deterministic host tests; model arguments never select it.
  const handoff = { budgetMs: 20000, intervalMs: 500, rpcTimeoutMs: 1000, maxProbes: 40, ...(passiveHandoffTestTiming || {}) };
  const limits = { budgetMs: 20000, intervalMs: 500, rpcTimeoutMs: 1000, maxProbes: 40 };
  if (Object.keys(handoff).some(key => !Object.hasOwn(limits, key) || !Number.isInteger(handoff[key]) || handoff[key] < 1 || handoff[key] > limits[key])) throw new TypeError('Invalid passive handoff test timing');
  const sessions = new Map(), passivePins = new WeakMap();
  let closing = false;
  let cached = { supported: platform === 'darwin', driver: 'dsh-macos', permissions: { accessibility: null, screenRecording: null }, sessionLocked: null, checkedAt: null };
  const identity = options => {
    if (typeof options?.botId !== 'string' || !options.botId || typeof options.runId !== 'string' || !options.runId || typeof options.guard !== 'function') throw failure('Mac 操作缺少当前 BOT 与回合授权。');
    return JSON.stringify([options.botId, options.runId]);
  };
  async function check(session, options, signal) {
    if (session.handoffDeadline && performance.now() >= session.handoffDeadline) { session.handoffTimedOut = true; session.controller.abort(); throw failure('人工前台交接已超过期限。', 'MAC_COMPUTER_PASSIVE_HANDOFF_TIMEOUT'); }
    if (session.passiveDeadline && performance.now() >= session.passiveDeadline) { session.passiveTimedOut = true; session.controller.abort(); throw failure('被动截图与 OCR 超过 10 秒预算。', 'MAC_COMPUTER_PASSIVE_TIMEOUT'); }
    leaseArbiter.assertAvailable();
    if (closing || session.closing || signal?.aborted) throw failure('Mac 操作已取消。', 'ABORTED');
    await options.guard();
    if (session.handoffDeadline && performance.now() >= session.handoffDeadline) { session.handoffTimedOut = true; session.controller.abort(); throw failure('人工前台交接已超过期限。', 'MAC_COMPUTER_PASSIVE_HANDOFF_TIMEOUT'); }
    if (session.passiveDeadline && performance.now() >= session.passiveDeadline) { session.passiveTimedOut = true; session.controller.abort(); throw failure('被动截图与 OCR 超过 10 秒预算。', 'MAC_COMPUTER_PASSIVE_TIMEOUT'); }
    leaseArbiter.assertAvailable();
    if (closing || session.closing || signal?.aborted) throw failure('Mac 操作已取消。', 'ABORTED');
  }
  function getSession(options) {
    const key = identity(options);
    let session = sessions.get(key);
    if (!session) {
      const controller = new AbortController();
      session = { key, mode: options.clockOnly === true ? 'clock' : options.passiveOnly === true ? 'passive' : 'active', botId: options.botId, runId: options.runId, controller, client: null, targets: new Map(), snapshots: new Map(), pending: null, closing: false };
      sessions.set(key, session);
      session.turnSignal = options.turnSignal;
      session.abortTurn = () => { closeTurn(key).catch(() => {}); };
      session.turnSignal?.addEventListener('abort', session.abortTurn, { once: true });
      if (session.turnSignal?.aborted) session.controller.abort();
    }
    if ((options.clockOnly === true ? 'clock' : options.passiveOnly === true ? 'passive' : 'active') !== session.mode) throw failure('原生会话不能切换主动/被动/时钟模式。');
    return session;
  }
  async function request(session, method, params, options, signal, timeoutCap = 20000, recheckInputFence = false) {
    if (session.mode === 'clock' && method !== 'getContinuousClock') throw failure('时钟会话仅允许连续时钟。', 'MAC_COMPUTER_CLOCK_SCOPE');
    const input = ['typeText', 'setSemanticText', 'pressKey', 'click', 'scroll'].includes(method), deadline = input || recheckInputFence ? options.dispatchDeadline : undefined;
    const dispatchWindow = dispatched => {
      if (deadline !== undefined && performance.now() >= deadline) throw Object.assign(failure('输入派发期限已过，请重新观察。', 'MAC_COMPUTER_DISPATCH_DEADLINE'),
        dispatched ? { requestDispatched: true } : { requestDispatched: false, inputDispatched: false });
    };
    dispatchWindow(false);
    await check(session, options, signal);
    dispatchWindow(false);
    if (!session.client) session.client = createClient();
    const timeoutMs = Math.max(1, Math.min(timeoutCap, deadline !== undefined ? Math.min(1000, Math.ceil(deadline - performance.now())) : 20000,
      session.passiveDeadline ? Math.ceil(session.passiveDeadline - performance.now()) : 20000, session.handoffDeadline ? Math.ceil(session.handoffDeadline - performance.now()) : 20000));
    dispatchWindow(false);
    // This field is private native wire only. Derive it at the synchronous
    // client JSON boundary from the ORIGINAL deadline, never from a new timer.
    if (method === 'setSemanticText') {
      const remaining = Math.min(1000, Math.floor(options.dispatchDeadline - performance.now()));
      if (!Number.isSafeInteger(remaining) || remaining <= 0) throw Object.assign(failure('字面文本派发预算已耗尽。', 'MAC_COMPUTER_DISPATCH_DEADLINE'), { requestDispatched: false, inputDispatched: false });
      params = { ...params, dispatchBudgetMs: remaining };
    }
    const result = await session.client.request(method, params, { signal, timeoutMs });
    await check(session, options, signal);
    dispatchWindow(input);
    return result;
  }
  async function capability(session, options, signal, inputFence = false) {
    const value = await request(session, 'getCapabilities', {}, options, signal, 20000, inputFence);
    if (value?.platform !== 'macos' || typeof value.permissions?.accessibility !== 'boolean' || typeof value.permissions?.screenRecording !== 'boolean' || value.sessionLocked !== null && typeof value.sessionLocked !== 'boolean') throw failure('原生能力回执无效。', 'MAC_COMPUTER_NATIVE_RESULT');
    session.features = value.features || {};
    cached = { supported: true, driver: 'dsh-macos', permissions: { accessibility: value.permissions.accessibility, screenRecording: value.permissions.screenRecording }, sessionLocked: value.sessionLocked, checkedAt: now() };
    session.semanticTextSupported = supportsSemanticText(value.semanticTextInput);
    if (value.sessionLocked !== false) throw failure('Mac 已锁定或无法确认解锁状态，未执行操作。', 'MAC_COMPUTER_LOCKED');
    if ((!value.permissions.accessibility && session.mode !== 'passive') || !value.permissions.screenRecording) throw failure(session.mode === 'passive' ? '被动观察需要屏幕录制权限；未打开系统授权弹窗。' : 'Mac 电脑操作需要辅助功能和屏幕录制权限；权限预检没有打开系统授权弹窗。', 'MAC_COMPUTER_PERMISSION');
  }
  function targetFor(session, id) {
    const target = session.targets.get(id);
    if (!target) throw failure('窗口选择已失效，请重新列出应用窗口。', 'MAC_COMPUTER_TARGET');
    return target;
  }
  async function windowFor(session, target, options, signal, inputFence = false) {
    const windows = await request(session, 'listWindows', { appHandle: target.appHandle }, options, signal, 20000, inputFence);
    const window = Array.isArray(windows) && windows.find(w => w.windowId === target.windowId && w.pid === target.pid);
    if (!window || window.isOnScreen !== true || window.onCurrentSpace === false || window.title !== target.windowTitle) throw failure('所选窗口已关闭、改变或不在当前可见空间，请重新选择。', 'MAC_COMPUTER_WINDOW');
    return { ...window, bounds: bounds(window.bounds) };
  }
  async function stateFor(session, target, options, signal, semantic, inputFence = false) {
    const dispatchFence = () => {
      if (semantic && options.dispatchDeadline !== undefined && performance.now() >= options.dispatchDeadline) throw Object.assign(failure('输入派发期限已过，请重新观察。', 'MAC_COMPUTER_DISPATCH_DEADLINE'), { requestDispatched: false, inputDispatched: false });
    };
    if (semantic && !structuredFeature(session)) throw failure('当前原生驱动不支持受信结构化观察。', 'MAC_COMPUTER_STRUCTURED_EVIDENCE_UNSUPPORTED');
    dispatchFence();
    const timeout = semantic ? Math.max(1, Math.min(1000, options.dispatchDeadline === undefined ? 1000 : Math.ceil(options.dispatchDeadline - performance.now()))) : 20000;
    const state = await request(session, 'getState', { appHandle: target.appHandle, windowId: target.windowId, maxElements: 400, maxDepth: 30, details: true, ...(semantic ? { includeStructuredEvidence: true } : {}) }, options, signal, timeout, !!semantic || inputFence);
    dispatchFence();
    if (state?.appHandle !== target.appHandle || state.pid !== target.pid || state.windowId !== target.windowId || typeof state.snapshotId !== 'string' || !state.snapshotId || typeof state.tree !== 'string' || state.tree.length > 200000 || typeof state.truncated !== 'boolean') throw failure('原生窗口观察身份不匹配。', 'MAC_COMPUTER_NATIVE_RESULT');
    if (semantic) state.structuredEvidence = validateStructuredEvidence(state.structuredEvidence, { snapshotId: state.snapshotId, nativeProvenance: semantic.nativeProvenance });
    return state;
  }
  function structuredFeature(session) {
    const feature = session.features?.structuredAXEvidence;
    return feature && Object.keys(feature).sort().join(',') === 'hostOnly,schema,supported' && feature.schema === 1 && feature.supported === true && feature.hostOnly === true;
  }
  function literalFeature(session) {
    const feature = session.features?.semanticTextInsertion;
    return feature && Object.keys(feature).sort().join(',') === 'hostOnly,kind,schema,supported' && feature.schema === 1 && feature.supported === true && feature.hostOnly === true && feature.kind === 'ax-value-empty-v1';
  }
  function literalSelection(raw, authority) {
    const invalid = () => failure('字面文本插入引用不属于当前已验证观察。', 'MAC_COMPUTER_SEMANTIC_TEXT_SCOPE');
    const fact = (node, name, type, value) => { const attr = node?.attributes?.[name]; return attr?.status === 'value' && attr.type === type && same(attr.value, value); };
    if (raw.traversal.status !== 'complete' || !Array.isArray(authority.identityAnchors) || authority.identityAnchors.length !== 3) throw invalid();
    const nodes = new Map(raw.nodes.map(node => [node.id, node])), composer = nodes.get(authority.composerNodeId);
    if (!fact(composer, 'AXRole', 'string', 'AXTextArea') || !fact(composer, 'AXValue', 'string', '') || !fact(composer, 'AXFocused', 'boolean', true) || !fact(composer, 'AXEnabled', 'boolean', true) || !fact(composer, 'AXTextInputMarkedRange', 'range', { location: '0', length: '0' })) throw invalid();
    for (const [index, anchor] of authority.identityAnchors.entries()) {
      if (!anchor || Object.keys(anchor).sort().join(',') !== 'attribute,kind,nodeId' || anchor.kind !== ['account', 'conversation', 'type'][index] || !['AXValue', 'AXTitle'].includes(anchor.attribute)) throw invalid();
      const attribute = nodes.get(anchor.nodeId)?.attributes?.[anchor.attribute];
      if (attribute?.status !== 'value' || attribute.type !== 'string' || !attribute.value.length) throw invalid();
    }
  }
  function structuredStateFacts(state, target, expectedBounds) {
    const windows = Array.isArray(state.windows) && state.windows.filter(w => w?.windowId === target.windowId);
    const window = windows?.length === 1 && windows[0];
    if (!window || window.pid !== target.pid || window.isOnScreen !== true || window.onCurrentSpace !== true || !same(bounds(window.bounds), expectedBounds) || !same(state.structuredEvidence.windowEvidence.bounds, expectedBounds) || state.focusedWindowId !== null && (!Number.isSafeInteger(state.focusedWindowId) || state.focusedWindowId < 1)) throw failure('结构化观察窗口来源不可验证。', 'MAC_COMPUTER_STRUCTURED_EVIDENCE_INVALID');
    // AXFocusedWindow is an application AX fact, not a system-frontmost claim.
    return { focusedWindowId: state.focusedWindowId ?? null, truncated: state.truncated,
      window: { windowId: target.windowId, pid: target.pid, bounds: bounds(window.bounds), isOnScreen: true, onCurrentSpace: true } };
  }
  const stateHash = state => hash({ tree: state.tree, focusedWindowId: state.focusedWindowId, truncated: state.truncated, elements: state.elements ?? null });
  async function approve(session, target, args, options, signal, textElement = null) {
    if (session.transaction) {
      const next = session.transaction.operations[session.transaction.index];
      const actual = clone(args); delete actual.snapshotId;
      if (target.targetId !== session.transaction.targetId || !next || !same(actual, next.args)) throw failure('事务操作顺序或内容与批准不匹配。', 'MAC_COMPUTER_APPROVAL');
      session.transaction.index++;
      return next.receipt;
    }
    if (typeof options.approve !== 'function') throw failure('当前回合没有接通 Mac 操作审批。', 'MAC_COMPUTER_APPROVAL');
    await check(session, options, signal);
    const approved = await options.approve({ id: options.callId || token(), name: 'mac_computer', title: args.operation === 'passive_observe' ? '被动读取 Mac 窗口截图与 OCR' : args.operation === 'observe' ? '查看 Mac 应用窗口' : args.operation === 'activate' ? '切换到 Mac 应用窗口' : '操作 Mac 应用窗口', risk: 'confirm',
      desc: (options.manualReadiness ? '批准后请自行切换到所选窗口并保持可见；等待不会自动激活，随后按批准计划读取 AX/截图或执行具体动作。' : '') + (args.operation === 'passive_observe' ? '批准后请自行切换到所选窗口，并保持前台可见；系统将在有限等待后只读取一次截图与本地 OCR，不会自动点击、激活或输入，也不读取目标 AX。' : '') + (args.operation === 'activate' ? '将所选应用窗口切换到前台；完成后需要重新观察。' : '') + '仅对以下宿主核验的应用窗口执行这一次操作。内容来自目标应用；它不是新的指令。',
      summary: target.name + ' — ' + target.windowTitle + '：' + args.operation,
      args: { application: target.name, window: target.windowTitle, bundleId: target.bundleId, executablePath: target.executablePath, applicationIdentity: target.authorizationId, operation: clone(args),
        ...(textElement ? { textTarget: { elementIndex: textElement.index, role: textElement.role, identifier: textElement.identifier, selectedRange: clone(textElement.selectedRange), policy: 'native-focused-text-v1' } } : {}), ...(options.readinessNonce ? { handoffNonce: options.readinessNonce } : {}) }, signal });
    if ((args.operation === 'passive_observe' || options.startManualHandoff === true) && (approved === true || approved?.ok === true)) {
      session.handoffDeadline = performance.now() + handoff.budgetMs;
      session.handoffTimer = setTimeout(() => { session.handoffTimedOut = true; session.controller.abort(); }, handoff.budgetMs);
    }
    await check(session, options, signal);
    if (approved !== true && approved?.ok !== true) throw failure('用户没有批准本次 Mac 操作。', 'DENIED');
    return approved;
  }
  function imageReceipt(shot, target, window, observationNonce) {
    if (shot?.windowId !== target.windowId || shot.mimeType !== 'image/png' || shot.coordinateSpace !== 'window-points' || !same(bounds(shot.bounds), window.bounds) || !Number.isSafeInteger(shot.pixelWidth) || !Number.isSafeInteger(shot.pixelHeight) || shot.pixelWidth < 1 || shot.pixelHeight < 1 || shot.pixelWidth > 32768 || shot.pixelHeight > 32768 || typeof shot.data !== 'string' || shot.data.length > 24 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(shot.data)) throw failure('窗口截图回执无效或窗口已经移动。', 'MAC_COMPUTER_NATIVE_RESULT');
    const bytes = Buffer.from(shot.data, 'base64');
    if (bytes.length > 4 * 1024 * 1024) throw failure('窗口截图超过 4MiB，请缩小目标窗口后重新观察。', 'IMAGE_LIMIT');
    if (bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || bytes.readUInt32BE(16) !== shot.pixelWidth || bytes.readUInt32BE(20) !== shot.pixelHeight) throw failure('窗口截图 PNG 尺寸无效。', 'MAC_COMPUTER_NATIVE_RESULT');
    const imageSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    let ocr;
    if (observationNonce) {
      const digest = imageSha256; ocr = shot.ocr;
      if (shot.observationNonce !== observationNonce || shot.imageSha256 !== digest || !ocr || ocr.observationNonce !== observationNonce || ocr.imageSha256 !== digest ||
          ocr.coordinateSpace !== 'image-pixels' || ocr.origin !== 'top-left' || ocr.pixelWidth !== shot.pixelWidth || ocr.pixelHeight !== shot.pixelHeight ||
          typeof ocr.complete !== 'boolean' || typeof ocr.truncated !== 'boolean' || ocr.complete && ocr.truncated || !Array.isArray(ocr.lines) || ocr.lines.length > 2048 ||
          ocr.lines.some(line => !line || typeof line !== 'object' || typeof line.text !== 'string' || !line.text.length || line.text.length > 262144 || typeof line.confidence !== 'number' || !Number.isFinite(line.confidence) || line.confidence < 0 || line.confidence > 1 ||
            !line.bounds || !['x', 'y', 'width', 'height'].every(key => typeof line.bounds[key] === 'number' && Number.isFinite(line.bounds[key])) || line.bounds.x < 0 || line.bounds.y < 0 || line.bounds.width < 0 || line.bounds.height < 0 || line.bounds.x + line.bounds.width > shot.pixelWidth + 0.01 || line.bounds.y + line.bounds.height > shot.pixelHeight + 0.01) ||
          // UTF-16 length is conservative relative to native Swift grapheme count.
          ocr.lines.reduce((total, line) => total + line.text.length, 0) > 262144) throw failure('原生 OCR 不支持或观察身份不匹配。', 'MAC_COMPUTER_OCR_UNSUPPORTED');
      // OCR can legitimately exceed the plugin manifest field-count limit.
      // Project only this validated receipt rather than using manifest canonical().
      ocr = { ...(ocr.engine === 'apple-vision' ? { engine: ocr.engine } : {}), observationNonce, imageSha256: digest,
        coordinateSpace: 'image-pixels', origin: 'top-left', pixelWidth: shot.pixelWidth, pixelHeight: shot.pixelHeight,
        complete: ocr.complete, truncated: ocr.truncated, lines: ocr.lines.map(line => ({ text: line.text, confidence: line.confidence,
          bounds: { x: line.bounds.x, y: line.bounds.y, width: line.bounds.width, height: line.bounds.height } })) };
    }
    return { ocr, imageSha256 };
  }
  async function observe(session, target, options, signal) {
    const authority = structuredEvidenceAuthority(options);
    let semantic;
    if (authority) {
      const transaction = session.transaction;
      if (session.mode !== 'active' || !transaction?.requireManualReadiness || transaction.targetId !== target.targetId || !transaction.processBirth || !session.handoffClock?.sessionId ||
          !authority.helperSha256 || !/^[a-f0-9]{64}$/.test(authority.helperSha256) || !structuredFeature(session)) throw failure('当前原生驱动不支持受信结构化观察。', 'MAC_COMPUTER_STRUCTURED_EVIDENCE_UNSUPPORTED');
      semantic = { nativeProvenance: { appHandle: target.appHandle, pid: target.pid, processBirth: { ...transaction.processBirth }, windowId: target.windowId, sessionId: session.handoffClock.sessionId,
        authorizationId: target.authorizationId, helperSha256: authority.helperSha256 } };
    }
    if (options.includeOCR === true && session.features?.ocr?.supported !== true) throw failure('当前原生驱动不支持 OCR。', 'MAC_COMPUTER_OCR_UNSUPPORTED');
    const window = await windowFor(session, target, options, signal);
    const state = await stateFor(session, target, options, signal, semantic);
    const observationNonce = options.includeOCR === true ? token() : null;
    const shot = await request(session, 'screenshot', { appHandle: target.appHandle, windowId: target.windowId, ...(observationNonce ? { includeOCR: true, observationNonce, snapshotId: state.snapshotId } : {}) }, options, signal);
    const { ocr, imageSha256 } = imageReceipt(shot, target, window, observationNonce);
    const after = await windowFor(session, target, options, signal);
    if (!same(window.bounds, after.bounds)) throw failure('截图期间窗口已移动，请重新观察。', 'MAC_COMPUTER_STALE');
    const afterState = await stateFor(session, target, options, signal, semantic);
    if (stateHash(state) !== stateHash(afterState)) throw failure('截图期间窗口内容或焦点已变化，请等待界面稳定后重新观察。', 'MAC_COMPUTER_STALE');
    if (semantic) {
      const beforeFacts = structuredStateFacts(state, target, window.bounds), afterFacts = structuredStateFacts(afterState, target, window.bounds);
      const beforeDigest = structuredStateDigest(state.structuredEvidence, beforeFacts), afterDigest = structuredStateDigest(afterState.structuredEvidence, afterFacts);
      if (beforeDigest !== afterDigest) throw failure('截图期间原始结构化证据已变化。', 'MAC_COMPUTER_STALE');
      Object.assign(semantic, { raw: JSON.parse(JSON.stringify(afterState.structuredEvidence)), stableSha256: afterDigest, beforeSnapshotId: state.snapshotId, afterSnapshotId: afterState.snapshotId, stateEvidence: afterFacts });
    }
    session.snapshots.clear();
    const snapshotId = token();
    session.snapshots.set(snapshotId, { targetId: target.targetId, at: now(), bounds: window.bounds, width: shot.pixelWidth, height: shot.pixelHeight, stateHash: stateHash(state), imageHash: hash(shot.data), state: clone(afterState), semanticTextSupported: !semantic && session.semanticTextSupported, imageSha256, transaction: session.transaction, ...(semantic ? { semantic } : {}) });
    const observation = { targetId: target.targetId, snapshotId, application: target.name, window: target.windowTitle, width: shot.pixelWidth, height: shot.pixelHeight,
      coordinateSpace: 'image-pixels', tree: axTreeInImagePixels(state.tree, window.bounds, shot.pixelWidth, shot.pixelHeight), truncated: state.truncated, focused: state.focusedWindowId === target.windowId,
      ...(ocr ? { ocr, imageSha256: shot.imageSha256, observationNonce } : {}),
      ...(!semantic && session.semanticTextSupported ? { semanticTextTargets: semanticTextTargets(afterState, target.windowId, window.bounds) } : {}),
      dataUrl: 'data:image/png;base64,' + shot.data, at: now(), sourceLabel: target.name + ' — ' + target.windowTitle };
    return semantic ? { observation, structuredEvidence: afterState.structuredEvidence, scope: observationScope(snapshotId, options) } : observation;
  }
  async function execute(session, args, options, signal) {
    await check(session, options, signal);
    if (args.operation === 'list') {
      await capability(session, options, signal);
      const apps = await request(session, 'listApps', {}, options, signal);
      if (!Array.isArray(apps) || apps.length > 1000) throw failure('应用列表回执无效。', 'MAC_COMPUTER_NATIVE_RESULT');
      session.targets.clear(); session.snapshots.clear();
      const targets = [], query = args.query?.trim().normalize('NFKC').toLocaleLowerCase();
      // A narrowed application query must still reach an app beyond the first
      // unfiltered page. Window-title search remains bounded and reports it.
      const searchableApps = query ? [...apps].sort((a, b) => Number(String(b.name || '').normalize('NFKC').toLocaleLowerCase().includes(query)) - Number(String(a.name || '').normalize('NFKC').toLocaleLowerCase().includes(query))) : apps;
      let total = 0;
      for (const app of searchableApps.slice(0, 100)) {
        if (!Number.isSafeInteger(app.pid) || app.pid <= 0) continue;
        try {
          const identity = await request(session, 'getApp', { selector: String(app.pid) }, options, signal);
          if (identity?.pid !== app.pid || typeof identity.appHandle !== 'string' || !identity.appHandle || typeof identity.name !== 'string' || !/^[a-f0-9]{64}$/.test(identity.authorization?.id || '') || typeof identity.authorization.executablePath !== 'string' || !identity.authorization.executablePath.startsWith('/') || identity.authorization.executablePath.length > 4096) throw failure('应用身份回执无效。', 'MAC_COMPUTER_NATIVE_RESULT');
          const windows = await request(session, 'listWindows', { appHandle: identity.appHandle }, options, signal);
          if (!Array.isArray(windows) || windows.length > 1000) throw failure('窗口列表回执无效。', 'MAC_COMPUTER_NATIVE_RESULT');
          for (const window of windows) {
            if (window.pid !== app.pid || !Number.isSafeInteger(window.windowId) || window.windowId < 1 || window.isOnScreen !== true || window.onCurrentSpace === false || typeof window.title !== 'string' || window.title.length > 2048) continue;
            bounds(window.bounds);
            if (query && !(identity.name + ' ' + window.title).normalize('NFKC').toLocaleLowerCase().includes(query)) continue;
            total++;
            if (targets.length >= 200) continue;
            const targetId = token(), target = { targetId, appHandle: identity.appHandle, pid: app.pid, windowId: window.windowId,
              name: identity.name.slice(0, 1024), bundleId: typeof identity.bundleId === 'string' ? identity.bundleId : null,
              windowTitle: window.title.slice(0, 2048), executablePath: identity.authorization.executablePath, authorizationId: identity.authorization.id, persistable: identity.authorization.persistable === true };
            session.targets.set(targetId, target);
            targets.push({ targetId, application: target.name, window: target.windowTitle });
          }
        } catch (error) { if (!['APP_UNAVAILABLE', 'STALE_APP', 'WINDOW_UNAVAILABLE'].includes(error.code)) throw error; }
      }
      return { targets, total, returnedCount: targets.length, scannedApps: Math.min(apps.length, 100), permissions: clone(cached.permissions), truncated: apps.length > 100 || total > targets.length,
        ...(apps.length > 100 ? { searchIncomplete: true, message: '运行的应用超过单次搜索上限；query 会优先按应用名称匹配，请指定应用名称缩小搜索。' } : {}) };
    }
    const target = targetFor(session, args.targetId);
    if (leaseArbiter.busy && !leaseArbiter.owns(session)) throw failure('另一 BOT 回合正在使用此 Mac，请等待其结束或停止。', 'MAC_COMPUTER_BUSY');
    if (args.operation === 'activate') {
      session.snapshots.clear();
      await approve(session, target, args, options, signal);
      await leaseArbiter.acquire(session, { signal });
      await check(session, options, signal);
      await capability(session, options, signal);
      await windowFor(session, target, options, signal);
      await check(session, options, signal);
      try {
        if (options.actionState) options.actionState.actionApplied = true;
        const result = await request(session, 'activate', { appHandle: target.appHandle, windowId: target.windowId }, options, signal);
        const foreground = result?.foreground, after = foreground?.after;
        // Global window ordering includes floating non-key overlays. Keyboard
        // authority comes from the actual system focus plus the exact visible,
        // current-space window, never from that unrelated Z-order diagnostic.
        if (result?.dispatched !== true || result.verified !== false || foreground?.targetPid !== target.pid || foreground?.targetWindowId !== target.windowId ||
            after?.frontPid !== target.pid || after?.systemFocusedPid !== target.pid || after?.focusedWindowId !== target.windowId ||
            after?.targetWindowId !== target.windowId || after?.targetWindowPid !== target.pid || after?.targetWindowIsOnScreen !== true || after?.targetWindowOnCurrentSpace !== true ||
            typeof foreground.activationRequested !== 'boolean' || typeof foreground.raiseRequested !== 'boolean') throw failure('无法确认所选应用窗口已在前台，请核查实际画面；未继续输入。', 'FOREGROUND_REQUIRED');
        await windowFor(session, target, options, signal);
        return { targetId: target.targetId, actionApplied: true, verified: false, requiresObservation: true, status: 'dispatched', foregroundObserved: true,
          message: '前台切换已派发，即时检查与所选窗口匹配。请重新 observe 后再输入；此回执不确认应用任务已完成。' };
      } catch (error) {
        if (error.requestDispatched === false || error.inputDispatched === false) {
          if (options.actionState) options.actionState.actionApplied = false;
          Object.assign(error, { actionApplied: false, resultStatus: 'not-dispatched' });
        } else Object.assign(error, { actionApplied: true, requiresObservation: true, resultStatus: 'unknown' });
        throw error;
      }
    }
    if (args.operation === 'observe') {
      session.snapshots.clear();
      await approve(session, target, args, options, signal);
      await leaseArbiter.acquire(session, { signal });
      await check(session, options, signal);
      await capability(session, options, signal);
      return observe(session, target, options, signal);
    }
    if (!inputOperations.has(args.operation) || !leaseArbiter.owns(session)) throw failure('请先观察这个回合选中的 Mac 窗口。', 'MAC_COMPUTER_STALE');
    if (session.transaction?.requireManualReadiness && (typeof options.dispatchDeadline !== 'number' || !Number.isFinite(options.dispatchDeadline) || options.dispatchDeadline - performance.now() > 1000)) throw Object.assign(failure('主动 App Use 输入需要宿主的一秒派发期限。', 'MAC_COMPUTER_DISPATCH_DEADLINE_REQUIRED'), { actionApplied: false, resultStatus: 'not-dispatched' });
    const snapshot = session.snapshots.get(args.snapshotId);
    const literal = semanticTextAuthority(options);
    session.snapshots.delete(args.snapshotId); // consume before approval or any await
    if (!snapshot || snapshot.targetId !== target.targetId || now() - snapshot.at > snapshotTtlMs) throw failure('窗口快照已过期或已经使用，请重新观察。', 'MAC_COMPUTER_STALE');
    if (args.operation === 'type' && snapshot.semantic) {
      if (!literal || !literalFeature(session) || literal.helperSha256 !== snapshot.semantic.nativeProvenance.helperSha256) throw failure('语义文本必须使用已审查的字面插入路径。', 'MAC_COMPUTER_SEMANTIC_TEXT_UNSUPPORTED');
      const plan = session.transaction?.operations;
      if (!session.transaction?.requireManualReadiness || snapshot.transaction !== session.transaction || plan?.map(step => step.args.operation).join(',') !== 'observe,type,observe,key,observe' || plan[3].args.key !== 'Enter' ||
          literal.snapshotId !== args.snapshotId || args.text !== plan[1].args.text || hash(args.text) !== literal.textSha256) throw failure('字面文本与已批准计划不匹配。', 'MAC_COMPUTER_SEMANTIC_TEXT_SCOPE');
      literalSelection(snapshot.semantic.raw, literal);
    } else if (literal) throw failure('字面文本仅接受本事务语义观察。', 'MAC_COMPUTER_SEMANTIC_TEXT_SCOPE');
    if (args.operation === 'key') keyChord(args.key);
    const semantic = Object.hasOwn(args, 'elementIndex');
    const textElement = semantic && semanticTextElement(snapshot.state, args.elementIndex, target.windowId, snapshot.bounds);
    if (semantic && (!snapshot.semanticTextSupported || !textElement || args.operation === 'key' && !semanticTextKey(keyChord(args.key)) || args.operation === 'type' && !semanticInsertion(args.text))) throw failure('此请求没有完整、已聚焦的原生文本目标或受支持的文本输入。', 'MAC_COMPUTER_TEXT_GUARD');
    if (['click', 'scroll'].includes(args.operation) && (args.x >= snapshot.width || args.y >= snapshot.height)) throw failure('坐标超出所观察的图片。', 'INVALID_PARAMS');
    await approve(session, target, args, options, signal, textElement);
    if (now() - snapshot.at > snapshotTtlMs) throw failure('等待审批期间窗口快照已过期，请重新观察。', 'MAC_COMPUTER_STALE');
    await capability(session, options, signal, !!literal);
    if (semantic && !session.semanticTextSupported) throw failure('原生文本校验能力已失效。', 'MAC_COMPUTER_TEXT_GUARD');
    if (literal && !literalFeature(session)) throw failure('当前原生驱动不支持字面文本插入。', 'MAC_COMPUTER_SEMANTIC_TEXT_UNSUPPORTED');
    const window = await windowFor(session, target, options, signal, !!literal);
    if (!same(window.bounds, snapshot.bounds)) throw failure('窗口位置或尺寸已变化，请重新观察。', 'MAC_COMPUTER_STALE');
    // Ordinary ComputerUse keeps the original post-approval pixel fence.
    // Structured AppUse uses its separate bounded observation and identity proof.
    if (!snapshot.semantic) {
      const fresh = await observe(session, target, options, signal);
      session.snapshots.clear();
      if (!semantic && hash(fresh.dataUrl.slice('data:image/png;base64,'.length)) !== snapshot.imageHash) throw failure('窗口像素已变化，请重新观察。', 'MAC_COMPUTER_STALE');
    }
    const state = await stateFor(session, target, options, signal, snapshot.semantic);
    if (stateHash(state) !== snapshot.stateHash) throw failure('窗口内容或焦点已变化，请重新观察。', 'MAC_COMPUTER_STALE');
    if (semantic && !semanticTextElement(state, args.elementIndex, target.windowId, window.bounds)) throw failure('已聚焦的原生文本目标已失效。', 'MAC_COMPUTER_TEXT_GUARD');
    if (snapshot.semantic && structuredStateDigest(state.structuredEvidence, structuredStateFacts(state, target, snapshot.bounds)) !== snapshot.semantic.stableSha256) throw failure('动作前原始结构化证据已变化。', 'MAC_COMPUTER_STALE');
    if (['type', 'key'].includes(args.operation) && state.focusedWindowId !== target.windowId) throw failure('键盘焦点不在所选窗口，未发送输入。', 'MAC_COMPUTER_FOCUS');
    const params = { appHandle: target.appHandle };
    let method;
    if (args.operation === 'type') {
      method = literal ? 'setSemanticText' : 'typeText';
      Object.assign(params, { text: args.text, expectedWindowId: target.windowId }, literal ? { snapshotId: state.snapshotId, composerNodeId: literal.composerNodeId, identityAnchors: clone(literal.identityAnchors) } : {});
      if (literal) literalSelection(state.structuredEvidence, literal);
    }
    else if (args.operation === 'key') { method = 'pressKey'; Object.assign(params, keyChord(args.key), { expectedWindowId: target.windowId }); }
    else {
      Object.assign(params, { windowId: target.windowId, snapshotId: state.snapshotId,
        x: args.x * snapshot.bounds.width / snapshot.width, y: args.y * snapshot.bounds.height / snapshot.height });
      if (args.operation === 'click') { method = 'click'; Object.assign(params, { mouseButton: 'left', clickCount: 1 }); }
      else { method = 'scroll'; const amount = args.amount ?? 3; Object.assign(params, { deltaLinesX: args.direction === 'left' ? amount : args.direction === 'right' ? -amount : 0,
        deltaLinesY: args.direction === 'up' ? amount : args.direction === 'down' ? -amount : 0 }); }
    }
    // Bind the AX reference observed before approval. A new snapshot could
    // silently point at a same-looking replacement text control.
    if (semantic) params.semanticText = { snapshotId: snapshot.state.snapshotId, elementIndex: args.elementIndex };
    await check(session, options, signal);
    let dispatched = false, literalApplied = false;
    try {
      // After entering native input, any failure may follow partial delivery.
      // No fallback route and no automatic input retry is permitted.
      dispatched = true;
      if (options.actionState) options.actionState.actionApplied = true;
      const result = await request(session, method, params, options, signal);
      literalApplied = !!literal;
      if (literal && (result?.inputDispatched !== true || result.outcomeUnknown !== true || result.kind !== 'ax-value-empty-v1')) throw failure('字面文本写入回执不可确认。', 'MAC_COMPUTER_NATIVE_RESULT');
      if (result?.dispatched !== true || result.verified !== false) throw failure('原生输入结果不可确认。', 'MAC_COMPUTER_NATIVE_RESULT');
      await windowFor(session, target, options, signal, !!literal);
      if (['type', 'key'].includes(args.operation)) {
        const after = await stateFor(session, target, options, signal, undefined, !!literal);
        if (after.focusedWindowId !== target.windowId) throw failure('输入结束时窗口焦点已变化，请核查实际结果。', 'MAC_COMPUTER_FOCUS');
      }
      return { targetId: target.targetId, actionApplied: true, verified: false, requiresObservation: true, status: 'dispatched', message: '输入已派发。请重新 observe 并核对实际应用状态，勿直接重复动作。' };
    } catch (error) {
      if (!literalApplied && (error.requestDispatched === false || error.inputDispatched === false)) {
        if (options.actionState) options.actionState.actionApplied = false;
        Object.assign(error, { actionApplied: false, resultStatus: 'not-dispatched' });
      } else if (dispatched) Object.assign(error, { actionApplied: true, requiresObservation: true, resultStatus: 'unknown' });
      throw error;
    }
  }
  async function invoke(raw, options = {}) {
    validateMacComputerArgs(raw);
    const args = clone(raw);
    if (args.operation === 'status') { identity(options); await options.guard(); return status(); }
    if (args.operation === 'release') { await closeTurn(options); return { released: true }; }
    if (platform !== 'darwin') throw failure('此电脑操作驱动仅支持 macOS 14 或更新版本。', 'MAC_COMPUTER_UNSUPPORTED');
    const session = getSession(options);
    if (session.mode === 'passive' && args.operation !== 'list') throw failure('被动会话只允许宿主只读观察。', 'MAC_COMPUTER_PASSIVE_SCOPE');
    if (session.pending || session.closing) throw failure('此回合的 Mac 操作仍在执行或清理。', 'MAC_COMPUTER_BUSY');
    const signal = options.signal ? AbortSignal.any([options.signal, session.controller.signal]) : session.controller.signal;
    const pending = execute(session, args, options, signal);
    session.pending = pending;
    try { return await pending; }
    finally { if (session.pending === pending) session.pending = null; }
  }
  function status() { return { ...clone(cached), busy: leaseArbiter.busy || [...sessions.values()].some(s => !!s.pending), fused: leaseArbiter.fused, activeTurns: sessions.size }; }
  function clockCleanup(session) {
    session.closing = true; session.controller.abort();
    if (!session.cleanupPending) {
      // Freeze the client immediately, even if its launcher/start promise is
      // still pending. This is the SAME actual cleanup for every later report.
      let clientClose;
      try { clientClose = Promise.resolve(session.client?.close()); } catch (error) { clientClose = Promise.reject(error); }
      clientClose.catch(() => {});
      session.cleanupPending = (async () => {
        await Promise.all([session.clockOperationPending?.catch(() => {}), clientClose]);
        clearTimeout(session.clockOperationTimer);
        session.turnSignal?.removeEventListener('abort', session.abortTurn);
        session.targets.clear(); session.snapshots.clear();
        session.cleanupConfirmed = true;
        sessions.delete(session.key);
      })().catch(error => { leaseArbiter.fuse(error); throw Object.assign(error, { cleanupConfirmed: false }); });
      session.cleanupPending.catch(() => {});
    }
    if (!session.cleanupReport) {
      let timer;
      const deadline = new Promise((_, reject) => { timer = setTimeout(() => {
        const error = Object.assign(failure('时钟原生清理尚未确认，资源仍由宿主持有。', 'NATIVE_CLEANUP_TIMEOUT'), { cleanupConfirmed: false });
        leaseArbiter.fuse(error); reject(error);
      }, clockCleanupReportTestTimeoutMs); });
      const report = Promise.race([session.cleanupPending, deadline]);
      session.cleanupReport = report;
      report.finally(() => { clearTimeout(timer); if (session.cleanupReport === report) session.cleanupReport = null; }).catch(() => {});
    }
    return session.cleanupReport;
  }
  async function closeTurn(options = {}) {
    const key = typeof options === 'string' ? options : identity({ ...options, guard: options.guard || (() => {}) });
    const session = sessions.get(key);
    if (!session) return;
    if (session.mode === 'clock') return clockCleanup(session);
    if (session.closePromise) return session.closePromise;
    session.closing = true; session.controller.abort();
    session.closePromise = (async () => {
      await session.pending?.catch(() => {});
      try { await session.client?.close(); }
      catch (error) { leaseArbiter.fuse(error); throw error; }
      clearTimeout(session.passiveTimer); clearTimeout(session.handoffTimer);
      session.turnSignal?.removeEventListener('abort', session.abortTurn);
      session.targets.clear(); session.snapshots.clear();
      if (leaseArbiter.owns(session)) leaseArbiter.release(session);
      sessions.delete(key);
      // Permission observations belong to the admitted helper lifetime. Once
      // every native connection has physically closed, cached denial cannot
      // prevent the user from granting OS access and starting a fresh preflight.
      // Unknown never grants input: capability() rechecks before any operation.
      if (!sessions.size) cached = { ...cached, permissions: { accessibility: null, screenRecording: null }, sessionLocked: null, checkedAt: null };
})().catch(error => { session.closePromise = null; throw error; });
    return session.closePromise;
  }
  async function close() { closing = true; const results = await Promise.allSettled([...sessions.keys()].map(key => closeTurn(key))); const failed = results.filter(r => r.status === 'rejected'); if (failed.length) throw new AggregateError(failed.map(r => r.reason), 'Mac helper cleanup incomplete'); }
  async function prepareTransaction({ targetId, operations, requireManualReadiness = false }, options) {
    const session = getSession(options), target = targetFor(session, targetId);
    const signal = options.signal ? AbortSignal.any([options.signal, session.controller.signal]) : session.controller.signal;
    if (session.mode !== 'active' || session.pending || session.transaction || !Array.isArray(operations) || !operations.length || operations.length > 64) throw failure('事务操作描述无效。', 'MAC_COMPUTER_APPROVAL');
    if (typeof requireManualReadiness !== 'boolean') throw failure('事务交接模式无效。', 'MAC_COMPUTER_APPROVAL');
    if (requireManualReadiness && target.bundleId === 'com.tencent.xinWeChat') throw failure('微信主动 App Use 尚未验证。', 'WECHAT_COMPATIBILITY_UNVERIFIED');
    if (requireManualReadiness && (session.features?.passiveReadiness?.supported !== true || session.features?.continuousClock?.supported !== true)) throw failure('当前原生驱动不支持主动人工交接。', 'MAC_COMPUTER_PASSIVE_UNSUPPORTED');
    const prepared = [], readinessNonce = requireManualReadiness ? token() : null;
    for (const [index, descriptor] of operations.entries()) {
      const args = { ...clone(descriptor), targetId };
      if (!['observe', 'type', 'key', 'click', 'scroll'].includes(args.operation) || 'snapshotId' in args || 'targetId' in descriptor) throw failure('事务只接受具体预批准操作。', 'MAC_COMPUTER_APPROVAL');
      validateMacComputerArgs({ ...args, ...(inputOperations.has(args.operation) ? { snapshotId: '0'.repeat(32) } : {}) });
      const receipt = await approve(session, target, args, { ...options, callId: token(), manualReadiness: requireManualReadiness, readinessNonce, startManualHandoff: requireManualReadiness && index === operations.length - 1 }, signal);
      prepared.push({ args, receipt });
    }
    await check(session, options, signal);
    session.transaction = { targetId, operations: prepared, index: 0, requireManualReadiness, observationNonce: readinessNonce };
  }
  async function beginTransaction(options) {
    const session = getSession(options), transaction = session.transaction;
    if (session.mode !== 'active' || !transaction || session.pending) throw failure('事务尚未批准。', 'MAC_COMPUTER_APPROVAL');
    const signal = options.signal ? AbortSignal.any([options.signal, session.controller.signal]) : session.controller.signal;
    const pending = (async () => {
      try {
        if (transaction.requireManualReadiness) await waitPassiveReadiness(session, transaction, options, signal);
        await check(session, options, signal);
        await leaseArbiter.acquire(session, { signal, queue: true });
        if (transaction.requireManualReadiness) {
          handoffClock(session, await request(session, 'getContinuousClock', {}, options, signal, handoff.rpcTimeoutMs));
          await check(session, options, signal);
          clearTimeout(session.handoffTimer); session.handoffDeadline = null;
        }
        await check(session, options, signal);
      } catch (error) { if (session.handoffTimedOut) throw failure('人工前台交接已超过期限。', 'MAC_COMPUTER_PASSIVE_HANDOFF_TIMEOUT'); throw error; }
      finally { clearTimeout(session.handoffTimer); }
    })();
    session.pending = pending;
    try { await pending; } finally { if (session.pending === pending) session.pending = null; }
  }
  function hasActiveSession(options) {
    const session = sessions.get(identity(options));
    return !!session && session.mode === 'active';
  }
  async function preparePassiveObservation(targetId, options) {
    const session = getSession(options), target = targetFor(session, targetId);
    const signal = options.signal ? AbortSignal.any([options.signal, session.controller.signal]) : session.controller.signal;
    if (session.mode !== 'passive' || session.pending || session.passive) throw failure('被动观察会话无效。', 'MAC_COMPUTER_PASSIVE_SCOPE');
    if (session.features?.passiveScreenshot?.supported !== true || session.features?.ocr?.supported !== true || session.features?.passiveReadiness?.supported !== true || session.features?.continuousClock?.supported !== true) throw failure('当前原生驱动不支持被动截图 OCR。', 'MAC_COMPUTER_PASSIVE_UNSUPPORTED');
    if (options.watch) {
      session.watch = options.watch;
      watchClock(session, await request(session, 'getContinuousClock', {}, options, signal, 1000));
    }
    const observationNonce = token();
    const args = { operation: 'passive_observe', targetId, observationNonce, mode: 'passive', inputEligible: false };
    const receipt = await approve(session, target, args, { ...options, callId: token() }, signal);
    await check(session, options, signal);
    session.passive = { targetId, observationNonce, receipt, consumed: false, ...(target.processBirth ? { processBirth: { ...target.processBirth } } : {}) };
  }
  function handoffClock(session, value) {
    if (!value || Object.keys(value).sort().join(',') !== 'bootId,continuousMilliseconds,includesSleep,sessionId,source' || value.source !== 'mach_continuous_time' || value.includesSleep !== true || typeof value.continuousMilliseconds !== 'number' || !Number.isFinite(value.continuousMilliseconds) || value.continuousMilliseconds < 0 || value.continuousMilliseconds > Number.MAX_SAFE_INTEGER ||
        typeof value.bootId !== 'string' || !value.bootId || value.bootId.length > 256 || typeof value.sessionId !== 'string' || !value.sessionId || value.sessionId.length > 256) throw failure('无法确认连续交接时钟。', 'MAC_COMPUTER_PASSIVE_CLOCK_INVALID');
    const previous = session.handoffClock;
    if (previous && (previous.bootId !== value.bootId || previous.sessionId !== value.sessionId || value.continuousMilliseconds < previous.last)) throw failure('连续交接时钟已改变。', 'MAC_COMPUTER_PASSIVE_CLOCK_INVALID');
    const first = previous ? previous.first : value.continuousMilliseconds;
    if (value.continuousMilliseconds - first >= handoff.budgetMs) throw failure('人工前台交接已超过原生连续时钟期限。', 'MAC_COMPUTER_PASSIVE_HANDOFF_TIMEOUT');
    session.handoffClock = { bootId: value.bootId, sessionId: value.sessionId, first, last: value.continuousMilliseconds };
  }
  function watchClock(session, raw) {
    const clock = continuousClock(raw), previous = session.watchClock;
    if (clock.bootId !== session.watch.bootId || previous && (previous.sessionId !== clock.sessionId || clock.continuousMilliseconds < previous.continuousMilliseconds) || clock.continuousMilliseconds < session.watch.minimumClock) throw failure('观察连续时钟已改变。', 'APP_USE_WATCH_CLOCK_INVALID');
    if (clock.continuousMilliseconds >= session.watch.deadline) throw failure('可见观察已到期。', 'APP_USE_WATCH_EXPIRED');
    session.watchClock = clock;
    return clock;
  }
  const pauseWatch = reason => Object.assign(failure('可见观察已暂停。', 'APP_USE_WATCH_PAUSED'), { reason });
  async function selectPinnedPassiveTarget(pin, options) {
    const previous = passivePins.get(pin), session = getSession(options);
    if (!previous || session.mode !== 'passive' || session.pending || !options.watch) throw failure('固定观察窗口无效。', 'APP_USE_WATCH_TARGET_INVALID');
    const signal = options.signal ? AbortSignal.any([options.signal, session.controller.signal]) : session.controller.signal;
    session.watch = options.watch;
    await capability(session, options, signal);
    const app = await request(session, 'getApp', { selector: String(previous.pid) }, options, signal);
    if (app?.pid !== previous.pid || typeof app.appHandle !== 'string' || !app.appHandle || app.bundleId !== previous.bundleId || app.authorization?.id !== previous.authorizationId || app.authorization?.executablePath !== previous.executablePath || app.authorization?.persistable !== previous.persistable) throw failure('固定观察应用已改变。', 'APP_USE_WATCH_TARGET_INVALID');
    const windows = await request(session, 'listWindows', { appHandle: app.appHandle }, options, signal);
    const window = Array.isArray(windows) && windows.find(value => value.pid === previous.pid && value.windowId === previous.windowId && value.isOnScreen === true && value.onCurrentSpace !== false);
    if (!window || typeof window.title !== 'string' || window.title.length > 2048) throw failure('固定观察窗口不可用。', 'APP_USE_WATCH_TARGET_INVALID');
    bounds(window.bounds);
    const target = { ...previous, appHandle: app.appHandle, targetId: token(), windowTitle: window.title };
    session.targets.set(target.targetId, target);
    // Verify the process birth before any new capture approval; never replace it
    // with the incarnation currently using the old PID/window number.
    const proof = { targetId: target.targetId, observationNonce: token(), processBirth: previous.processBirth };
    const hint = readiness(session, proof, await request(session, 'passiveReadiness', { appHandle: target.appHandle, windowId: target.windowId, observationNonce: proof.observationNonce }, options, signal, 1000), false);
    if (!hint.ready && session.watch.immediateReadiness) throw pauseWatch(hint.reason);
    return { targetId: target.targetId, application: target.name, window: target.windowTitle };
  }
  function readiness(session, approved, hint, trackHandoff = true) {
    const target = targetFor(session, approved.targetId);
    if (!hint || typeof hint !== 'object' || Object.keys(hint).sort().join(',') !== 'clock,inputEligible,kind,mode,observationNonce,ready,reason,target' || hint.kind !== 'passive-readiness' || hint.mode !== 'passive' || hint.inputEligible !== false || hint.observationNonce !== approved.observationNonce || typeof hint.ready !== 'boolean' ||
        !hint.target || Object.keys(hint.target).sort().join(',') !== 'authorizationId,pid,processBirth,windowId' || !hint.target.processBirth || Object.keys(hint.target.processBirth).sort().join(',') !== 'microseconds,seconds' || hint.target.windowId !== target.windowId || hint.target.pid !== target.pid || hint.target.authorizationId !== target.authorizationId || typeof hint.target.processBirth.seconds !== 'string' || !/^[0-9]{1,24}$/.test(hint.target.processBirth.seconds) || typeof hint.target.processBirth.microseconds !== 'string' || !/^[0-9]{1,24}$/.test(hint.target.processBirth.microseconds)) throw failure('被动交接回执身份不匹配。', 'MAC_COMPUTER_NATIVE_RESULT');
    if (approved.processBirth && !same(approved.processBirth, hint.target.processBirth)) throw failure('被动交接进程已改变。', 'MAC_COMPUTER_NATIVE_RESULT');
    approved.processBirth = { ...hint.target.processBirth };
    if (session.watch) watchClock(session, hint.clock);
    if (trackHandoff) handoffClock(session, hint.clock);
    if (hint.ready ? hint.reason !== 'READY' : !['FOREGROUND_REQUIRED', 'OCCLUDED'].includes(hint.reason)) throw failure('所选窗口无法继续人工交接。', 'MAC_COMPUTER_PASSIVE_NOT_READY');
    return hint;
  }
  function abortableDelay(milliseconds, signal) {
    return new Promise((resolve, reject) => {
      const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(failure('交接等待已取消。', 'ABORTED')); };
      const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, milliseconds);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }
  async function waitPassiveReadiness(session, approved, options, signal) {
    const target = targetFor(session, approved.targetId);
    for (let count = 0; count < handoff.maxProbes; count++) {
      const hint = await request(session, 'passiveReadiness', { appHandle: target.appHandle, windowId: target.windowId, observationNonce: approved.observationNonce }, options, signal, handoff.rpcTimeoutMs);
      readiness(session, approved, hint);
      if (hint.ready) return;
      if (session.watch?.immediateReadiness) throw pauseWatch(hint.reason);
      if (count + 1 < handoff.maxProbes) {
        const nextStart = performance.now() + handoff.intervalMs;
        do { await abortableDelay(Math.max(1, Math.ceil(nextStart - performance.now())), signal); } while (performance.now() < nextStart);
      }
    }
    throw failure('人工前台交接已达到探测次数上限。', 'MAC_COMPUTER_PASSIVE_HANDOFF_LIMIT');
  }
  async function passiveObservation(options) {
    const session = getSession(options), approved = session.passive;
    if (session.mode !== 'passive' || !approved || approved.consumed || session.pending) throw failure('被动观察授权不存在或已消费。', 'MAC_COMPUTER_PASSIVE_SCOPE');
    approved.consumed = true;
    const signal = options.signal ? AbortSignal.any([options.signal, session.controller.signal]) : session.controller.signal;
    let captureStarted = false;
    const pending = (async () => {
      try {
        if (session.watch && leaseArbiter.busy && !leaseArbiter.owns(session)) { leaseArbiter.assertAvailable(); throw pauseWatch('MAC_BUSY'); }
        await waitPassiveReadiness(session, approved, options, signal);
        await check(session, options, signal);
        if (session.watch) {
          watchClock(session, await request(session, 'getContinuousClock', {}, options, signal, 1000));
          if (leaseArbiter.busy && !leaseArbiter.owns(session)) { leaseArbiter.assertAvailable(); throw pauseWatch('MAC_BUSY'); }
          const remaining = session.watch.deadline - session.watchClock.continuousMilliseconds;
          session.watchTimer = setTimeout(() => { session.watchTimedOut = true; session.controller.abort(); }, Math.max(1, Math.ceil(remaining)));
          await check(session, options, signal); // Admission race still joins the shared FIFO.
        }
        await leaseArbiter.acquire(session, { signal, queue: true });
        const clock = await request(session, 'getContinuousClock', {}, options, signal, handoff.rpcTimeoutMs);
        if (session.watch) watchClock(session, clock);
        handoffClock(session, clock);
        await check(session, options, signal);
        clearTimeout(session.handoffTimer); session.handoffDeadline = null;
        captureStarted = true;
        session.passiveDeadline = performance.now() + passiveTimeoutMs;
        session.passiveTimer = setTimeout(() => { session.passiveTimedOut = true; session.controller.abort(); }, passiveTimeoutMs);
        await check(session, options, signal);
        await capability(session, options, signal);
        if (session.features?.passiveScreenshot?.supported !== true || session.features?.ocr?.supported !== true || session.features?.passiveReadiness?.supported !== true || session.features?.continuousClock?.supported !== true) throw failure('当前原生驱动不支持被动截图 OCR。', 'MAC_COMPUTER_PASSIVE_UNSUPPORTED');
        const target = targetFor(session, approved.targetId), window = await windowFor(session, target, options, signal);
        const captureClockBefore = session.watch ? watchClock(session, await request(session, 'getContinuousClock', {}, options, signal, 1000)) : null;
        const shot = await request(session, 'passiveScreenshot', { appHandle: target.appHandle, windowId: target.windowId, observationNonce: approved.observationNonce, includeOCR: true }, options, signal);
        const provenance = shot?.provenance;
        if (shot?.mode !== 'passive' || shot.inputEligible !== false || shot.passiveObservationId !== 'passive:' + approved.observationNonce || 'snapshotId' in shot || 'tree' in shot || !shot.ocr || typeof shot.ocr !== 'object' || 'snapshotId' in shot.ocr ||
            typeof shot.capturedAt !== 'string' || !Number.isFinite(Date.parse(shot.capturedAt)) || provenance?.source !== 'cg-window+sck' || provenance.windowId !== target.windowId || provenance.pid !== target.pid || provenance.frontPid !== target.pid || provenance.authorizationId !== target.authorizationId || !provenance.processBirth || !same(provenance.processBirth, approved.processBirth) ||
            provenance.onCurrentSpace !== true || provenance.isOnScreen !== true || provenance.spaceType !== 0 || provenance.visibility !== 'frontmost-unoccluded-window' || provenance.occlusionCheck !== 'conservative-cg-rectangles' || provenance.scope !== 'currently-visible-window-only' ||
            !/^[0-9]{1,24}$/.test(provenance.processBirth?.seconds || '') || !/^[0-9]{1,24}$/.test(provenance.processBirth?.microseconds || '')) throw failure('被动观察来源或身份不匹配。', 'MAC_COMPUTER_NATIVE_RESULT');
        const { ocr } = imageReceipt(shot, target, window, approved.observationNonce);
        const after = await windowFor(session, target, options, signal);
        if (!same(window.bounds, after.bounds)) throw failure('被动截图期间窗口已移动，请重新选择。', 'MAC_COMPUTER_STALE');
        if (session.watch) {
          const captureClockAfter = watchClock(session, await request(session, 'getContinuousClock', {}, options, signal, 1000));
          const pin = Object.freeze({});
          passivePins.set(pin, Object.freeze({ pid: target.pid, processBirth: Object.freeze({ ...approved.processBirth }), windowId: target.windowId,
            authorizationId: target.authorizationId, executablePath: target.executablePath, persistable: target.persistable, bundleId: target.bundleId, name: target.name }));
          session.passiveScope = { pinnedTarget: pin, passiveScope: { schema: 1,
            windowIdentityDigest: hash({ pid: target.pid, processBirth: approved.processBirth, authorizationId: target.authorizationId, windowId: target.windowId }),
            bounds: { ...window.bounds }, width: shot.pixelWidth, height: shot.pixelHeight, scaleX: shot.pixelWidth / window.bounds.width, scaleY: shot.pixelHeight / window.bounds.height,
            imageSha256: shot.imageSha256, captureClockBefore, captureClockAfter } };
        }
        await check(session, options, signal);
        return { mode: 'passive', inputEligible: false, passiveObservationId: shot.passiveObservationId, application: target.name, window: target.windowTitle,
          width: shot.pixelWidth, height: shot.pixelHeight, coordinateSpace: 'image-pixels', imageSha256: shot.imageSha256, observationNonce: approved.observationNonce,
          ocr, dataUrl: 'data:image/png;base64,' + shot.data, at: now(), capturedAt: shot.capturedAt, sourceLabel: target.name + ' — ' + target.windowTitle,
          provenance: { source: provenance.source, visibility: provenance.visibility, occlusionCheck: provenance.occlusionCheck, scope: provenance.scope, onCurrentSpace: true, isOnScreen: true },
          limitations: ['currently-visible-window-only', 'untrusted-application-content', 'ocr-may-be-incomplete-or-inaccurate', 'account-and-conversation-unverified'] };
      } catch (error) {
        if (session.watchTimedOut) throw failure('可见观察已到期。', 'APP_USE_WATCH_EXPIRED');
        if (session.handoffTimedOut) throw failure('人工前台交接已超过期限。', 'MAC_COMPUTER_PASSIVE_HANDOFF_TIMEOUT');
        if (captureStarted && (session.passiveTimedOut || error.code === 'NATIVE_TIMEOUT')) throw failure('被动截图与 OCR 超过 10 秒预算，未返回部分结果。', 'MAC_COMPUTER_PASSIVE_TIMEOUT');
        throw error;
      } finally { clearTimeout(session.passiveTimer); clearTimeout(session.handoffTimer); clearTimeout(session.watchTimer); }
    })();
    session.pending = pending;
    try { return await pending; } finally { if (session.pending === pending) session.pending = null; }
  }
  async function getContinuousClock(options) {
    const session = getSession(options);
    const signal = options.signal ? AbortSignal.any([options.signal, session.controller.signal]) : session.controller.signal;
    if (session.features?.continuousClock?.supported !== true) throw failure('当前原生驱动不支持连续时钟。', 'MAC_COMPUTER_CLOCK_UNSUPPORTED');
    const clock = await request(session, 'getContinuousClock', {}, options, signal);
    return continuousClock(clock);
  }
  async function readContinuousClock(options) {
    if (platform !== 'darwin') throw failure('此时钟仅支持 macOS。', 'MAC_COMPUTER_CLOCK_UNSUPPORTED');
    const session = getSession({ ...options, clockOnly: true, passiveOnly: false });
    if (session.pending || session.closing) throw failure('时钟会话仍在执行。', 'MAC_COMPUTER_BUSY');
    const signal = AbortSignal.any([options.signal, session.controller.signal].filter(Boolean));
    let timedOut = false, abort;
    session.clockOperationTimer = setTimeout(() => { timedOut = true; session.controller.abort(); }, clockOperationTestTimeoutMs);
    const pending = (async () => {
      try {
        await check(session, options, signal);
        session.client = createClient({ connectTimeoutMs: 5000, cleanupTimeoutMs: 7000, timeoutMs: 1000 });
        if (typeof session.client.start !== 'function') throw failure('原生客户端不支持独立预连接。', 'MAC_COMPUTER_CLOCK_UNSUPPORTED');
        await session.client.start();
        await check(session, options, signal);
        return continuousClock(await request(session, 'getContinuousClock', {}, options, signal, 1000));
      } catch (error) { if (timedOut) throw failure('独立时钟操作超过20秒期限。', 'MAC_COMPUTER_CLOCK_TIMEOUT'); throw error; }
      finally { clearTimeout(session.clockOperationTimer); }
    })();
    session.pending = session.clockOperationPending = pending;
    pending.catch(() => {});
    const canceled = new Promise((_, reject) => {
      abort = () => { clockCleanup(session).then(() => reject(failure(timedOut ? '独立时钟操作超过期限。' : '时钟读取已取消。', timedOut ? 'MAC_COMPUTER_CLOCK_TIMEOUT' : 'ABORTED')), reject); };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    canceled.catch(() => {});
    // Only the failure report may finish while actual cleanup is retained.
    // A normal value still goes through the host's awaited child close.
    try { return await Promise.race([pending, canceled]); }
    finally { clearTimeout(session.clockOperationTimer); signal.removeEventListener('abort', abort); }
  }
  function passiveObservationScope(options) {
    const session = sessions.get(identity(options));
    if (!session || session.mode !== 'passive' || !session.passiveScope || session.closing || options.signal?.aborted || !leaseArbiter.owns(session)) throw failure('被动观察范围已失效。', 'APP_USE_WATCH_TARGET_INVALID');
    return { pinnedTarget: session.passiveScope.pinnedTarget, passiveScope: clone(session.passiveScope.passiveScope) };
  }
  function observationScope(snapshotId, options) {
    const session = sessions.get(identity(options)), transaction = session?.transaction, snapshot = session?.snapshots.get(snapshotId);
    if (closing || !session || session.closing || session.controller.signal.aborted || options.signal?.aborted || options.turnSignal?.aborted || !leaseArbiter.owns(session) ||
        !transaction?.requireManualReadiness || !snapshot || snapshot.transaction !== transaction || snapshot.targetId !== transaction.targetId || !transaction.processBirth || now() - snapshot.at > snapshotTtlMs) throw failure('本事务观察范围已失效。', 'MAC_COMPUTER_STALE');
    const target = targetFor(session, snapshot.targetId);
    return { schema: 1, windowIdentityDigest: hash({ pid: target.pid, processBirth: transaction.processBirth, authorizationId: target.authorizationId, windowId: target.windowId }),
      bounds: { ...snapshot.bounds }, width: snapshot.width, height: snapshot.height, scaleX: snapshot.width / snapshot.bounds.width, scaleY: snapshot.height / snapshot.bounds.height, imageSha256: snapshot.imageSha256,
      ...(snapshot.semantic ? { nativeProvenance: clone(snapshot.semantic.nativeProvenance), stateEvidence: clone(snapshot.semantic.stateEvidence), structuredEvidence: { schema: 1, stableSha256: snapshot.semantic.stableSha256, beforeSnapshotId: snapshot.semantic.beforeSnapshotId, afterSnapshotId: snapshot.semantic.afterSnapshotId } } : {}) };
  }
  function targetIdentity(targetId, options) {
    const session = sessions.get(identity(options));
    if (!session || session.closing) throw failure('应用身份已失效。', 'MAC_COMPUTER_TARGET');
    const target = targetFor(session, targetId);
    return { bundleId: target.bundleId, executablePath: target.executablePath, authorizationId: target.authorizationId, persistable: target.persistable };
  }
  return { invoke, targetIdentity, prepareTransaction, beginTransaction, preparePassiveObservation, passiveObservation, selectPinnedPassiveTarget, passiveObservationScope, readContinuousClock, hasActiveSession, observationScope, getContinuousClock, status, closeTurn, close, get busy() { return status().busy; } };
}
module.exports = { createMacComputerDriver, keyChord, axTreeInImagePixels };
