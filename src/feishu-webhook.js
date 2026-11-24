'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJson } = require('./persistence');

const MAX_RECEIPTS = 2000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
const TERMINAL_STATES = new Set(['accepted', 'rejected', 'unknown', 'interrupted']);
const KNOWN_STATES = new Set(['queued', 'sending', ...TERMINAL_STATES]);
const FEISHU_HOOK_HOSTS = new Set(['open.feishu.cn', 'open.larksuite.com']);
const FEISHU_HOOK_PATH_RE = /^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]{8,160}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function coded(code, message = code) {
  return Object.assign(new Error(message), { code });
}

function privatePath(target, directory = false) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (
    stat.isSymbolicLink() ||
    (directory ? !stat.isDirectory() : !stat.isFile()) ||
    (stat.mode & 0o077) ||
    (!directory && stat.size > 16 * 1024 * 1024)
  ) {
    throw coded('PRIVATE_STATE_REQUIRED', '飞书 Webhook 私有状态目录权限不安全。');
  }
}

function validateFeishuWebhookUrl(value, { allowLoopback = false } = {}) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\s\u0000-\u001f\u007f]/u.test(value)) {
    throw coded('FEISHU_WEBHOOK_URL_INVALID', '飞书机器人 Webhook 地址格式无效。');
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch (_) {
    throw coded('FEISHU_WEBHOOK_URL_INVALID', '飞书机器人 Webhook 地址无法解析。');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw coded('FEISHU_WEBHOOK_URL_INVALID', '飞书机器人 Webhook 地址不允许包含鉴权参数或查询串。');
  }
  if (
    allowLoopback &&
    url.protocol === 'http:' &&
    ['127.0.0.1', '[::1]'].includes(url.hostname) &&
    Number(url.port) >= 1 &&
    Number(url.port) <= 65535 &&
    /^\/[A-Za-z0-9_./-]{0,160}$/.test(url.pathname)
  ) {
    return url.origin + url.pathname;
  }
  if (
    url.protocol !== 'https:' ||
    (url.port && url.port !== '443') ||
    !FEISHU_HOOK_HOSTS.has(url.hostname) ||
    !FEISHU_HOOK_PATH_RE.test(url.pathname)
  ) {
    throw coded(
      'FEISHU_WEBHOOK_URL_INVALID',
      '仅支持飞书官方机器人 Webhook HTTPS 地址（https://open.feishu.cn/open-apis/bot/v2/hook/...）。'
    );
  }
  return url.origin + url.pathname;
}

function maskWebhookUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const url = new URL(value.trim());
    const parts = url.pathname.split('/').filter(Boolean);
    const last = parts.pop() || '';
    const maskedLast = last.length <= 4 ? '••••' : '••••' + last.slice(-4);
    const prefix = parts.length ? '/' + parts.join('/') + '/' : '/';
    return url.origin + prefix + maskedLast;
  } catch (_) {
    return '••••';
  }
}

function computeFeishuWebhookSign(timestampSec, secret) {
  if (!Number.isSafeInteger(timestampSec) || timestampSec < 0 || typeof secret !== 'string' || !secret) {
    throw coded('FEISHU_WEBHOOK_SIGN_INVALID', '飞书 Webhook 签名参数无效。');
  }
  const stringToSign = `${timestampSec}\n${secret}`;
  return crypto.createHmac('sha256', stringToSign).update('').digest('base64');
}

function headerTemplateForSeverity(severity) {
  const level = String(severity || 'info').toLowerCase();
  if (level === 'critical' || level === 'failed') return 'red';
  if (level === 'blocked' || level === 'approval' || level === 'urgent') return 'orange';
  if (level === 'completed') return 'green';
  return 'blue';
}

function buildFeishuWebhookPayload({
  title = 'Bot Studio 通知',
  text,
  severity = 'info',
  keyword = '',
  msgType = 'interactive',
  timestamp,
  sign,
} = {}) {
  const cleanTitle = String(title || 'Bot Studio 通知').trim().slice(0, 200) || 'Bot Studio 通知';
  const cleanText = String(text || '').trim().slice(0, 12000);
  if (!cleanText) throw coded('FEISHU_WEBHOOK_INVALID_REQUEST', '通知正文不能为空。');
  const cleanKeyword = typeof keyword === 'string' ? keyword.trim().slice(0, 80) : '';
  const hasKeyword = !cleanKeyword || cleanTitle.includes(cleanKeyword) || cleanText.includes(cleanKeyword);
  const keywordPrefix = hasKeyword ? '' : `[${cleanKeyword}] `;
  const mode = msgType === 'text' ? 'text' : 'interactive';

  let payload;
  if (mode === 'text') {
    const combined = `${keywordPrefix}${cleanTitle ? cleanTitle + '\n\n' : ''}${cleanText}`;
    payload = {
      msg_type: 'text',
      content: { text: combined.slice(0, 12000) },
    };
  } else {
    payload = {
      msg_type: 'interactive',
      card: {
        config: { wide_screen_mode: true, enable_forward: true },
        header: {
          template: headerTemplateForSeverity(severity),
          title: { tag: 'plain_text', content: `${keywordPrefix}${cleanTitle}`.slice(0, 200) },
        },
        elements: [
          { tag: 'markdown', content: cleanText },
        ],
      },
    };
  }

  if (timestamp !== undefined && sign) {
    payload.timestamp = String(timestamp);
    payload.sign = String(sign);
  }
  return payload;
}

function acquireJournalLock(dir) {
  const lock = path.join(dir, 'webhook.lock');
  const guard = lock + '.recovering';
  const nonce = crypto.randomUUID();
  let guardFd;
  try {
    guardFd = fs.openSync(guard, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') throw coded('FEISHU_WEBHOOK_LOCK_RECOVERY_REQUIRED');
    throw error;
  }
  try {
    fs.writeFileSync(guardFd, JSON.stringify({ pid: process.pid, host: os.hostname() }));
    fs.fsyncSync(guardFd);
    if (fs.existsSync(lock)) {
      let previous;
      try {
        previous = JSON.parse(fs.readFileSync(lock, 'utf8'));
      } catch (_) {
        throw coded('FEISHU_WEBHOOK_LOCKED');
      }
      if (previous.host !== os.hostname() || !Number.isSafeInteger(previous.pid) || previous.pid < 1) {
        throw coded('FEISHU_WEBHOOK_LOCKED');
      }
      try {
        process.kill(previous.pid, 0);
        throw coded('FEISHU_WEBHOOK_LOCKED');
      } catch (probe) {
        if (probe.code !== 'ESRCH') throw coded('FEISHU_WEBHOOK_LOCKED');
      }
      fs.unlinkSync(lock);
    }
    const fd = fs.openSync(lock, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), nonce }));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    fs.closeSync(guardFd);
    try { fs.unlinkSync(guard); } catch (_) {}
  }
  return () => {
    try {
      if (JSON.parse(fs.readFileSync(lock, 'utf8')).nonce === nonce) fs.unlinkSync(lock);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  };
}

function publicReceipt(rec, duplicate = false) {
  return {
    ok: rec.status === 'accepted',
    status: rec.status,
    requestId: rec.requestId,
    webhookId: rec.webhookId,
    duplicate,
    code: rec.errorCode || '',
    providerCode: rec.providerCode ?? null,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

async function readBoundedJson(response) {
  const declared = Number(response.headers?.get?.('content-length') || 0);
  if (declared > MAX_RESPONSE_BYTES) throw coded('FEISHU_WEBHOOK_RESPONSE_INVALID');
  let raw;
  if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw coded('FEISHU_WEBHOOK_RESPONSE_INVALID');
      chunks.push(Buffer.from(chunk));
    }
    raw = Buffer.concat(chunks).toString('utf8');
  } else {
    raw = await response.text();
    if (Buffer.byteLength(raw) > MAX_RESPONSE_BYTES) throw coded('FEISHU_WEBHOOK_RESPONSE_INVALID');
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw coded('FEISHU_WEBHOOK_RESPONSE_INVALID');
  }
  return parsed;
}

const dirQueues = new Map();

function serializeByDir(dir, fn) {
  const prev = dirQueues.get(dir) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  dirQueues.set(dir, tail);
  return next.finally(() => {
    if (dirQueues.get(dir) === tail) dirQueues.delete(dir);
  });
}

async function sendFeishuWebhookNotification({
  dir,
  webhookId,
  webhookUrl,
  signSecret = '',
  keyword = '',
  msgType = 'interactive',
  input,
  fetchImpl = fetch,
  allowLoopback = false,
  signal,
  now = Date.now,
} = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) {
    throw coded('FEISHU_WEBHOOK_INVALID_CONFIG', 'Webhook 日志目录无效。');
  }
  if (typeof webhookId !== 'string' || !SAFE_ID_RE.test(webhookId)) {
    throw coded('FEISHU_WEBHOOK_INVALID_CONFIG', 'Webhook 标识无效。');
  }
  if (typeof fetchImpl !== 'function') {
    throw coded('FEISHU_WEBHOOK_INVALID_CONFIG', '网络请求实现不可用。');
  }
  const validatedUrl = validateFeishuWebhookUrl(webhookUrl, { allowLoopback });
  const mode = msgType === 'text' ? 'text' : 'interactive';
  if (msgType !== undefined && !['interactive', 'text'].includes(msgType)) {
    throw coded('FEISHU_WEBHOOK_INVALID_CONFIG', 'Webhook 消息类型无效。');
  }
  if (typeof signSecret !== 'string' || signSecret.length > 512 || /[\u0000-\u001f]/u.test(signSecret)) {
    throw coded('FEISHU_WEBHOOK_INVALID_CONFIG', 'Webhook 签名密钥格式无效。');
  }
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some(k => !['requestId', 'title', 'text', 'severity'].includes(k)) ||
    typeof input.requestId !== 'string' ||
    !/^[A-Za-z0-9_.:-]{8,128}$/.test(input.requestId) ||
    typeof input.text !== 'string' ||
    !input.text.trim() ||
    Array.from(input.text).length > 12000 ||
    (input.title !== undefined && (typeof input.title !== 'string' || Array.from(input.title).length > 200))
  ) {
    throw coded('FEISHU_WEBHOOK_INVALID_REQUEST', '通知请求参数无效。');
  }

  const journalDir = path.join(dir, crypto.createHash('sha256').update(webhookId).digest('hex').slice(0, 24));
  const payloadHash = crypto.createHash('sha256').update(JSON.stringify({
    webhookUrl: validatedUrl,
    keyword: String(keyword || '').trim(),
    msgType: mode,
    title: String(input.title || ''),
    text: input.text,
    severity: String(input.severity || 'info'),
  })).digest('hex');

  return serializeByDir(journalDir, async () => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    privatePath(dir, true);
    fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });
    privatePath(journalDir, true);
    const deliveriesFile = path.join(journalDir, 'deliveries.json');
    for (const file of [deliveriesFile, path.join(journalDir, 'webhook.lock'), path.join(journalDir, 'webhook.lock.recovering')]) {
      privatePath(file, false);
    }

    const release = acquireJournalLock(journalDir);
    try {
      const namespace = 'feishu-webhook:' + webhookId;
      let data = fs.existsSync(deliveriesFile)
        ? JSON.parse(fs.readFileSync(deliveriesFile, 'utf8'))
        : { version: 1, namespace, receipts: {} };
      if (!data || data.version !== 1 || data.namespace !== namespace || !data.receipts || typeof data.receipts !== 'object' || Array.isArray(data.receipts)) {
        throw coded('FEISHU_WEBHOOK_JOURNAL_INVALID');
      }
      let recovered = false;
      for (const rec of Object.values(data.receipts)) {
        if (!rec || typeof rec !== 'object' || !KNOWN_STATES.has(rec.status) || typeof rec.requestId !== 'string') {
          throw coded('FEISHU_WEBHOOK_JOURNAL_INVALID');
        }
        if (rec.status === 'sending') {
          rec.status = 'unknown';
          rec.errorCode = 'FEISHU_WEBHOOK_DELIVERY_UNCERTAIN';
          rec.updatedAt = now();
          recovered = true;
        }
      }
      if (recovered) writeJson(deliveriesFile, data);

      const existing = data.receipts[input.requestId];
      if (existing) {
        if (existing.payloadHash !== payloadHash) {
          throw coded('FEISHU_WEBHOOK_REQUEST_CONFLICT', '相同 requestId 不能用于不同内容的 Webhook 通知。');
        }
        if (existing.status === 'queued') {
          existing.status = 'interrupted';
          existing.errorCode = 'FEISHU_WEBHOOK_INTERRUPTED';
          existing.updatedAt = now();
          writeJson(deliveriesFile, data);
        }
        return publicReceipt(existing, true);
      }

      if (Object.keys(data.receipts).length >= MAX_RECEIPTS) {
        throw coded('FEISHU_WEBHOOK_JOURNAL_FULL');
      }
      if (signal?.aborted) throw coded('ABORTED');

      const tsMs = now();
      const rec = {
        requestId: input.requestId,
        webhookId,
        payloadHash,
        status: 'queued',
        errorCode: '',
        providerCode: null,
        createdAt: tsMs,
        updatedAt: tsMs,
      };
      data.receipts[input.requestId] = rec;
      writeJson(deliveriesFile, data);

      try {
        if (signal?.aborted) throw coded('ABORTED');
        rec.status = 'sending';
        rec.updatedAt = now();
        writeJson(deliveriesFile, data);

        const tsSec = Math.floor(now() / 1000);
        const sign = signSecret ? computeFeishuWebhookSign(tsSec, signSecret) : undefined;
        const body = buildFeishuWebhookPayload({
          title: input.title,
          text: input.text,
          severity: input.severity,
          keyword,
          msgType: mode,
          ...(sign ? { timestamp: tsSec, sign } : {}),
        });

        const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
        const response = await fetchImpl(validatedUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: requestSignal,
        });

        let parsed = null;
        try {
          parsed = await readBoundedJson(response);
        } catch (_) {
          parsed = null;
        }

        const providerCode = Number.isInteger(parsed?.code)
          ? parsed.code
          : (Number.isInteger(parsed?.StatusCode) ? parsed.StatusCode : null);

        if (response.ok && providerCode === 0) {
          rec.status = 'accepted';
          rec.errorCode = '';
          rec.providerCode = 0;
          rec.updatedAt = now();
          writeJson(deliveriesFile, data);
          return publicReceipt(rec);
        }

        if (parsed && providerCode !== null && providerCode !== 0) {
          rec.status = 'rejected';
          rec.errorCode = 'FEISHU_WEBHOOK_REJECTED';
          rec.providerCode = providerCode;
          rec.updatedAt = now();
          writeJson(deliveriesFile, data);
          return publicReceipt(rec);
        }

        if (!response.ok && response.status >= 400 && response.status < 500) {
          rec.status = 'rejected';
          rec.errorCode = 'FEISHU_WEBHOOK_HTTP_' + response.status;
          rec.providerCode = response.status;
          rec.updatedAt = now();
          writeJson(deliveriesFile, data);
          return publicReceipt(rec);
        }

        rec.status = 'unknown';
        rec.errorCode = 'FEISHU_WEBHOOK_DELIVERY_UNCERTAIN';
        rec.providerCode = Number.isInteger(response.status) ? response.status : null;
        rec.updatedAt = now();
        writeJson(deliveriesFile, data);
        return publicReceipt(rec);
      } catch (_) {
        const uncertain = rec.status === 'sending';
        rec.status = uncertain ? 'unknown' : 'interrupted';
        rec.errorCode = uncertain ? 'FEISHU_WEBHOOK_DELIVERY_UNCERTAIN' : 'FEISHU_WEBHOOK_INTERRUPTED';
        rec.updatedAt = now();
        writeJson(deliveriesFile, data);
        return publicReceipt(rec);
      }
    } finally {
      release();
    }
  });
}

module.exports = {
  validateFeishuWebhookUrl,
  maskWebhookUrl,
  computeFeishuWebhookSign,
  buildFeishuWebhookPayload,
  sendFeishuWebhookNotification,
};
