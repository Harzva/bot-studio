'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { acquireNodeInstanceLock } = require('./node-instance-lock');
const { writeJson, validBotId } = require('./persistence');
const { readProfileFile, MAX_PROFILE_BYTES } = require('./meta-profile-host');

const SCHEMA = 'openbot.team-mode/1';
const FILE_NAME = 'team-mode.json';
const LIMITS = Object.freeze({ employees: 500, tasks: 1000, title: 160, description: 6000, result: 32000, error: 2000, closeMs: 5000 });
const clone = value => JSON.parse(JSON.stringify(value));
const uid = prefix => prefix + crypto.randomBytes(12).toString('hex');
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function object(value, allowed, required = allowed) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).some(key => typeof key !== 'string' || !allowed.includes(key) || !('value' in Object.getOwnPropertyDescriptor(value, key))) ||
      required.some(key => !Object.hasOwn(value, key))) fail('TEAM_INVALID_INPUT', '团队模式参数无效。');
}
function text(value, max, empty = false) {
  if (typeof value !== 'string' || value.length > max || (!empty && !value.trim())) fail('TEAM_INVALID_INPUT', '文本为空或超过长度限制。');
  return value.trim();
}
function id(value) { if (!validBotId(value)) fail('TEAM_INVALID_INPUT', '无效的记录或 Bot 标识。'); return value; }
function array(value, max) {
  if (!Array.isArray(value) || value.length > max || Reflect.ownKeys(value).length !== value.length + 1 ||
      Array.from({ length: value.length }, (_, i) => Object.getOwnPropertyDescriptor(value, String(i))).some(item => !item || !('value' in item))) {
    fail('TEAM_INVALID_INPUT', '记录列表无效或已达上限。');
  }
  return value;
}
function integer(value) { if (!Number.isSafeInteger(value) || value < 0) fail('TEAM_INVALID_INPUT', '无效的版本或时间。'); return value; }
function mode(value) { if (!['human', 'ai'].includes(value)) fail('TEAM_INVALID_INPUT', '接班方式必须为真人或 AI。'); return value; }
function stat(file) { try { return fs.lstatSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; return null; } }
function privateHome(home) {
  const found = stat(home);
  if (found && (!found.isDirectory() || found.isSymbolicLink() || (process.getuid && found.uid !== process.getuid()) || (found.mode & 0o077))) {
    fail('TEAM_UNSAFE_HOME', '团队资料目录必须是本人拥有的私有目录，不能是符号链接。');
  }
  return found;
}
function privateFile(file) {
  const found = stat(file);
  if (found && (!found.isFile() || found.isSymbolicLink() || found.nlink !== 1 || (process.getuid && found.uid !== process.getuid()) || (found.mode & 0o077))) {
    fail('TEAM_UNSAFE_FILE', '团队资料必须是本人拥有的私有普通文件。');
  }
  return found;
}

function normalizeDocument(raw) {
  object(raw, ['schema', 'revision', 'employees', 'tasks']);
  if (raw.schema !== SCHEMA) fail('TEAM_RECOVERY_REQUIRED', '不支持的团队资料版本；请核查原文件。');
  const result = { schema: SCHEMA, revision: integer(raw.revision), employees: [], tasks: [] };
  const employees = new Set(), tasks = new Set();
  for (const item of array(raw.employees, LIMITS.employees)) {
    object(item, ['botId', 'name', 'mode']);
    const employee = { botId: id(item.botId), name: text(item.name, 120), mode: mode(item.mode) };
    if (employees.has(employee.botId)) fail('TEAM_RECOVERY_REQUIRED', '员工 Bot 关联重复。');
    employees.add(employee.botId); result.employees.push(employee);
  }
  const fields = ['id', 'spaceId', 'title', 'description', 'assigneeBotId', 'operatorType', 'status', 'result', 'error', 'errorCode',
    'runId', 'requestId', 'outputMessageId', 'createdAt', 'updatedAt', 'sharedMemoryId'];
  for (const item of array(raw.tasks, LIMITS.tasks)) {
    object(item, fields);
    const task = { id: id(item.id), spaceId: id(item.spaceId), title: text(item.title, LIMITS.title),
      description: text(item.description, LIMITS.description, true), assigneeBotId: item.assigneeBotId === null ? null : id(item.assigneeBotId),
      operatorType: mode(item.operatorType), status: item.status, result: text(item.result, LIMITS.result, true),
      error: text(item.error, LIMITS.error, true), errorCode: text(item.errorCode, 100, true),
      runId: item.runId === null ? null : id(item.runId), requestId: item.requestId === null ? null : id(item.requestId),
      outputMessageId: item.outputMessageId === null ? null : id(item.outputMessageId),
      createdAt: integer(item.createdAt), updatedAt: integer(item.updatedAt), sharedMemoryId: item.sharedMemoryId === null ? null : id(item.sharedMemoryId) };
    if (tasks.has(task.id) || !['open', 'claimed', 'running', 'review', 'done', 'failed'].includes(task.status) ||
        (task.assigneeBotId !== null && !employees.has(task.assigneeBotId)) ||
        (task.status === 'open' ? task.assigneeBotId !== null : !task.assigneeBotId) ||
        (task.status === 'running' && (task.operatorType !== 'ai' || !task.requestId)) || task.updatedAt < task.createdAt) {
      fail('TEAM_RECOVERY_REQUIRED', '任务关系或执行状态无效。');
    }
    tasks.add(task.id); result.tasks.push(task);
  }
  return result;
}

// This sidecar is a desktop-owner interface, not an employee authentication service.
// Bot identities, scopes, execution, conversations and memory stay authoritative in orgService.
async function openTeamModeService({ home, getOrgService, onChanged = () => {} } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || typeof getOrgService !== 'function' || typeof onChanged !== 'function') {
    fail('TEAM_INVALID_INPUT', '必须提供绝对资料目录和原生组织服务。');
  }
  const before = privateHome(home), lock = await acquireNodeInstanceLock(home);
  let document, sealed = false, closing = false, closed = false, closeAttempt = null, tail = Promise.resolve();
  const active = new Map(), file = path.join(lock.home, FILE_NAME);
  function ready() {
    if (closed || closing) fail('TEAM_CLOSED', '团队模式正在关闭。');
    if (sealed) fail('TEAM_RECOVERY_REQUIRED', '团队写入未确认，已停止执行；请关闭后核查资料。');
  }
  function notify() { try { onChanged(); } catch (_) {} }
  function persist(next) {
    const normalized = normalizeDocument(next);
    if (Buffer.byteLength(JSON.stringify(normalized)) > MAX_PROFILE_BYTES) fail('TEAM_LIMIT', '团队资料已达上限。');
    try {
      privateHome(lock.home); privateFile(file); privateFile(file + '.bak');
      writeJson(file, normalized);
      const fd = fs.openSync(lock.home, fs.constants.O_RDONLY);
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      const saved = normalizeDocument(readProfileFile(file));
      if (JSON.stringify(saved) !== JSON.stringify(normalized)) throw new Error('unconfirmed write');
      document = normalized;
    } catch (_) {
      sealed = true;
      for (const run of active.values()) { try { run.org.stop({ runId: run.runId }); } catch (_) {} }
      fail('TEAM_RECOVERY_REQUIRED', '团队记录写入未确认，已停止执行；不会自动恢复备份。');
    }
  }
  function commit(next) {
    if (sealed) fail('TEAM_RECOVERY_REQUIRED', '团队模式已停止写入。');
    if (document.revision >= Number.MAX_SAFE_INTEGER) fail('TEAM_LIMIT', '团队版本已达上限。');
    next.revision = document.revision + 1; persist(next); notify();
  }
  function serial(action, internal = false) {
    const pending = tail.then(() => { if (!internal) ready(); return action(); });
    tail = pending.catch(() => {}); return pending;
  }
  async function organization() {
    const org = await getOrgService();
    if (!org || typeof org.state !== 'function' || typeof org.send !== 'function' || typeof org.wait !== 'function' || typeof org.view !== 'function') {
      fail('TEAM_ORGANIZATION_UNAVAILABLE', '原生组织空间不可用。');
    }
    return org;
  }
  function employee(botId) {
    const item = document.employees.find(item => item.botId === id(botId));
    if (!item) fail('TEAM_EMPLOYEE_NOT_FOUND', '请先关联此员工与原生 Bot。');
    return item;
  }
  function taskById(taskId) {
    const task = document.tasks.find(item => item.id === id(taskId));
    if (!task) fail('TEAM_TASK_NOT_FOUND', '任务不存在。');
    return task;
  }
  function member(org, spaceId, botId) {
    id(spaceId); id(botId);
    const state = org.state(), bot = state.bots.find(item => item.id === botId);
    if (!bot) fail('TEAM_BOT_UNAVAILABLE', '关联 Bot 已删除或不可用。');
    const space = state.spaces.find(item => item.id === spaceId);
    if (!space) fail('TEAM_SPACE_NOT_FOUND', '原生团队空间不存在。');
    if (!space.memberBotIds.includes(botId)) fail('TEAM_NOT_SPACE_MEMBER', '员工 Bot 不属于此原生空间。');
    return { bot, space };
  }
  function employeeView(item, state) {
    const bot = state.bots.find(bot => bot.id === item.botId);
    // Availability here means identity existence. A global class can become CLI
    // while its already-frozen space instance remains an executable API Bot.
    return { ...clone(item), available: !!bot,
      unavailableReason: bot ? '' : '关联 Bot 已删除或不可用。' };
  }
  function taskView(task, org) {
    const result = clone(task);
    // AI output is projected from the matching native message, never copied into a parallel chat store.
    if (!result.result && result.outputMessageId && ['review', 'done'].includes(result.status)) {
      try {
        member(org, result.spaceId, result.assigneeBotId);
        const message = org.view({ spaceId: result.spaceId, botId: result.assigneeBotId, mode: 'private' }).messages
          .find(message => message.id === result.outputMessageId && message.runId === result.runId && message.role === 'assistant' && message.speakerBotId === result.assigneeBotId);
        if (message) result.result = message.text;
      } catch (_) { /* A revoked/deleted native scope cannot expose its previous output. */ }
    }
    return result;
  }
  function stamp(task, patch) { Object.assign(task, patch, { updatedAt: Math.max(Date.now(), task.updatedAt) }); }
  function stopActive(botId) {
    const run = active.get(botId);
    if (run) { try { run.org.stop({ runId: run.runId }); } catch (_) {} }
  }
  async function finish(run, final, failure) {
    if (closed || closing || sealed) return;
    const task = run.taskId && document.tasks.find(task => task.id === run.taskId);
    if (task && task.status === 'running' && task.requestId === run.requestId && task.runId === run.runId) {
      const next = clone(document), changed = next.tasks.find(item => item.id === task.id);
      try {
        const current = employee(task.assigneeBotId);
        if (current.mode !== 'ai') fail('TEAM_HANDOFF_CHANGED', '员工已切回真人，旧执行已失效。');
        member(run.org, task.spaceId, task.assigneeBotId);
        if (failure) throw failure;
        if (!final || final.status !== 'done') fail(final && final.status === 'cancelled' ? 'TEAM_RUN_CANCELLED' : 'TEAM_RUN_FAILED', final && final.error || '原生空间执行未完成。');
        const answer = run.org.view({ spaceId: task.spaceId, botId: task.assigneeBotId, mode: 'private' }).messages
          .find(message => message.runId === run.runId && message.role === 'assistant' && message.speakerBotId === task.assigneeBotId && message.text.trim());
        if (!answer) fail('TEAM_OUTPUT_MISSING', '原生执行没有可核对的回复。');
        stamp(changed, { status: 'review', outputMessageId: answer.id, error: '', errorCode: '' });
      } catch (error) { stamp(changed, { status: 'failed', error: String(error.message || error).slice(0, LIMITS.error), errorCode: String(error.code || 'TEAM_RUN_FAILED').slice(0, 100) }); }
      commit(next);
    }
  }
  function track(run) {
    active.set(run.botId, run);
    run.promise = Promise.resolve().then(() => run.org.wait(run.runId)).then(
      final => serial(() => finish(run, final), true), error => serial(() => finish(run, null, error), true)
    ).catch(() => {}).finally(async () => {
      if (active.get(run.botId) === run) active.delete(run.botId);
      if (!closed && !closing && !sealed) await serial(() => pump(run.org, run.botId), true).catch(() => {});
    });
  }
  async function start(org, original, explicit = false) {
    if (active.has(original.assigneeBotId)) {
      if (explicit) fail('TEAM_BOT_BUSY', '此员工的上轮执行仍在进行或停止中。');
      return;
    }
    let task = taskById(original.id);
    try {
      const owner = employee(task.assigneeBotId);
      if (owner.mode !== 'ai') fail('TEAM_HUMAN_MODE', '员工须先切换为 AI 接班。');
      member(org, task.spaceId, task.assigneeBotId);
      if (!['claimed', 'failed'].includes(task.status)) fail('TEAM_TASK_CONFLICT', '只有已认领或失败的任务可以执行。');
      const requestId = uid('team_request_'), next = clone(document), changed = next.tasks.find(item => item.id === task.id);
      stamp(changed, { status: 'running', operatorType: 'ai', runId: null, requestId, result: '', outputMessageId: null, error: '', errorCode: '', sharedMemoryId: null });
      commit(next); task = taskById(task.id);
      const receipt = org.send({ spaceId: task.spaceId, botId: task.assigneeBotId, mode: 'private', requestId,
        text: '请执行此团队任务。仅在当前原生空间与本 Bot 的权限范围内工作；完成后提供可供员工核对的结果。\n任务：' + task.title + '\n说明：' + task.description });
      // Native send persisted a real run; publish its identity before accepting completion.
      const running = { org, botId: task.assigneeBotId, taskId: task.id, requestId, runId: receipt.runId, kind: 'task' };
      track(running);
      const accepted = clone(document); stamp(accepted.tasks.find(item => item.id === task.id), { runId: receipt.runId });
      commit(accepted);
    } catch (error) {
      if (!sealed && task && ['claimed', 'running', 'failed'].includes(taskById(task.id).status)) {
        const next = clone(document);
        stamp(next.tasks.find(item => item.id === task.id), { status: 'failed', error: String(error.message || error).slice(0, LIMITS.error), errorCode: String(error.code || 'TEAM_RUN_FAILED').slice(0, 100) });
        commit(next);
      }
      if (explicit || sealed) throw error;
    }
  }
  async function pump(org, botId) {
    if (closed || closing || sealed || active.has(botId)) return;
    const owner = document.employees.find(item => item.botId === botId);
    if (!owner || owner.mode !== 'ai') return;
    // Failed/review/stopped human-owned tasks never silently re-enter the automatic queue.
    while (!active.has(botId)) {
      const task = document.tasks.find(task => task.assigneeBotId === botId && task.operatorType === 'ai' && task.status === 'claimed');
      if (!task) return;
      await start(org, task);
    }
  }
  try {
    const after = privateHome(home);
    if (before && (before.dev !== after.dev || before.ino !== after.ino)) fail('TEAM_UNSAFE_HOME', '团队资料目录在启动时发生改变。');
    privateFile(file + '.bak');
    if (privateFile(file)) document = normalizeDocument(readProfileFile(file));
    else {
      if (privateFile(file + '.bak')) fail('TEAM_RECOVERY_REQUIRED', '团队主文件缺失，不能自动恢复旧备份。');
      persist({ schema: SCHEMA, revision: 0, employees: [], tasks: [] });
    }
    if (document.tasks.some(task => task.status === 'running')) {
      const recovered = clone(document);
      for (const task of recovered.tasks.filter(task => task.status === 'running')) {
        stamp(task, { status: 'failed', error: '应用上次退出时此任务仍在执行；请核查原生记录后手动重试。', errorCode: 'TEAM_INTERRUPTED' });
      }
      commit(recovered);
    }
  } catch (error) { await lock.release(); throw error; }

  return {
    // Owner metadata projection; message bodies retain the organization writer.
    executionPolicy(botId) { ready(); const item = document.employees.find(value => value.botId === botId); return { revision: document.revision, registered: Boolean(item), mode: item?.mode || 'human' }; },
    sourceSnapshot(spaceId) {
      ready();
      return { revision: document.revision, tasks: document.tasks.filter(task => task.spaceId === spaceId).map(task => {
        const { result, error, ...metadata } = task; return clone(metadata);
      }) };
    },
    taskCommandSnapshot(spaceId, org, memberBotIds) {
      ready();
      return document.tasks.filter(task => task.spaceId === spaceId &&
        (!task.assigneeBotId || memberBotIds.has(task.assigneeBotId))).map(task => ({
        id: task.id, spaceId: task.spaceId, title: task.title, assigneeBotId: task.assigneeBotId,
        status: task.status, operatorType: task.operatorType, runId: task.runId, errorCode: task.errorCode,
        outputMessageId: task.outputMessageId, createdAt: task.createdAt, updatedAt: task.updatedAt,
        resultAvailable: ['review', 'done'].includes(task.status) && Boolean(taskView(task, org).result?.trim())
      }));
    },
    state() { return serial(async () => {
      const org = await organization(), state = org.state();
      return { revision: document.revision, employees: document.employees.map(item => employeeView(item, state)),
        tasks: document.tasks.map(item => taskView(item, org)), organization: state };
    }); },
    saveEmployee(input) { return serial(async () => {
      object(input, ['botId', 'name', 'mode', 'expectedRevision']);
      const botId = id(input.botId), name = text(input.name, 120), selectedMode = mode(input.mode);
      if (integer(input.expectedRevision) !== document.revision) fail('TEAM_REVISION_CONFLICT', '团队资料已更新，请刷新后重试。');
      const org = await organization(), state = org.state();
      if (!state.bots.some(bot => bot.id === botId)) fail('TEAM_BOT_UNAVAILABLE', '只能关联当前真实存在的原生 Bot。');
      if (!document.employees.some(item => item.botId === botId) && document.employees.length >= LIMITS.employees) fail('TEAM_LIMIT', '员工关联已达上限。');
      const previousMode = document.employees.find(item => item.botId === botId)?.mode;
      const next = clone(document), changed = { botId, name, mode: selectedMode }, index = next.employees.findIndex(item => item.botId === botId);
      if (index < 0) next.employees.push(changed); else next.employees[index] = changed;
      if (selectedMode === 'human') {
        for (const task of next.tasks.filter(task => task.assigneeBotId === botId && ['running', 'claimed'].includes(task.status))) {
          stamp(task, { status: 'claimed', operatorType: 'human', requestId: null, outputMessageId: null, result: '', error: '', errorCode: '' });
        }
      } else if (previousMode === 'human') {
        for (const task of next.tasks.filter(task => task.assigneeBotId === botId && task.status === 'claimed')) stamp(task, { operatorType: 'ai' });
      }
      commit(next);
      if (selectedMode === 'human') stopActive(botId); else await pump(org, botId);
      return employeeView(changed, org.state());
    }); },
    taskCreate(input) { return serial(async () => {
      object(input, ['spaceId', 'title', 'description', 'assigneeBotId'], ['spaceId', 'title', 'description']);
      const spaceId = id(input.spaceId), title = text(input.title, LIMITS.title), description = text(input.description, LIMITS.description, true);
      const org = await organization(), state = org.state();
      if (!state.spaces.some(space => space.id === spaceId)) fail('TEAM_SPACE_NOT_FOUND', '请选择真实原生空间。');
      let owner = null;
      if (input.assigneeBotId !== undefined && input.assigneeBotId !== null) { owner = employee(input.assigneeBotId); member(org, spaceId, owner.botId); }
      if (document.tasks.length >= LIMITS.tasks) fail('TEAM_LIMIT', '团队任务记录已达上限。');
      const at = Date.now(), task = { id: uid('team_task_'), spaceId, title, description, assigneeBotId: owner ? owner.botId : null,
        operatorType: owner ? owner.mode : 'human', status: owner ? 'claimed' : 'open', result: '', error: '', errorCode: '',
        runId: null, requestId: null, outputMessageId: null, createdAt: at, updatedAt: at, sharedMemoryId: null };
      const next = clone(document); next.tasks.push(task); commit(next);
      if (owner && owner.mode === 'ai') await pump(org, owner.botId);
      return taskView(taskById(task.id), org);
    }); },
    taskClaim(input) { return serial(async () => {
      object(input, ['taskId', 'botId', 'as']);
      const task = taskById(input.taskId), owner = employee(input.botId), operatorType = mode(input.as), org = await organization();
      member(org, task.spaceId, owner.botId);
      if (operatorType === 'ai' && owner.mode !== 'ai') fail('TEAM_HUMAN_MODE', '员工须先切换为 AI 接班。');
      if (!['open', 'claimed', 'failed'].includes(task.status) || (task.assigneeBotId && task.assigneeBotId !== owner.botId)) fail('TEAM_TASK_CONFLICT', '任务已被另一员工认领或已进入验收。');
      if (active.has(owner.botId) && active.get(owner.botId).taskId === task.id) fail('TEAM_BOT_BUSY', '此任务的旧执行仍在停止中。');
      const next = clone(document), changed = next.tasks.find(item => item.id === task.id);
      stamp(changed, { assigneeBotId: owner.botId, operatorType, status: 'claimed', error: '', errorCode: '', result: '', runId: null, requestId: null, outputMessageId: null });
      commit(next); if (operatorType === 'ai') await pump(org, owner.botId);
      return taskView(taskById(task.id), org);
    }); },
    taskRun(input) { return serial(async () => {
      object(input, ['taskId']); const task = taskById(input.taskId), org = await organization();
      if (!task.assigneeBotId || !['claimed', 'failed'].includes(task.status)) fail('TEAM_TASK_CONFLICT', '请先认领任务，或手动重试失败任务。');
      await start(org, task, true); return taskView(taskById(task.id), org);
    }); },
    taskStop(input) { return serial(async () => {
      object(input, ['taskId', 'expected'], ['taskId']); const org = await organization(), task = taskById(input.taskId);
      if (input.expected !== undefined) {
        object(input.expected, ['spaceId', 'assigneeBotId', 'status', 'runId', 'updatedAt'],
          ['spaceId', 'assigneeBotId', 'status', 'runId', 'updatedAt']);
        const exact = input.expected;
        if (exact.spaceId !== task.spaceId || exact.assigneeBotId !== task.assigneeBotId || exact.status !== task.status ||
            exact.runId !== (task.runId || null) || exact.updatedAt !== task.updatedAt || task.operatorType !== 'ai') {
          fail('TEAM_TASK_CONFLICT', '任务或当前接班已变化，请重新读取。');
        }
        member(org, task.spaceId, task.assigneeBotId);
      }
      if (!['running', 'claimed'].includes(task.status)) fail('TEAM_TASK_CONFLICT', '任务当前没有可停止的接班。');
      const next = clone(document), changed = next.tasks.find(item => item.id === task.id);
      stamp(changed, { status: 'claimed', operatorType: 'human', requestId: null, result: '', outputMessageId: null, error: '', errorCode: '' });
      commit(next);
      if (active.get(task.assigneeBotId)?.taskId === task.id) stopActive(task.assigneeBotId);
      return taskView(taskById(task.id), org);
    }); },
    taskComplete(input) { return serial(async () => {
      object(input, ['taskId', 'result', 'shareResult'], ['taskId']);
      if (input.shareResult !== undefined && typeof input.shareResult !== 'boolean') fail('TEAM_INVALID_INPUT', '共享结果须明确选择。');
      const task = taskById(input.taskId), org = await organization();
      if (!['claimed', 'review'].includes(task.status) || !task.assigneeBotId || active.has(task.assigneeBotId) && active.get(task.assigneeBotId).taskId === task.id) fail('TEAM_TASK_CONFLICT', '请等待或停止执行后再确认任务。');
      member(org, task.spaceId, task.assigneeBotId);
      const chosen = input.result === undefined ? null : text(input.result, LIMITS.result, true);
      if (input.shareResult && (!chosen || chosen.length > 8000)) fail('TEAM_SHARE_REQUIRES_RESULT', '共享时请明确填写不超过 8000 字的团队结果摘要。');
      let sharedMemoryId = task.sharedMemoryId;
      if (input.shareResult) sharedMemoryId = 'team_result_' + task.id.slice('team_task_'.length);
      const next = clone(document), changed = next.tasks.find(item => item.id === task.id);
      stamp(changed, { status: 'done', ...(chosen !== null ? { result: chosen, outputMessageId: null } : {}), sharedMemoryId, error: '', errorCode: '' });
      // Check metadata capacity before committing an explicit cross-store memory write.
      if (document.revision >= Number.MAX_SAFE_INTEGER || Buffer.byteLength(JSON.stringify(normalizeDocument(next))) > MAX_PROFILE_BYTES) fail('TEAM_LIMIT', '团队资料已达上限。');
      if (input.shareResult) {
        org.memory({ spaceId: task.spaceId, botId: task.assigneeBotId,
          command: { type: 'remember', record: { id: sharedMemoryId, kind: 'space', text: chosen } } });
      }
      commit(next); return taskView(taskById(task.id), org);
    }); },
    chatSend(input) { return serial(async () => {
      object(input, ['spaceId', 'botId', 'text', 'requestId']);
      const owner = employee(input.botId), org = await organization(); member(org, input.spaceId, owner.botId);
      if (owner.mode !== 'ai') fail('TEAM_HUMAN_MODE', '员工须先切换为 AI 接班。');
      if (active.has(owner.botId)) {
        const run = active.get(owner.botId);
        if (run.kind === 'chat' && run.requestId === input.requestId) return org.send({ ...input, mode: 'group' });
        fail('TEAM_BOT_BUSY', '此员工的上轮执行仍在进行或停止中。');
      }
      const receipt = org.send({ ...input, mode: 'group' });
      track({ org, botId: owner.botId, taskId: null, requestId: input.requestId, runId: receipt.runId, kind: 'chat' });
      return receipt;
    }); },
    postMessage(input) { return serial(async () => {
      object(input, ['spaceId', 'botId', 'text', 'requestId']);
      const owner = employee(input.botId), org = await organization(); member(org, input.spaceId, owner.botId);
      if (typeof org.postMessage !== 'function') fail('TEAM_ORGANIZATION_UNAVAILABLE', '原生真人群消息接口不可用。');
      return org.postMessage(input);
    }); },
    close() {
      if (closed) return Promise.resolve();
      if (closeAttempt) return closeAttempt;
      closeAttempt = serial(async () => {
        closing = true;
        if (!sealed) {
          const next = clone(document); let changed = false;
          for (const task of next.tasks.filter(item => item.status === 'running')) {
            stamp(task, { status: 'failed', error: '应用关闭中，执行已取消；请核查后手动重试。', errorCode: 'TEAM_INTERRUPTED' }); changed = true;
          }
          if (changed) commit(next);
        }
        for (const botId of active.keys()) stopActive(botId);
      }, true).then(async () => {
        let timer;
        const exited = await Promise.race([Promise.allSettled([...active.values()].map(run => run.promise)).then(() => true),
          new Promise(resolve => { timer = setTimeout(() => resolve(false), LIMITS.closeMs); })]);
        clearTimeout(timer);
        if (!exited) fail('TEAM_CLOSE_PENDING', '团队执行尚未退出，请等待后重试关闭。');
        await lock.release(); closed = true;
      }).finally(() => { closeAttempt = null; });
      return closeAttempt;
    }
  };
}

module.exports = { openTeamModeService, normalizeDocument, SCHEMA, FILE_NAME, LIMITS };
