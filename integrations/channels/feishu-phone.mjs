import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DeliveryStore, coded, parseAllowlist } from './delivery-store.mjs';
import { boundedLarkHttp } from './feishu.mjs';

const states = new Set(['queued', 'sending', 'unknown', 'accepted', 'rejected', 'interrupted']);
const publicReceipt = r => ({ ok: r.status === 'accepted', requestId: r.messageId,
  recipientOpenId: r.senderId, status: r.status, stage: r.stage || 'message',
  messageId: r.providerMessageId || null, code: r.errorCode || '',
  providerCode: r.providerCode || null, createdAt: r.createdAt,
  // The API does not report ringing, answer, or a conversation with the Bot.
  answered: null });

export function validatePhoneRequest(input, allowedUsers) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !['requestId', 'recipientOpenId', 'text'].includes(k)) ||
      !/^[a-zA-Z0-9_-]{8,64}$/.test(input.requestId || '') ||
      !/^ou_[a-zA-Z0-9_-]{1,128}$/.test(input.recipientOpenId || '') ||
      typeof input.text !== 'string' || !input.text.trim() || Array.from(input.text).length > 1800) throw coded('FEISHU_PHONE_INVALID_REQUEST');
  if (!allowedUsers.includes(input.recipientOpenId)) throw coded('FEISHU_PHONE_RECIPIENT_DENIED');
}

/** Single-writer durable journal. A duplicate or uncertain attempt is never resent. */
export async function sendPhoneNotification({ dir, appId, allowedUsers, client, input, guard = () => {}, now = Date.now }) {
  validatePhoneRequest(input, allowedUsers); guard();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.mode & 0o077) throw coded('PRIVATE_STATE_REQUIRED');
  const file = path.join(dir, 'deliveries.json');
  if (fs.existsSync(file)) {
    const s = fs.lstatSync(file);
    if (!s.isFile() || s.mode & 0o077 || s.size > 16 * 1024 * 1024) throw coded('PRIVATE_STATE_REQUIRED');
  }
  const store = new DeliveryStore({ dir, namespace: 'feishu-phone:' + appId });
  try {
    const records = store.list();
    for (const r of records) {
      if (!states.has(r.status) || typeof r.messageId !== 'string' || typeof r.senderId !== 'string' ||
          typeof r.text !== 'string' || !Number.isFinite(r.createdAt)) throw coded('FEISHU_PHONE_JOURNAL_INVALID');
    }
    const existing = records.find(r => r.messageId === input.requestId);
    if (existing) {
      if (existing.text !== input.text || existing.senderId !== input.recipientOpenId) throw coded('FEISHU_PHONE_REQUEST_CONFLICT');
      if (existing.status === 'queued') store.update(existing, { status: 'interrupted', errorCode: 'FEISHU_PHONE_INTERRUPTED' });
      return { ...publicReceipt(existing), duplicate: true };
    }
    if (records.length >= 5000) throw coded('FEISHU_PHONE_JOURNAL_FULL');
    if (records.some(r => r.senderId === input.recipientOpenId && now() - r.createdAt < 60000)) throw coded('FEISHU_PHONE_COOLDOWN');
    guard();
    const { receipt } = store.enqueue({ messageId: input.requestId, senderId: input.recipientOpenId,
      conversationId: 'phone', text: input.text, reply: {} });
    const reject = (code, providerCode = null) => {
      store.update(receipt, { status: 'rejected', errorCode: code, providerCode });
      return publicReceipt(receipt);
    };
    try {
      guard();
      store.update(receipt, { status: 'sending', stage: 'message' });
      const uuid = crypto.createHash('sha256').update(appId + ':' + input.requestId).digest('hex').slice(0, 32);
      const sent = await client.im.message.create({ params: { receive_id_type: 'open_id' },
        data: { receive_id: input.recipientOpenId, msg_type: 'text', content: JSON.stringify({ text: input.text }), uuid } });
      if (Number.isInteger(sent?.code) && sent.code !== 0) return reject('FEISHU_PHONE_MESSAGE_REJECTED', sent.code);
      if (sent?.code !== 0 || typeof sent.data?.message_id !== 'string' || !sent.data.message_id) throw coded('FEISHU_PHONE_RESPONSE_INVALID');
      // Save the sent message before any phone side effect; cancellation here never calls.
      store.update(receipt, { status: 'queued', stage: 'phone', providerMessageId: sent.data.message_id });
      guard();
      store.update(receipt, { status: 'sending' });
      const result = await client.im.message.urgentPhone({ path: { message_id: sent.data.message_id },
        params: { user_id_type: 'open_id' }, data: { user_id_list: [input.recipientOpenId] } });
      if (Number.isInteger(result?.code) && result.code !== 0) return reject('FEISHU_PHONE_REJECTED', result.code);
      if (result?.code !== 0 || !result.data || !Array.isArray(result.data.invalid_user_id_list)) throw coded('FEISHU_PHONE_RESPONSE_INVALID');
      if (result.data.invalid_user_id_list.length) return reject('FEISHU_PHONE_INVALID_RECIPIENT');
      store.update(receipt, { status: 'accepted', errorCode: '' });
      return publicReceipt(receipt);
    } catch (error) {
      // Official SDK rejects HTTP 400 responses carrying documented business errors.
      const providerCode = error?.response?.data?.code;
      if (error?.response?.status === 400 && Number.isInteger(providerCode) && providerCode >= 230000 && providerCode < 240000) {
        return reject(receipt.stage === 'phone' ? 'FEISHU_PHONE_REJECTED' : 'FEISHU_PHONE_MESSAGE_REJECTED', providerCode);
      }
      // Includes timeout, cancellation in flight, and post-send persistence failure.
      const uncertain = receipt.status === 'sending';
      store.update(receipt, { status: uncertain ? 'unknown' : 'interrupted',
        errorCode: uncertain ? 'FEISHU_PHONE_DELIVERY_UNCERTAIN' : 'FEISHU_PHONE_INTERRUPTED' });
      return publicReceipt(receipt);
    }
  } finally { store.close(); }
}

export const usage = `Usage: node integrations/channels/feishu-phone.mjs --check | --request /absolute/request.json
Required environment: OPENBOT_FEISHU_APP_ID, OPENBOT_FEISHU_APP_SECRET,
OPENBOT_FEISHU_ALLOWED_USERS, OPENBOT_FEISHU_PHONE_DIR (private absolute directory).
Request JSON: {"requestId":"unique-request-001","recipientOpenId":"ou_...","text":"提醒内容"}
--check validates credentials only; --request sends one message and requests one phone buzz.
Requires an application Bot, message-send and im:message.urgent:phone permissions.
Phone buzz consumes tenant quota; it does not connect an AI voice conversation.
An accepted response does not prove the recipient answered. Reuse the same requestId to inspect a prior attempt without resending.`;

export async function runPhoneCli({ args = process.argv.slice(2), env = process.env, sdk } = {}) {
  if (args.length === 1 && ['--help', 'help'].includes(args[0])) return { help: usage };
  if (!(args.length === 1 && args[0] === '--check') && !(args.length === 2 && args[0] === '--request' && path.isAbsolute(args[1]))) throw coded('INVALID_ARGUMENT');
  const appId = env.BOTSTUDIO_FEISHU_APP_ID || env.OPENBOT_FEISHU_APP_ID;
  const appSecret = env.BOTSTUDIO_FEISHU_APP_SECRET || env.OPENBOT_FEISHU_APP_SECRET;
  const allowedUsers = [...parseAllowlist(env.BOTSTUDIO_FEISHU_ALLOWED_USERS || env.OPENBOT_FEISHU_ALLOWED_USERS)];
  const dir = env.BOTSTUDIO_FEISHU_PHONE_DIR || env.OPENBOT_FEISHU_PHONE_DIR;
  if (!/^cli_[0-9a-fA-F]{16}$/.test(appId || '') || !appSecret || !allowedUsers.length || !dir || !path.isAbsolute(dir)) throw coded('FEISHU_CONFIG_REQUIRED');
  const input = args[0] === '--request' ? JSON.parse(fs.readFileSync(args[1], 'utf8')) : null;
  if (input) validatePhoneRequest(input, allowedUsers);
  const lark = sdk || await import('@larksuiteoapi/node-sdk');
  const client = new lark.Client({ appId, appSecret, domain: lark.Domain.Feishu,
    httpInstance: boundedLarkHttp(lark.defaultHttpInstance), logger: { debug() {}, info() {}, warn() {}, error() {}, trace() {} } });
  if (!input) {
    const result = await client.auth.v3.tenantAccessToken.internal({ data: { app_id: appId, app_secret: appSecret } });
    return { ok: result?.code === 0 && Boolean(result.tenant_access_token), credentialsOnly: true, phonePermissionsVerified: false };
  }
  return sendPhoneNotification({ dir, appId, allowedUsers, client, input });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runPhoneCli().then(result => { console.log(JSON.stringify(result)); if (result.ok === false) process.exitCode = 1; })
    .catch(error => { console.error(JSON.stringify({ ok: false, code: /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'FEISHU_PHONE_FAILED' })); process.exitCode = 1; });
}
