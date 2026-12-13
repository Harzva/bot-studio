'use strict';
const labels = { 'new-skill': '新增 Skill 候选', 'update-skill': '更新 Skill 候选', covered: '已有能力覆盖', 'needs-review': '待核对' };
function classify(r) {
  if (r.outcome === 'failed' || r.review === 'unmet') return 'recheck';
  if (!r.draft) return 'observed';
  // A past check cannot establish success for a canceled or uncertain latest task.
  return r.outcome === 'completed' && r.review === 'passed' && ['independent', 'host-check'].includes(r.verification)
    ? 'reviewed-draft' : 'pending-review';
}
const escape = s => String(s).replace(/[&<>{}\x60*_\[\]\\!|#]/g, c => '&#' + c.charCodeAt(0) + ';');
exports.createPlugin = () => ({
  async invoke(method, input, ctx) {
    if (method === 'workspace') {
      const view = JSON.parse((await ctx.call('asset-evolution.workspace', input)).json);
      ctx.signal?.throwIfAborted();
      for (const item of view.records) {
        if (['publishing', 'publish_unknown'].includes(item.status)) item.stage = 'needs-confirmation';
        else if (item.status === 'published') item.stage = !item.publication ? 'needs-confirmation' :
          item.publication.withdrawn ? 'withdrawn' : 'published';
        else if (['failed', 'rejected', 'cancelled'].includes(item.status)) item.stage = 'closed';
        else if (!item.sourceCurrent || !item.evidenceCurrent) item.stage = 'recheck';
        else if (item.status === 'accepted') item.stage = item.reviewed ? 'awaiting-publication' : 'recheck';
        else item.stage = 'awaiting-review';
      }
      return view;
    }
    if (method === 'trace') {
      const trace = JSON.parse((await ctx.call('asset-evolution.trace', input)).json);
      ctx.signal?.throwIfAborted();
      const receipts = new Set(trace.events.filter(e => e.verified && e.receiptId).map(e => e.receiptId));
      return { ...trace, record: { ...trace.record, status: classify(trace.record) },
        verifiedReceiptsOnPage: receipts.size, authority: 'Historical receipt metadata only' };
    }
    if (!['list', 'report'].includes(method)) throw Error('Unknown Asset Evolution method');
    const snapshot = JSON.parse((await ctx.call('asset-evolution.snapshot', {})).json);
    ctx.signal?.throwIfAborted();
    const rows = snapshot.records.map(r => ({ ...r, status: classify(r), recommendationLabel: labels[r.recommendation] || labels['needs-review'] }));
    if (method === 'list') {
      const counts = { observed: 0, recheck: 0, 'pending-review': 0, 'reviewed-draft': 0 };
      for (const row of rows) counts[row.status]++;
      const records = rows.filter(r => (!input.status || r.status === input.status) &&
        (!input.recommendation || r.recommendation === input.recommendation));
      return { records, counts: snapshot.counts || counts, coverage: snapshot.coverage, authority: 'Bot Studio RSI remains authoritative; no publication or source bodies' };
    }
    const row = rows.find(r => r.id === input.id);
    if (!row) throw Error('Reflection outside authorized view');
    const markdown = ['# ' + escape(row.title), '', '- 来源：' + row.id, '- 状态：' + row.status,
      '- 建议：' + row.recommendationLabel, '- 原任务：' + row.outcome, '- 验收：' + row.verification + ' / ' + row.review,
      '- 同类任务：' + (row.occurrences ?? '未知'), '- 近 30 天：' + (row.recentOccurrences ?? '未知'),
      '- 已确认缺口：' + (row.confirmedGaps ?? '未知'), '', '仅为复盘证据视图，不发布 Skill。'].join('\n');
    return { record: row, markdown, exportVia: 'obsidian.export-reflection' };
  }
});
