// Thin compatible HTTP client based on Tencent's MIT-licensed protocol reference.
// No OpenClaw runtime is imported. See THIRD_PARTY_NOTICES.txt.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import persistence from '../../src/persistence.js';
import { createGatewayClient } from '../client.mjs';
import { DeliveryStore, DeliveryQueue, fingerprint, coded, parseAllowlist } from './delivery-store.mjs';

const { writeJson } = persistence;
export const APP_VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
// Wire compatibility baseline, separate from the OpenBot application identity.
export const WEIXIN_PROTOCOL_VERSION = '2.4.10';
export const WEIXIN_SOURCE_LINKS = [
  'https://github.com/Tencent/openclaw-weixin',
  'https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md',
  'https://github.com/Tencent/openclaw-weixin/blob/main/src/auth/login-qr.ts',
  'https://github.com/Tencent/openclaw-weixin/blob/main/src/api/api.ts'
];
const DEFAULT_BASE = 'https://ilinkai.weixin.qq.com';
const encodedVersion = WEIXIN_PROTOCOL_VERSION.split('.').map(v => Number.parseInt(v, 10) || 0).reduce((v, n, i) => v | ((n & 255) << (16 - 8 * i)), 0);

function trustedBase(value = DEFAULT_BASE) {
  let url;
  try { url = new URL(value); } catch { throw coded('WEIXIN_UNTRUSTED_HOST'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      (url.port && url.port !== '443') || !url.hostname.endsWith('.weixin.qq.com') || url.pathname !== '/') throw coded('WEIXIN_UNTRUSTED_HOST');
  return url.origin;
}

export function createWeixinApi({ token = '', baseUrl = DEFAULT_BASE, fetchImpl = fetch } = {}) {
  const base = trustedBase(baseUrl);
  if (typeof token !== 'string' || /[\r\n]/.test(token)) throw coded('WEIXIN_INVALID_CREDENTIAL');
  async function request(method, endpoint, body, { signal, authenticated = false, timeoutMs = 20000 } = {}) {
    if (signal?.aborted) throw coded('ABORTED');
    const headers = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(encodedVersion), Accept: 'application/json' };
    if (method === 'POST') Object.assign(headers, { 'Content-Type': 'application/json', AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': Buffer.from(String(crypto.randomBytes(4).readUInt32BE()), 'utf8').toString('base64') });
    if (authenticated) {
      if (!token) throw coded('WEIXIN_LOGIN_REQUIRED');
      headers.Authorization = 'Bearer ' + token;
      body = { ...body, base_info: { channel_version: WEIXIN_PROTOCOL_VERSION, bot_agent: 'OpenBot/' + APP_VERSION } };
    }
    const combinedSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs)]);
    let response;
    try {
      response = await fetchImpl(base + endpoint, { method, headers, redirect: 'error', signal: combinedSignal,
        ...(method === 'POST' ? { body: JSON.stringify(body || {}) } : {}) });
    } catch {
      if (signal?.aborted) throw coded('ABORTED');
      throw coded('WEIXIN_NETWORK_UNCERTAIN');
    }
    if (!response.ok) throw coded('WEIXIN_HTTP_' + response.status);
    let data;
    try {
      const declared = Number(response.headers?.get('content-length') || 0);
      if (declared > 2 * 1024 * 1024) throw coded('WEIXIN_RESPONSE_INVALID');
      const chunks = []; let size = 0;
      for await (const chunk of response.body || []) {
        size += chunk.byteLength;
        if (size > 2 * 1024 * 1024) throw coded('WEIXIN_RESPONSE_INVALID');
        chunks.push(Buffer.from(chunk));
      }
      data = JSON.parse(Buffer.concat(chunks).toString('utf8'), (key, value, context) => {
        if (key !== 'message_id' || typeof value !== 'number' || Number.isSafeInteger(value)) return value;
        // iLink emits uint64 IDs as JSON numbers. Recover their original token
        // before rounded JS Numbers can collapse distinct durable receipts.
        // Older runtimes without source context fail closed rather than invent
        // an identifier by stringifying an already rounded Number.
        const source = context?.source;
        if (typeof source !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(source) || BigInt(source) > 18446744073709551615n) {
          throw coded('WEIXIN_RESPONSE_INVALID');
        }
        return source;
      });
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw coded('WEIXIN_RESPONSE_INVALID');
    } catch { throw coded('WEIXIN_RESPONSE_INVALID'); }
    for (const key of ['ret', 'errcode']) {
      if (data[key] !== undefined && Number(data[key]) !== 0) {
        if (Number(data[key]) === -14) throw coded('WEIXIN_SESSION_EXPIRED');
        throw coded('WEIXIN_API_REJECTED');
      }
    }
    return data;
  }
  return {
    getQr: options => request('POST', '/ilink/bot/get_bot_qrcode?bot_type=3', { local_token_list: [] }, options),
    // This endpoint long-polls while the owner scans/confirms. A short generic
    // request timeout must not discard an otherwise valid displayed QR code.
    getQrStatus: (qrcode, options = {}) => request('GET', '/ilink/bot/get_qrcode_status?qrcode=' + encodeURIComponent(qrcode), undefined,
      { ...options, timeoutMs: options.timeoutMs ?? 60000 }),
    getUpdates: (cursor, options) => request('POST', '/ilink/bot/getupdates', { get_updates_buf: cursor || '' }, { ...options, authenticated: true, timeoutMs: 60000 }),
    sendText: ({ to, contextToken, clientId, text }, options) => {
      if (!to || !contextToken || !clientId || typeof text !== 'string') throw coded('WEIXIN_REPLY_CONTEXT_REQUIRED');
      return request('POST', '/ilink/bot/sendmessage', { msg: { from_user_id: '', to_user_id: to,
        client_id: clientId, message_type: 2, message_state: 2, context_token: contextToken,
        item_list: [{ type: 1, text_item: { text } }] } }, { ...options, authenticated: true });
    }
  };
}

function normalizedCredentials(response) {
  if (response.status !== 'confirmed' || ![response.bot_token, response.ilink_bot_id, response.ilink_user_id]
    .every(v => typeof v === 'string' && v && !/[\r\n]/.test(v))) throw coded('WEIXIN_LOGIN_INVALID');
  return { accountId: response.ilink_bot_id, ownerId: response.ilink_user_id,
    token: response.bot_token, baseUrl: trustedBase(response.baseurl || DEFAULT_BASE) };
}

function assertSameAccount(dir, credentials) {
  const file = path.join(dir, 'credentials.json');
  if (fs.existsSync(file)) {
    const previous = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (previous.accountId !== credentials.accountId || previous.ownerId !== credentials.ownerId) throw coded('WEIXIN_ACCOUNT_DIR_IN_USE');
  }
}

export function saveWeixinCredentials(dir, response) {
  const credentials = normalizedCredentials(response);
  assertSameAccount(dir, credentials);
  const file = path.join(dir, 'credentials.json');
  writeJson(file, credentials);
  return credentials;
}

export function loadWeixinCredentials(dir) {
  let value;
  try { value = JSON.parse(fs.readFileSync(path.join(dir, 'credentials.json'), 'utf8')); }
  catch { throw coded('WEIXIN_LOGIN_REQUIRED'); }
  if (![value.accountId, value.ownerId, value.token].every(v => typeof v === 'string' && v)) throw coded('WEIXIN_LOGIN_REQUIRED');
  trustedBase(value.baseUrl);
  return value;
}

export async function loginWeixin({ dir, api = createWeixinApi(), signal, onQr = () => {}, timeoutMs = 300000, pollMs = 1500 } = {}) {
  const duration = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 300000) : 300000;
  const interval = Number.isFinite(pollMs) && pollMs > 0 ? Math.min(pollMs, 10000) : 1500;
  const deadline = Date.now() + duration;
  const timeoutSignal = AbortSignal.timeout(Math.ceil(duration));
  const loginSignal = AbortSignal.any([...(signal ? [signal] : []), timeoutSignal]);
  const check = () => {
    if (signal?.aborted) throw coded('ABORTED');
    if (timeoutSignal.aborted || Date.now() >= deadline) throw coded('WEIXIN_QR_TIMEOUT');
  };
  const wait = async milliseconds => {
    check();
    try { await delay(Math.min(milliseconds, Math.max(1, deadline - Date.now())), undefined, { signal: loginSignal }); }
    catch { check(); throw coded('ABORTED'); }
  };
  check();
  let qr;
  try { qr = await api.getQr({ signal: loginSignal, timeoutMs: Math.min(20000, duration) }); }
  catch (error) { check(); throw error; }
  check();
  if (typeof qr.qrcode !== 'string' || !qr.qrcode || typeof qr.qrcode_img_content !== 'string' || !qr.qrcode_img_content) throw coded('WEIXIN_QR_INVALID');
  onQr(qr.qrcode_img_content);
  let failures = 0;
  while (Date.now() < deadline) {
    check();
    let result;
    try {
      result = await api.getQrStatus(qr.qrcode, { signal: loginSignal, timeoutMs: Math.min(60000, Math.max(1, deadline - Date.now())) });
      check(); failures = 0;
    } catch (error) {
      check();
      const transient = error.code === 'WEIXIN_NETWORK_UNCERTAIN' || /^WEIXIN_HTTP_(408|429|5\d\d)$/.test(error.code || '');
      if (!transient || ++failures >= 5) throw error;
      // These are read-only status queries for the same QR, never another QR
      // creation or a retry of an uncertain outgoing message.
      await wait(Math.min(5000, Math.max(250, interval) * (2 ** (failures - 1))));
      continue;
    }
    if (result.status === 'confirmed') {
      const credentials = normalizedCredentials(result);
      assertSameAccount(dir, credentials);
      const store = new DeliveryStore({ dir, namespace: 'weixin:' + credentials.accountId });
      try {
        saveWeixinCredentials(dir, result);
        store.data.pausedCode = ''; store.persist();
      } finally { store.close(); }
      return { accountId: credentials.accountId, ownerId: credentials.ownerId, connected: true };
    }
    const stopped = { expired: 'WEIXIN_QR_EXPIRED', need_verifycode: 'WEIXIN_VERIFICATION_REQUIRED',
      verify_code_blocked: 'WEIXIN_VERIFICATION_BLOCKED', scaned_but_redirect: 'WEIXIN_QR_REDIRECT_UNSUPPORTED',
      binded_redirect: 'WEIXIN_ALREADY_BOUND_NO_NEW_CREDENTIAL' }[result.status];
    if (stopped) throw coded(stopped);
    if (!['wait', 'scaned'].includes(result.status)) throw coded('WEIXIN_QR_STATUS_UNSUPPORTED');
    await wait(interval);
  }
  throw coded('WEIXIN_QR_TIMEOUT');
}

export function createWeixinChannel({ dir, credentials, allowedUsers = [], clientForSender,
  api = createWeixinApi({ token: credentials?.token, baseUrl: credentials?.baseUrl }), onError = () => {} }) {
  if (!credentials?.accountId || !credentials?.ownerId || typeof clientForSender !== 'function') throw coded('WEIXIN_CONFIG_REQUIRED');
  const allowed = new Set([credentials.ownerId, ...allowedUsers]);
  const store = new DeliveryStore({ dir, namespace: 'weixin:' + credentials.accountId });
  const queue = new DeliveryQueue({ store, clientForSender, onError,
    send: (rec, text) => api.sendText({ to: rec.senderId, contextToken: rec.reply.contextToken,
      clientId: 'openbot-' + rec.key, text }) });
  let stopped = false;
  const receive = msg => {
    if (stopped || msg?.message_type !== 1 || msg.group_id || !allowed.has(msg.from_user_id)) return { accepted: false };
    if (msg.to_user_id && msg.to_user_id !== credentials.accountId) return { accepted: false };
    if ((typeof msg.message_id !== 'string' && !Number.isSafeInteger(msg.message_id)) || String(msg.message_id).length === 0) throw coded('WEIXIN_MESSAGE_ID_INVALID');
    if (!Array.isArray(msg.item_list)) return { accepted: false };
    const text = msg.item_list.filter(item => item?.type === 1 && typeof item.text_item?.text === 'string')
      .map(item => item.text_item.text).join('\n').trim();
    if (!text || text.length > 6000 || typeof msg.context_token !== 'string' || !msg.context_token) return { accepted: false };
    const result = store.enqueue({ messageId: String(msg.message_id), senderId: msg.from_user_id,
      conversationId: 'weixin-' + fingerprint(credentials.accountId, msg.from_user_id), text,
      reply: { contextToken: msg.context_token } });
    return { accepted: true, duplicate: result.duplicate, requestId: result.receipt.requestId };
  };
  return {
    store,
    start() { queue.kick(); },
    receive,
    async pollOnce({ signal } = {}) {
      if (stopped) throw coded('ABORTED');
      if (store.data.pausedCode) throw coded(store.data.pausedCode);
      try {
        const data = await api.getUpdates(store.data.cursor, { signal });
        if (data.msgs !== undefined && !Array.isArray(data.msgs)) throw coded('WEIXIN_RESPONSE_INVALID');
        for (const message of data.msgs || []) receive(message);
        // Every accepted inbound receipt is on disk before this cursor can hide it upstream.
        store.setCursor(data.get_updates_buf);
        queue.kick();
        return { received: (data.msgs || []).length };
      } catch (error) {
        if (error.code === 'WEIXIN_SESSION_EXPIRED') { store.pause(error.code); await queue.stop(); }
        throw error;
      }
    },
    async stop() { stopped = true; await queue.stop(); store.close(); }
  };
}

export function weixinUsage() {
  return `Usage: node integrations/channels/weixin.mjs <login|run|--help>
login: display the official ClawBot QR link, wait for your scan, save private credentials (0600), then stop.
run: receive text DMs and reply through Tencent iLink; requires BOTSTUDIO_NODE_URL/OPENBOT_NODE_URL and BOTSTUDIO_INTEGRATION_TOKEN/OPENBOT_INTEGRATION_TOKEN.
State: BOTSTUDIO_WEIXIN_DIR or OPENBOT_WEIXIN_DIR (default ~/.openbot/integrations/weixin); use a separate directory per account.
Access: scanning owner is allowed; BOTSTUDIO_WEIXIN_ALLOWED_USERS or OPENBOT_WEIXIN_ALLOWED_USERS adds explicit sender IDs (comma/space separated).
Verification-code and QR redirect flows stop explicitly; group chat and media are not implemented.
Expired sessions require login again. Sending/uncertain deliveries are never automatically resent.
Replies are single-message previews up to 1800 Unicode characters; complete results remain in Bot Studio.
No OpenClaw runtime, public callback endpoint, official-account or WeCom configuration is used.`;
}

export async function runWeixin({ env = process.env, signal, fetchImpl, onError = code => console.error('Bot Studio Weixin:', code) } = {}) {
  const nodeUrl = env.BOTSTUDIO_NODE_URL || env.OPENBOT_NODE_URL;
  const integrationToken = env.BOTSTUDIO_INTEGRATION_TOKEN || env.OPENBOT_INTEGRATION_TOKEN;
  if (!nodeUrl || !integrationToken) throw coded('WEIXIN_CONFIG_REQUIRED');
  const dir = env.BOTSTUDIO_WEIXIN_DIR || env.OPENBOT_WEIXIN_DIR || path.join(os.homedir(), '.openbot/integrations/weixin');
  const credentials = loadWeixinCredentials(dir);
  // Validate transport and credential shape before connecting to the messaging platform.
  createGatewayClient({ url: nodeUrl, token: integrationToken, userId: credentials.ownerId });
  const api = createWeixinApi({ token: credentials.token, baseUrl: credentials.baseUrl, fetchImpl });
  const channel = createWeixinChannel({ dir, credentials, api,
    allowedUsers: parseAllowlist(env.BOTSTUDIO_WEIXIN_ALLOWED_USERS || env.OPENBOT_WEIXIN_ALLOWED_USERS), onError,
    clientForSender: userId => createGatewayClient({ url: nodeUrl, token: integrationToken, userId }) });
  try {
    channel.start();
    while (!signal?.aborted) {
      try { await channel.pollOnce({ signal }); }
      catch (error) {
        if (signal?.aborted || error.code === 'ABORTED') break;
        if (error.code === 'WEIXIN_SESSION_EXPIRED') throw error;
        onError(error.code || 'WEIXIN_POLL_FAILED');
        try { await delay(3000, undefined, { signal }); } catch { break; }
      }
      // Avoid a hot loop when the server has no messages and returns immediately.
      try { await delay(100, undefined, { signal }); } catch { break; }
    }
  } finally { await channel.stop(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const action = process.argv[2] || '--help';
  if (action === '--help' || action === 'help') console.log(weixinUsage());
  else if (!['login', 'run'].includes(action)) { console.error(weixinUsage()); process.exitCode = 1; }
  else {
    const controller = new AbortController();
    for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => controller.abort());
    const dir = process.env.BOTSTUDIO_WEIXIN_DIR || process.env.OPENBOT_WEIXIN_DIR || path.join(os.homedir(), '.openbot/integrations/weixin');
    const work = action === 'login' ? loginWeixin({ dir, signal: controller.signal,
      onQr: display => console.log('Bot Studio Weixin QR:', display) }).then(result => {
        console.log('Bot Studio Weixin: login saved; run the channel to receive messages.');
        console.log('Bot Studio Weixin ownerId:', result.ownerId);
      }) :
      runWeixin({ signal: controller.signal });
    work.catch(error => { console.error('Bot Studio Weixin:', error.code || 'CHANNEL_FAILED'); process.exitCode = 1; });
  }
}
