'use strict';
// Coordinator settlement can follow transport-triggered abort. Publish only a
// fixed terminal status for the current, still-bound computer turn; never its
// stale model output. This does not grant execution or tool-publication rights.
function stoppedNativeComputerTerminal({ receipt, controller, snapshot } = {}) {
  if (!controller?.signal?.aborted || controller.desktopTerminalPublished || snapshot?.fault ||
      receipt?.durable === false || !['failed', 'canceled'].includes(receipt?.status) || receipt.botId !== controller.botId ||
      !snapshot?.lanes?.some(lane => lane.botId === receipt.botId && lane.currentStreamId === receipt.streamId) ||
      typeof controller.nativeComputerTerminalScope !== 'function') return null;
  try { if (controller.nativeComputerTerminalScope(receipt) !== true) return null; } catch (_) { return null; }
  const canceled = receipt.status === 'canceled';
  return { channel: 'llm:error', notificationKind: canceled ? 'interrupted' : 'failed',
    payload: { streamId: receipt.streamId, botId: receipt.botId,
      code: canceled ? 'NATIVE_COMPUTER_CANCELED' : 'NATIVE_COMPUTER_FAILED',
      message: canceled ? '本轮电脑操作已停止。已派发动作的结果请核查执行记录，不要直接重发。'
        : '本轮电脑操作已结束，未取得完整确认的结果。请核查执行记录，不要直接重发已派发动作。' } };
}
module.exports = { stoppedNativeComputerTerminal };
