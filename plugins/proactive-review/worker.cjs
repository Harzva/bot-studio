'use strict';
const { createHash } = require('node:crypto');
const reasons = {
  failed: '任务记录为失败；检查原回执及可恢复条件',
  interrupted: '执行记录为中断；先核对原操作结果，不重派',
  pending: '任务仍待处理；核对优先级与授权',
  unknown: '状态未明确；核对原始记录，不推定成功或失败'
};
const priority = { failed: 0, interrupted: 1, unknown: 2, pending: 3 };

function suggestion(row) {
  const { id, type, title, status, projectId, revision, sourceStatus, occurredAt } = row;
  // A comparison key for the scoped observation, never a permission or execution receipt.
  const evidenceId = createHash('sha256').update(JSON.stringify([
    type, id, projectId, revision, sourceStatus, status, occurredAt, title
  ])).digest('hex');
  return { id, kind: type, title, status, projectId, reason: reasons[status], priority: priority[status], evidenceId };
}
exports.createPlugin = () => ({
  async invoke(method, input, ctx) {
    if (method === 'automation') {
      const receipt = await ctx.call('proactive-review.automation', input);
      ctx.signal?.throwIfAborted();
      return JSON.parse(receipt.json);
    }
    if (method !== 'scan') throw Error('Unknown Proactive Review method');
    const selector = input.projectId ? { projectId: input.projectId } : {};
    const snapshot = JSON.parse((await ctx.call('proactive-review.snapshot', selector)).json);
    ctx.signal?.throwIfAborted();
    const all = snapshot.entities.filter(r => ['WorkTask', 'Run'].includes(r.type) && Object.hasOwn(reasons, r.status))
      .map(suggestion).sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id) || a.kind.localeCompare(b.kind));
    const candidates = input.evidenceId ? all.filter(row => row.evidenceId === input.evidenceId) : all.slice(0, 20);
    return { revision: snapshot.revision, candidates, truncated: !input.evidenceId && all.length > 20,
      ...(input.evidenceId ? { evidenceCurrent: candidates.length === 1 } : {}),
      mode: 'manual-review', scheduled: false, dispatched: false,
      warning: '基于授权元数据的建议；不自动执行、不重派任务、不创建后台计划。' };
  }
});
