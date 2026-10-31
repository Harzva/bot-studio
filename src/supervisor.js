'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJson, validBotId } = require('./persistence');
const { apiExecutionMode } = require('./delegation');
const { reviewContract } = require('./supervisor-role');
const { normalizeChecks } = require('./supervisor-checks');
const copy = value => JSON.parse(JSON.stringify(value));
const terminal = task => task && ['done', 'failed', 'canceled', 'interrupted'].includes(task.status);
function fail(message) { throw Object.assign(new Error(message), { code: 'SUPERVISION_INVALID' }) }
// 真实模型可能把决策 JSON 包进 Markdown 或说明文字；提取第一个平衡的 JSON 对象，
// 解析不出或形状不对仍按无效决策处理（needs_user），绝不放宽动作枚举。
function parseDecision(raw) {
  const text = String(raw || '');
  const attempts = [];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) attempts.push(fenced[1]);
  const start = text.indexOf('{');
  if (start >= 0) {
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (!depth) { attempts.push(text.slice(start, i + 1)); break; } }
    }
  }
  attempts.push(text);
  for (const attempt of attempts) {
    try { const value = JSON.parse(attempt); if (value && typeof value === 'object' && !Array.isArray(value)) return value; } catch (_) {}
  }
  return null;
}
function text(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail('监督任务字段为空或过长');
  return value.trim();
}

// One local owner (the desktop process). TaskBoard remains the execution ledger.
// Persist dispatch intent before enqueue and reuse that exact task id after a crash.
class Supervisor {
  constructor({ file, board, dispatch, authorize, workspace, changed = () => {}, checksEngine = null, taskIntegrity = () => ({ reliable: true }), canRetryReview = () => false }) {
    Object.assign(this, { file, board, dispatch, authorize, workspace, changed, checksEngine, taskIntegrity, canRetryReview });
    this.verifying = new Map();
    this.closed = false;
    this.jobs = new Map();
    this.dirty = new Set();
    this.state = { version: 1, missions: [] };
    if (fs.existsSync(file)) {
      // Corruption must not silently restore an older active grant or paused job.
      const state = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (state.version !== 1 || !Array.isArray(state.missions) || state.missions.length > 100) fail('监督任务存储无效');
      this.state = state;
    }
  }
  get(id) { return this.state.missions.find(m => m.id === id); }
  reviewSummary(task) {
    if (!this.state.missions.some(m => m.pending?.id === task.id && m.pending.kind === 'review' || m.history.some(h => h.reviewTaskId === task.id))) return null;
    try {
      const decision = JSON.parse(task.output);
      const label = { continue: '继续推进', complete: '申请完成，等待产物核验', needs_user: '需要你处理' }[decision.action];
      return label && typeof decision.reason === 'string' ? '监督建议：' + label + '\n\n' + decision.reason.slice(0, 800) : null;
    } catch (_) { return null; }
  }
  save() { writeJson(this.file, this.state); }
  update(m, patch) {
    if (this.get(m.id) !== m) fail('监督任务状态已变化');
    const before = copy(this.state);
    Object.assign(m, patch, { updatedAt: Date.now() });
    try { this.save(); } catch (error) { this.state = before; throw error; }
    try { this.changed(copy(m)); } catch (_) {}
  }
  start(req, owner, grant = {}) {
    if (this.closed) fail('监督服务正在关闭');
    if (!validBotId(owner) || !validBotId(req.workerBotId) || owner === req.workerBotId) fail('监督者和执行者须是两个有效 Bot');
    if (!grant.approvalId || !grant.runId) fail('启动监督任务需要已确认的执行授权');
    const spec = { objective: text(req.objective, 1500), instruction: text(req.instruction, 2500),
      criteria: (req.criteria || []).map(s => text(s, 300)), workerBotId: req.workerBotId,
      maxRounds: req.maxRounds === undefined ? 3 : req.maxRounds,
      checks: normalizeChecks(req.checks) };
    if (!spec.criteria.length || spec.criteria.length > 10 || !spec.checks.length || spec.checks.length > 8 ||
        !Number.isInteger(spec.maxRounds) || spec.maxRounds < 1 || spec.maxRounds > 10) fail('需要完成标准、产物检查及1至10轮预算');
    for (const c of spec.checks) {
      if (path.isAbsolute(c.file) || c.file.split(/[\\/]/).some(s => !s || s === '..' || s === '.')) fail('核验文件必须在执行者工作目录内');
    }
    if (JSON.stringify(spec).length > 3600) fail('任务书过长，请精简目标和产物检查');
    const digest = crypto.createHash('sha256').update(JSON.stringify({ spec, owner })).digest('hex');
    const prior = this.state.missions.find(m => m.grant.approvalId === grant.approvalId);
    if (prior) { if (prior.digest !== digest) fail('同一授权不能用于不同监督任务'); return copy(prior); }
    if (this.state.missions.length >= 100) fail('监督任务记录已达100条，请先归档');
    const m = { id: 'mission_' + crypto.randomUUID(), ...spec, supervisorBotId: owner,
      grant: { approvalId: text(grant.approvalId, 160), runId: text(grant.runId, 160) }, digest,
      status: 'active', round: 1, history: [], createdAt: Date.now(), pending: null };
    m.authority = this.authorize(m);
    m.cwd = fs.realpathSync(this.workspace(m.workerBotId));
    if (m.checks.some(c => c.kind?.startsWith('node-'))) {
      if (!this.checksEngine || !grant.supervisionContract) fail('Node验收需要宿主预览及明确审批');
      const contract = this.preview(req, owner);
      if (JSON.stringify(contract) !== JSON.stringify(grant.supervisionContract)) fail('验收目录或Node身份已在审批期间变化');
      m.checkContract = contract;
    }
    m.pending = { id: m.id + '_1_worker', kind: 'worker', instruction: m.instruction, phase: 'prepared' };
    this.state.missions.push(m);
    try { this.save(); } catch (error) { this.state.missions.pop(); throw error; }
    this.wake(m.id);
    return copy(m);
  }
  preview(req, owner) {
    const checks = normalizeChecks(req.checks);
    this.authorize({ supervisorBotId: owner, workerBotId: req.workerBotId });
    const cwd = fs.realpathSync(this.workspace(req.workerBotId));
    if (!this.checksEngine) { if (checks.some(c => c.kind?.startsWith('node-'))) fail('宿主没有Node验收能力'); return { version: 1, cwd, checks, node: null }; }
    return this.checksEngine.plan(checks, cwd);
  }
  pinnedTaskIds() {
    const ids = new Set();
    for (const m of this.state.missions) if (m.status === 'active') {
      if (m.pending?.id) ids.add(m.pending.id);
      ids.add(m.id + '_' + m.round + '_worker');
      for (const h of m.history || []) { ids.add(h.workerTaskId); ids.add(h.reviewTaskId); }
      for (const id of m.reviewAttempts || []) ids.add(id);
    }
    return ids;
  }
  assertDispatch(req,ctx,owner) {
    const m=this.get(ctx.taskId), disk=JSON.parse(fs.readFileSync(this.file,'utf8')).missions.find(v=>v.id===ctx.taskId);
    if(!m||!disk||!this.current(m)||disk.status!=='active'||JSON.stringify(m.pending)!==JSON.stringify(disk.pending)||
      m.pending?.phase!=='prepared'||ctx.supervisionDispatchId!==m.pending.id||ctx.runId!==m.id||owner!==m.supervisorBotId||ctx.approvalId!==m.grant.approvalId||
      req.botId!==(m.pending.kind==='worker'?m.workerBotId:m.supervisorBotId)||JSON.stringify(this.authorize(m))!==JSON.stringify(m.authority)||JSON.stringify(req)!==JSON.stringify(this.dispatchRequest(m,m.pending)))fail('监督派单与持久授权不符');
    return m;
  }
  dispatchRequest(m,pending) {
    const instruction=pending.kind==='worker'?JSON.stringify({missionId:m.id,objective:m.objective,criteria:m.criteria,checks:m.checks,
      decisions:m.history.slice(-2).map(h=>({action:h.action,reason:h.reason.slice(0,160)})),instruction:pending.instruction}):pending.instruction;
    return{botId:pending.kind==='worker'?m.workerBotId:m.supervisorBotId,title:(pending.kind==='worker'?'执行 ':'验收 ')+m.objective.slice(0,40),instruction};
  }
  assertTask(task) {
    const m=this.get(task.supervisionMissionId);
    if(!m||!this.current(m)||m.pending?.id!==task.id||task.parentTaskId!==m.id||task.delegatorBotId!==m.supervisorBotId||task.dispatchApprovalId!==m.grant.approvalId||
      task.botId!==(m.pending.kind==='worker'?m.workerBotId:m.supervisorBotId)||JSON.stringify(this.authorize(m))!==JSON.stringify(m.authority))fail('监督任务授权已失效');
    return m;
  }
  readOnlyReviewProof(task) {
    if (!task?.supervisionMissionId) return null;
    const m = this.assertTask(task);
    if (m.pending.kind !== 'review' || task.executorKind !== 'api' || task.transport !== 'api' ||
        apiExecutionMode(task.apiExecution) !== 'text' || task.botId !== m.supervisorBotId) return null;
    const retryOf = m.pending.attempt ? m.reviewAttempts?.at(-1) : null;
    if (m.pending.attempt && (!retryOf || !this.board.get(retryOf) || this.board.get(retryOf).status !== 'interrupted')) return null;
    return { kind: 'supervision-text-review', missionId: m.id, taskId: task.id, ownerBotId: task.botId,
      authority: m.authority, retryOf: retryOf || null, interrupted: task.status === 'interrupted' };
  }
  revokeOwner(owner) { let failure; for(const m of this.state.missions.filter(m=>m.supervisorBotId===owner&&m.status==='active'))try{this.stop(owner,m.id,'监督授权或权限已变化，需重新明确授权');}catch(e){failure=e;} if(failure)throw failure; }
  syncAuthority() { if(this.closed)return; for(const m of this.state.missions.filter(m=>m.status==='active'))try{if(JSON.stringify(this.authorize(m))!==JSON.stringify(m.authority))this.revokeOwner(m.supervisorBotId);}catch(_){this.revokeOwner(m.supervisorBotId);} }
  prepare(m, kind, instruction) {
    this.update(m, { pending: { id: m.id + '_' + m.round + '_' + kind, kind, instruction, phase: 'prepared' } });
  }
  status(owner, id) {
    const list = this.state.missions.filter(m => m.supervisorBotId === owner && (!id || m.id === id));
    return copy(list);
  }
  /** 界面只读视图：目标/状态/轮数/最近决策，不暴露派单 prompt 原文。 */
  view() {
    return this.state.missions.map(m => ({
      id: m.id, objective: m.objective, status: m.status, reason: m.reason || '',
      round: m.round, maxRounds: m.maxRounds, supervisorBotId: m.supervisorBotId, workerBotId: m.workerBotId,
      criteria: m.criteria, checks: m.checks, checksResult: m.checksResult || null,
      createdAt: m.createdAt, updatedAt: m.updatedAt || m.createdAt,
      pendingKind: m.pending ? m.pending.kind : null,
      verification: m.verification ? { stage: m.verification.stage, phase: m.verification.phase } : null,
      checkContract: m.checkContract || null, reviewAttempts: (m.reviewAttempts || []).length,
      history: (m.history || []).slice(-3).map(h => ({ round: h.round, action: h.action, reason: String(h.reason || '').slice(0, 400) }))
    }));
  }
  /** 用户在界面上主动停止：按任务找到监督者并走同一条持久停止路径。 */
  stopAsUser(id) {
    const m = this.get(String(id || ''));
    if (!m) fail('找不到这个监督任务');
    return this.stop(m.supervisorBotId, m.id, '用户在界面停止');
  }
  stop(owner, id, reason = '用户主动停止') {
    const m = this.get(id);
    if (!m || m.supervisorBotId !== owner) fail('找不到当前监督者的任务');
    if (m.status === 'complete' || m.status === 'paused') return copy(m);
    let saveError;
    try { this.update(m, { status: 'paused', reason }); } // Stop fence before cancellation/event delivery.
    catch (error) {
      // Even when disk is unavailable, obey Stop in this process. Report that
      // restart safety is unconfirmed rather than claiming durable success.
      this.get(id).status = 'paused';
      this.get(id).reason = '停止状态未能保存，重启前必须核查：' + error.message;
      this.closed = true;
      saveError = error;
    }
    this.verifying.get(id)?.abort();
    const task = m.pending && this.board.get(m.pending.id);
    if (task && !terminal(task)) this.board.cancel(task.id);
    if (saveError) throw saveError;
    return copy(m);
  }
  stopRun(runId) {
    for (const m of this.state.missions.filter(m => m.grant.runId === runId && m.status === 'active')) this.stop(m.supervisorBotId, m.id);
  }
  stopTask(taskId) {
    const m = this.state.missions.find(m => m.pending?.id === taskId && m.status === 'active');
    if (m) this.stop(m.supervisorBotId, m.id);
    return !!m;
  }
  notify(task) {
    const m = this.state.missions.find(m => m.pending?.id === task.id && m.status === 'active');
    if (m) this.wake(m.id);
  }
  recover() {
    for (const m of this.state.missions.filter(m => m.status === 'active')) {
      const integrity = this.taskIntegrity();
      if (!integrity.reliable && !(integrity.missing && integrity.safeInitial === true && m.round === 1 && m.pending?.phase === 'prepared' && !m.history.length && !m.verification)) {
        this.update(m, { status: 'needs_user', reason: '执行账本缺失、损坏或来自备份，不能确认副作用，未重新派单' });
      } else if (!m.pending) this.update(m, { status: 'needs_user', reason: '任务检查点不完整，未重新派单' });
      else if (m.verification?.phase === 'running' && m.checks.some(c => c.kind === 'node-test')) {
        this.update(m, { status: 'needs_user', reason: 'Node测试验收在退出时未确认结果，需核查副作用，未自动重跑' });
      } else {
        if (m.verification?.phase === 'running') this.update(m, { verification: null });
        this.wake(m.id);
      }
    }
  }
  wake(id) {
    if (this.closed) return;
    if (this.jobs.has(id)) { this.dirty.add(id); return; }
    const job = new Promise(resolve => setImmediate(resolve)).then(() => this.drive(id))
      .catch(error => {
        const m = this.get(id);
        if (m?.status === 'active' && !this.closed) this.update(m, { status: 'needs_user', reason: String(error.message).slice(0, 800) });
      }).finally(() => { this.jobs.delete(id); if (this.dirty.delete(id)) this.wake(id); });
    // Retain rejected persistence failures for flush() and avoid unhandled rejection.
    job.catch(error => { this.lastError = error; });
    this.jobs.set(id, job);
  }
  async flush() { while (this.jobs.size) await Promise.all([...this.jobs.values()]); }
  proof(m) {
    return m.checks.map(check => {
      try {
        const root = fs.realpathSync(this.workspace(m.workerBotId));
        if (root !== m.cwd) fail('执行目录身份已变化');
        const target = path.join(root, check.file), actual = fs.realpathSync(target);
        if (!actual.startsWith(root + path.sep) || actual !== target) fail('核验文件链接或路径越界');
        const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        let bytes;
        try {
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || stat.size > 262144) fail('核验文件类型或大小无效');
          bytes = fs.readFileSync(fd);
          if (bytes.length > 262144) fail('核验文件过大');
        } finally { fs.closeSync(fd); }
        return { ...check, ok: bytes.toString('utf8').includes(check.contains),
          sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
      } catch (error) { return { ...check, ok: false, error: error.code || error.message }; }
    });
  }
  current(m) {
    return !this.closed && this.get(m.id) === m && m.status === 'active';
  }
  async collectProof(m, stage) {
    if (!this.current(m)) return null;
    if (fs.realpathSync(this.workspace(m.workerBotId)) !== m.cwd) fail('执行目录身份已变化');
    if (m.verification?.stage === stage && m.verification.phase === 'done' && m.verification.round === m.round) {
      if (this.checksEngine && !this.checksEngine.fresh(m, m.verification.results)) fail('已保存验收与当前产物不一致，需要重新核查');
      if (m.verification.results.some(r => r.ambiguous)) fail('已保存测试回执结果不明，需人工核查');
      return m.verification.results;
    }
    const controller = new AbortController();
    this.verifying.set(m.id, controller);
    this.update(m, { verification: { stage, phase: 'running', round: m.round, startedAt: Date.now() } });
    try {
      const results = this.checksEngine ? await this.checksEngine.run(m, { signal: controller.signal, stage }) : this.proof(m);
      if (!this.current(m) || controller.signal.aborted) return null;
      if (fs.realpathSync(this.workspace(m.workerBotId)) !== m.cwd) fail('验收期间执行目录发生变化');
      if (JSON.stringify(this.authorize(m)) !== JSON.stringify(m.authority)) fail('验收期间Bot绑定或权限变化');
      if (this.checksEngine && results.every(r => r.ok) && !this.checksEngine.fresh(m, results)) fail('验收证据缺失、运行时或项目输入已变化');
      this.update(m, { verification: { stage, phase: 'done', round: m.round, results }, checksResult: results });
      if (results.some(r => r.ambiguous)) fail('Node测试未确认正常结束，需要核查副作用，未自动重跑');
      return results;
    } finally { if (this.verifying.get(m.id) === controller) this.verifying.delete(m.id); }
  }
  async drive(id) {
    for (;;) {
      const m = this.get(id);
      if (this.closed || !m || m.status !== 'active') return;
      if (JSON.stringify(this.authorize(m)) !== JSON.stringify(m.authority)) fail('Bot绑定或权限已变化，需要重新核对授权');
      const pending = m.pending;
      if (!pending) fail('缺少执行检查点');
      let task = this.board.get(pending.id);
      if (!task) {
        if (pending.phase !== 'prepared') fail('执行回执缺失，未重复派单');
        const req=this.dispatchRequest(m,pending);
        if(req.instruction.length>6000)fail('完整监督上下文超过任务书上限，未截断派发');
        await this.dispatch(req,{supervisionDispatchId:pending.id,runId:m.id,taskId:m.id,approvalId:m.grant.approvalId},m.supervisorBotId);
        if(JSON.stringify(this.authorize(m))!==JSON.stringify(m.authority))fail('监督授权已变化');
        if (this.closed) return; // App shutdown is interruption, never user cancellation.
        if (this.get(id)?.status !== 'active') {
          task = this.board.get(pending.id);
          if (task && !terminal(task)) this.board.cancel(task.id);
          return;
        }
        this.update(m, { pending: { ...pending, phase: 'submitted' } });
        task = this.board.get(pending.id);
        if (!task) fail('派单没有返回可核实的执行记录');
      }
      const expectedBot = pending.kind === 'worker' ? m.workerBotId : m.supervisorBotId;
      if (task.botId !== expectedBot || task.delegatorBotId !== m.supervisorBotId || task.parentTaskId !== m.id) fail('执行回执身份与原监督任务不符');
      if (!terminal(task)) return;
      if (task.status === 'canceled') { this.stop(m.supervisorBotId, m.id, '执行任务被主动取消'); return; }
      if (task.resultPending || task.remoteCancelPending || ['sending', 'unknown'].includes(task.remoteSubmission)) fail('执行结果尚未可靠保存，需核对原回执');
      if (task.status === 'interrupted') {
        if (pending.kind !== 'review' || !this.canRetryReview(task, m)) fail('重启恢复发现未确认的中断执行，需核对已发生的操作，未自动重跑');
        const attempt = (pending.attempt || 0) + 1;
        if (attempt > 2) fail('只读验收恢复次数已达上限，需要人工核查');
        this.update(m, { reviewAttempts: [...(m.reviewAttempts || []), task.id], pending: { ...pending,
          id: m.id + '_' + m.round + '_review_retry_' + attempt, attempt, phase: 'prepared' } });
        continue;
      }
      if (task.completionStatus === 'unknown') fail('执行结果不明确，需核对已发生的操作，未自动重跑');
      if (pending.kind === 'worker') {
        const checks = await this.collectProof(m, 'worker');
        if (!checks || !this.current(m)) return;
        // Watchdog evidence for the reviewer: a worker output identical to the
        // previous round means the mission is spinning in place (原地打转) and
        // must not be continued with the same or a near-identical instruction.
        const previousWorker = m.round > 1 ? this.board.get(`${m.id}_${m.round - 1}_worker`) : null;
        const workerOutput = value => String(value && value.output || '').slice(0, 1200);
        const stagnant = Boolean(previousWorker && previousWorker.status === 'done' && task.status === 'done'
          && workerOutput(previousWorker) === workerOutput(task));
        const report = { missionId: m.id, objective: m.objective, criteria: m.criteria,
          round: m.round, maxRounds: m.maxRounds, decisions: m.history.slice(-2).map(h => ({ action: h.action, reason: h.reason.slice(0, 160) })),
          progress: { stagnant, comparedWithRound: previousWorker ? m.round - 1 : null },
          worker: { taskId: task.id, status: task.status, output: String(task.output || '').slice(0, 1200), error: task.error }, checks: checks.map(c => ({ kind: c.kind || 'file-contains', file: c.file, ok: c.ok, sha256: c.sha256,
            exitCode: c.exitCode, summary: c.summary, inputsSha256: c.inputs?.sha256, error: c.error, diagnostic: c.diagnostic?.slice(0, 200), receiptId: c.receiptId })) };
        this.prepare(m, 'review', reviewContract + '\n' + JSON.stringify(report));
        continue;
      }
      if (task.status !== 'done') fail('监督判断调用失败，需核查，未重派执行任务');
      const decision = parseDecision(task.output);
      if (!decision) fail('监督者未返回有效决策 JSON');
      if (!decision || !['continue', 'complete', 'needs_user'].includes(decision.action)) fail('监督决策动作无效');
      const reason = text(decision.reason, 800);
      const history = [...m.history, { round: m.round, workerTaskId: m.id + '_' + m.round + '_worker', reviewTaskId: task.id,
        action: decision.action, reason }];
      if (decision.action === 'complete') {
        const checks = await this.collectProof(m, 'complete');
        if (!checks || !this.current(m)) return;
        const worker = this.board.get(m.id + '_' + m.round + '_worker');
        if (worker?.status !== 'done' || worker.resultPending || ['unknown', 'unmet'].includes(worker.completionStatus) || !checks.every(check => check.ok)) {
          this.update(m, { history, status: 'needs_user', reason: '监督者申请完成，但独立产物核验未通过', checksResult: checks });
        } else this.update(m, { history, status: 'complete', reason, checksResult: checks });
        return;
      }
      if (decision.action === 'needs_user' || m.round >= m.maxRounds) {
        this.update(m, { history, status: 'needs_user', reason: m.round >= m.maxRounds ? '已达授权轮数；' + reason : reason }); return;
      }
      const instruction = text(decision.instruction, 2500);
      if (m.history.some(h => h.instruction === instruction)) fail('监督者重复相同指令，停止自动重试');
      history[history.length - 1].instruction = instruction;
      // Advance round and prepare next intent in one atomic commit.
      const round = m.round + 1;
      this.update(m, { history, round, verification: null, pending: { id: m.id + '_' + round + '_worker', kind: 'worker', instruction, phase: 'prepared' } });
    }
  }
  close() { this.closed = true; for (const controller of this.verifying.values()) controller.abort(); }
}

module.exports = { Supervisor, parseDecision };
