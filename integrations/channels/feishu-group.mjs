import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DeliveryStore, coded } from './delivery-store.mjs';

const states = new Set(['queued', 'sending', 'accepted', 'rejected', 'unknown', 'interrupted']);
const receipt = (r, duplicate = false) => ({ ok: r.status === 'accepted', status: r.status,
  requestId: r.messageId, chatId: r.senderId, messageId: r.providerMessageId || null,
  duplicate, code: r.errorCode || '', providerCode: r.providerCode ?? null,
  createdAt: r.createdAt, updatedAt: r.updatedAt });

function privatePath(file, directory = false) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()) || stat.mode & 0o077 ||
      !directory && stat.size > 16 * 1024 * 1024) throw coded('PRIVATE_STATE_REQUIRED');
}

/** Message-only, single-writer delivery. Unknown attempts are never automatically resent. */
export async function sendGroupNotification({ dir, appId, allowedGroups, client, guard = () => {}, input }) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || !/^cli_[0-9a-fA-F]{16}$/.test(appId || '') ||
      !Array.isArray(allowedGroups) || allowedGroups.length > 100 ||
      allowedGroups.some(id => typeof id !== 'string' || !/^oc_[a-zA-Z0-9_-]{1,128}$/.test(id)) ||
      typeof client?.im?.message?.create !== 'function' || typeof guard !== 'function') throw coded('FEISHU_GROUP_INVALID_CONFIG');
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !['requestId', 'chatId', 'text'].includes(k)) ||
      typeof input.requestId !== 'string' || !/^[a-zA-Z0-9_:./-]{8,128}$/.test(input.requestId) ||
      typeof input.chatId !== 'string' || !/^oc_[a-zA-Z0-9_-]{1,128}$/.test(input.chatId) ||
      typeof input.text !== 'string' || !input.text.trim() || Array.from(input.text).length > 12000 ||
      Buffer.byteLength(JSON.stringify({ text: input.text })) > 20000) throw coded('FEISHU_GROUP_INVALID_REQUEST');
  if (!allowedGroups.includes(input.chatId)) throw coded('FEISHU_GROUP_RECIPIENT_DENIED');
  guard();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  privatePath(dir, true);
  for (const name of ['deliveries.json', 'channel.lock', 'channel.lock.recovering']) privatePath(path.join(dir, name));
  const store = new DeliveryStore({ dir, namespace: 'feishu-group:' + appId });
  try {
    const records = store.list();
    if (records.some(r => !states.has(r.status) || typeof r.messageId !== 'string' ||
        typeof r.senderId !== 'string' || typeof r.text !== 'string' || !Number.isFinite(r.createdAt))) throw coded('FEISHU_GROUP_JOURNAL_INVALID');
    const existing = records.find(r => r.messageId === input.requestId);
    if (existing) {
      if (existing.senderId !== input.chatId || existing.text !== input.text) throw coded('FEISHU_GROUP_REQUEST_CONFLICT');
      if (existing.status === 'queued') store.update(existing, { status: 'interrupted', errorCode: 'FEISHU_GROUP_INTERRUPTED' });
      return receipt(existing, true);
    }
    if (records.length >= 5000) throw coded('FEISHU_GROUP_JOURNAL_FULL');
    guard();
    const { receipt: record } = store.enqueue({ messageId: input.requestId, senderId: input.chatId,
      conversationId: input.chatId, text: input.text, reply: {} });
    const reject = providerCode => {
      store.update(record, { status: 'rejected', errorCode: 'FEISHU_GROUP_MESSAGE_REJECTED', providerCode });
      return receipt(record);
    };
    try {
      guard();
      store.update(record, { status: 'sending' });
      const uuid = crypto.createHash('sha256').update(appId + ':' + input.requestId).digest('hex').slice(0, 32);
      const result = await client.im.message.create({ params: { receive_id_type: 'chat_id' }, data: {
        receive_id: input.chatId, msg_type: 'text', content: JSON.stringify({ text: input.text }), uuid } });
      if (Number.isInteger(result?.code) && result.code !== 0) return reject(result.code);
      if (result?.code !== 0 || typeof result.data?.message_id !== 'string' || !result.data.message_id) throw coded('FEISHU_GROUP_RESPONSE_INVALID');
      // Preserve provider identity even when a post-send authorization fence fails.
      store.update(record, { providerMessageId: result.data.message_id });
      guard();
      store.update(record, { status: 'accepted', errorCode: '' });
      return receipt(record);
    } catch (error) {
      const providerCode = error?.response?.data?.code;
      if (error?.response?.status === 400 && Number.isInteger(providerCode) && providerCode >= 230000 && providerCode < 240000) return reject(providerCode);
      const uncertain = record.status === 'sending';
      store.update(record, { status: uncertain ? 'unknown' : 'interrupted',
        errorCode: uncertain ? 'FEISHU_GROUP_DELIVERY_UNCERTAIN' : 'FEISHU_GROUP_INTERRUPTED' });
      return receipt(record);
    }
  } finally { store.close(); }
}
