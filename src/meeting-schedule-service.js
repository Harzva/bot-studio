'use strict';

// Durable meeting plans are separate from meeting transcripts. Only the pure
// date functions of the pinned DSH package are reused; its catch-up dispatcher
// must not replay a meeting after restart or resume.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { writeJson, validBotId } = require('./persistence');
const { readPrivateJson, directory, regular, unchanged } = require('./bot-dashboard-host');
const { acquireNodeInstanceLock, LOCK_NAME } = require('./node-instance-lock');

const SCHEMA = 'openbot.meeting-schedules/1';
const FILE_NAME = 'meeting-schedules.json';
const LIMITS = Object.freeze({ schedules: 100, occurrences: 1000, participants: 8,
  title: 120, topic: 8000, bytes: 8 * 1024 * 1024, closeMs: 5000 });
const FINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'missed']);
const clone = value => JSON.parse(JSON.stringify(value));
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function data(value, allowed, required = allowed) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).some(key => typeof key !== 'string' || !allowed.includes(key) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value')) || required.some(key => !Object.hasOwn(value, key))) {
    fail('MEETING_SCHEDULE_INVALID_INPUT', '会议预约请求或记录格式无效。');
  }
  return value;
}
function list(value, max) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > max ||
      Reflect.ownKeys(value).length !== value.length + 1) fail('MEETING_SCHEDULE_INVALID_INPUT', '会议预约列表无效或超过上限。');
  return Array.from({ length: value.length }, (_, index) => {
    const item = Object.getOwnPropertyDescriptor(value, String(index));
    if (!item || !Object.hasOwn(item, 'value')) fail('MEETING_SCHEDULE_INVALID_INPUT', '会议预约必须为普通数据。');
    return item.value;
  });
}
function text(value, max, empty = false) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0') || (!empty && !value.trim())) {
    fail('MEETING_SCHEDULE_INVALID_INPUT', '会议预约文字为空或超过长度上限。');
  }
  return value;
}
function id(value) {
  if (!validBotId(value)) fail('MEETING_SCHEDULE_INVALID_INPUT', '会议预约或 Bot 标识无效。');
  return value;
}
function requestId(value) {
  if (typeof value !== 'string' || value.length > 160 || !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value) ||
      ['__proto__', 'constructor', 'prototype'].includes(value)) fail('MEETING_SCHEDULE_INVALID_INPUT', '会议预约请求标识无效。');
  return value;
}
function integer(value) {
  if (!Number.isSafeInteger(value) || value < 0 || !Number.isFinite(new Date(value).getTime())) {
    fail('MEETING_SCHEDULE_INVALID_INPUT', '会议预约时间或版本无效。');
  }
  return value;
}
function iso(value, minute = false) {
  if (typeof value !== 'string' || value.length !== 24 || !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString() !== value || (minute && Date.parse(value) % 60000 !== 0)) {
    fail('MEETING_SCHEDULE_INVALID_TIME', '预约时间必须是完整的 UTC 时间，首次时间精确到分钟。');
  }
  return value;
}
function zone(value) {
  if (typeof value !== 'string' || value.length > 100 || !/^[A-Za-z][A-Za-z0-9._+\/-]*$/.test(value)) {
    fail('MEETING_SCHEDULE_INVALID_TIME', '请选择有效的会议时区。');
  }
  try { return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone; }
  catch (_) { fail('MEETING_SCHEDULE_INVALID_TIME', '请选择有效的会议时区。'); }
}
function members(value) {
  const ids = list(value, LIMITS.participants).map(id);
  if (ids.length < 2 || new Set(ids).size !== ids.length) fail('MEETING_SCHEDULE_INVALID_MEMBERS', '会议需要 2 至 8 位不同 Bot。');
  return ids;
}
function fields(value) {
  const result = { title: text(value.title, LIMITS.title).trim(), topic: text(value.topic, LIMITS.topic),
    participantBotIds: members(value.participantBotIds), chairBotId: id(value.chairBotId),
    startsAt: iso(value.startsAt, true), timeZone: zone(value.timeZone), repeat: value.repeat };
  if (!result.participantBotIds.includes(result.chairBotId)) fail('MEETING_SCHEDULE_INVALID_MEMBERS', '主持人必须在参会名单中。');
  if (!['once', 'weekly', 'monthly'].includes(result.repeat)) fail('MEETING_SCHEDULE_INVALID_INPUT', '会议重复方式无效。');
  return result;
}
function localParts(at, timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit',
    day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(at)).map(item => [item.type, item.value]));
  return { day: Number(p.day), hour: Number(p.hour), minute: Number(p.minute), second: Number(p.second),
    weekday: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday) + 1 };
}
function matchesSlot(schedule, at) {
  if (Date.parse(at) < Date.parse(schedule.startsAt)) return false;
  if (schedule.repeat === 'once') return at === schedule.startsAt;
  const first = localParts(schedule.startsAt, schedule.timeZone), slot = localParts(at, schedule.timeZone);
  return first.hour === slot.hour && first.minute === slot.minute && first.second === slot.second &&
    (schedule.repeat === 'weekly' ? first.weekday === slot.weekday : first.day === slot.day);
}
function occurrenceIdentity(scheduleId, at) { return 'occ_' + digest([scheduleId, at]).slice(0, 40); }
function publicSchedule(value) {
  const { createRequestId, createRequestDigest, ...result } = value;
  return clone(result);
}

function normalizeDocument(raw) {
  data(raw, ['schema', 'revision', 'schedules']);
  if (raw.schema !== SCHEMA) fail('MEETING_SCHEDULE_INVALID_INPUT', '不支持这个会议预约版本。');
  const document = { schema: SCHEMA, revision: integer(raw.revision), schedules: [] };
  const ids = new Set(), requests = new Set(), occurrenceIds = new Set(); let occurrenceCount = 0;
  for (const item of list(raw.schedules, LIMITS.schedules)) {
    data(item, ['id', 'title', 'topic', 'participantBotIds', 'chairBotId', 'startsAt', 'timeZone', 'repeat', 'status',
      'nextAt', 'createdAt', 'cancelledAt', 'createRequestId', 'createRequestDigest', 'occurrences']);
    const schedule = { id: id(item.id), ...fields(item), status: item.status, nextAt: item.nextAt === null ? null : iso(item.nextAt, true),
      createdAt: integer(item.createdAt), cancelledAt: integer(item.cancelledAt), createRequestId: requestId(item.createRequestId),
      createRequestDigest: item.createRequestDigest, occurrences: [] };
    if (ids.has(schedule.id) || requests.has(schedule.createRequestId) || !['active', 'cancelled', 'completed'].includes(schedule.status) ||
        (schedule.status === 'cancelled' ? !schedule.cancelledAt : schedule.cancelledAt !== 0) ||
        (schedule.status === 'active' ? schedule.nextAt !== null && !matchesSlot(schedule, schedule.nextAt) : schedule.nextAt !== null) ||
        schedule.createRequestDigest !== digest({ kind: 'create', ...fields(schedule) })) {
      fail('MEETING_SCHEDULE_INVALID_INPUT', '会议预约身份、状态或请求摘要无效。');
    }
    ids.add(schedule.id); requests.add(schedule.createRequestId);
    const slots = new Set();
    for (const occurrence of list(item.occurrences, LIMITS.occurrences)) {
      data(occurrence, ['id', 'scheduledAt', 'status', 'meetingId', 'discussionRunId', 'finishRunId', 'error', 'startedAt', 'endedAt']);
      const at = iso(occurrence.scheduledAt, true), found = { id: id(occurrence.id), scheduledAt: at, status: occurrence.status,
        meetingId: occurrence.meetingId === null ? null : id(occurrence.meetingId),
        discussionRunId: occurrence.discussionRunId === null ? null : id(occurrence.discussionRunId),
        finishRunId: occurrence.finishRunId === null ? null : id(occurrence.finishRunId), error: text(occurrence.error, 1000, true),
        startedAt: integer(occurrence.startedAt), endedAt: integer(occurrence.endedAt) };
      if (found.id !== occurrenceIdentity(schedule.id, at) || occurrenceIds.has(found.id) || slots.has(at) || !matchesSlot(schedule, at) ||
          !['running', ...FINAL].includes(found.status) || (found.status === 'running' ? found.endedAt !== 0 : !found.endedAt) ||
          (found.status === 'missed' ? found.startedAt !== 0 || found.meetingId !== null || found.discussionRunId !== null || found.finishRunId !== null : !found.startedAt) ||
          (found.discussionRunId !== null && found.meetingId === null) || (found.finishRunId !== null && found.discussionRunId === null) ||
          (found.status === 'completed' && (!found.meetingId || !found.discussionRunId || !found.finishRunId))) {
        fail('MEETING_SCHEDULE_INVALID_INPUT', '会议预约发生记录无效。');
      }
      if (++occurrenceCount > LIMITS.occurrences) fail('MEETING_SCHEDULE_LIMIT', '会议预约发生记录已达上限。');
      occurrenceIds.add(found.id); slots.add(at); schedule.occurrences.push(found);
    }
    const running = schedule.occurrences.filter(item => item.status === 'running');
    if (running.length > 1 || (schedule.repeat === 'once' && schedule.occurrences.length > 1) ||
        (schedule.status === 'active' && schedule.nextAt === null && !(schedule.repeat === 'once' && running.length === 1)) ||
        (schedule.status === 'completed' && (schedule.repeat !== 'once' || schedule.occurrences.length !== 1 || running.length)) ||
        (schedule.nextAt !== null && slots.has(schedule.nextAt))) fail('MEETING_SCHEDULE_INVALID_INPUT', '会议预约与发生记录状态不一致。');
    document.schedules.push(schedule);
  }
  if (document.schedules.reduce((n, item) => n + item.occurrences.filter(o => o.status === 'running').length, 0) > 1) {
    fail('MEETING_SCHEDULE_INVALID_INPUT', '同一宿主不能同时运行多个自动会议。');
  }
  return document;
}

async function openMeetingScheduleService({ home, getBots, runMeeting, onChanged = () => {}, now = Date.now,
  graceMs = 60000, closeMs = LIMITS.closeMs, write = writeJson } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || home.includes('\0') || [path.parse(home).root, os.homedir()].includes(path.resolve(home)) ||
      [getBots, runMeeting, onChanged, now, write].some(fn => typeof fn !== 'function') || !Number.isSafeInteger(graceMs) || graceMs < 0 || graceMs > 300000 ||
      !Number.isSafeInteger(closeMs) || closeMs < 1 || closeMs > LIMITS.closeMs) fail('MEETING_SCHEDULE_INVALID_HOST', '会议预约宿主配置无效。');
  home = path.resolve(home);
  // The library owns calendar/time-zone calculation only. It is not given this
  // home, a DSH session, credentials, or an execution controller.
  const calendar = await import('@deepseek-ai/dsh-schedule');
  const file = path.join(home, FILE_NAME), backup = file + '.bak', lockFile = path.join(home, LOCK_NAME);
  let document = { schema: SCHEMA, revision: 0, schedules: [] }, parentStat, homeStat, fileStat, backupStat, lockStat;
  let lock = null, lockAttempt = null, sealed = false, closing = false, closed = false, closeAttempt = null, tickAttempt = null;
  const active = new Map();
  const clock = () => integer(now());
  function notify() { try { onChanged(); } catch (_) {} }
  function ready() {
    if (closing || closed) fail('MEETING_SCHEDULE_CLOSED', '会议预约服务正在关闭。');
    if (sealed) fail('MEETING_SCHEDULE_RECOVERY_REQUIRED', '会议预约资料无法确认，请关闭后核查原文件。');
  }
  function seal() {
    sealed = true;
    for (const runtime of active.values()) runtime.controller.abort();
    fail('MEETING_SCHEDULE_RECOVERY_REQUIRED', '会议预约资料读写无法确认，已停止自动执行；不会恢复旧备份或清空记录。');
  }
  function checkedFile(target) {
    const stat = regular(target);
    if (stat && stat.size > LIMITS.bytes) throw new Error('oversized private file');
    return stat;
  }
  function sameDirectory(a, b) {
    return !!a === !!b && (!a || ['dev', 'ino', 'uid', 'mode'].every(key => a[key] === b[key]));
  }
  function storageGuard() {
    if (sealed) fail('MEETING_SCHEDULE_RECOVERY_REQUIRED', '会议预约服务已停止读写。');
    try {
      if (!sameDirectory(parentStat, directory(path.dirname(home), false)) || !sameDirectory(homeStat, directory(home)) ||
          !unchanged(fileStat, checkedFile(file)) || !unchanged(backupStat, checkedFile(backup)) ||
          (lock && !unchanged(lockStat, regular(lockFile)))) throw new Error('external storage change');
    } catch (_) { seal(); }
  }
  function emptyHome() {
    if (directory(home) && fs.readdirSync(home).some(name => name !== LOCK_NAME)) throw new Error('missing primary document in occupied home');
  }
  function actualBots() {
    const bots = list(getBots(), 500), seen = new Set();
    for (const bot of bots) {
      if (!bot || !validBotId(bot.id) || seen.has(bot.id)) fail('MEETING_SCHEDULE_INVALID_HOST', '宿主 Bot 目录无效。');
      seen.add(bot.id);
    }
    return bots;
  }
  function validateMembers(input) {
    const bots = actualBots();
    for (const wanted of input.participantBotIds) {
      const bot = bots.find(item => item.id === wanted);
      if (!bot) fail('MEETING_SCHEDULE_BOT_CHANGED', '参会 Bot 已不存在，请核对预约名单。');
      if (bot.unsupportedReason || bot.agent?.id || bot.workspaceBinding != null || bot.nodeHostId ||
          (bot.executionLocation && bot.executionLocation !== 'local') || (bot.harness && !['dsh', 'pi', 'legacy'].includes(bot.harness))) {
        fail('MEETING_SCHEDULE_EXECUTOR_UNSUPPORTED', '预约暂只支持可用的本机 API Bot，请核对模型与 Harness。');
      }
    }
  }
  async function ensureWrite() {
    ready(); storageGuard();
    if (lock) return;
    if (!lockAttempt) lockAttempt = (async () => {
      let acquired; const beforeHome = homeStat;
      try {
        const acquisition = acquireNodeInstanceLock(home);
        if (!beforeHome) homeStat = directory(home);
        acquired = await acquisition;
        if (closing || closed) fail('MEETING_SCHEDULE_CLOSED', '会议预约服务正在关闭。');
        const currentHome = directory(home);
        if (!currentHome || (beforeHome && !sameDirectory(beforeHome, currentHome)) ||
            !sameDirectory(parentStat, directory(path.dirname(home), false)) || !unchanged(fileStat, checkedFile(file)) || !unchanged(backupStat, checkedFile(backup))) {
          throw new Error('storage changed during lock');
        }
        if (!fileStat) emptyHome();
        homeStat = currentHome; lockStat = regular(lockFile); lock = acquired;
      } catch (error) {
        if (acquired) await acquired.release();
        if (error.code === 'NODE_HOME_LOCKED') fail('MEETING_SCHEDULE_LOCKED', '会议预约目录已有写入者。');
        if (error.code === 'MEETING_SCHEDULE_CLOSED') throw error;
        seal();
      }
    })().finally(() => { lockAttempt = null; });
    return lockAttempt;
  }
  function persist(next) {
    storageGuard();
    if (!lock) fail('MEETING_SCHEDULE_INVALID_HOST', '会议预约尚未取得独占写入锁。');
    const normalized = normalizeDocument(next);
    const reserve = normalized.schedules.reduce((n, s) => n + s.occurrences.filter(o => o.status === 'running').length, 0) * 512;
    if (Buffer.byteLength(JSON.stringify(normalized, null, 2) + '\n') + reserve > LIMITS.bytes) fail('MEETING_SCHEDULE_LIMIT', '会议预约记录已达上限，原记录已保留。');
    try {
      write(file, normalized);
      const fd = fs.openSync(home, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      const saved = normalizeDocument(readPrivateJson(file, LIMITS.bytes));
      if (JSON.stringify(saved) !== JSON.stringify(normalized)) throw new Error('unconfirmed write');
      fileStat = checkedFile(file); backupStat = checkedFile(backup); document = normalized;
    } catch (_) { seal(); }
  }
  function commit(next) {
    if (document.revision === Number.MAX_SAFE_INTEGER) fail('MEETING_SCHEDULE_LIMIT', '会议预约版本已达上限。');
    next.revision = document.revision + 1; persist(next); notify();
  }
  function scheduleById(scheduleId) {
    const found = document.schedules.find(item => item.id === id(scheduleId));
    if (!found) fail('MEETING_SCHEDULE_NOT_FOUND', '没有这个会议预约。');
    return found;
  }
  function findOccurrence(occurrenceId) {
    for (const schedule of document.schedules) {
      const occurrence = schedule.occurrences.find(item => item.id === occurrenceId);
      if (occurrence) return { schedule, occurrence };
    }
    fail('MEETING_SCHEDULE_OCCURRENCE_NOT_FOUND', '没有这条会议预约发生记录。');
  }
  function nextAfter(schedule, after) {
    if (schedule.repeat === 'once') return null;
    const p = localParts(schedule.startsAt, schedule.timeZone), time = [p.hour, p.minute, p.second].map(v => String(v).padStart(2, '0')).join(':');
    try {
      const value = schedule.repeat === 'weekly' ? calendar.createWeeklyScheduleRecord('meeting', 'meeting', {
        time, time_zone: schedule.timeZone, weekdays: [p.weekday] }, after, schedule.title) : calendar.createCronScheduleRecord('meeting', 'meeting', {
        expression: `${p.minute} ${p.hour} ${p.day} * *`, time_zone: schedule.timeZone }, after, schedule.title);
      return iso(value.scheduledAt, true);
    } catch (_) { fail('MEETING_SCHEDULE_INVALID_TIME', '无法计算下次会议时间，请检查日期与时区。'); }
  }
  function reserveOccurrence(schedule, at, status, when) {
    if (document.schedules.reduce((n, item) => n + item.occurrences.length, 0) >= LIMITS.occurrences) {
      fail('MEETING_SCHEDULE_LIMIT', '会议预约发生记录已达上限，未启动新会议。');
    }
    const occurrence = { id: occurrenceIdentity(schedule.id, at), scheduledAt: at, status,
      meetingId: null, discussionRunId: null, finishRunId: null, error: '', startedAt: status === 'running' ? when : 0,
      endedAt: status === 'running' ? 0 : when };
    if (status === 'missed') occurrence.error = '已错过的会议未补开；重复预约已前进到下一个未来时间。';
    return occurrence;
  }
  function finalize(runtime, result) {
    if (sealed) fail('MEETING_SCHEDULE_RECOVERY_REQUIRED', '会议预约资料无法确认，本次未继续写入。');
    storageGuard();
    const found = findOccurrence(runtime.id);
    if (found.occurrence.status !== 'running') return clone(found.occurrence);
    const next = clone(document), target = next.schedules.find(s => s.id === found.schedule.id), occurrence = target.occurrences.find(o => o.id === runtime.id);
    occurrence.status = result.status; occurrence.error = result.error || ''; occurrence.endedAt = clock();
    if (target.repeat === 'once' && target.status === 'active') target.status = 'completed';
    commit(next); return clone(occurrence);
  }
  function launch(schedule, occurrence) {
    const runtime = { id: occurrence.id, controller: new AbortController() };
    const promise = Promise.resolve().then(async () => {
      try {
        ready(); storageGuard(); validateMembers(schedule);
        const result = await runMeeting({ meeting: { title: schedule.title, topic: schedule.topic,
          participantBotIds: [...schedule.participantBotIds], chairBotId: schedule.chairBotId },
          occurrence: { id: occurrence.id, scheduledAt: occurrence.scheduledAt, requestPrefix: 'schedule:' + schedule.id + ':' + Date.parse(occurrence.scheduledAt) },
          signal: runtime.controller.signal,
          update(patch) {
            data(patch, ['meetingId', 'discussionRunId', 'finishRunId'], []);
            if (!Object.keys(patch).length) fail('MEETING_SCHEDULE_INVALID_INPUT', '会议预约检查点不能为空。');
            ready(); storageGuard();
            if (runtime.controller.signal.aborted) fail('MEETING_SCHEDULE_INTERRUPTED', '本次预约已中断。');
            const found = findOccurrence(runtime.id);
            if (found.occurrence.status !== 'running') fail('MEETING_SCHEDULE_INTERRUPTED', '本次预约已中断。');
            const next = clone(document), target = next.schedules.find(s => s.id === found.schedule.id).occurrences.find(o => o.id === runtime.id);
            for (const key of Object.keys(patch)) {
              const value = id(patch[key]);
              if (target[key] !== null && target[key] !== value) fail('MEETING_SCHEDULE_UPDATE_CONFLICT', '会议预约检查点不能改为另一个执行。');
              target[key] = value;
            }
            commit(next); return { ok: true };
          } });
        if (closing || runtime.controller.signal.aborted) return finalize(runtime, { status: 'interrupted', error: '应用关闭，本次预约已中断；未自动重跑。' });
        if (!result || !['completed', 'failed', 'cancelled'].includes(result.status)) throw Object.assign(new Error('Invalid completion'), { code: 'MEETING_SCHEDULE_RESULT_INVALID' });
        const error = result.status === 'completed' ? '' : '本次会议未完成；没有自动重试。';
        return finalize(runtime, { status: result.status, error });
      } catch (error) {
        if (sealed) throw error;
        const interrupted = closing || runtime.controller.signal.aborted;
        const code = typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code) ? error.code : 'MEETING_FAILED';
        return finalize(runtime, { status: interrupted ? 'interrupted' : 'failed',
          error: interrupted ? '应用关闭，本次预约已中断；未自动重跑。' : '本次会议未完成（' + code + '）；没有自动重试。' });
      }
    }).finally(() => { active.delete(runtime.id); notify(); });
    runtime.promise = promise; active.set(runtime.id, runtime); promise.catch(() => {});
  }

  try {
    parentStat = directory(path.dirname(home), false);
    if (!parentStat) fail('MEETING_SCHEDULE_INVALID_HOST', '会议预约父目录不存在。');
    homeStat = directory(home); fileStat = checkedFile(file); backupStat = checkedFile(backup);
    if (fileStat) document = normalizeDocument(readPrivateJson(file, LIMITS.bytes));
    else { if (backupStat) throw new Error('missing primary'); emptyHome(); }
    actualBots();
    if (fileStat) {
      await ensureWrite(); const when = clock(), next = clone(document); let changed = false;
      for (const schedule of next.schedules) {
        for (const occurrence of schedule.occurrences) if (occurrence.status === 'running') {
          occurrence.status = 'interrupted'; occurrence.endedAt = when; occurrence.error = '上次运行已中断；未自动重新开会。'; changed = true;
          if (schedule.repeat === 'once' && schedule.status === 'active') schedule.status = 'completed';
        }
        if (schedule.status === 'active' && schedule.nextAt !== null && Date.parse(schedule.nextAt) <= when) {
          // A single missed marker summarizes the outage; never materialize a
          // backlog of every skipped week/month or invoke the executor here.
          if (next.schedules.reduce((n, s) => n + s.occurrences.length, 0) >= LIMITS.occurrences) fail('MEETING_SCHEDULE_LIMIT', '预约记录已满，无法记录错过的会议；未执行。');
          schedule.occurrences.push(reserveOccurrence(schedule, schedule.nextAt, 'missed', when));
          schedule.nextAt = nextAfter(schedule, when);
          if (schedule.repeat === 'once') schedule.status = 'completed';
          changed = true;
        }
      }
      if (changed) commit(next);
    }
  } catch (error) {
    if (lock) await lock.release();
    if (['MEETING_SCHEDULE_LOCKED', 'MEETING_SCHEDULE_INVALID_HOST', 'MEETING_SCHEDULE_LIMIT'].includes(error.code)) throw error;
    fail('MEETING_SCHEDULE_RECOVERY_REQUIRED', '会议预约原文件无法安全读取，未恢复旧备份或清空记录。');
  }

  return Object.freeze({
    state() {
      ready(); storageGuard();
      return { revision: document.revision, schedules: document.schedules.map(publicSchedule), limits: { ...LIMITS } };
    },
    async create(input) {
      data(input, ['title', 'topic', 'participantBotIds', 'chairBotId', 'startsAt', 'timeZone', 'repeat', 'requestId']);
      ready(); storageGuard();
      const values = fields(input), request = requestId(input.requestId), stamp = digest({ kind: 'create', ...values });
      const prior = document.schedules.find(s => s.createRequestId === request);
      if (prior) { if (prior.createRequestDigest !== stamp) fail('MEETING_SCHEDULE_REQUEST_CONFLICT', '这个请求标识已用于其他会议预约。'); return { scheduleId: prior.id, duplicate: true }; }
      const when = clock();
      if (Date.parse(values.startsAt) <= when) fail('MEETING_SCHEDULE_NOT_FUTURE', '请选择未来的首次会议时间。');
      // Validate with the same pure parser used by the execution framework.
      try { calendar.createAtScheduleRecord('meeting', 'meeting', values.startsAt, when, values.title); }
      catch (_) { fail('MEETING_SCHEDULE_INVALID_TIME', '预约时间无效。'); }
      validateMembers(values); await ensureWrite(); ready(); storageGuard();
      const repeated = document.schedules.find(s => s.createRequestId === request);
      if (repeated) { if (repeated.createRequestDigest !== stamp) fail('MEETING_SCHEDULE_REQUEST_CONFLICT', '这个请求标识已用于其他会议预约。'); return { scheduleId: repeated.id, duplicate: true }; }
      if (Date.parse(values.startsAt) <= clock()) fail('MEETING_SCHEDULE_NOT_FUTURE', '首次会议时间已过，请选择新的时间。');
      validateMembers(values);
      if (document.schedules.length >= LIMITS.schedules) fail('MEETING_SCHEDULE_LIMIT', '会议预约数量已达上限。');
      const scheduleId = 'schedule_' + crypto.randomUUID(), next = clone(document);
      next.schedules.push({ id: scheduleId, ...values, status: 'active', nextAt: values.startsAt, createdAt: clock(), cancelledAt: 0,
        createRequestId: request, createRequestDigest: stamp, occurrences: [] });
      commit(next); return { scheduleId, duplicate: false };
    },
    async cancel(input) {
      data(input, ['scheduleId']); ready(); storageGuard();
      const schedule = scheduleById(input.scheduleId);
      if (schedule.status !== 'active') return { ok: true, scheduleId: schedule.id, duplicate: true };
      await ensureWrite(); ready(); storageGuard();
      const current = scheduleById(input.scheduleId);
      if (current.status !== 'active') return { ok: true, scheduleId: current.id, duplicate: true };
      const next = clone(document), target = next.schedules.find(s => s.id === current.id);
      target.status = 'cancelled'; target.cancelledAt = clock(); target.nextAt = null; commit(next);
      // Cancellation affects future occurrences only. An already-running room
      // retains its own visible stop control and its independent transcript.
      return { ok: true, scheduleId: current.id, duplicate: false };
    },
    tick() {
      if (tickAttempt) return tickAttempt;
      tickAttempt = (async () => {
        ready(); storageGuard(); const observedAt = clock();
        if (!document.schedules.some(s => s.status === 'active' && s.nextAt !== null && Date.parse(s.nextAt) <= observedAt)) return { started: [], missed: [] };
        await ensureWrite(); ready(); storageGuard();
        const readyAt = clock();
        const started = [], missed = [];
        const due = document.schedules.filter(s => s.status === 'active' && s.nextAt !== null && Date.parse(s.nextAt) <= readyAt)
          .sort((a, b) => Date.parse(a.nextAt) - Date.parse(b.nextAt) || a.id.localeCompare(b.id));
        for (const initial of due) {
          const schedule = scheduleById(initial.id);
          if (schedule.status !== 'active' || schedule.nextAt !== initial.nextAt) continue;
          const when = clock();
          if (Date.parse(schedule.nextAt) > when) continue;
          const late = when - Date.parse(schedule.nextAt) > graceMs;
          if (!late && active.size) continue;
          const status = late ? 'missed' : 'running', occurrence = reserveOccurrence(schedule, schedule.nextAt, status, when);
          const next = clone(document), target = next.schedules.find(s => s.id === schedule.id);
          target.occurrences.push(occurrence); target.nextAt = nextAfter(schedule, when);
          if (schedule.repeat === 'once' && late) target.status = 'completed';
          commit(next); // durable claim/advancement precedes all execution
          if (late) missed.push(occurrence.id);
          else { started.push(occurrence.id); launch(clone(target), occurrence); }
        }
        return { started, missed };
      })().finally(() => { tickAttempt = null; });
      return tickAttempt;
    },
    wait(occurrenceId) {
      if (active.has(occurrenceId)) return active.get(occurrenceId).promise;
      try {
        if (sealed) fail('MEETING_SCHEDULE_RECOVERY_REQUIRED', '会议预约资料无法确认，不能确认本次结果。');
        if (!closed) storageGuard();
        return Promise.resolve(clone(findOccurrence(id(occurrenceId)).occurrence));
      } catch (error) { return Promise.reject(error); }
    },
    async close() {
      if (closed) return;
      if (closeAttempt) return closeAttempt;
      closing = true;
      closeAttempt = (async () => {
        let writeError;
        try {
          if (!sealed && document.schedules.some(s => s.occurrences.some(o => o.status === 'running'))) {
            const next = clone(document);
            for (const schedule of next.schedules) {
              for (const occurrence of schedule.occurrences) if (occurrence.status === 'running') {
                occurrence.status = 'interrupted'; occurrence.endedAt = clock(); occurrence.error = '应用关闭，本次预约已中断；未自动重跑。';
              }
              if (schedule.repeat === 'once' && schedule.status === 'active' && schedule.nextAt === null) schedule.status = 'completed';
            }
            commit(next);
          }
        } catch (error) { writeError = error; }
        for (const runtime of active.values()) runtime.controller.abort();
        let timer;
        try {
          await Promise.race([Promise.allSettled([...active.values()].map(runtime => runtime.promise)), new Promise((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(new Error('尚未确认预约会议执行实际退出，请稍后重试关闭。'), { code: 'MEETING_SCHEDULE_CLOSE_PENDING' })), closeMs);
          })]);
        } finally { clearTimeout(timer); }
        if (tickAttempt) { try { await tickAttempt; } catch (_) {} }
        if (lockAttempt) { try { await lockAttempt; } catch (error) { if (error.code !== 'MEETING_SCHEDULE_CLOSED') throw error; } }
        if (lock) await lock.release(); closed = true;
        if (writeError) throw writeError;
      })().finally(() => { closeAttempt = null; });
      return closeAttempt;
    }
  });
}

module.exports = { openMeetingScheduleService, normalizeDocument, FILE_NAME, SCHEMA, LIMITS };
