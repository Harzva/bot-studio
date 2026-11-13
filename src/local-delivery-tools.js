'use strict';

const LOCAL_DELIVERY_TOOL_NAMES = Object.freeze(['workflow_prepare', 'workflow_schedule', 'workflow_preview', 'workflow_verify']);
const id = { type: 'string', minLength: 1, maxLength: 80 };
const string = maxLength => ({ type: 'string', maxLength });
const integer = { type: 'integer', minimum: 1 };
const params = (properties, required) => ({ type: 'object', properties: { workflowId: id, ...properties },
  required: ['workflowId', ...required], additionalProperties: false });

function createLocalDeliveryTools({ RISK, failure }) {
  const specs = [
    ['workflow_prepare', '保存本地交付草稿', RISK.confirm,
      '为当前 Bot 新建或更新本地交付流程。新建用 create 并提供标题与对外稿；更新用 update 并带当前版本 revision。内部备注与工作流规则只写 internalNote 和 rule，不要拼进 publicDraft。编辑会使旧计划失效。',
      params({ action: { type: 'string', enum: ['create', 'update'] }, title: string(120), publicDraft: string(16000),
        internalNote: string(8000), rule: string(8000), revision: integer }, ['action'])],
    ['workflow_schedule', '设置或改期本地交付', RISK.confirm,
      '经确认，在指定时间生成一次本地 Markdown 文件。对同一个 workflowId 使用当前 revision 会替换原计划；不会在原时间另跑一份。runAt 和 expiresAt 为 Unix 毫秒整数，将用户明确的时区换算后填写；逾期不补交。reviewerBotId 须为另一个现有本机 API Bot。本工具不会向外部渠道发消息。',
      params({ revision: integer, runAt: integer, expiresAt: integer, reviewerBotId: id }, ['revision', 'runAt', 'expiresAt', 'reviewerBotId']), 'schedule'],
    ['workflow_preview', '查看本地交付流程', RISK.safe,
      '只有流程所属 Bot 可用。preview 只读取对外稿；inspect 查看本地流程版本、时间和回执，不应用于对外内容。交付状态以宿主回执为准。',
      params({ action: { type: 'string', enum: ['preview', 'inspect'] } }, ['action'])],
    ['workflow_verify', '独立验收本地交付', RISK.safe,
      '仅已指定的另一 Bot 可以发起。宿主重读同版本真实交付文件并计算摘要，返回可核对的结果，不接受模型自报或手填通过。无产物不能通过。不会返回内部备注或规则。',
      params({}, []), 'review']
  ];
  return specs.map(([name, title, risk, desc, params, action]) => ({ name, title, risk, desc, params,
    run(args, deps, context) {
      if (typeof deps?.localDeliveryInvoke !== 'function') throw failure('当前范围未开放本地交付流程。', 'LOCAL_DELIVERY_UNAVAILABLE');
      return deps.localDeliveryInvoke(action ? { ...args, action } : args, context);
    }
  }));
}

module.exports = { LOCAL_DELIVERY_TOOL_NAMES, createLocalDeliveryTools };
