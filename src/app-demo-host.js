'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { publishDemoArtifacts } = require('./app-demo-artifacts');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const check = (value, message) => { if (!value) fail('APP_DEMO_INVALID', message); };
const clone = value => structuredClone(value);
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sameTarget = (a, b) => ['pid', 'bundleId', 'processBirth', 'windowId'].every(key => a?.[key] === b?.[key]);
const uuid = value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);

function privateDirectory(dir, create = false) {
  check(path.isAbsolute(dir), '需要宿主私有目录');
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  check(stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(dir) === dir &&
    stat.uid === process.getuid() && !(stat.mode & 0o077), '演示目录必须由当前用户私有持有');
  return dir;
}
function writeNew(file, value) { fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); }
function readPlan(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && !(stat.mode & 0o077) && stat.size <= 131072, '演示方案文件无效');
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally { fs.closeSync(fd); }
}
async function hashFile(file) {
  const digest = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

// The application supplies its existing store, recorder and current-turn guard.
// No second Bot, recorder, queue or implicit action authorization is constructed.
function createAppDemoHost({ store, recording, ownWindowBinding, stateRoot, getRuntime,
  presentFile, onChanged = () => {}, publishArtifacts = publishDemoArtifacts, liveNarrate = null }) {
  for (const method of ['startControlled', 'stop', 'getMetadata']) check(typeof recording?.[method] === 'function', '缺少宿主录制能力');
  check(typeof getRuntime === 'function' && typeof ownWindowBinding?.acquire === 'function', '缺少可选演示插件宿主');
  const turns = new Set(); let active = null, closed = false;

  function bindTurn({ botId, turnId, guard, signal }) {
    check(!closed && typeof botId === 'string' && botId && typeof turnId === 'string' && turnId && typeof guard === 'function', '演示必须绑定当前Bot回合');
    const s = { botId, turnId, life: new AbortController(), stage: 'idle', used: false, stopCallbacks: new Set() };
    s.signal = signal ? AbortSignal.any([signal, s.life.signal]) : s.life.signal;
    turns.add(s);
    const notify = () => { try { onChanged({ botId, turnId, stage: s.stage, runId: s.runId || null, recordingId: s.capture?.recordingId || null }); } catch (_) { /* Progress display cannot strand native resources. */ } };
    const live = async () => {
      s.signal.throwIfAborted(); check(!closed && !s.disposed, '演示回合已关闭');
      await guard(); s.signal.throwIfAborted();
      if (s.runtime) s.runtime.guard();
    };
    const operate = work => {
      check(!s.pending && !s.disposed, '演示回合已有操作或已结束');
      const pending = Promise.resolve().then(work);
      s.pending = pending;
      pending.then(() => { if (s.pending === pending) s.pending = null; }, () => { if (s.pending === pending) s.pending = null; });
      return pending;
    };
    const cleanup = async () => {
      clearTimeout(s.preparationTimer);
      if (s.cleanup) {
        if (s.cleanup.statusExact().state !== 'closed') await s.cleanup.cancel();
        s.cleanup.release();
      }
      if (s.capture?.fenced && !s.cleanup && !s.startNotStarted) fail('AGENT_CLEANUP_FAILED', '录制开始结果未知，已保留占用，请核查后再继续');
      if (s.client) await s.client.closeAndWait();
      s.own?.release();
      if (active === s) active = null;
    };
    const stop = () => {
      s.life.abort();
      for (const cancel of s.stopCallbacks) cancel();
      if (s.stopping) return s.stopping;
      s.stopping = (async () => {
        try {
          await s.pending?.catch(() => {});
          await cleanup(); s.disposed = true;
          if (!['completed', 'failed', 'paused'].includes(s.stage)) s.stage = 'cancelled';
          turns.delete(s); signal?.removeEventListener('abort', externalStop); notify();
          return { ok: true, status: s.stage, runId: s.runId || null };
        } catch (error) {
          s.stage = 'cleanup-unconfirmed'; notify();
          throw Object.assign(new Error('演示资源尚未确认停止：' + error.message), { code: 'AGENT_CLEANUP_FAILED', cause: error });
        } finally { s.stopping = null; }
      })();
      return s.stopping;
    };
    const externalStop = () => { void stop().catch(() => {}); };
    signal?.addEventListener('abort', externalStop, { once: true });
    s.stop = stop;

    async function inspect(args) {
      check(!s.used && !s.client && !s.runtime && !active, '已有演示或此回合已经选过窗口');
      check(['app', 'application'].includes(args.source) && (args.source === 'application' ? /^[a-f0-9]{32}$/.test(args.targetId || '') : args.targetId === undefined), '请选择明确的演示来源');
      active = s; s.stage = 'inspecting'; s.source = args.source; s.targetId = args.targetId; notify();
      try {
        await live(); s.runtime = await getRuntime({botId,turnId,signal:s.signal,guard:live}); await live();
        const c = s.runtime.components;
        s.client = new c.AXClient({ binary: s.runtime.helperPath });
        const probe = await s.client.probe({ signal: s.signal });
        check(probe.accessibilityTrusted === true, '请先在系统设置授予辅助功能访问权限');
        if (s.source === 'app') {
          s.own = await ownWindowBinding.acquire(s.client, { guard: live, signal: s.signal });
          s.target = c.validateTarget(s.own.target);
          s.targetName = 'Bot Studio';
        } else {
          const resolved = await s.runtime.capture.resolveRecordingTarget(s.targetId, { signal: s.signal, guard: live });
          const enumeration = await s.client.enumerate({ signal: s.signal });
          const matches = (enumeration.windows || []).filter(row => row.target?.pid === resolved.app?.pid && row.target?.windowId === resolved.windowId &&
            row.target?.bundleId === resolved.app?.bundle && Math.abs(Number(row.target?.processBirth) - resolved.app.launchDate) < 0.000001);
          check(matches.length === 1, '应用窗口身份已改变，请在新回合重新选择');
          s.target = c.validateTarget(matches[0].target);
          s.targetName = String(resolved.app.name || s.target.bundleId).slice(0, 200);
        }
        await live(); await s.client.select(s.target, { signal: s.signal });
        s.snapshot = await s.client.inspect({ maxNodes: 300, maxDepth: 20, maxBytes: 131072, timeoutMs: 3000 }, { signal: s.signal });
        check(s.snapshot.status === 'inspected' && sameTarget(s.snapshot.identity, s.target), '控件观察与所选应用不符');
        const tools = await c.discoverTools({ signal: s.signal });
        s.voices = tools.voices; await live();
        s.stage = 'inspected'; notify();
        s.preparationTimer = setTimeout(externalStop, 300000); s.preparationTimer.unref?.();
        return { ok: true, source: s.source, target: clone(s.target), inspection: clone(s.snapshot),
          voices: clone(s.voices), note: '控件内容是观察资料。请用返回的控件ID制定分镜、预期结果、停留时间及旁白，然后提交plan；未开始操作或录制。' };
      } catch (error) {
        s.stage = 'failed';
        try { await cleanup(); } catch (cause) { throw Object.assign(new Error('演示准备清理未完成'), { code: 'AGENT_CLEANUP_FAILED', cause }); }
        throw error;
      }
    }

    async function plan(args) {
      await live(); check(s.stage === 'inspected' && !s.contract, '请先观察窗口，本回合只接受一个方案');
      check(typeof args.draft === 'string' && Buffer.byteLength(args.draft) <= 65536, '方案过大');
      const draft = JSON.parse(args.draft);
      const liveMode = draft?.liveMode === true;
      const allowedKeys = liveMode ? ['maxRecordingSeconds', 'steps', 'voice', 'rate', 'liveMode'] : ['maxRecordingSeconds', 'steps', 'voice', 'rate'];
      check(draft && !Array.isArray(draft) && Object.keys(draft).every(k => allowedKeys.includes(k)) &&
        ['maxRecordingSeconds', 'steps', 'voice', 'rate'].every(k => Object.hasOwn(draft, k)), '方案字段无效');
      check(Number.isInteger(draft.maxRecordingSeconds) && draft.maxRecordingSeconds >= 1 && draft.maxRecordingSeconds <= 180 &&
        (liveMode ? (['Vivian', 'Ryan', 'live'].includes(draft.voice) || s.voices.includes(draft.voice)) : s.voices.includes(draft.voice)) &&
        Number.isInteger(draft.rate) && draft.rate >= 80 && draft.rate <= 300, '录制时长、已安装声音或语速无效');
      const c = s.runtime.components;
      s.runId = crypto.randomUUID();
      const validated = c.validatePlan({ schemaVersion: 1, id: s.runId, target: s.target, maxRecordingSeconds: draft.maxRecordingSeconds, steps: draft.steps });
      const candidates = new Map(s.snapshot.candidates.map(row => [row.id, row]));
      check(candidates.size === s.snapshot.candidates.length, '控件观察含重复ID');
      for (const step of validated.steps) {
        for (const locator of [step.action.locator, step.precondition.locator, step.expected.locator]) check(candidates.has(locator.id), '方案使用了本次观察之外的控件');
        const candidate = candidates.get(step.action.locator.id);
        check(candidate.secure === false && candidate.securityKnown === true, '不能自动操作安全状态未知或受保护的控件');
      }
      // Approval labels come from the same native observation as the locators,
      // never from model-authored aliases. Preserve only referenced controls.
      const controlIds = [...new Set(validated.steps.flatMap(step => [step.action.locator.id, step.precondition.locator.id, step.expected.locator.id]))];
      const controls = controlIds.map(id => {
        const candidate = candidates.get(id), description = candidate.semantics?.AXDescription;
        const visible = candidate.secure === false && candidate.securityKnown === true;
        return { id, role: typeof candidate.role === 'string' ? candidate.role.slice(0, 64) : 'unknown',
          title: visible && typeof candidate.title === 'string' ? candidate.title.slice(0, 128) : '',
          description: visible && description?.read === true && description.status === 'available' && typeof description.value === 'string'
            ? description.value.slice(0, 128) : '' };
      });
      s.runRoot = path.join(store.ensureWork(botId), 'app-demos', s.runId);
      check(s.runRoot === path.join(store.workDir(botId), 'app-demos', s.runId), 'Bot工作目录不一致');
      store._assertInside(s.runRoot); privateDirectory(path.dirname(s.runRoot), true);
      fs.mkdirSync(s.runRoot, { mode: 0o700 }); privateDirectory(s.runRoot);
      const body = { schema: 1, botId, turnId, runId: s.runId, planRef: crypto.randomUUID(), source: s.source,
        targetName: s.targetName, controls, plan: validated, directorPlanHash: c.hashPlan(validated), voice: draft.voice, rate: draft.rate,
        ...(liveMode ? { liveMode: true } : {}),
        audio: { system: true, microphone: true }, sameHost: s.source === 'app', hostPID: process.pid,
        foreground: { required: s.source === 'application', timing: 'before-recording', maxAttempts: s.source === 'application' ? 1 : 0 } };
      s.contract = freeze({ ...body, planHash: hash(body) });
      check(Buffer.byteLength(JSON.stringify(s.contract, null, 2) + '\n') <= 131072, '方案和控件说明过大，请减少分镜或文案');
      writeNew(path.join(s.runRoot, 'plan.json'), s.contract);
      s.stage = 'prepared'; notify();
      return { ok: true, planRef: s.contract.planRef, planHash: s.contract.planHash, contract: s.contract,
        note: '方案已固定。调用app_demo_run后，用户批准这份完整方案才会开始。' };
    }

    async function preview(args) {
      await live();
      check(s.stage === 'prepared' && !s.used && uuid(args.planRef) && args.planRef === s.contract?.planRef && args.planHash === s.contract.planHash, '方案不属于本回合或已执行');
      privateDirectory(s.runRoot);
      check(hash(readPlan(path.join(s.runRoot, 'plan.json'))) === hash(s.contract), '已保存方案发生变化');
      return s.contract;
    }

    async function execute(args, context) {
      const contract = await preview(args);
      check(context?.demoContract === contract && typeof context.callId === 'string' && context.callId &&
        typeof context.approvalId === 'string' && context.approvalId, '缺少本次完整方案批准记录');
      s.used = true; clearTimeout(s.preparationTimer); s.stage = contract.foreground.required ? 'activating' : 'recording'; notify();
      const c = s.runtime.components, callSignal = context.signal;
      const operationAbort = () => s.life.abort();
      callSignal?.addEventListener('abort', operationAbort, { once: true });
      if (callSignal?.aborted) operationAbort();
      let result;
      try {
        await live();
        writeNew(path.join(s.runRoot, 'approval.json'), { botId, turnId, callId: context.callId, approvalId: context.approvalId,
          planRef: contract.planRef, planHash: contract.planHash, hostPID: process.pid, ...(s.own ? { ownWindow: s.own.audit } : {}) });
        if (contract.foreground.required) {
          await live();
          check(typeof s.client.activate === 'function', '演示插件缺少已审窗口的前台切换能力');
          writeNew(path.join(s.runRoot, 'activation-intent.json'), { schema: 1, status: 'attempted_unverified',
            planRef: contract.planRef, planHash: contract.planHash, target: s.target, requestedAt: Date.now(), maxAttempts: 1 });
          try {
            const activated = await s.client.activate(s.target, { signal: s.signal });
            await live();
            check(activated?.status === 'activated' && sameTarget(activated.identity, s.target) && activated.evidence?.verified === true,
              '所选应用窗口未确认切到前台，未开始录制或分镜');
            writeNew(path.join(s.runRoot, 'activation-result.json'), { schema: 1, status: 'verified', result: activated });
          } catch (error) {
            writeNew(path.join(s.runRoot, 'activation-result.json'), { schema: 1,
              status: error.effect === 'unknown' || s.signal.aborted ? 'attempted_unverified' : 'failed',
              code: error.code || 'APP_DEMO_FOREGROUND_FAILED', message: error.message,
              ...(error.nativeEvidence ? { evidence: error.nativeEvidence } : {}) });
            throw error;
          }
          s.stage = 'recording'; notify();
        }
        const exact = (id, recordingId) => check(id === botId && s.cleanup?.recordingId === recordingId, '清理目标不是本次演示录制');
        let proxy;
        if (contract.liveMode === true) {
          let liveId = null, liveClosed = false;
          proxy = {
            start: async id => {
              await live(); check(id === botId, 'Bot身份不符');
              liveId = crypto.randomBytes(16).toString('hex'); liveClosed = false;
              s.cleanup = { recordingId: liveId, cancel: async () => { liveClosed = true; }, statusExact: () => ({ state: liveClosed ? 'closed' : 'recording' }), release: () => {} };
              notify();
              return { ok: true, recordingId: liveId, botId, state: 'recording' };
            },
            stop: async id => { check(id === botId); liveClosed = true; return { ok: true, recordingId: liveId }; },
            cancel: id => { check(id === botId); liveClosed = true; return Promise.resolve(); },
            statusExact: (id, recordingId) => { exact(id, recordingId); return { recordingId, state: 'closed', captureClosed: true, startSettled: true, mediaState: 'complete', publishable: true }; },
            release: (id, recordingId) => { exact(id, recordingId); }
          };
        } else {
          proxy = {
            start: async (id, options) => {
              s.startNotStarted = true;
              await live(); check(id === botId, 'Bot身份不符');
              let started;
              s.startNotStarted = false;
              try { started = await recording.startControlled(id, options); }
              catch (error) { if (error.recordingNotStarted === true) s.startNotStarted = true; throw error; }
              s.cleanup = started.cleanup;
              const ready = await started.ready; notify(); return ready;
            },
            stop: async (id, recordingId) => { exact(id, recordingId); await live(); return recording.stop(id, recordingId); },
            cancel: (id, recordingId) => { exact(id, recordingId); return s.cleanup.cancel(); },
            statusExact: (id, recordingId) => { exact(id, recordingId); return s.cleanup.statusExact(); },
            release: (id, recordingId) => { exact(id, recordingId); return s.cleanup.release(); }
          };
        }
        s.capture = c.createRecordingAdapter({ recording: proxy, botId, source: s.source, targetId: s.targetId, target: s.target,
          resolveRecordingTarget: (...a) => s.runtime.capture.resolveRecordingTarget(...a),
          resolveOwnRecordingTarget: () => s.own.resolve(), guard: live });
        const ax = c.createAXAdapters({ client: s.client });
        const stepNarration = new Map((contract.plan.steps || []).map(step => [step.id, step.narration]));
        // Recheck turn/plugin authority immediately before every native operation.
        const guarded = {};
        for (const [group, method] of [['target', 'validate'], ['checks', 'evaluate'], ['action', 'execute']]) {
          guarded[group] = { [method]: async (...a) => {
            await live();
            if (contract.liveMode === true && group === 'action' && method === 'execute' && typeof liveNarrate === 'function') {
              const ctx = a[1];
              const narration = stepNarration.get(ctx?.stepId);
              const spoken = narration ? Promise.resolve(liveNarrate(narration, { signal: ctx?.signal || s.signal, voice: contract.voice })).catch(() => {}) : Promise.resolve();
              const [actionResult] = await Promise.all([ax[group][method](...a), spoken]);
              return actionResult;
            }
            return ax[group][method](...a);
          } };
        }
        const persistence = c.createFilePersistence({ root: privateDirectory(stateRoot, true) });
        const state = await c.createRunner({ adapters: { ...guarded, capture: s.capture, persistence } }).run({ plan: contract.plan,
          host: { botId, taskId: turnId, onStop: cancel => { s.stopCallbacks.add(cancel); return () => s.stopCallbacks.delete(cancel); } }, signal: s.signal });
        writeNew(path.join(s.runRoot, 'director.json'), state);
        check(state.status === 'completed' && state.capture?.status === 'stopped', '演示已停止，尚未完成全部分镜：' + String(state.reason || state.status));
        await live();
        if (contract.liveMode === true) {
          s.stage = 'completed';
          result = { ok: true, live: true, status: s.stage, runId: s.runId, recordingId: s.capture.recordingId, cards: [], receipts: [] };
        } else {
          s.stage = 'exporting'; notify();
          const metadata = recording.getMetadata(botId, s.capture.recordingId);
          check(metadata.source === s.source && !metadata.scope, '原片来源与演示不符');
          const rawDir = privateDirectory(path.join(recording.root, s.capture.recordingId));
          const source = path.join(rawDir, 'video.mp4'), stat = fs.lstatSync(source);
          check(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.uid === process.getuid(), '原片不是当前用户的真实文件');
          const narrated = await c.exportNarration({ schemaVersion: 1, source, outputDir: path.join(s.runRoot, 'export'),
            voice: contract.voice, rate: contract.rate, ...c.segmentsFromDirector(state) }, { signal: s.signal });
          await live();
          const publication = await publishArtifacts({ store, botId, runId: s.runId, sourceRoot: s.runRoot, signal: s.signal, guard: live, presentFile,
            artifacts: [{ kind: 'film', path: narrated.output, sha256: narrated.outputSha256 },
              { kind: 'captions', path: narrated.captions, sha256: await hashFile(narrated.captions) }] });
          writeNew(path.join(s.runRoot, 'publication.json'), publication);
          s.stage = publication.ok ? 'completed' : 'failed';
          result = { ok: publication.ok, status: s.stage, runId: s.runId, recordingId: s.capture.recordingId,
            cards: publication.cards, receipts: publication.receipts, ...(publication.code ? { code: publication.code } : {}) };
        }
      } catch (error) {
        s.stage = s.signal.aborted ? 'cancelled' : 'failed';
        if (s.runRoot) writeNew(path.join(s.runRoot, 'failure.json'), { status: s.stage, code: error.code || 'APP_DEMO_FAILED', message: error.message });
        throw error;
      } finally {
        callSignal?.removeEventListener('abort', operationAbort);
        try { await cleanup(); }
        catch (cause) { s.stage = 'cleanup-unconfirmed'; notify(); throw Object.assign(new Error('演示资源尚未确认停止'), { code: 'AGENT_CLEANUP_FAILED', cause }); }
        notify();
      }
      return result;
    }

    return Object.freeze({
      prepare(args, context = {}) {
        if (args.action === 'stop') return stop();
        return operate(async () => {
          context.signal?.addEventListener('abort', externalStop, { once: true });
          if (context.signal?.aborted) externalStop();
          try {
            await live();
            if (args.action === 'status') return { ok: true, status: s.stage, runId: s.runId || null, recordingId: s.capture?.recordingId || null };
            if (args.action === 'list-apps') { const runtime = await getRuntime({botId,turnId,signal:s.signal,guard:live}); await live(); return await runtime.capture.listApplications({ botId, signal: s.signal, guard: live }); }
            if (args.action === 'inspect') return await inspect(args);
            if (args.action === 'plan') return await plan(args);
            fail('APP_DEMO_INVALID', '未知演示准备操作');
          } finally { context.signal?.removeEventListener('abort', externalStop); }
        });
      },
      // A model may finish its reply normally after receiving a failed tool
      // result. That does not make an approved demonstration successful.
      assertSuccessfulExecution() {
        if (!s.used || s.stage === 'completed') return;
        if (s.stage === 'cleanup-unconfirmed') fail('AGENT_CLEANUP_FAILED', '演示资源尚未确认停止，请查看执行记录。');
        fail('APP_DEMO_INCOMPLETE', '应用演示未完成，已停止后续操作。请查看执行记录后，再开始新的演示方案。');
      },
      preview, run: (args, context) => operate(() => execute(args, context)), close: stop
    });
  }
  return Object.freeze({ bindTurn, get busy() { return !!active; },
    ownsRecording: (botId, id) => active?.botId === botId && active.capture?.recordingId === id,
    stopRecording: (botId, id) => { check(active?.botId === botId && active.capture?.recordingId === id, '不是当前演示录制'); return active.stop(); },
    async close() { closed = true; const results = await Promise.allSettled([...turns].map(s => s.stop())); const failed = results.find(r => r.status === 'rejected'); if (failed) throw failed.reason; }
  });
}

module.exports = { createAppDemoHost };
