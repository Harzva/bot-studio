'use strict';

const TENCENT_MEETING_TOOL_NAMES = Object.freeze([
  'tencent_meeting_status',
  'tencent_meeting_list',
  'tencent_meeting_minutes',
  'tencent_meeting_create',
  'tencent_meeting_cancel'
]);

function connectorFor(context, method, failure) {
  if (context?.signal?.aborted) {
    throw Object.assign(new Error('操作已取消'), { name: 'AbortError', code: 'ABORT_ERR' });
  }
  const client = context?.tencentMeeting;
  if (!client || typeof client[method] !== 'function') {
    throw failure('当前环境未接入腾讯会议连接器', 'TMEET_UNAVAILABLE');
  }
  return client;
}

function createTencentMeetingTools({ RISK, failure }) {
  return [
    {
      name: 'tencent_meeting_status',
      title: '查看腾讯会议接入状态',
      risk: RISK.safe,
      desc: '查看腾讯会议官方令牌、tmeet CLI 安装与登录态以及可用远程 MCP 工具列表，不会返回原始令牌。',
      params: { type: 'object', properties: {}, additionalProperties: false },
      run: async (_args, _deps, context) => {
        const client = connectorFor(context, 'status', failure);
        return client.status();
      }
    },
    {
      name: 'tencent_meeting_list',
      title: '查询腾讯会议列表',
      risk: RISK.safe,
      desc: '查询即将开始、进行中或已结束的腾讯会议日程，支持按关键词、会议号或起止 ISO 时间范围筛选。',
      params: {
        type: 'object',
        properties: {
          keyword: { type: 'string', maxLength: 120, description: '搜索关键词或纯数字会议号（可选）。' },
          start: { type: 'string', maxLength: 40, description: '查询开始时间，ISO 8601 格式，如 2026-11-18T00:00+08:00。' },
          end: { type: 'string', maxLength: 40, description: '查询结束时间，ISO 8601 格式。' },
          ended: { type: 'boolean', description: '是否查询已结束的会议，默认 false。' }
        },
        additionalProperties: false
      },
      run: async (args = {}, _deps, context) => {
        const client = connectorFor(context, 'listMeetings', failure);
        return client.listMeetings({
          keyword: args.keyword,
          start: args.start,
          end: args.end,
          ended: args.ended === true,
          signal: context?.signal
        });
      }
    },
    {
      name: 'tencent_meeting_minutes',
      title: '读取腾讯会议录制与纪要',
      risk: RISK.safe,
      desc: '按 meetingId、recordFileId 或关键词检索腾讯会议云录制、智能纪要与转写内容。',
      params: {
        type: 'object',
        properties: {
          meetingId: { type: 'string', maxLength: 160, description: '会议 ID（可选）。' },
          recordFileId: { type: 'string', maxLength: 160, description: '录制文件 ID（可选）。' },
          keyword: { type: 'string', maxLength: 80, description: '检索纪要或转写文本的关键词（可选）。' }
        },
        additionalProperties: false
      },
      run: async (args = {}, _deps, context) => {
        const client = connectorFor(context, 'getSmartMinutes', failure);
        return client.getSmartMinutes({
          meetingId: args.meetingId,
          recordFileId: args.recordFileId,
          keyword: args.keyword,
          signal: context?.signal
        });
      }
    },
    {
      name: 'tencent_meeting_create',
      title: '预约创建腾讯会议',
      risk: RISK.confirm,
      desc: '创建一个新的腾讯会议日程并返回会议号与入会链接。会改动用户日程，执行前须经明确确认。',
      params: {
        type: 'object',
        properties: {
          subject: { type: 'string', minLength: 1, maxLength: 120, description: '会议主题。' },
          startTime: { type: 'string', minLength: 10, maxLength: 40, description: '开始时间（ISO 8601，含时区如 2026-11-18T16:00+08:00）。' },
          endTime: { type: 'string', minLength: 10, maxLength: 40, description: '结束时间（ISO 8601，必须晚于开始时间）。' }
        },
        required: ['subject', 'startTime', 'endTime'],
        additionalProperties: false
      },
      run: async (args = {}, _deps, context) => {
        const client = connectorFor(context, 'createMeeting', failure);
        return client.createMeeting({
          subject: args.subject,
          startTime: args.startTime,
          endTime: args.endTime,
          signal: context?.signal
        });
      }
    },
    {
      name: 'tencent_meeting_cancel',
      title: '取消腾讯会议',
      risk: RISK.danger,
      desc: '取消指定的腾讯会议日程（会通知相关参会人），仅在用户明确指定取消该会议并确认后执行。',
      params: {
        type: 'object',
        properties: {
          meetingId: { type: 'string', minLength: 1, maxLength: 160, description: '要取消的会议 ID。' }
        },
        required: ['meetingId'],
        additionalProperties: false
      },
      run: async (args = {}, _deps, context) => {
        const client = connectorFor(context, 'cancelMeeting', failure);
        return client.cancelMeeting({
          meetingId: args.meetingId,
          signal: context?.signal
        });
      }
    }
  ];
}

module.exports = {
  TENCENT_MEETING_TOOL_NAMES,
  createTencentMeetingTools
};
