'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { digest } = require('./bot-service-contract');
const { validBotId } = require('./persistence');
const { AUTOMATION_STATE, createAutomationStore } = require('./proactive-automation-store');

const RULE_FIELDS = ['name', 'kind', 'botId', 'workspace', 'accessMode', 'prompt', 'projectId', 'pr',
  'originTaskId', 'at', 'intervalMs', 'deadline', 'topic', 'scope', 'events'];
const RULE_KINDS = new Set(['scan', 'schedule', 'event', 'pr-wait']);
const RULE_STATUS = new Set(['paused', 'active', 'consumed', 'blocked']);
const PR_EVENTS = new Set(['ci-failed', 'ci-finished', 'review', 'merged', 'closed', 'conflict', 'updated']);
const RUN_STATUS = new Set(['dispatching', 'busy', 'submitted', 'completed', 'failed', 'canceled', 'unknown', 'blocked']);
const RECONCILABLE = new Set(['dispatching', 'submitted', 'unknown']);
const IN_FLIGHT = new Set(['dispatching', 'submitted', 'unknown']);
const TERMINAL = new Set(['completed', 'failed', 'canceled', 'blocked']);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const BINDING_DIGEST = /^[a-f0-9]{64}$/;
const PR_REF = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}#[1-9]\d{0,9}$/i;
const LIMITS = Object.freeze({ rules: 64, runs: 4096, suggestions: 32, dismissals: 256, pollMs: 60_000,
  retryMs: 5_000, maxInterval: 366 * 24 * 60 * 60 * 1_000 });

const plain = value => value && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const clone = value => JSON.parse(JSON.stringify(value));
const fail = (code, message) => Object.assign(new Error(message), { code });
const boundInt = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const once = rule => rule.kind === 'pr-wait' || rule.kind === 'schedule' && !rule.intervalMs;
const currentRevision = (record, initial) => record?.id === initial.id && record.revision === initial.revision;
const problem = (code, message) => ({ code, message });

function keys(input, allowed) {
  if (!plain(input) || Reflect.ownKeys(input).some(key => !allowed.includes(key) ||
      !Object.hasOwn(Object.getOwnPropertyDescriptor(input, key), 'value'))) {
    throw fail('AUTOMATION_INVALID', '自动化参数包含无法识别的字段。');
  }
}

function text(value, limit, label) {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\p{Bidi_Control}]/u.test(value) || value.length > limit) {
    throw fail('AUTOMATION_INVALID', label + '需要有效文本。');
  }
  return value.trim();
}

function atom(value, label, limit = 160) {
  const found = text(value, limit, label);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:#/@+-]*$/.test(found)) {
    throw fail('AUTOMATION_INVALID', label + '包含不可识别的字符。');
  }
  return found;
}

function timestamp(value, label) {
  const parsed = typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
    ? Date.parse(value) : value;
  if (!boundInt(parsed)) throw fail('AUTOMATION_INVALID', label + '需要带时区的 ISO 时间或 Unix 毫秒。');
  return parsed;
}

function interval(value) {
  if (!Number.isSafeInteger(value) || value < 1_000 || value > LIMITS.maxInterval) {
    throw fail('AUTOMATION_INVALID', '检查间隔应为一秒至一年内的毫秒整数。');
  }
  return value;
}

function boundedData(value, maximum, label) {
  // Values crossing the authority boundary remain JSON evidence. Never retain
  // arbitrary adapter objects or functions, even when their source is local.
  let bytes;
  try { bytes = JSON.stringify(value); } catch { /* report a typed validation error below */ }
  if (typeof bytes !== 'string' || Buffer.byteLength(bytes) > maximum) {
    throw fail('AUTOMATION_INVALID', label + '不是有效的有界 JSON 数据。');
  }
  return JSON.parse(bytes);
}

function normalizeRule(input) {
  keys(input, RULE_FIELDS);
  const { kind, botId } = input;
  if (!RULE_KINDS.has(kind) || !validBotId(botId)) throw fail('AUTOMATION_INVALID', '请选择有效的规则类型和 Bot。');
  const typeFields = {
    scan: ['projectId', 'pr', 'intervalMs'],
    schedule: ['at', 'intervalMs'],
    event: ['topic', 'scope'],
    'pr-wait': ['pr', 'originTaskId', 'deadline', 'events']
  };
  const common = ['name', 'kind', 'botId', 'workspace', 'accessMode', 'prompt'];
  keys(input, [...common, ...typeFields[kind]]);
  const result = {
    name: text(input.name, 120, '规则名称'),
    kind,
    botId,
    accessMode: input.accessMode ?? 'read-only'
  };
  if (!['read-only', 'workspace-write'].includes(result.accessMode)) {
    throw fail('AUTOMATION_INVALID', '任务权限应为 read-only 或 workspace-write。');
  }
  if (input.workspace !== undefined) {
    const workspace = text(input.workspace, 2_048, '工作目录');
    if (!path.isAbsolute(workspace)) throw fail('AUTOMATION_INVALID', '请选择绝对工作目录。');
    result.workspace = workspace;
  }
  if (result.accessMode === 'workspace-write' && !result.workspace) {
    throw fail('AUTOMATION_INVALID', '写入权限应绑定明确的工作目录。');
  }
  if (input.prompt !== undefined || kind === 'schedule' || kind === 'event') {
    result.prompt = text(input.prompt, 4_000, '任务指令');
  }
  if (input.pr !== undefined) {
    const pr = text(input.pr, 160, 'GitHub PR');
    if (!PR_REF.test(pr) || /\/(?:\.|\.\.)#/.test(pr)) throw fail('AUTOMATION_INVALID', '请选择 owner/repo#123 格式的 GitHub PR。');
    result.pr = pr.toLowerCase();
  }
  if (input.intervalMs !== undefined) result.intervalMs = interval(input.intervalMs);
  if (kind === 'scan') {
    if (input.projectId !== undefined) result.projectId = atom(input.projectId, '项目标识');
    if (!result.projectId && !result.pr) throw fail('AUTOMATION_INVALID', '请选择一个项目或 PR 作为巡查范围。');
  }
  if (kind === 'schedule') {
    if (input.at !== undefined) result.at = timestamp(input.at, '计划时间');
    if (result.at === undefined && !result.intervalMs) throw fail('AUTOMATION_INVALID', '请填写计划时间或触发间隔。');
  }
  if (kind === 'event') {
    result.topic = atom(input.topic, '事件主题');
    result.scope = atom(input.scope, '事件范围');
  }
  if (kind === 'pr-wait') {
    if (!result.pr) throw fail('AUTOMATION_INVALID', '请选择需要等待的 GitHub PR。');
    result.originTaskId = atom(input.originTaskId, '原任务标识');
    result.deadline = timestamp(input.deadline, '等待期限');
    const events = input.events ?? [...PR_EVENTS];
    if (!Array.isArray(events) || !events.length || events.length > PR_EVENTS.size ||
        new Set(events).size !== events.length || events.some(event => !PR_EVENTS.has(event))) {
      throw fail('AUTOMATION_INVALID', '请选择可识别且互不重复的 PR 事件。');
    }
    result.events = [...events];
  }
  return result;
}

function viewRule(rule) {
  const { binding, lastSlot, baseline, suggestions, dismissed, ...view } = rule;
  return clone({ ...view, baseline: baseline ? { head: baseline.head, revision: baseline.revision } : null });
}

function viewRun(run) {
  const { binding, occurrence, ...view } = run;
  return clone(view);
}

function validateState(doc) {
  if (!plain(doc) || !Array.isArray(doc.rules) || doc.rules.length > LIMITS.rules ||
      !Array.isArray(doc.runs) || doc.runs.length > LIMITS.runs) throw new Error('ledger shape');
  const rules = new Map();
  for (const rule of doc.rules) {
    if (!plain(rule) || !/^auto_[a-f0-9-]+$/.test(rule.id) || rules.has(rule.id) ||
        !Number.isSafeInteger(rule.revision) || rule.revision < 1 || !RULE_STATUS.has(rule.status) ||
        !Array.isArray(rule.suggestions) || rule.suggestions.length > LIMITS.suggestions ||
        !Array.isArray(rule.dismissed) || rule.dismissed.length > LIMITS.dismissals) throw new Error('rule shape');
    const fields = Object.fromEntries(RULE_FIELDS.filter(key => Object.hasOwn(rule, key)).map(key => [key, rule[key]]));
    if (digest(fields) !== digest(normalizeRule(fields)) ||
        ['active', 'consumed'].includes(rule.status) && (!plain(rule.binding) || !boundInt(rule.armedAt))) {
      throw new Error('rule binding');
    }
    rules.set(rule.id, rule);
  }
  const requestIds = new Set(), occurrences = new Set();
  for (const run of doc.runs) {
    const rule = rules.get(run?.ruleId);
    const identity = JSON.stringify([run?.ruleId, run?.occurrence]);
    if (!plain(run) || !rule || !UUID.test(run.requestId) || requestIds.has(run.requestId) ||
        occurrences.has(identity) || typeof run.occurrence !== 'string' ||
        !Number.isSafeInteger(run.ruleRevision) || run.ruleRevision > rule.revision ||
        !RUN_STATUS.has(run.status) || !plain(run.binding) || run.botId !== rule.botId) throw new Error('run shape');
    requestIds.add(run.requestId);
    occurrences.add(identity);
  }
}

function normalPr(pr, rule) {
  if (!plain(pr) || pr.key !== rule.pr || typeof pr.revision !== 'string' || !pr.revision ||
      typeof pr.head !== 'string' || !/^[a-f0-9]{40,64}$/i.test(pr.head)) {
    throw fail('AUTOMATION_OBSERVATION_INCOMPLETE', '暂无法确认指定 PR 的当前状态。');
  }
  return boundedData(pr, 8_192, 'PR 证据');
}

function adviceFrom(facts, rule) {
  if (!Array.isArray(facts?.suggestions)) throw fail('AUTOMATION_OBSERVATION_INCOMPLETE', '暂无法确认当前巡查证据。');
  const byKey = new Map();
  for (const item of facts.suggestions.slice(0, LIMITS.suggestions)) {
    const key = text(item?.key, 240, '建议对象');
    const revision = text(item?.revision, 160, '证据版本');
    if (byKey.has(key)) throw fail('AUTOMATION_OBSERVATION_INCOMPLETE', '巡查返回了无法区分的建议。');
    const evidence = boundedData(item.evidence, 4_096, '建议证据');
    byKey.set(key, {
      id: 'suggestion_' + digest([rule.id, key, revision, evidence]),
      key,
      revision,
      title: text(item.title, 200, '建议标题'),
      reason: text(item.reason, 800, '建议原因'),
      evidence
    });
  }
  return [...byKey.values()];
}

function receiptState(result, run) {
  if (!plain(result) || typeof result.id !== 'string' || result.id.length === 0 || result.id.length > 200 ||
      result.requestId !== run.requestId || result.botId !== run.botId) return null;
  const statuses = { queued: 'submitted', running: 'submitted', completed: 'completed', failed: 'failed',
    canceled: 'canceled', unknown: 'unknown', interrupted: 'unknown' };
  if (!Object.hasOwn(statuses, result.status)) return null;
  const errorCode = /^[A-Z][A-Z0-9_]{1,79}$/.test(result.errorCode || '') ? result.errorCode : undefined;
  return { status: statuses[result.status], receipt: { taskId: result.id, status: result.status,
    ...(errorCode ? { errorCode } : {}) } };
}

function createProactiveAutomation({ home, now = Date.now, resolveBinding, observe, prEvents, dispatch, lookup,
  botId, generation, assertOpen = () => {} } = {}) {
  if ([now, resolveBinding, observe, prEvents, dispatch, lookup].some(fn => typeof fn !== 'function')) {
    throw fail('AUTOMATION_INVALID_HOST', '自动化宿主未接通。');
  }
  const store = createAutomationStore(home, doc => {
    validateState(doc);
    if (botId && doc.rules.some(rule => rule.botId !== botId)) throw new Error('ledger Bot identity');
  });
  const running = new Map(), permits = new Set(), lastPoll = new Map(), lastLookup = new Map();
  let closed = false, ticking = null;
  const clock = () => timestamp(now(), '宿主时钟');
  const readRule = (id, doc = store.read()) => doc.rules.find(rule => rule.id === id);
  const readRun = (id, doc = store.read()) => doc.runs.find(run => run.requestId === id);
  const byOccurrence = (doc, rule, occurrence) => doc.runs.find(run => run.ruleId === rule.id && run.occurrence === occurrence);

  function requireOpen() {
    assertOpen();
    if (closed) throw fail('AUTOMATION_CLOSED', '自动化服务正在关闭。');
  }

  function requireRule(id) {
    const rule = readRule(id);
    if (!rule) throw fail('AUTOMATION_RULE_NOT_FOUND', '找不到这个自动化规则。');
    return rule;
  }

  function requireRevision(rule, expected) {
    if (expected !== undefined && expected !== rule.revision) {
      throw fail('AUTOMATION_REVISION_CHANGED', '规则版本已改变，请刷新后操作。');
    }
  }

  function approvalFor(rule, binding) {
    return { expectedRevision: rule.revision, bindingDigest: digest([rule.id, binding]) };
  }

  function requireApproval(rule, input) {
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1 ||
        typeof input.bindingDigest !== 'string' || !BINDING_DIGEST.test(input.bindingDigest)) {
      throw fail('AUTOMATION_APPROVAL_REQUIRED', '请查看规则并提交该次核对的版本与绑定摘要。');
    }
    requireRevision(rule, input.expectedRevision);
  }

  function requireApprovedBinding(rule, binding, expected) {
    if (approvalFor(rule, binding).bindingDigest !== expected) {
      throw fail('AUTOMATION_BINDING_CHANGED', '执行绑定已变化，请重新查看并确认。');
    }
  }

  function requireActive(rule) {
    if (rule.status !== 'active') throw fail('AUTOMATION_NOT_ACTIVE', '该规则当前未启用。');
  }

  async function bindingFor(rule) {
    let binding;
    try { binding = await resolveBinding(clone(rule)); } catch (error) {
      if (['AUTOMATION_CLOSED', 'AUTOMATION_NATIVE_WRITE_APPROVAL'].includes(error?.code)) throw error;
      throw fail('AUTOMATION_BINDING_CHANGED', '暂无法确认指定 Bot、工作区或原任务的绑定。');
    }
    if (!plain(binding)) throw fail('AUTOMATION_BINDING_CHANGED', '暂无法确认指定 Bot、工作区或原任务的绑定。');
    return boundedData(binding, 8_192, '授权绑定');
  }

  async function verifyBinding(rule, expected = rule.binding) {
    const live = await bindingFor(rule);
    requireOpen();
    if (!expected || digest(live) !== digest(expected)) {
      throw fail('AUTOMATION_BINDING_CHANGED', '授权目标已变化，请复查后重新启用规则。');
    }
    return live;
  }

  function view(doc, rule) {
    return {
      rule: viewRule(rule),
      suggestions: clone(rule.suggestions),
      runs: doc.runs.filter(run => run.ruleId === rule.id).slice(-100).reverse().map(viewRun)
    };
  }

  function patchRun(requestId, apply) {
    if (closed) return null;
    return store.update(doc => {
      const found = readRun(requestId, doc);
      if (!found) throw fail('AUTOMATION_RUN_NOT_FOUND', '找不到这个自动化请求。');
      apply(found);
      return viewRun(found);
    });
  }

  function markRuleProblem(rule, issue, blocked = false) {
    if (closed) return;
    const observedAt = clock();
    store.update(doc => {
      const current = readRule(rule.id, doc);
      if (!currentRevision(current, rule) || current.status !== 'active') return;
      if (blocked) {
        current.status = 'blocked';
        current.revision++;
        current.updatedAt = observedAt;
      }
      current.problem = issue;
    });
  }

  function clearRuleProblem(rule) {
    if (!rule.problem || closed) return;
    store.update(doc => {
      const current = readRule(rule.id, doc);
      if (currentRevision(current, rule) && current.status === 'active') delete current.problem;
    });
  }

  function claim(initial, occurrence, reason, trigger, adjust = () => true) {
    requireOpen();
    const at = clock();
    return store.update(doc => {
      const existing = byOccurrence(doc, initial, occurrence);
      if (existing) return { existing };
      const rule = readRule(initial.id, doc);
      if (!currentRevision(rule, initial) || rule.status !== 'active') return {};
      if (doc.runs.length >= LIMITS.runs) throw fail('AUTOMATION_LEDGER_LIMIT', '自动化回执已达容量，当前尚未派单。');
      if (!adjust(rule)) return {};
      const run = {
        requestId: randomUUID(), ruleId: rule.id, ruleRevision: rule.revision, botId: rule.botId, occurrence,
        reason, trigger: clone(trigger), binding: clone(rule.binding), originTaskId: rule.originTaskId ?? null,
        status: 'dispatching', createdAt: at, updatedAt: at
      };
      delete rule.problem;
      if (once(rule)) { rule.status = 'consumed'; rule.updatedAt = at; }
      doc.runs.push(run);
      return { run };
    });
  }

  function runtimeApproval(run) {
    const current = () => {
      requireOpen();
      const doc = store.read(), rule = readRule(run.ruleId, doc), persisted = readRun(run.requestId, doc);
      if (!permits.has(run.requestId) || !rule || rule.revision !== run.ruleRevision ||
          !['active', 'consumed'].includes(rule.status) || !persisted || !IN_FLIGHT.has(persisted.status)) {
        throw fail('AUTOMATION_RUN_REVOKED', '本轮规则的执行许可已失效。');
      }
      return rule;
    };
    const assert = () => { current(); };
    assert.revalidate = async ({ verifyEvidence = true } = {}) => {
      const rule = current();
      await verifyBinding(rule, run.binding);
      current();
      if (verifyEvidence) {
        await verifyTrigger(rule, run);
        current();
      }
    };
    return assert;
  }

  function finishAttempt(run, status, found, issue, fromLookup = false) {
    if (closed) return null;
    lastLookup.set(run.requestId, clock());
    const updated = patchRun(run.requestId, current => {
      if (TERMINAL.has(current.status) || (fromLookup && (current.status !== run.status || current.updatedAt !== run.updatedAt))) return;
      current.status = status;
      current.updatedAt = clock();
      if (found) current.receipt = found;
      if (issue) current.problem = issue;
      else delete current.problem;
    });
    if (TERMINAL.has(updated?.status) || updated?.status === 'busy') permits.delete(run.requestId);
    return updated;
  }

  async function verifyTrigger(rule, run) {
    if (run.reason === 'suggestion') {
      const facts = await observe(clone(rule));
      const matched = adviceFrom(facts, rule).some(item => item.id === run.trigger.suggestionId);
      if (!matched) throw fail('AUTOMATION_SUGGESTION_STALE', '建议证据已改变，请重新巡查。');
    }
    if (run.reason === 'pr-event') {
      const facts = await observe(clone(rule));
      const current = normalPr(facts?.pr, rule);
      if (current.head !== run.trigger.pr.head || current.revision !== run.trigger.pr.revision) {
        throw fail('AUTOMATION_PR_CHANGED', '触发时的 PR 证据已改变，需要人工核查。');
      }
    }
  }

  function attempt(run) {
    if (running.has(run.requestId)) return running.get(run.requestId);
    const operation = (async () => {
      let passedToExecutor = false;
      try {
        requireOpen();
        permits.add(run.requestId);
        const assert = runtimeApproval(run);
        const initial = requireRule(run.ruleId);
        await assert.revalidate();
        passedToExecutor = true;
        const result = await dispatch({ rule: viewRule(initial), binding: clone(run.binding), run: viewRun(run) }, assert);
        const found = receiptState(result, run);
        return found
          ? finishAttempt(run, found.status, found.receipt)
          : finishAttempt(run, 'unknown', null, problem('AUTOMATION_RECEIPT_UNKNOWN', '尚未取得可核对的原任务回执。'));
      } catch (error) {
        if (closed) return null;
        const code = error?.code;
        if (code === 'CLI_BUSY' && passedToExecutor) {
          return finishAttempt(run, 'busy', null, problem('CLI_BUSY', '执行容量暂满，等待原请求再次受理。'));
        }
        if (!passedToExecutor || error?.automationAdmission === 'not-sent') {
          if (code === 'AUTOMATION_BINDING_CHANGED') {
            const current = readRule(run.ruleId);
            if (current?.revision === run.ruleRevision) markRuleProblem(current, problem(code, '授权目标已变化。'), true);
          }
          const message = code === 'AUTOMATION_NATIVE_WRITE_APPROVAL' ? error.message : '本轮受理前的许可或证据已失效。';
          return finishAttempt(run, 'blocked', null, problem(code || 'AUTOMATION_NOT_DISPATCHED', message));
        }
        return finishAttempt(run, 'unknown', null, problem('AUTOMATION_RECEIPT_UNKNOWN', '当前无法确认是否受理，已保留原请求。'));
      }
    })();
    running.set(run.requestId, operation);
    operation.finally(() => { running.delete(run.requestId); }).catch(() => {});
    return operation;
  }

  async function reconcileRun(run, force = false) {
    if (closed || !RECONCILABLE.has(run.status) || running.has(run.requestId)) return viewRun(run);
    const at = clock();
    if (!force && at - (lastLookup.get(run.requestId) ?? -Infinity) < LIMITS.retryMs) return viewRun(run);
    lastLookup.set(run.requestId, at);
    let found;
    try { found = receiptState(await lookup(run.requestId, clone(run.binding)), run); } catch { /* an unconfirmed lookup keeps the original request */ }
    if (closed) return viewRun(run);
    const current = readRun(run.requestId);
    if (!current || !RECONCILABLE.has(current.status)) return viewRun(current || run);
    if (found) {
      if (current.status === found.status && current.receipt?.taskId === found.receipt.taskId &&
          current.receipt?.status === found.receipt.status && current.receipt?.errorCode === found.receipt.errorCode) return viewRun(current);
      if (current.status !== run.status || current.updatedAt !== run.updatedAt) return viewRun(current);
      return finishAttempt(run, found.status, found.receipt, undefined, true);
    }
    if (current.status === 'unknown') return viewRun(current);
    if (current.status !== run.status || current.updatedAt !== run.updatedAt) return viewRun(current);
    return finishAttempt(run, 'unknown', current.receipt, problem('AUTOMATION_RECEIPT_UNKNOWN',
      '未查到可确认终态，原请求保留待核对。'), true);
  }

  function finishClaim(result) {
    if (result.existing) return reconcileRun(result.existing);
    if (result.run) return attempt(result.run);
    return null;
  }

  async function refreshSuggestions(rule) {
    requireActive(rule);
    try {
      await verifyBinding(rule);
      const candidates = adviceFrom(await observe(clone(rule)), rule);
      requireOpen();
      const at = clock();
      return store.update(doc => {
        const current = readRule(rule.id, doc);
        if (!currentRevision(current, rule) || current.status !== 'active') return null;
        // Dismissal and adoption follow the evidence revision, not the time of
        // the next poll. Keep existing records when the source is unchanged.
        const prior = new Map(current.suggestions.map(item => [item.id, item]));
        current.suggestions = candidates.map(item => {
          const saved = prior.get(item.id);
          const adopted = byOccurrence(doc, current, item.id);
          const state = adopted ? 'accepted' : current.dismissed.includes(item.id) ? 'dismissed' : 'open';
          return { ...item, status: state, observedAt: saved?.observedAt ?? at };
        });
        delete current.problem;
        return view(doc, current);
      });
    } catch (error) {
      if (!closed) markRuleProblem(rule, problem(error?.code || 'AUTOMATION_OBSERVATION_INCOMPLETE',
        '暂无法确认当前巡查范围或事实。'), error?.code === 'AUTOMATION_BINDING_CHANGED');
      throw error;
    }
  }

  async function acceptSuggestion(rule, id, approval, check) {
    const prior = byOccurrence(store.read(), rule, id);
    if (prior && prior.ruleRevision === approval.expectedRevision &&
        approvalFor(rule, prior.binding).bindingDigest === approval.bindingDigest) {
      return { run: await reconcileRun(prior, true) };
    }
    requireApproval(rule, approval);
    requireActive(rule);
    requireApprovedBinding(rule, rule.binding, approval.bindingDigest);
    if (prior) return { run: await reconcileRun(prior, true) };
    const suggestion = rule.suggestions.find(item => item.id === id && item.status === 'open');
    if (!suggestion) throw fail('AUTOMATION_SUGGESTION_STALE', '建议已失效或已忽略，请刷新。');
    await verifyBinding(rule);
    const fresh = adviceFrom(await observe(clone(rule)), rule).find(item => item.id === id);
    if (!fresh) throw fail('AUTOMATION_SUGGESTION_STALE', '建议证据已改变，请重新巡查。');
    check();
    const result = claim(rule, id, 'suggestion', { suggestionId: id, evidence: fresh.evidence }, current => {
      const item = current.suggestions.find(candidate => candidate.id === id && candidate.status === 'open');
      if (!item) return false;
      item.status = 'accepted';
      return true;
    });
    const run = await finishClaim(result);
    if (!run) throw fail('AUTOMATION_SUGGESTION_STALE', '建议或规则状态已变化，请刷新。');
    return { run };
  }

  async function armRule(rule, approval, check) {
    requireApproval(rule, approval);
    if (rule.status === 'active') {
      requireApprovedBinding(rule, rule.binding, approval.bindingDigest);
      return { rule: viewRule(rule) };
    }
    if (once(rule) && byOccurrence(store.read(), rule, 'once')) {
      throw fail('AUTOMATION_ALREADY_TRIGGERED', '该规则已有一次性回执，请按原请求核查。');
    }
    const binding = await bindingFor(rule);
    requireApprovedBinding(rule, binding, approval.bindingDigest);
    const baseline = rule.kind === 'pr-wait' ? normalPr((await observe(clone(rule)))?.pr, rule) : null;
    requireOpen();
    const at = clock();
    if (rule.kind === 'pr-wait' && rule.deadline <= at ||
        rule.kind === 'schedule' && once(rule) && rule.at < at) {
      throw fail('AUTOMATION_TIME_ELAPSED', '规则设定的时间已过，请选择新的时间。');
    }
    const checkedBinding = await verifyBinding(rule, binding);
    check();
    return store.update(doc => {
      const current = readRule(rule.id, doc);
      requireRevision(current, rule.revision);
      if (once(current) && byOccurrence(doc, current, 'once')) throw fail('AUTOMATION_ALREADY_TRIGGERED', '该规则已有一次性回执。');
      current.status = 'active';
      current.binding = checkedBinding;
      current.armedAt = at;
      current.revision++;
      current.updatedAt = at;
      if (baseline) current.baseline = baseline;
      delete current.problem;
      lastPoll.delete(rule.id);
      return { rule: viewRule(current) };
    });
  }

  async function signal(input, check) {
    keys(input, ['action', 'topic', 'scope', 'key', 'detail']);
    const topic = atom(input.topic, '事件主题'), scope = atom(input.scope, '事件范围'), key = atom(input.key, '事件身份');
    const detail = input.detail === undefined ? null : boundedData(input.detail, 2_048, '事件数据');
    const matches = store.read().rules.filter(rule => rule.kind === 'event' && rule.topic === topic && rule.scope === scope);
    const occurrence = 'external:' + digest([topic, scope, key]);
    const results = [];
    for (const rule of matches) {
      const prior = byOccurrence(store.read(), rule, occurrence);
      if (prior) {
        results.push({ ruleId: rule.id, replay: true, run: await reconcileRun(prior, true) });
        continue;
      }
      if (rule.status !== 'active') {
        results.push({ ruleId: rule.id, status: rule.status });
        continue;
      }
      try { await verifyBinding(rule); } catch (error) {
        markRuleProblem(rule, problem(error?.code || 'AUTOMATION_BINDING_CHANGED', '授权目标已变化。'), true);
        results.push({ ruleId: rule.id, status: 'blocked' });
        continue;
      }
      check();
      const result = claim(rule, occurrence, 'event', { topic, scope, key, detail });
      const run = await finishClaim(result);
      results.push({ ruleId: rule.id, ...(run ? { run, replay: !!result.existing } : { status: 'stale' }) });
    }
    return { matched: matches.length, results };
  }

  async function dueSchedule(rule, at) {
    const anchor = rule.at ?? rule.armedAt + rule.intervalMs;
    if (anchor > at) return;
    const slot = once(rule) ? anchor : anchor + Math.floor((at - anchor) / rule.intervalMs) * rule.intervalMs;
    if (slot < rule.armedAt || rule.lastSlot !== undefined && slot <= rule.lastSlot) return;
    await verifyBinding(rule);
    return finishClaim(claim(rule, once(rule) ? 'once' : 'slot:' + slot, 'schedule', { scheduledAt: slot }, current => {
      if (current.lastSlot !== undefined && slot <= current.lastSlot) return false;
      current.lastSlot = slot;
      return true;
    }));
  }

  async function duePr(rule, at) {
    const expired = at >= rule.deadline;
    if (!expired && at - (lastPoll.get(rule.id) ?? -Infinity) < LIMITS.pollMs) return;
    lastPoll.set(rule.id, at);
    await verifyBinding(rule);
    if (expired || clock() >= rule.deadline) {
      return finishClaim(claim(rule, 'once', 'deadline', { deadline: rule.deadline, prRef: rule.pr }));
    }
    const facts = await observe(clone(rule));
    requireOpen();
    if (clock() >= rule.deadline) {
      return finishClaim(claim(rule, 'once', 'deadline', { deadline: rule.deadline, prRef: rule.pr }));
    }
    const pr = normalPr(facts?.pr, rule);
    const events = rule.baseline ? prEvents(rule.baseline, pr).filter(event => rule.events.includes(event)) : [];
    if (events.length) {
      return finishClaim(claim(rule, 'once', 'pr-event', { events, pr }, current =>
        current.baseline?.revision === rule.baseline?.revision));
    }
    if (rule.baseline?.revision !== pr.revision || rule.problem) {
      store.update(doc => {
        const current = readRule(rule.id, doc);
        if (!currentRevision(current, rule) || current.status !== 'active' ||
            current.baseline?.revision !== rule.baseline?.revision) return;
        current.baseline = pr;
        delete current.problem;
      });
    }
  }

  async function retryBusy(run, at) {
    if (closed || at - run.updatedAt < LIMITS.retryMs) return;
    const candidate = store.update(doc => {
      const current = readRun(run.requestId, doc), rule = readRule(run.ruleId, doc);
      if (!current || current.status !== 'busy') return null;
      if (!rule || rule.revision !== run.ruleRevision || !['active', 'consumed'].includes(rule.status)) {
        current.status = 'blocked';
        current.problem = problem('AUTOMATION_RUN_REVOKED', '受理等待期间，规则的执行许可已失效。');
        return null;
      }
      current.status = 'dispatching';
      current.updatedAt = at;
      return current;
    });
    if (candidate) await attempt(candidate);
  }

  async function poll(rule, at) {
    try {
      if (rule.kind === 'schedule') await dueSchedule(rule, at);
      if (rule.kind === 'pr-wait') await duePr(rule, at);
      if (rule.kind === 'scan' && at - (lastPoll.get(rule.id) ?? -Infinity) >= (rule.intervalMs ?? LIMITS.pollMs)) {
        lastPoll.set(rule.id, at);
        await refreshSuggestions(rule);
      }
    } catch (error) {
      const code = ['AUTOMATION_BINDING_CHANGED', 'AUTOMATION_LEDGER_LIMIT', 'AUTOMATION_OBSERVATION_INCOMPLETE',
        'AUTOMATION_STORAGE_UNSAFE'].includes(error?.code) ? error.code : 'AUTOMATION_TRIGGER_UNAVAILABLE';
      markRuleProblem(rule, problem(code, '本轮自动化暂未取得可用的权限、证据或账本。'),
        code === 'AUTOMATION_BINDING_CHANGED');
    }
  }

  async function runTick() {
    requireOpen();
    const at = clock();
    const doc = store.read();
    for (const run of doc.runs) {
      if (closed) return;
      if (run.status === 'busy') await retryBusy(run, at);
      else if (RECONCILABLE.has(run.status)) await reconcileRun(run);
    }
    for (const rule of doc.rules) {
      if (closed) return;
      if (rule.status === 'active' && rule.kind !== 'event') await poll(rule, at);
    }
  }

  async function command(input, check = () => {}) {
    requireOpen();
    check();
    const action = input?.action;
    if (['preview', 'create'].includes(action)) {
      const raw = input.rule === undefined ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'action')) : input.rule;
      if (input.rule !== undefined) keys(input, ['action', 'rule']);
      const config = normalizeRule(raw);
      const binding = await bindingFor(config);
      requireOpen();
      check();
      if (action === 'preview') return { rule: config, bindingDigest: digest(binding), status: 'paused' };
      return store.update(doc => {
        if (doc.rules.length >= LIMITS.rules) throw fail('AUTOMATION_RULE_LIMIT', '已达自动化规则容量。');
        const at = clock();
        const rule = { id: 'auto_' + randomUUID(), ...config, status: 'paused', revision: 1,
          createdAt: at, updatedAt: at, suggestions: [], dismissed: [] };
        doc.rules.push(rule);
        return { rule: viewRule(rule), approval: approvalFor(rule, binding) };
      });
    }
    if (action === 'list') {
      keys(input, ['action']);
      return { rules: store.read().rules.map(viewRule) };
    }
    if (action === 'signal') return signal(input, check);
    if (action === 'reconcile') {
      keys(input, ['action', 'requestId']);
      const doc = store.read();
      if (input.requestId !== undefined && !UUID.test(input.requestId)) {
        throw fail('AUTOMATION_INVALID', '请提供有效的原请求 ID。');
      }
      const runs = input.requestId ? doc.runs.filter(run => run.requestId === input.requestId) : doc.runs.filter(run => RECONCILABLE.has(run.status));
      if (input.requestId && !runs.length) throw fail('AUTOMATION_RUN_NOT_FOUND', '找不到这个自动化请求。');
      const results = [];
      for (const run of runs) results.push(await reconcileRun(run, true));
      return input.requestId ? { run: results[0] } : { runs: results };
    }
    const approvalFields = ['expectedRevision', 'bindingDigest'];
    const actionFields = { show: [], enable: approvalFields, pause: ['expectedRevision'],
      scan: [], accept: ['suggestionId', ...approvalFields], dismiss: ['suggestionId'] };
    if (!Object.hasOwn(actionFields, action)) throw fail('AUTOMATION_INVALID', '无法识别该自动化动作。');
    keys(input, ['action', 'ruleId', ...actionFields[action]]);
    const doc = store.read();
    const rule = readRule(input.ruleId, doc);
    if (!rule) throw fail('AUTOMATION_RULE_NOT_FOUND', '找不到这个自动化规则。');
    if (action === 'show') {
      const result = view(doc, rule);
      try {
        const binding = rule.status === 'active' ? await verifyBinding(rule) : await bindingFor(rule);
        return { ...result, approval: approvalFor(rule, binding) };
      } catch (error) {
        return { ...result, approval: null, approvalProblem: problem(error.code, error.message) };
      }
    }
    if (action === 'enable') return armRule(rule, input, check);
    if (action === 'pause') {
      requireRevision(rule, input.expectedRevision);
      return store.update(state => {
        const current = readRule(rule.id, state);
        requireRevision(current, rule.revision);
        current.status = 'paused';
        current.revision++;
        current.updatedAt = clock();
        return { rule: viewRule(current) };
      });
    }
    if (rule.kind !== 'scan') throw fail('AUTOMATION_INVALID', '这个动作仅适用于巡查规则。');
    if (action === 'scan') {
      lastPoll.set(rule.id, clock());
      return refreshSuggestions(rule);
    }
    const id = atom(input.suggestionId, '建议标识');
    if (action === 'accept') return acceptSuggestion(rule, id, input, check);
    return store.update(state => {
      const current = readRule(rule.id, state);
      const suggestion = current.suggestions.find(item => item.id === id);
      if (!suggestion) throw fail('AUTOMATION_SUGGESTION_STALE', '该建议已不在当前巡查结果中。');
      if (suggestion.status === 'open') {
        if (current.dismissed.length >= LIMITS.dismissals) {
          throw fail('AUTOMATION_LEDGER_LIMIT', '已达忽略记录容量，此建议仍可查看。');
        }
        current.dismissed.push(suggestion.id);
        suggestion.status = 'dismissed';
      }
      return { suggestion: clone(suggestion) };
    });
  }

  // A prior plugin generation can retain history but never its dispatch grant.
  // A regular app restart keeps the same enabled generation and may reconcile
  // its own receipts. Disable, uninstall, upgrade and rollback advance the epoch.
  if (generation) {
    const revoked = rule => rule.status === 'active' && rule.binding?.generation !== generation;
    try {
      if (store.read().rules.some(revoked)) store.update(doc => {
        for (const rule of doc.rules.filter(revoked)) {
          rule.status = 'paused';
          rule.revision++;
          rule.updatedAt = clock();
          rule.problem = problem('AUTOMATION_RUN_REVOKED', '插件授权已变化，请复核规则后重新启用。');
        }
      });
    } catch (error) { store.close(); throw error; }
  }

  return Object.freeze({
    command,
    tick() {
      if (!ticking) ticking = runTick().finally(() => { ticking = null; });
      return ticking;
    },
    needsTick() {
      if (closed) return false;
      const doc = store.read();
      return doc.rules.some(rule => rule.status === 'active' && rule.kind !== 'event') ||
        doc.runs.some(run => run.status === 'busy' || RECONCILABLE.has(run.status));
    },
    isBusy() { return running.size > 0; },
    close() {
      if (closed) return;
      closed = true;
      permits.clear();
      store.close();
    },
  });
}

module.exports = { AUTOMATION_STATE, createProactiveAutomation };
