'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ToolHistory } = require('../src/tool-history');
async function run() {
  const results = [];
  const check = (name, fn) => { try { fn(); results.push('PASS | ' + name); } catch(e) { results.push('FAIL | ' + name + ': ' + e.message); } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-audit-'));
  try {
    const h = new ToolHistory(dir);
    h.begin({ id: 'one', botId: 'a', model: 'vision', engine: 'pi', engineVersion: '1.3.0' });
    h.record({ runId: 'one', botId: 'a', type: 'approval', decision: 'denied', args: { token: 'secret-token', text: 'private input', url: 'https://example.com/path?key=secret#secret', dataUrl: 'data:image/png;base64,secret' } });
    check('审计不保存凭据、输入正文、网址参数或截图', () => {
      const text = fs.readFileSync(h.file, 'utf8');
      assert(!text.includes('secret')); assert(!text.includes('private input'));
      assert(text.includes('https://example.com/path'));
    });
    const recovered = new ToolHistory(dir);
    check('重启将未完成工具轮次标为中断，不重放动作', () => {
      const r = recovered.list().runs[0]; assert.equal(r.status, 'interrupted'); assert.equal(r.stop, 'restart');
      assert.equal(recovered.list().events[0].decision, 'denied');
      assert.equal(r.engine, 'pi'); assert.equal(r.engineVersion, '1.3.0');
    });
    recovered.begin({ id: 'two', botId: 'b', model: 'vision' });
    recovered.finish('two', { usage: { prompt_tokens: 12, completion_tokens: 8 }, steps: 2 });
    recovered.record({ id: 'call_step', runId: 'two', botId: 'b', type: 'result', ok: false, actionApplied: true, code: 'SCREEN_TAKEN_OVER' });
    check('审计保留调用关联及已发生副作用，错误不冒充未执行', () => {
      const event = new ToolHistory(dir).list({ botId: 'b' }).events[0];
      assert.equal(event.callId, 'call_step'); assert.equal(event.actionApplied, true); assert.equal(event.ok, false);
    });
    check('审计保留观察序号与待观察标记，不保存截图数据', () => {
      recovered.record({ runId: 'two', botId: 'b', type: 'result', actionApplied: true, requiresObservation: true,
        data: { inputRevision: 3, observedRevision: 2, paintSequence: 8, dataUrl: 'private-frame', text: 'private-text' } });
      const event = new ToolHistory(dir).list({ botId: 'b' }).events[0];
      assert.equal(event.requiresObservation, true); assert.equal(event.inputRevision, 3);
      assert.equal(event.observedRevision, 2); assert.equal(event.paintSequence, 8);
      const bytes = fs.readFileSync(recovered.file, 'utf8'); assert(!bytes.includes('private-frame')); assert(!bytes.includes('private-text'));
    });
    check('不同Bot审计隔离并仅汇总真实token，金额保持未知', () => {
      assert.equal(recovered.list({ botId: 'a' }).usage.total_tokens, 0);
      assert.equal(recovered.list({ botId: 'b' }).usage.total_tokens, 20);
      assert.equal(recovered.list().usage.cost, null);
      assert.equal(recovered.list().usage.measuredRuns, 1);
    });
    recovered.begin({ id: 'three', botId: 'c', model: 'vision' });
    recovered.record({ runId: 'three', botId: 'c', type: 'budget', name: 'screen_click', label: '点击 (320, 180)', escalated: true,
      reason: '确认框刚弹出来，同一位置是「确定」' });
    recovered.finish('three', { status: 'done', stop: 'action-budget', steps: 3, budget: { used: 7, total: 24, actions: [] } });
    check('动作预算：越界要留下理由，动作总数进账单，参数不落盘', () => {
      const event = new ToolHistory(dir).list({ botId: 'c' }).events[0];
      assert.equal(event.type, 'budget'); assert.equal(event.label, '点击 (320, 180)');
      assert.equal(event.escalated, true); assert.equal(event.reason, '确认框刚弹出来，同一位置是「确定」');
      const run = new ToolHistory(dir).list({ botId: 'c' }).runs[0];
      assert.equal(run.actions, 7); assert.equal(run.actionLimit, 24); assert.equal(run.stop, 'action-budget');
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return results;
}
module.exports = { run };
