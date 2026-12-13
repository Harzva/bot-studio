'use strict';

const HUMAN_ESCALATION_TOOL_NAMES = Object.freeze([
  'escalation_channels_status',
  'notify_human',
]);

function createHumanEscalationTools({ RISK, failure }) {
  return [
    {
      name: 'escalation_channels_status',
      title: '查看人工求助通知通道',
      risk: RISK.safe,
      desc: '查看当前宿主是否已配置并启用飞书（自建应用/群 Webhook）或微信官方 ClawBot 人工通知通道；不会返回任何密钥、Webhook 地址或用户 ID。',
      params: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      run: async (_args, _deps, context) => {
        if (context?.signal?.aborted) throw failure('操作已取消', 'ABORTED');
        if (!context?.humanEscalation || typeof context.humanEscalation.channelsStatus !== 'function') {
          throw failure('当前环境未开放人工通知通道查询。', 'ESCALATION_UNAVAILABLE');
        }
        return context.humanEscalation.channelsStatus();
      },
    },
    {
      name: 'notify_human',
      title: '通过飞书/微信通知人工介入',
      risk: RISK.safe,
      desc: '当遇到无法自行解决的问题、缺少权限/登录态或需要人工拍板时，向主人已授权的飞书或微信 ClawBot 通道发送求助通知。请先用 escalation_channels_status 查看可用通道；必须附带清晰的卡点原因与 2~3 个可执行选择（options）。requestId 为本次求助的唯一标识，同一次求助复查时必须复用相同 requestId，禁止循环刷屏或盲目换 ID 重发。',
      params: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            minLength: 1,
            maxLength: 120,
            description: '简明扼要的卡点标题（如：需要重新扫码登录、缺少仓库写入权限）。',
          },
          reason: {
            type: 'string',
            minLength: 1,
            maxLength: 1200,
            description: '说明遇到了什么问题、已尝试过什么以及卡在哪里（勿包含密钥或本地隐私路径）。',
          },
          severity: {
            type: 'string',
            enum: ['normal', 'urgent', 'critical'],
            description: '严重程度：normal 普通阻塞，urgent 需要尽快确认，critical 严重紧急阻断（若配置了电话加急可同步升级）。',
          },
          options: {
            type: 'array',
            minItems: 1,
            maxItems: 5,
            items: { type: 'string', minLength: 1, maxLength: 220 },
            description: '提供给人工的可执行选项或下一步方案（建议 2~3 条）。',
          },
          requestId: {
            type: 'string',
            minLength: 8,
            maxLength: 64,
            description: '本次通知的幂等唯一 ID（8~64 位字母、数字或 _.:-）。',
          },
        },
        required: ['title', 'reason', 'requestId'],
        additionalProperties: false,
      },
      run: async (args, _deps, context) => {
        if (context?.signal?.aborted) throw failure('操作已取消', 'ABORTED');
        if (!context?.humanEscalation || typeof context.humanEscalation.notifyFromBot !== 'function') {
          throw failure('当前环境未开放人工求助通知服务。', 'ESCALATION_UNAVAILABLE');
        }
        return context.humanEscalation.notifyFromBot(
          {
            title: args.title,
            reason: args.reason,
            severity: args.severity || 'normal',
            options: Array.isArray(args.options) ? args.options : undefined,
            requestId: args.requestId,
          },
          context.signal
        );
      },
    },
  ];
}

module.exports = {
  HUMAN_ESCALATION_TOOL_NAMES,
  createHumanEscalationTools,
};
