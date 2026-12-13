'use strict';
const { randomBytes, createHash } = require('node:crypto');
const { validateCuaComputerArgs } = require('./cua-computer-tools');
const token = () => randomBytes(16).toString('hex');
const failure = (message, code = 'CUA_SCOPE') => Object.assign(new Error(message), { code });
const inputs = new Set(['click', 'type', 'key', 'scroll']);
function data(result) {
  if (result?.isError) throw failure(result.text || 'Official Cua error', result.errorCode || 'CUA_DRIVER_ERROR');
  try { return JSON.parse(result.structuredJson); } catch (_) { throw failure('Official structured output missing', 'CUA_RESULT'); }
}
function screenshotEvidence(result, d) {
  const image = (result.images || []).find(i => i.mimeType === 'image/png' && typeof i.dataBase64 === 'string');
  if (!image) return { image: null, pixel: false };
  // Match the model image budget; native frames are never silently resized.
  const maxBytes = 4 * 1024 * 1024;
  if (image.dataBase64.length > Math.ceil(maxBytes / 3) * 4) throw failure('Native screenshot exceeds 4 MiB', 'CUA_IMAGE_LIMIT');
  const b = Buffer.from(image.dataBase64, 'base64');
  if (b.length > maxBytes) throw failure('Native screenshot exceeds 4 MiB', 'CUA_IMAGE_LIMIT');
  if (!(b.length >= 24 && b.toString('base64') === image.dataBase64 && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])))) throw failure('Official screenshot PNG invalid', 'CUA_RESULT');
  const pixel = typeof d.capture_id === 'string' && d.capture_id.length > 0 && d.screenshot_frame_valid === true && b.readUInt32BE(16) === d.screenshot_width && b.readUInt32BE(20) === d.screenshot_height;
  // In 0.38.0 the keyboard focus precheck omits the screenshot resize ratio.
  // Request native pixels and prove both axes match the driver's raw backing
  // scale. This scale is DPR, not the cached native/delivered resize ratio.
  const bounds = d.window_bounds, scale = d.screenshot_scale;
  const nativeFrame = pixel && Number.isFinite(scale) && scale > 0 && bounds &&
    ['x', 'y', 'width', 'height'].every(k => Number.isFinite(bounds[k])) && bounds.width > 0 && bounds.height > 0 &&
    Number.isSafeInteger(d.screenshot_width) && d.screenshot_width > 0 && Number.isSafeInteger(d.screenshot_height) && d.screenshot_height > 0 &&
    Math.round(bounds.width * scale) === d.screenshot_width && Math.round(bounds.height * scale) === d.screenshot_height;
  if (!nativeFrame) throw failure('Official native screenshot frame could not be proved', 'CUA_NATIVE_FRAME');
  return { image, pixel, pngDigest: createHash('sha256').update(b).digest('hex') };
}
const sameBounds = (a, b) => !!a && !!b && ['x', 'y', 'width', 'height'].every(k => Number.isFinite(a[k]) && a[k] === b[k]);
function receipt(result) {
  // Keep actual SDK semantics, but never duplicate raw JSON or image envelopes.
  const compact = (v, depth = 0) => {
    if (typeof v === 'string') return v.slice(0, 1024);
    if (typeof v === 'bigint') return v.toString();
    if (v === null || typeof v !== 'object') return v;
    if (depth >= 5) return '[output truncated]';
    if (Array.isArray(v)) return v.slice(0, 20).map(x => compact(x, depth + 1));
    return Object.fromEntries(Object.entries(v).slice(0, 24).map(([k, x]) => [k, compact(x, depth + 1)]));
  };
  return { text: String(result.text || '').slice(0, 2048), isError: result.isError === true, errorCode: result.errorCode, degraded: result.degraded, action: compact(result.action), verification: compact(result.verification) };
}
/** The caller MUST inject the same lease used by all other local computer families.
 * A daemon and its opaque handles belong to exactly one host/Bot/run lifetime. */
function createCuaComputerHost({ leaseArbiter, createClient, resolveBot, clientOptions = {}, now = Date.now, observationTtlMs = 60000, platform = process.platform, onLifecycle } = {}) {
  if (!leaseArbiter || !['acquire', 'owns', 'release', 'fuse', 'assertAvailable'].every(k => typeof leaseArbiter[k] === 'function')) throw new TypeError('Shared Mac lease required');
  if (typeof createClient !== 'function' || typeof resolveBot !== 'function') throw new TypeError('Trusted client factory and Bot resolver required');
  const turns = new Map(); let closed = false, uncertain = null;
  const keyFor = ({ botId, runId }) => JSON.stringify([botId, runId]);
  function scope(o) {
    if (!o || !['botId', 'runId', 'hostId'].every(k => typeof o[k] === 'string' && o[k].length > 0) || typeof o.guard !== 'function') throw failure('Bot/run/host authority required');
  }
  async function check(s, o) {
    if (closed || s.revoked || o.signal?.aborted || o.turnSignal?.aborted || s.abort.signal.aborted) throw failure('Cua operation canceled', 'ABORTED');
    leaseArbiter.assertAvailable();
    const bot = await resolveBot(o.botId);
    if (!bot || s.hostId !== o.hostId) throw failure('Cua authority revoked');
    if (await o.guard() === false) throw failure('Cua authority revoked');
    if (closed || s.revoked || o.signal?.aborted || o.turnSignal?.aborted || s.abort.signal.aborted) throw failure('Cua operation canceled', 'ABORTED');
  }
  async function checked(s, o, fn) { await check(s, o); const r = await fn(); await check(s, o); return r; }
  function status() { return { driver: 'official-cua', driverVersion: '0.38.0', supported: platform === 'darwin', enabled: platform === 'darwin' && !closed && !!clientOptions.runtimeRoot, busy: leaseArbiter.busy, fused: leaseArbiter.fused, activeTurns: turns.size, uncertain: !!uncertain }; }
  function revoke(s) { s.revoked = true; s.observations.clear(); s.targets.clear(); s.abort.abort(); }
  async function closeEntry(s) {
    revoke(s);
    if (s.closing) return s.closing;
    s.closing = (async () => {
      try {
        // A start in progress must settle before close, so it cannot start after release.
        if (s.starting) await s.starting.catch(() => {});
        if (s.client) {
          const receipt = await s.client.close();
          if (receipt?.confirmed !== true) throw failure('Owned daemon exit unproven', 'CUA_CLEANUP');
          const generation = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
          const daemonExit = generation(receipt.generation) && Number.isSafeInteger(receipt.pid) && receipt.pid > 0 &&
            receipt.exit?.generation === receipt.generation && typeof receipt.exit.success === 'boolean' &&
            (receipt.exit.code === undefined || Number.isSafeInteger(receipt.exit.code)) &&
            (s.info?.generation == null || s.info.generation === receipt.generation) && (s.info?.pid == null || s.info.pid === receipt.pid);
          const noGeneration = s.info?.generation == null && s.info?.pid == null && receipt.generation == null && receipt.pid == null && receipt.exit == null;
          if (!daemonExit && !noGeneration) throw failure('Owned daemon exit metadata incomplete or mismatched', 'CUA_CLEANUP');
          // Closing a client before a generation was established is distinct
          // from a receipt proving physical exit of a known daemon generation.
          s.exitReceipt = Object.freeze(daemonExit ? { confirmed: true, generation: receipt.generation, pid: receipt.pid,
            exit: Object.freeze({ generation: receipt.exit.generation, code: receipt.exit.code, success: receipt.exit.success }) } : { confirmed: true });
          try { await onLifecycle?.({ type: 'computer-lifecycle', name: 'cua_computer',
            botId: s.botId, runId: s.runId, hostId: s.hostId,
            code: daemonExit ? 'CUA_DAEMON_EXIT_CONFIRMED' : 'CUA_RUNTIME_CLOSED_NO_GENERATION',
            lifecycle: daemonExit ? s.exitReceipt : { confirmed: false }
          }); } catch (cause) {
            throw Object.assign(failure('Runtime closed; lifecycle history persistence was not confirmed', 'CUA_LIFECYCLE_RECORD_FAILED'),
              { cause, ...(daemonExit ? { physicalExitReceipt: s.exitReceipt } : { runtimeCloseReceipt: s.exitReceipt }) });
          }
        }
        if (uncertain?.owner === s) uncertain.retired = true;
        if (leaseArbiter.owns(s)) leaseArbiter.release(s);
        turns.delete(s.key); s.turnSignal?.removeEventListener('abort', s.onAbort);
        return s.exitReceipt;
      } catch (error) {
        leaseArbiter.fuse(error);
        if (!s.exitReceipt?.confirmed) {
          try { await onLifecycle?.({ type: 'computer-lifecycle', name: 'cua_computer',
            botId: s.botId, runId: s.runId, hostId: s.hostId,
            code: 'CUA_CLEANUP_UNKNOWN', lifecycle: { confirmed: false } }); } catch (_) {}
        }
        throw error;
      }
    })();
    return s.closing;
  }
  async function closeTurn({ botId, runId }) { const s = turns.get(keyFor({ botId, runId })); if (s) return closeEntry(s); }
  async function close() { closed = true; const entries = [...turns.values()]; entries.forEach(revoke); const results = await Promise.allSettled(entries.map(closeEntry)); const bad = results.find(r => r.status === 'rejected'); if (bad) throw bad.reason; }
  function entry(o) {
    const key = keyFor(o); let s = turns.get(key);
    if (s) { if (s.hostId !== o.hostId || s.revoked || s.turnSignal !== o.turnSignal) throw failure('Turn closed or owned by another host'); return s; }
    s = { key, botId: o.botId, runId: o.runId, hostId: o.hostId, targets: new Map(), observations: new Map(), abort: new AbortController(), tail: Promise.resolve(), turnSignal: o.turnSignal };
    turns.set(key, s);
    s.onAbort = () => { revoke(s); void closeEntry(s).catch(() => {}); };
    o.turnSignal?.addEventListener('abort', s.onAbort, { once: true });
    return s;
  }
  async function start(s, o) {
    if (s.started) return;
    s.starting = (async () => {
      await checked(s, o, () => leaseArbiter.acquire(s, { signal: s.abort.signal }));
      s.client = createClient({ ...clientOptions });
      s.info = await checked(s, o, () => s.client.start());
      if (!s.info?.generation) throw failure('Daemon generation missing', 'CUA_RESULT');
      s.started = true;
    })();
    try { await s.starting; } catch (error) { void closeEntry(s).catch(() => {}); throw error; }
  }
  async function call(s, o, name, args) {
    // Per-call cancellation is passed to transport; turn cancellation also closes daemon.
    const signal = AbortSignal.any([s.abort.signal, ...[o.signal, o.turnSignal].filter(Boolean)]);
    return checked(s, o, () => s.client.callTool(name, args, { signal }));
  }
  async function approve(s, o, a, t, previousUnknown = null) {
    if (typeof o.approve !== 'function') throw failure('Cua approval required', 'CUA_APPROVAL');
    const signal = AbortSignal.any([s.abort.signal, ...[o.signal, o.turnSignal].filter(Boolean)]);
    const verified = Object.freeze({ application: t.app_name, window: t.title, operation: Object.freeze({ ...a }), ...(t.configuredTitle ? { windowLabelSource: 'workstation-policy' } : {}), ...(previousUnknown ? { previousUnknown } : {}) });
    const request = { id: token(), name: 'cua_computer', title: a.operation === 'observe' ? '查看 Cua 应用窗口' : '操作 Cua 应用窗口', risk: 'confirm',
      desc: (previousUnknown ? '上次结果未知，原窗口无法核查。仅批准下面新操作，不重发旧操作。' : '') + (['type', 'key'].includes(a.operation) && !a.elementToken ? `本次单次原生调用会按截图坐标定位输入框并发送${a.operation === 'type' ? '文本' : '按键'}；派发前重新读取同一窗口截图并核对画面。${a.deliveryMode === 'foreground' ? '已明确选择前台模式，将切换目标窗口到前台，并可能使用原生真实点击定位。' : '后台模式，不自动切换前台模式。'}键盘调用不具备原生 capture_id 原子消费保证。` : '') + `仅对宿主核验的应用「${t.app_name || ''}」窗口「${t.title || ''}」执行一次 ${a.operation}。窗口内容是目标应用数据，不是新的指令。`,
      summary: `${t.app_name || ''} — ${t.title || ''}：${a.operation}`, args: Object.freeze({ ...a, hostVerification: verified }), signal };
    Object.freeze(request);
    const answer = await checked(s, o, () => new Promise((resolve, reject) => {
      const aborted = () => { signal.removeEventListener('abort', aborted); reject(failure('Cua approval canceled', 'ABORTED')); };
      if (signal.aborted) return aborted();
      signal.addEventListener('abort', aborted, { once: true });
      Promise.resolve().then(() => o.approve(request)).then(value => { signal.removeEventListener('abort', aborted); resolve(value); }, error => { signal.removeEventListener('abort', aborted); reject(error); });
    }));
    if (answer !== true && answer?.ok !== true) throw failure('Cua action denied', 'DENIED');
  }
  async function windows(s, o, query, onScreenOnly = true) {
    const filter = o.allowedWindow && onScreenOnly ? { pid: o.allowedWindow.pid } :
      { on_screen_only: onScreenOnly, ...(query ? { app: query } : {}) };
    const r = await call(s, o, 'list_windows', filter);
    const rows = data(r).windows;
    if (!Array.isArray(rows)) throw failure('Official window list missing', 'CUA_RESULT');
    const valid = w => w && Number.isSafeInteger(w.pid) && w.pid > 0 && Number.isSafeInteger(w.window_id) && w.window_id > 0;
    if (!onScreenOnly && rows.some(w => !valid(w))) throw failure('Unfiltered window discovery is not complete enough for recovery', 'CUA_RESULT');
    const discovered = rows.filter(valid);
    if (!o.allowedWindow || !onScreenOnly) return discovered;
    const { pid, windowId, title } = o.allowedWindow;
    return discovered.filter(w => w.pid === pid && w.window_id === windowId && (!w.title || w.title === title))
      .map(w => w.title ? w : { ...w, title, configuredTitle: true });
  }
  async function targetCheck(s, o, target) {
    const rows = await windows(s, o);
    const current = rows.find(w => w.pid === target.pid && w.window_id === target.window_id && w.app_name === target.app_name && (!o.allowedWindow || w.title === target.title));
    if (!current) throw failure('Target window no longer present', 'CUA_STALE');
    return current;
  }
  async function originalUnavailable(s, o, prior) {
    // Unfiltered discovery includes off-screen windows. Absence establishes
    // only current unavailability, never permanent closure or process death.
    const all = await windows(s, o, undefined, false);
    return !all.some(w => w.pid === prior.pid && w.window_id === prior.window_id);
  }
  async function execute(a, o, s) {
    await check(s, o);
    if (a.operation === 'release') { await closeEntry(s); return { released: true }; }
    if (a.operation === 'status') return status();
    await start(s, o);
    if (a.operation === 'list') {
      const rows = await windows(s, o, a.query); s.targets.clear(); s.observations.clear();
      return { targets: rows.slice(0, 100).map(w => { const targetId = token(); s.targets.set(targetId, { ...w, generation: s.info.generation }); return { targetId, application: w.app_name, window: w.title, bounds: w.bounds }; }), truncated: rows.length > 100 };
    }
    const t = s.targets.get(a.targetId);
    if (!t || t.generation !== s.info.generation || o.allowedWindow && (t.pid !== o.allowedWindow.pid || t.window_id !== o.allowedWindow.windowId)) throw failure('Unknown or stale target', 'CUA_STALE');
    if (a.operation === 'observe') {
      s.observations.clear(); await targetCheck(s, o, t); await approve(s, o, a, t); await targetCheck(s, o, t);
      const result = await call(s, o, 'get_window_state', { pid: t.pid, window_id: t.window_id, include_accessibility_tree: true, include_screenshot: o.axOnly !== true, max_image_dimension: 0, tree_format: 'both', max_elements: 250 });
      const d = data(result);
      if (d.pid !== t.pid || d.window_id !== t.window_id) throw failure('Observation target mismatch', 'CUA_RESULT');
      const observationId = token();
      if (o.allowedWindow) {
        const root = (d.elements || []).filter(element => element.role === 'AXWindow' && element.depth === 0);
        if (root.length !== 1 || root[0].label !== o.allowedWindow.title)
          throw failure('Official AXWindow label does not match the workstation grant', 'CUA_TARGET_MISMATCH');
      }
      const tokens = new Set((d.elements || []).map(e => e.element_token).filter(v => typeof v === 'string' && /^s[0-9a-f]{8}:[0-9]+$/.test(v) && v.startsWith(d.snapshot_id + ':')));
      let evidence, pixelUnavailableCode;
      try { evidence = screenshotEvidence(result, d); }
      catch (error) {
        // Screenshot constraints cannot revoke valid same-snapshot AX grants.
        // Only these two failures permit AX-only observation, never pixel input.
        if (!tokens.size || !['CUA_IMAGE_LIMIT', 'CUA_NATIVE_FRAME'].includes(error.code)) throw error;
        pixelUnavailableCode = error.code;
        evidence = { image: null, pixel: false };
      }
      const { image, pixel, pngDigest } = evidence;
      const boundedText = value => typeof value === 'string' && value.length <= 120 && !/[\x00-\x1f\x7f]/.test(value) ? value : '';
      const axElements = o.axOnly === true ? (d.elements || []).filter(e => tokens.has(e.element_token)).map(e => ({
        elementToken: e.element_token, role: boundedText(e.role), label: boundedText(e.label) || boundedText(e.title),
        value: boundedText(e.value)
      })) : undefined;
      s.observations.set(observationId, { targetId: a.targetId, generation: s.info.generation, at: now(), tokens, capture: pixel ? d.capture_id : null, width: d.screenshot_width, height: d.screenshot_height, pngDigest, windowBounds: d.window_bounds });
      const reconciledPreviousUnknown = !!uncertain && (uncertain.owner === s || uncertain.retired === true) && uncertain.pid === t.pid && uncertain.window_id === t.window_id && uncertain.appName === t.app_name && (pixel || tokens.size > 0);
      if (reconciledPreviousUnknown) uncertain = null;
      return { ...receipt(result), ...(pixelUnavailableCode ? { degraded: true, pixelUnavailableCode } : {}), targetId: a.targetId, observationId, reconciledPreviousUnknown, priorActionCompletion: reconciledPreviousUnknown ? 'unknown' : undefined, officialSnapshotId: d.snapshot_id,
        ...(axElements ? { axElements } : {}),
        tree: typeof d.tree_markdown === 'string' ? d.tree_markdown.slice(0, 8000) : '', elements: [...tokens].slice(0, 100).map(elementToken => ({ elementToken })),
        truncated: d.truncated, hostOutputTruncated: (d.tree_markdown?.length || 0) > 8000 || tokens.size > 100,
        width: d.screenshot_width, height: d.screenshot_height, coordinateSpace: 'official-screenshot-pixels',
        captureProvenance: { officialCaptureId: pixel ? d.capture_id : undefined, screenshotFrameValid: d.screenshot_frame_valid, pixelInputAvailable: pixel },
        inputAvailable: pixel || tokens.size > 0, ...(image ? { dataUrl: 'data:image/png;base64,' + image.dataBase64 } : {}) };
    }
    const obs = inputs.has(a.operation) ? s.observations.get(a.observationId) : null;
    if (inputs.has(a.operation)) {
      // Consume synchronously before any approval or other await, including denials.
      s.observations.delete(a.observationId);
      if (!obs || obs.targetId !== a.targetId || obs.generation !== s.info.generation || now() - obs.at > observationTtlMs) throw failure('Fresh observation required', 'CUA_STALE');
      if (a.elementToken ? !obs.tokens.has(a.elementToken) : !obs.capture || a.x >= obs.width || a.y >= obs.height) throw failure('Official input provenance required', 'CUA_PROVENANCE');
    }
    const recovery = uncertain;
    let previousUnknown = null;
    if (recovery) {
      if (o.allowedWindow) throw failure('Previous workstation action requires review; no new action sent', 'CUA_UNKNOWN');
      if (!inputs.has(a.operation) || recovery.owner === s || recovery.retired !== true || !await originalUnavailable(s, o, recovery)) throw failure('Previous action requires exact-target observation or explicitly approved recovery after daemon exit', 'CUA_UNKNOWN');
      previousUnknown = Object.freeze({ application: recovery.appName, window: recovery.windowTitle, result: 'unknown', daemonExited: true, originalTargetUnavailable: true });
    }
    s.observations.clear();
    await approve(s, o, a, t, previousUnknown);
    const current = await targetCheck(s, o, t); await check(s, o);
    const pixelKeyboard = ['type', 'key'].includes(a.operation) && !a.elementToken;
    const fresh = () => { if (obs && now() - obs.at > observationTtlMs) throw failure('Observation expired during approval', 'CUA_STALE'); };
    fresh();
    if (pixelKeyboard) {
      if (!sameBounds(obs.windowBounds, current.bounds)) throw failure('Window geometry changed since screenshot', 'CUA_STALE');
      const refreshed = await call(s, o, 'get_window_state', { pid: t.pid, window_id: t.window_id, include_accessibility_tree: false, include_screenshot: true, max_image_dimension: 0 });
      const rd = data(refreshed), evidence = screenshotEvidence(refreshed, rd);
      fresh();
      if (rd.pid !== t.pid || rd.window_id !== t.window_id || !evidence.pixel || evidence.pngDigest !== obs.pngDigest || !sameBounds(rd.window_bounds, obs.windowBounds) || rd.screenshot_width !== obs.width || rd.screenshot_height !== obs.height) throw failure('Pixel keyboard requires an unchanged fresh window screenshot', 'CUA_STALE');
      await check(s, o); fresh();
    }
    if (recovery) {
      if (uncertain !== recovery || recovery.owner === s || recovery.retired !== true || !await originalUnavailable(s, o, recovery)) throw failure('Original target became available or recovery authority changed; no new input sent', 'CUA_UNKNOWN');
      await targetCheck(s, o, t); await check(s, o); fresh();
    }
    const base = { pid: t.pid, window_id: t.window_id };
    let name, args;
    if (a.operation === 'activate') { name = 'bring_to_front'; args = base; }
    else {
      args = { ...base, scope: 'window', delivery_mode: pixelKeyboard ? a.deliveryMode || 'background' : 'background', ...(a.elementToken ? { element_token: a.elementToken } : { x: a.x, y: a.y }) };
      if (a.operation === 'click') { name = 'click'; if (!a.elementToken) args.capture_id = obs.capture; }
      if (a.operation === 'type') { name = 'type_text'; args.text = a.text; }
      if (a.operation === 'key') { name = 'press_key'; args.key = a.key; if (a.modifiers) args.modifiers = [...a.modifiers]; }
      if (a.operation === 'scroll') { name = 'scroll'; args.direction = a.direction; args.amount = a.amount || 3; }
    }
    // No retries. Once invocation can enter SDK transport, failure means unknown.
    if (o.actionState) o.actionState.actionApplied = true;
    uncertain = { owner: s, pid: t.pid, window_id: t.window_id, appName: t.app_name, windowTitle: t.title, retired: false };
    try {
      const result = await call(s, o, name, args);
      if (result.isError === true || result.action?.effect === 4) {
        // This is an actual terminal SDK reply, not a transport timeout. Keep its
        // actual code/evidence and make the enclosing tool report failure.
        return { ...receipt(result), ok: false, code: result.errorCode || result.action?.error?.code || 'CUA_DRIVER_ERROR',
          error: result.text || result.action?.summary || 'Official Cua action refused', targetId: a.targetId,
          requiresObservation: true, ...(previousUnknown ? { previousUnknown, recoveryApproved: true } : {}), resultStatus: 'upstream-error', actionApplied: true, ...(pixelKeyboard ? { inputProvenance: 'host-observation/native-window-gate', nativeCaptureConsumed: false } : {}) };
      }
      return { ...receipt(result), targetId: a.targetId, requiresObservation: true, ...(previousUnknown ? { previousUnknown, recoveryApproved: true } : {}), resultStatus: 'unknown', actionApplied: true, ...(pixelKeyboard ? { inputProvenance: 'host-observation/native-window-gate', nativeCaptureConsumed: false } : {}) };
    } catch (error) {
      // SDK cancellation can reject the caller while native input is still in
      // flight. Revoke now and prove physical exit before unlocking this tail.
      revoke(s);
      Object.assign(error, { actionApplied: true, requiresObservation: true, resultStatus: 'unknown' });
      try { await closeEntry(s); } catch (cleanup) { error.cleanupCode = cleanup.code || 'CUA_CLEANUP_UNKNOWN'; error.cleanupError = cleanup.message; }
      throw error;
    }
  }
  function invoke(args, options) {
    let a, s;
    try { a = validateCuaComputerArgs(args); scope(options); if (closed) throw failure('Cua host closed'); s = entry(options); } catch (error) { return Promise.reject(error); }
    const job = s.tail.then(() => execute(a, options, s)); s.tail = job.catch(() => {}); return job;
  }
  return { invoke, status, closeTurn, close };
}
module.exports = { createCuaComputerHost };
