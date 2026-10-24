'use strict';
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const fail = code => { throw Object.assign(new Error(code), { code }); };
function validateTarget({ url, signingSecret } = {}) {
  let u; try { u = new URL(url); } catch { fail('INVALID_FEISHU_WEBHOOK'); }
  if (u.protocol !== 'https:' || u.hostname !== 'open.feishu.cn' || u.port || u.username || u.password || u.search || u.hash ||
      !/^\/open-apis\/bot\/v2\/hook\/[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(u.pathname) ||
      signingSecret !== undefined && (typeof signingSecret !== 'string' || !signingSecret || signingSecret.length > 512 || /[\x00-\x20\x7f]/.test(signingSecret))) fail('INVALID_FEISHU_WEBHOOK');
  return u.toString();
}
// Native HTTPS deliberately ignores proxy environment variables and never follows redirects.
function nativeFetch(url, options) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'POST', headers: options.headers, signal: options.signal }, res => {
      const chunks = []; let bytes = 0;
      res.on('data', chunk => { bytes += chunk.length; if (bytes > 16384) { res.destroy(); reject(Error('response_too_large')); } else chunks.push(chunk); });
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode,
        text: async () => Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject); req.end(options.body);
  });
}
function privateEntry(file, directory = false) {
  let s; try { s = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (s.isSymbolicLink() || (directory ? !s.isDirectory() : !s.isFile()) || s.mode & 0o077 || !directory && s.size > 16 * 1024 * 1024) fail('PRIVATE_STATE_REQUIRED');
}
async function sendWebhookNotification({ dir, target, input, guard = () => {}, signal, fetchImpl = nativeFetch, now = Date.now }) {
  const url = validateTarget(target);
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || !input || typeof input.requestId !== 'string' ||
      !/^[a-zA-Z0-9_:./-]{8,128}$/.test(input.requestId) || typeof input.text !== 'string' || !input.text.trim() ||
      Array.from(input.text).length > 12000 || Buffer.byteLength(JSON.stringify({ text: input.text })) > 20000) fail('INVALID_FEISHU_REQUEST');
  guard(); if (signal?.aborted) fail('SERVICE_STOPPED');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); privateEntry(dir, true);
  for (const file of ['deliveries.json', 'channel.lock', 'channel.lock.recovering']) privateEntry(path.join(dir, file));
  const { DeliveryStore } = await import(pathToFileURL(path.join(__dirname, '../channels/delivery-store.mjs')).href);
  const store = new DeliveryStore({ dir, namespace: 'feishu-webhook:gitops-v1' });
  const targetHash = crypto.createHash('sha256').update(url).digest('hex');
  const publicReceipt = (r, duplicate = false) => ({ ok: r.status === 'accepted', status: r.status, receiptId: r.messageId,
    provider: 'feishu-webhook', providerAcknowledged: r.status === 'accepted', duplicate, code: r.errorCode || '' });
  try {
    const records = store.list(), existing = records.find(r => r.messageId === input.requestId);
    if (records.some(r => !['queued', 'sending', 'accepted', 'rejected', 'unknown', 'interrupted'].includes(r.status) ||
        typeof r.messageId !== 'string' || typeof r.senderId !== 'string' || typeof r.text !== 'string')) fail('INVALID_FEISHU_JOURNAL');
    if (existing) {
      if (existing.text !== input.text || existing.senderId !== targetHash) fail('FEISHU_REQUEST_CONFLICT');
      if (existing.status === 'queued') store.update(existing, { status: 'interrupted' });
      return publicReceipt(existing, true);
    }
    if (records.length >= 5000) fail('FEISHU_JOURNAL_FULL');
    guard(); if (signal?.aborted) fail('SERVICE_STOPPED');
    const { receipt: r } = store.enqueue({ messageId: input.requestId, senderId: targetHash, conversationId: 'gitops', text: input.text, reply: {} });
    try {
      guard(); if (signal?.aborted) fail('SERVICE_STOPPED');
      const payload = { msg_type: 'text', content: { text: input.text } };
      if (target.signingSecret) {
        const timestamp = String(Math.floor(now() / 1000));
        Object.assign(payload, { timestamp, sign: crypto.createHmac('sha256', timestamp + '\n' + target.signingSecret).update('').digest('base64') });
      }
      store.update(r, { status: 'sending' });
      const abort = AbortSignal.timeout(15000);
      const response = await fetchImpl(url, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload), signal: signal ? AbortSignal.any([abort, signal]) : abort });
      const body = await response.text();
      if (Buffer.byteLength(body) > 16384) throw Error('response_too_large');
      const result = JSON.parse(body);
      if (response.ok && (result.code ?? result.StatusCode) === 0) {
        guard(); if (signal?.aborted) throw Error('stopped');
        store.update(r, { status: 'accepted', errorCode: '' });
      } else if (response.ok && Number.isInteger(result.code ?? result.StatusCode)) {
        store.update(r, { status: 'rejected', errorCode: 'FEISHU_WEBHOOK_REJECTED' });
      } else throw Error('unconfirmed');
      return publicReceipt(r);
    } catch {
      store.update(r, { status: r.status === 'sending' ? 'unknown' : 'interrupted', errorCode: 'FEISHU_WEBHOOK_UNCONFIRMED' });
      return publicReceipt(r);
    }
  } finally { store.close(); }
}
module.exports = { validateTarget, sendWebhookNotification };
