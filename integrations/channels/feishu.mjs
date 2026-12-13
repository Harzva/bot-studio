// Protocol integration uses the MIT-licensed official Lark SDK, not an outgoing-only webhook.
// https://github.com/larksuite/node-sdk
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { createGatewayClient } from '../client.mjs';
import { DeliveryStore, DeliveryQueue, fingerprint, coded, parseAllowlist } from './delivery-store.mjs';

export const FEISHU_SOURCE_LINKS = [
  'https://github.com/larksuite/node-sdk',
  'https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/event-subscription-guide/long-connection-mode',
  'https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/events/receive'
];

/** Scope timeouts to this adapter, preserving the official instance's response interceptors. */
export function boundedLarkHttp(source) {
  if (!source || typeof source.request !== 'function') throw coded('FEISHU_SDK_INVALID');
  const instance = { request: config => source.request({ ...config, timeout: 15000 }) };
  for (const method of ['get', 'delete', 'head', 'options']) instance[method] = (url, config) => source[method](url, { ...config, timeout: 15000 });
  for (const method of ['post', 'put', 'patch']) instance[method] = (url, data, config) => source[method](url, data, { ...config, timeout: 15000 });
  return instance;
}

export function createFeishuChannel({ dir, appId, botOpenId = '', allowedUsers = [], allowedGroups = [],
  clientForSender, sendReply, onError = () => {} }) {
  if (!appId || typeof clientForSender !== 'function' || typeof sendReply !== 'function') throw coded('FEISHU_CONFIG_REQUIRED');
  const users = new Set(allowedUsers), groups = new Set(allowedGroups);
  if (!users.size) throw coded('FEISHU_ALLOWLIST_REQUIRED');
  if (groups.size && !botOpenId) throw coded('FEISHU_BOT_OPEN_ID_REQUIRED');
  const store = new DeliveryStore({ dir, namespace: 'feishu:' + appId });
  const queue = new DeliveryQueue({ store, clientForSender, onError,
    send: (receipt, text) => sendReply(receipt.reply.messageId, text) });
  let stopped = false;
  return {
    store,
    start() { queue.kick(); },
    /** No model/network wait inside the SDK callback: receipt is durable before ACK. */
    receive(event) {
      if (stopped) return { accepted: false, reason: 'stopped' };
      const message = event?.message, sender = event?.sender;
      if (!message || sender?.sender_type !== 'user' || message.message_type !== 'text') return { accepted: false, reason: 'unsupported' };
      const senderId = sender.sender_id?.open_id;
      if (!senderId || typeof message.message_id !== 'string' || !message.message_id || typeof message.chat_id !== 'string') return { accepted: false, reason: 'invalid' };
      if (!users.has(senderId)) return { accepted: false, reason: 'sender_not_allowed' };
      if (message.chat_type === 'p2p') {
        // The same explicit sender allowlist is enforced by the Gateway binding.
      } else if (message.chat_type === 'group') {
        if (!groups.has(message.chat_id)) return { accepted: false, reason: 'group_not_allowed' };
        if (!Array.isArray(message.mentions) || !message.mentions.some(m => m?.id?.open_id === botOpenId)) return { accepted: false, reason: 'no_mention' };
      } else return { accepted: false, reason: 'unsupported_chat' };
      let content;
      try { content = JSON.parse(message.content); } catch { return { accepted: false, reason: 'invalid' }; }
      if (typeof content?.text !== 'string') return { accepted: false, reason: 'invalid' };
      let text = content.text;
      for (const mention of (Array.isArray(message.mentions) ? message.mentions : [])) {
        if (mention?.id?.open_id === botOpenId && typeof mention.key === 'string') text = text.split(mention.key).join('');
      }
      text = text.trim();
      if (!text || text.length > 6000) return { accepted: false, reason: 'text_limit' };
      const result = store.enqueue({ messageId: message.message_id, senderId,
        conversationId: 'feishu-' + fingerprint(appId, message.chat_id), text,
        reply: { messageId: message.message_id } });
      // Scheduling cannot delay the SDK ACK; persistence failure above intentionally rejects it.
      queueMicrotask(() => queue.kick());
      return { accepted: true, duplicate: result.duplicate, requestId: result.receipt.requestId };
    },
    async stop({ beforeClose } = {}) {
      stopped = true;
      try { await queue.stop(); beforeClose?.(); } finally { store.close(); }
    }
  };
}

export function feishuUsage() {
  return `Usage: node integrations/channels/feishu.mjs [run|--help]
Required: BOTSTUDIO_NODE_URL/OPENBOT_NODE_URL, BOTSTUDIO_INTEGRATION_TOKEN/OPENBOT_INTEGRATION_TOKEN, BOTSTUDIO_FEISHU_APP_ID/OPENBOT_FEISHU_APP_ID, BOTSTUDIO_FEISHU_APP_SECRET/OPENBOT_FEISHU_APP_SECRET.
Access: BOTSTUDIO_FEISHU_ALLOWED_USERS or OPENBOT_FEISHU_ALLOWED_USERS is required (sender open_ids, comma/space separated).
Groups additionally require BOTSTUDIO_FEISHU_ALLOWED_GROUPS/OPENBOT_FEISHU_ALLOWED_GROUPS (chat_ids), BOTSTUDIO_FEISHU_BOT_OPEN_ID/OPENBOT_FEISHU_BOT_OPEN_ID and an @mention of that Bot.
Group allowlists never grant access to senders outside the explicit user allowlist. Empty user allowlists deny access.
Private state: BOTSTUDIO_FEISHU_DIR or OPENBOT_FEISHU_DIR (default ~/.openbot/integrations/feishu).
Enable the app Bot and im.message.receive_v1 event subscription using long connection mode.
No public callback URL is needed. Only text messages from allowed humans are accepted.
Replies are single-message previews up to 1800 Unicode characters; complete results remain in Bot Studio.
Uncertain deliveries are recorded as unknown and never automatically resent.`;
}

export async function runFeishu({ env = process.env, sdk, signal } = {}) {
  const appId = env.BOTSTUDIO_FEISHU_APP_ID || env.OPENBOT_FEISHU_APP_ID;
  const appSecret = env.BOTSTUDIO_FEISHU_APP_SECRET || env.OPENBOT_FEISHU_APP_SECRET;
  const integrationToken = env.BOTSTUDIO_INTEGRATION_TOKEN || env.OPENBOT_INTEGRATION_TOKEN;
  const nodeUrl = env.BOTSTUDIO_NODE_URL || env.OPENBOT_NODE_URL;
  if (!appId || !appSecret || !integrationToken || !nodeUrl) throw coded('FEISHU_CONFIG_REQUIRED');
  const lark = sdk || await import('@larksuiteoapi/node-sdk');
  const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {} };
  const httpInstance = boundedLarkHttp(lark.defaultHttpInstance);
  const client = new lark.Client({ appId, appSecret, domain: lark.Domain.Feishu, logger, httpInstance });
  const ws = new lark.WSClient({ appId, appSecret, domain: lark.Domain.Feishu,
    logger, httpInstance, handshakeTimeoutMs: 15000 });
  const channel = createFeishuChannel({ appId, botOpenId: env.BOTSTUDIO_FEISHU_BOT_OPEN_ID || env.OPENBOT_FEISHU_BOT_OPEN_ID || '',
    allowedUsers: parseAllowlist(env.BOTSTUDIO_FEISHU_ALLOWED_USERS || env.OPENBOT_FEISHU_ALLOWED_USERS),
    allowedGroups: parseAllowlist(env.BOTSTUDIO_FEISHU_ALLOWED_GROUPS || env.OPENBOT_FEISHU_ALLOWED_GROUPS),
    dir: env.BOTSTUDIO_FEISHU_DIR || env.OPENBOT_FEISHU_DIR || path.join(os.homedir(), '.openbot/integrations/feishu'),
    clientForSender: userId => createGatewayClient({ url: nodeUrl, token: integrationToken, userId }),
    sendReply: async (messageId, text) => {
      const result = await client.im.message.reply({ path: { message_id: messageId }, data: { msg_type: 'text', content: JSON.stringify({ text }) } });
      if (result?.code !== 0) throw coded('FEISHU_REPLY_REJECTED');
    }, onError: code => console.error('Bot Studio Feishu:', code) });
  let closing;
  const close = () => closing ||= (async () => { ws.close({ force: true }); await channel.stop(); })();
  const dispatcher = new lark.EventDispatcher({}).register({ 'im.message.receive_v1': async event => {
    try { channel.receive(event); } catch { console.error('Bot Studio Feishu: CHANNEL_RECEIPT_WRITE_FAILED'); throw coded('CHANNEL_RECEIPT_WRITE_FAILED'); }
  } });
  try {
    if (signal?.aborted) { await close(); return; }
    signal?.addEventListener('abort', close, { once: true });
    await ws.start({ eventDispatcher: dispatcher });
    channel.start();
    return { channel, close };
  } catch (error) { await close(); throw coded(error.code || 'FEISHU_CONNECTION_FAILED'); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const action = process.argv[2] || 'run';
  if (action === '--help' || action === 'help') console.log(feishuUsage());
  else if (action !== 'run') { console.error(feishuUsage()); process.exitCode = 1; }
  else {
    const controller = new AbortController();
    for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => controller.abort());
    runFeishu({ signal: controller.signal }).catch(error => { console.error('Bot Studio Feishu:', error.code || 'CHANNEL_FAILED'); process.exitCode = 1; });
  }
}
