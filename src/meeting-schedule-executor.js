'use strict';

// A scheduled occurrence owns one new room and its two sequential runs. The
// scheduler owns the durable claim; this adapter never resumes a prior claim.
function error(code, message) { return Object.assign(new Error(message), { code }); }
function cancelled() { return error('MEETING_SCHEDULE_CANCELLED', '预约会议已停止；未自动重试。'); }
function safeCode(value) {
  return typeof value?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(value.code)
    ? value.code : 'MEETING_SCHEDULE_CLEANUP_FAILED';
}

function createMeetingScheduleExecutor({ getMeetingService, assertOpen = () => {} } = {}) {
  if (typeof getMeetingService !== 'function' || typeof assertOpen !== 'function') throw new TypeError('Invalid meeting executor host');

  return async function runMeeting({ meeting, occurrence, signal, update } = {}) {
    const prefix = occurrence && occurrence.requestPrefix;
    if (!meeting || !Array.isArray(meeting.participantBotIds) || typeof update !== 'function' ||
        typeof prefix !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,148}$/.test(prefix) ||
        (signal && (typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function'))) {
      throw error('MEETING_SCHEDULE_INPUT_INVALID', '预约会议执行参数无效。');
    }
    let service, meetingId = '', ownedRunId = '', stoppingRunId = '', stoppingPromise;
    function guard() {
      if (signal?.aborted) throw cancelled();
      const result = assertOpen();
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {});
        throw error('MEETING_SCHEDULE_HOST_INVALID', '会议宿主检查必须同步完成。');
      }
      if (signal?.aborted) throw cancelled();
    }
    function requireNew(result, key) {
      if (!result || typeof result[key] !== 'string' || !result[key]) throw error('MEETING_SCHEDULE_RESPONSE_INVALID', '会议服务未返回完整的执行身份。');
      if (result.duplicate === true) throw error('MEETING_SCHEDULE_ALREADY_CLAIMED', '本次预约已交办，未继续执行或自动重试。');
      if (result.duplicate !== false) throw error('MEETING_SCHEDULE_RESPONSE_INVALID', '会议服务未确认新的执行身份。');
      return result[key];
    }
    async function checkpoint(patch) {
      guard();
      await update(patch);
      guard();
    }
    function stopAndDrain() {
      if (!service || !ownedRunId) return Promise.resolve();
      const runId = ownedRunId;
      if (stoppingRunId === runId && stoppingPromise) return stoppingPromise;
      stoppingRunId = runId;
      stoppingPromise = (async () => {
        let stopError, waitError;
        // Stopping stays available even when assertOpen rejects during Quit.
        try { await service.stop({ meetingId, runId }); } catch (failure) { stopError = failure; }
        try { await service.wait(runId); } catch (failure) { waitError = failure; }
        if (stopError && waitError) {
          throw Object.assign(new AggregateError([stopError, waitError], '会议停止与执行退出均未确认。'), { code: 'MEETING_SCHEDULE_DRAIN_FAILED' });
        }
        if (stopError) throw stopError;
        if (waitError) throw waitError;
      })();
      stoppingPromise.catch(() => {});
      return stoppingPromise;
    }
    function onAbort() { stopAndDrain(); }
    function unfinished(run, phase) {
      if (run?.status === 'cancelled') return { status: 'cancelled', error: '本次会议已停止；未自动重试。' };
      if (run?.status === 'interrupted') return { status: 'failed', error: '会议执行已中断，未继续自动汇总。' };
      return { status: 'failed', error: phase === 'discussion'
        ? '会议讨论未完成，未继续自动汇总。' : '主持总结未完成，讨论记录已保留。' };
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      guard();
      service = await getMeetingService();
      guard();
      const created = await service.create({ title: meeting.title, topic: meeting.topic,
        participantBotIds: [...meeting.participantBotIds], chairBotId: meeting.chairBotId, requestId: prefix + ':create' });
      meetingId = requireNew(created, 'meetingId');
      guard();
      await checkpoint({ meetingId });
      guard();
      const discussion = service.send({ meetingId, text: meeting.topic, requestId: prefix + ':discussion' });
      ownedRunId = requireNew(discussion, 'runId');
      guard();
      await checkpoint({ discussionRunId: ownedRunId });
      guard();
      const discussed = await service.wait(ownedRunId);
      guard();
      ownedRunId = '';
      if (discussed?.status !== 'done') return unfinished(discussed, 'discussion');
      guard();
      const finish = service.finish({ meetingId, requestId: prefix + ':finish' });
      ownedRunId = requireNew(finish, 'runId');
      guard();
      await checkpoint({ finishRunId: ownedRunId });
      guard();
      const finished = await service.wait(ownedRunId);
      guard();
      ownedRunId = '';
      return finished?.status === 'done' ? { status: 'completed' } : unfinished(finished, 'finish');
    } catch (failure) {
      let cleanupFailure;
      try { await stopAndDrain(); } catch (cleanupError) { cleanupFailure = cleanupError; }
      if (cleanupFailure) {
        if (failure && (typeof failure === 'object' || typeof failure === 'function') && Object.isExtensible(failure)) {
          Object.defineProperty(failure, 'cleanupCodes', { value: [safeCode(cleanupFailure)], configurable: true });
        } else {
          failure = Object.assign(new AggregateError([failure, cleanupFailure], '预约会议失败，停止或执行退出仍需核查。', { cause: failure }),
            { code: 'MEETING_SCHEDULE_DRAIN_FAILED' });
        }
      }
      if (!cleanupFailure && failure?.code === 'MEETING_SCHEDULE_CANCELLED') return { status: 'cancelled', error: '预约会议已停止；未自动重试。' };
      throw failure;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  };
}

module.exports = { createMeetingScheduleExecutor };
