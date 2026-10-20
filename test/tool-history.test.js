'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ToolHistory, usageCounts } = require('../src/tool-history');
const { accumulateUsage } = require('../src/usage-accounting');
const { runToolLoop } = require('../src/tools');
async function run() {
  const results = [];
  const check = (name, fn) => { try { fn(); results.push('PASS | ' + name); } catch(e) { results.push('FAIL | ' + name + ': ' + e.message); } };
  const checkAsync = async (name, fn) => { try { await fn(); results.push('PASS | ' + name); } catch(e) { results.push('FAIL | ' + name + ': ' + e.message); } };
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
    check('外部审批审计保留受限来源字段与审批类别，拒绝任意嵌套或未知值', () => {
      recovered.begin({ id: 'worker', botId: 'b', externalRequestId: 'ext_parent', bindingId: 'binding_owned', delegatorBotId: 'a' });
      recovered.record({ runId: 'worker', botId: 'b', type: 'approval', kind: 'delegation', decision: 'denied',
        externalRequestId: 'ext_parent', parentRunId: 'ext_parent', bindingId: 'binding_owned', delegatorBotId: 'a',
        arbitrary: { token: 'not-saved-secret' } });
      const audit = new ToolHistory(dir).list({ botId: 'b' });
      assert.equal(audit.runs[0].externalRequestId, 'ext_parent'); assert.equal(audit.runs[0].bindingId, 'binding_owned');
      const event = audit.events[0]; assert.equal(event.kind, 'delegation'); assert.equal(event.externalRequestId, 'ext_parent');
      assert.equal(event.bindingId, 'binding_owned'); assert.equal(event.delegatorBotId, 'a'); assert.equal(event.arbitrary, undefined);
      const invalid = recovered.record({ kind: 'anything', externalRequestId: { nested: true }, bindingId: 'bad/binding', delegatorBotId: '../bad' });
      assert.equal(invalid.kind, undefined); assert.equal(invalid.externalRequestId, undefined);
      assert.equal(invalid.bindingId, undefined); assert.equal(invalid.delegatorBotId, undefined);
      assert(!fs.readFileSync(recovered.file, 'utf8').includes('not-saved-secret'));
    });
    await checkAsync('真实工具事件累计缺失轮次，finish与重启不重复计算且不保存提示正文', async () => {
      const history = new ToolHistory(dir);
      history.begin({ id: 'usage-policy', botId: 'usage-owner', model: 'local-fixture' });
      let calls = 0, usageEvents = 0;
      const output = await runToolLoop({
        messages: [{ role: 'user', content: 'PRIVATE_HISTORY_PROMPT' }],
        available: ['tasks_list'],
        deps: { tasks: { list: () => [] } },
        callModel: async () => {
          calls++;
          if (calls === 1) return { content: '', tool_calls: [{ id: 'usage-call', type: 'function', function: { name: 'tasks_list', arguments: '{}' } }],
            usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23, prompt_cache_hit_tokens: 8, prompt_cache_miss_tokens: 12,
              cost: { amount: 0, currency: 'USD', source: 'provider' }, text: 'PRIVATE_USAGE_TEXT', apiKey: 'PRIVATE_USAGE_KEY' } };
          return { content: 'local fixture done', usage: null };
        },
        onEvent: event => {
          if (event.type === 'usage') { usageEvents++; history.updateUsage('usage-policy', event.usage); }
          else history.record({ ...event, runId: 'usage-policy', botId: 'usage-owner' });
        }
      });
      history.finish('usage-policy', { usage: output.usage, steps: output.steps });
      assert.equal(calls, 2); assert.equal(usageEvents, 2);
      const audit = new ToolHistory(dir).list({ botId: 'usage-owner' });
      assert.equal(audit.runs[0].accounting.rounds, 2); assert.equal(audit.accounting.rounds, 2);
      assert.equal(audit.accounting.tokens.input.value, 20);
      assert.equal(audit.accounting.tokens.input.known, 1); assert.equal(audit.accounting.tokens.input.missing, 1);
      assert.equal(audit.accounting.cache.hit.value, 8); assert.equal(audit.accounting.cache.hit.missing, 1);
      assert.equal(audit.accounting.cost.known, 1); assert.equal(audit.accounting.cost.missing, 1);
      assert.equal(audit.accounting.cost.byCurrency.USD.amount, 0);
      assert.deepEqual(audit.runs[0].usage, { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 });
      const bytes = fs.readFileSync(history.file, 'utf8');
      assert(!bytes.includes('PRIVATE_HISTORY_PROMPT')); assert(!bytes.includes('PRIVATE_USAGE_TEXT')); assert(!bytes.includes('PRIVATE_USAGE_KEY'));
    });
    await checkAsync('取消轮仅靠usage事件保存成本与缓存，忽略finalusage后重启仍保留覆盖率', async () => {
      const history = new ToolHistory(dir), controller = new AbortController();
      history.begin({ id: 'usage-canceled', botId: 'cancel-owner', model: 'local-fixture' });
      let calls = 0, usageEvents = 0;
      const finalEvents = [];
      const interrupted = runToolLoop({
        signal: controller.signal,
        messages: [{ role: 'user', content: 'PRIVATE_CANCELED_PROMPT' }],
        allowedTools: ['tasks_list'], deps: { tasks: { list: () => [] } },
        callModel: async () => ({ content: '', tool_calls: [{ id: 'canceled-call-' + ++calls, type: 'function', function: { name: 'tasks_list', arguments: '{}' } }],
          usage: calls === 1 ? { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23, prompt_tokens_details: { cached_tokens: 8 }, prompt_cache_miss_tokens: 12,
            cache_creation_input_tokens: 0, cost: { amount: 0.25, currency: 'USD', source: 'provider' }, text: 'PRIVATE_CANCELED_USAGE', apiKey: 'PRIVATE_CANCELED_KEY' } : null }),
        onEvent: event => {
          if (event.type === 'usage') {
            history.updateUsage('usage-canceled', event.usage);
            if (++usageEvents === 2) controller.abort();
          }
          // The host's cancellation path has no returned output. It must not
          // need final.usage to repair the already persisted usage snapshot.
          if (event.type === 'final') finalEvents.push(event);
        }
      });
      await assert.rejects(interrupted, { code: 'ABORTED' });
      history.finish('usage-canceled', { status: 'canceled', stop: 'user-steering' });
      const canceled = new ToolHistory(dir).list({ botId: 'cancel-owner' });
      assert.equal(calls, 2); assert.equal(usageEvents, 2); assert.equal(finalEvents.length, 1);
      assert.equal(canceled.runs[0].status, 'canceled');
      assert.equal(canceled.accounting.rounds, 2); assert.equal(canceled.accounting.unknownRuns, 0);
      assert.equal(canceled.accounting.cost.known, 1); assert.equal(canceled.accounting.cost.missing, 1);
      assert.deepEqual(canceled.accounting.cost.byCurrency.USD, { amount: 0.25, known: 1, missing: 1, sources: { 'cost.amount:provider': 1 }, overflow: false });
      assert.equal(canceled.accounting.cache.hit.value, 8); assert.equal(canceled.accounting.cache.hit.known, 1); assert.equal(canceled.accounting.cache.hit.missing, 1);
      assert.deepEqual(canceled.accounting.cache.hit.sources, { 'prompt_tokens_details.cached_tokens': 1 });
      assert.equal(canceled.accounting.cache.miss.value, 12); assert.equal(canceled.accounting.cache.miss.missing, 1);
      assert.equal(canceled.accounting.cache.write.value, 0); assert.equal(canceled.accounting.cache.write.known, 1); assert.equal(canceled.accounting.cache.write.missing, 1);
      assert.deepEqual(finalEvents[0].usage.accounting, canceled.runs[0].accounting);

      history.begin({ id: 'usage-after-cancel', botId: 'cancel-owner' });
      const next = await runToolLoop({
        messages: [{ role: 'user', content: 'local replacement fixture' }],
        callModel: async () => ({ content: 'done', usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14, input_tokens_details: { cached_tokens: 2 }, cache_creation_input_tokens: 3,
          cost: { total: 2, currency: 'CNY', source: 'api-response' } } }),
        onEvent: event => { if (event.type === 'usage') history.updateUsage('usage-after-cancel', event.usage); }
      });
      history.finish('usage-after-cancel', { usage: next.usage });
      const all = new ToolHistory(dir).list({ botId: 'cancel-owner' });
      assert.equal(all.accounting.rounds, 3); assert.equal(all.accounting.cost.known, 2); assert.equal(all.accounting.cost.missing, 1);
      assert.equal(all.accounting.cost.byCurrency.USD.amount, 0.25); assert.equal(all.accounting.cost.byCurrency.CNY.amount, 2);
      assert.equal(all.accounting.cache.hit.value, 10); assert.equal(all.accounting.cache.hit.known, 2); assert.equal(all.accounting.cache.hit.missing, 1);
      assert.equal(all.accounting.cache.write.value, 3); assert.equal(all.accounting.cache.write.known, 2);
      const bytes = fs.readFileSync(history.file, 'utf8');
      assert(!bytes.includes('PRIVATE_CANCELED_PROMPT')); assert(!bytes.includes('PRIVATE_CANCELED_USAGE')); assert(!bytes.includes('PRIVATE_CANCELED_KEY'));
    });
    check('多币种、显式0及嵌套缓存字段在run与跨重启汇总中保持覆盖率', () => {
      const history = new ToolHistory(dir);
      history.begin({ id: 'usage-zero', botId: 'multi-owner' });
      let usage = accumulateUsage(null, { input_tokens: 0, output_tokens: 0, total_tokens: 0, input_tokens_details: { cached_tokens: 0 }, cache_creation_input_tokens: 0,
        cost: { total: 0, currency: 'USD', source: 'provider-reported' } });
      history.updateUsage('usage-zero', usage);
      usage = accumulateUsage(usage, { input_tokens: 10, output_tokens: 4, total_tokens: 14, cache_read_input_tokens: 2, cache_creation_input_tokens: 3,
        cost: 2, cost_currency: 'CNY', cost_source: 'api-response' });
      history.updateUsage('usage-zero', usage);
      history.finish('usage-zero', { usage });
      history.begin({ id: 'usage-unknown', botId: 'multi-owner' });
      history.finish('usage-unknown', { usage: { cost: { total: 0, input: 0, output: 0 } } });
      const audit = new ToolHistory(dir).list({ botId: 'multi-owner' });
      assert.equal(audit.accounting.rounds, 3); assert.equal(audit.accounting.unknownRuns, 0);
      assert.equal(audit.accounting.cache.hit.value, 2); assert.equal(audit.accounting.cache.hit.known, 2); assert.equal(audit.accounting.cache.hit.missing, 1);
      assert.equal(audit.accounting.cache.miss.value, null); assert.equal(audit.accounting.cache.miss.missing, 3);
      assert.equal(audit.accounting.cache.write.value, 3); assert.equal(audit.accounting.cache.write.known, 2);
      assert.equal(audit.accounting.cost.known, 2); assert.equal(audit.accounting.cost.missing, 1);
      assert.equal(audit.accounting.cost.byCurrency.USD.amount, 0); assert.equal(audit.accounting.cost.byCurrency.USD.missing, 2);
      assert.equal(audit.accounting.cost.byCurrency.CNY.amount, 2); assert.equal(audit.usage.cost, null);
      assert.equal(audit.usage.total_tokens, 14); assert.equal(audit.usage.measuredRuns, 2);
    });
    check('旧历史新指标为unknown且只读不迁移，混合新记录不虚构旧轮数', () => {
      const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-audit-legacy-'));
      try {
        const file = path.join(legacyDir, 'tool-history.json');
        fs.writeFileSync(file, JSON.stringify({ version: 1, runs: [{ id: 'legacy', botId: 'legacy-owner', status: 'done', usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 } }], events: [] }));
        const before = fs.readFileSync(file, 'utf8');
        const history = new ToolHistory(legacyDir);
        const old = history.list();
        assert.equal(fs.readFileSync(file, 'utf8'), before);
        assert.equal(old.accounting.rounds, 0); assert.equal(old.accounting.unknownRuns, 1);
        assert.equal(old.accounting.cache.hit.value, null); assert.equal(old.accounting.cache.hit.known, 0); assert.equal(old.accounting.cache.hit.missing, 0);
        assert.equal(old.accounting.cost.known, 0); assert.equal(old.accounting.cost.missing, 0);
        assert.equal(old.runs[0].accounting, undefined); assert.equal(old.usage.total_tokens, 10);
        history.begin({ id: 'fresh', botId: 'legacy-owner' });
        history.finish('fresh', { usage: accumulateUsage(null, { prompt_tokens: 0, prompt_cache_hit_tokens: 0 }) });
        const mixed = new ToolHistory(legacyDir).list();
        assert.equal(mixed.accounting.rounds, 1); assert.equal(mixed.accounting.unknownRuns, 1);
        assert.equal(mixed.accounting.cache.hit.value, 0); assert.equal(mixed.accounting.cache.hit.known, 1); assert.equal(mixed.accounting.cache.hit.missing, 0);
        assert.equal(mixed.runs.find(run => run.id === 'legacy').accounting, undefined);
      } finally { fs.rmSync(legacyDir, { recursive: true, force: true }); }
    });
    check('新run无模型调用为0个观测轮次，非法记账结构不伪造历史覆盖率', () => {
      const history = new ToolHistory(dir);
      history.begin({ id: 'not-called', botId: 'no-call-owner' });
      history.finish('not-called');
      const audit = new ToolHistory(dir).list({ botId: 'no-call-owner' });
      assert.equal(audit.accounting.rounds, 0); assert.equal(audit.accounting.unknownRuns, 0);
      assert.equal(audit.accounting.tokens.input.value, null);
      history.data.runs.find(run => run.id === 'not-called').accounting.rounds = -1;
      const invalid = history.list({ botId: 'no-call-owner' });
      assert.equal(invalid.accounting.rounds, 0); assert.equal(invalid.accounting.unknownRuns, 1);
    });
    check('三计数展示兼容不同provider别名、缺失total与非法或溢出数字', () => {
      const usage = accumulateUsage(accumulateUsage(null, { prompt_tokens: 10, completion_tokens: 2 }), { input_tokens: 4, output_tokens: 1 });
      assert.deepEqual(usageCounts(usage), { prompt_tokens: 14, completion_tokens: 3, total_tokens: 17 });
      assert.deepEqual(usageCounts({ prompt_tokens: 5, completion_tokens: 2, total_tokens: 0 }), { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
      assert.deepEqual(usageCounts({ prompt_tokens: NaN, completion_tokens: -1, total_tokens: Infinity }), { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
      const overflow = accumulateUsage(accumulateUsage(null, { input_tokens: Number.MAX_SAFE_INTEGER }), { input_tokens: 2 });
      assert.deepEqual(usageCounts(overflow), { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
    });
    check('300run保留上限与Bot过滤同时约束旧历史unknown汇总范围', () => {
      const retainedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-audit-retention-'));
      try {
        fs.writeFileSync(path.join(retainedDir, 'tool-history.json'), JSON.stringify({ version: 1, runs: Array.from({ length: 301 }, (_, index) =>
          ({ id: 'old-' + index, botId: index % 2 ? 'odd-owner' : 'even-owner', status: 'done', usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } })), events: [] }));
        const history = new ToolHistory(retainedDir);
        history.begin({ id: 'retention-new', botId: 'even-owner' });
        history.finish('retention-new');
        const all = new ToolHistory(retainedDir).list({ limit: 200 });
        const even = history.list({ botId: 'even-owner' });
        assert.equal(history.data.runs.length, 300); assert.equal(all.runs.length, 200);
        assert.equal(all.usage.total_tokens, 299); assert.equal(all.accounting.unknownRuns, 299);
        assert.equal(all.accounting.rounds, 0); assert.equal(even.accounting.unknownRuns, 150);
        assert.equal(even.usage.total_tokens, 150);
        assert(!history.data.runs.some(run => run.id === 'old-0' || run.id === 'old-1'));
      } finally { fs.rmSync(retainedDir, { recursive: true, force: true }); }
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return results;
}
module.exports = { run };
