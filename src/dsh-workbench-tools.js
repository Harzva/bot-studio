'use strict';

const { setTimeout: delay } = require('node:timers/promises');

const DSH_WORKBENCH_TOOL_NAMES = Object.freeze([
  'dsh_workbench_list', 'dsh_workbench_invoke', 'dsh_workbench_status',
]);
const requestId = { type: 'string', minLength: 36, maxLength: 36 };
const actionProperties = {
  requestId,
  workbenchRevision: { type: 'string', minLength: 64, maxLength: 64 },
  panelId: { type: 'string', minLength: 1, maxLength: 257 },
  actionId: { type: 'string', minLength: 1, maxLength: 128 },
  arguments: { type: 'object' },
};

function createDshWorkbenchTools({ getWorkbench, risk, failure }) {
  const tool = (name, title, desc, properties, run) => ({
    name, title, desc, risk,
    params: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
    run(args, deps, context) {
      const workbench = getWorkbench(deps, context);
      if (!workbench) throw failure('当前执行范围没有获准使用该工作台。', 'DSH2AGENT_SCOPE_DENIED');
      return run(workbench, args, context);
    },
  });
  const { arguments: _args, ...actionFields } = actionProperties;
  // Admission creates a receipt. The desktop confirms the effect and its arguments.
  return [
    tool(DSH_WORKBENCH_TOOL_NAMES[0], '读取 DSH 工作台', '读取当前 Bot 已授权工作台的动作、参数和修订。', {},
      async workbench => ({ workbench: await workbench.list() })),
    tool(DSH_WORKBENCH_TOOL_NAMES[1], '请求执行 DSH 工作台动作',
      '先读取动作，再用 argumentsJson 传入动作参数和小写 UUID v4 requestId。桌面会确认，accepted 后查询原 ID。',
      { ...actionFields, argumentsJson: { type: 'string', minLength: 2, maxLength: 16384 } },
      async (workbench, { argumentsJson, ...input }) => {
        let args;
        try { args = JSON.parse(argumentsJson); }
        catch (_) { throw failure('argumentsJson 必须是 JSON 对象。', 'INVALID_ARGUMENT'); }
        return { receipt: await workbench.invoke({ ...input, arguments: args }) };
      }),
    tool(DSH_WORKBENCH_TOOL_NAMES[2], '查询 DSH 工作台动作',
      '用同一 requestId 等待并查询状态。未知时保留原 ID。', { requestId },
      async (workbench, { requestId: id }, context) => {
        const deadline = Date.now() + (workbench.receiptWaitMs || 6000);
        const interval = workbench.receiptWaitMs ? 500 : 125;
        let receipt = await workbench.status(id);
        while (receipt.status === 'accepted' && Date.now() < deadline) {
          await delay(interval, undefined, { signal: context?.signal });
          receipt = await workbench.status(id);
        }
        return { receipt };
      }),
  ];
}

module.exports = { actionProperties, createDshWorkbenchTools, DSH_WORKBENCH_TOOL_NAMES };
