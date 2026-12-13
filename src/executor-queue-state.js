'use strict';

// Scheduling eligibility is live, not part of a persisted task receipt. In
// particular, never copy a previous turn's ID, prompt or review note into it.
const REVIEW_CODE = 'EXECUTOR_OUTCOME_UNKNOWN';
const REVIEW_ACTION = Object.freeze({ code: REVIEW_CODE, action: 'review-previous', started: false });
const REVIEW_MESSAGE = '这个 Bot 上一轮的执行结果待核对，本次任务尚未启动。请在 Bot Studio 打开该 Bot，点击输入区旁的「核查上一轮」。请勿重复派发。';

function needsReview(bot, inspect) {
  if (!bot?.id || bot.executionLocation === 'node') return false;
  // Inspect also detects interrupted runs after a process restart.
  let status;
  try { status = inspect?.(bot.id)?.state?.status; } catch (_) {}
  return (status || bot.executorState?.status) === 'unknown';
}

function isUnstarted(task) {
  return task?.status === 'queued' && !task.startedAt && !task.endedAt &&
    !task.cancelPending && task.resultPending !== true && task.completionStatus !== 'unknown';
}

function projectQueueState(task, bot, inspect) {
  if (!isUnstarted(task) || task.botId !== bot?.id || !needsReview(bot, inspect)) return task;
  return {
    ...task, queueBlock: REVIEW_ACTION, statusText: '待核对', errorCode: REVIEW_CODE,
    errorMessage: REVIEW_MESSAGE,
    ...(task.activity ? { activity: { ...task.activity, phase: 'awaiting-review' } } : {}),
  };
}

module.exports = { REVIEW_CODE, REVIEW_MESSAGE, needsReview, isUnstarted, projectQueueState };
