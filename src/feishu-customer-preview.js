'use strict';

const PREVIEW_CHAT = 'preview-feishu-customer';
const PREVIEW_CONNECTION = 'local-feishu-preview';
const rows = Object.freeze([
  { id: 'preview-customer-01', chatId: PREVIEW_CHAT, actor: 'customer', text: '你好，请问退货政策是什么？', at: 1794567000000, author: '测试客户' },
  { id: 'preview-human-01', chatId: PREVIEW_CHAT, actor: 'human', text: '您好，我先帮您核对。', at: 1794567005000, author: '测试人工客服' }
]);

function createPreviewFeishuTransport() {
  return {
    async list({ configuration }) {
      if (configuration.mode !== 'preview' || configuration.chatId !== PREVIEW_CHAT) throw new Error('Preview scope mismatch');
      return structuredClone(rows);
    },
    async send({ configuration, anchorId, operationId, beforeSend }) {
      if (configuration.mode !== 'preview' || configuration.chatId !== PREVIEW_CHAT || anchorId !== rows[0].id || !operationId) {
        throw new Error('Preview send scope mismatch');
      }
      beforeSend?.();
      return { id: 'preview-out-' + operationId };
    }
  };
}

module.exports = { createPreviewFeishuTransport, PREVIEW_CHAT, PREVIEW_CONNECTION };
