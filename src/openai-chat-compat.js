'use strict';

const { createHash, timingSafeEqual, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { redactSecrets } = require('./deepseek-l2-tools');

const CAPABILITY = 'published.chat@1';
const MAX_BODY_BYTES = 96 * 1024;
const MAX_MESSAGES = 32;
const MAX_TOTAL_TEXT_BYTES = 64 * 1024;
const MAX_CURRENT_USER_BYTES = 16 * 1024;
const MAX_SUBMIT_TEXT_CHARS = 6000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{16,128}$/;
const MESSAGE_FIELDS = new Set(['role', 'content']);
const ASSISTANT_MESSAGE_FIELDS = new Set(['role', 'content', 'reasoning_content']);
const TEXT_PART_FIELDS = new Set(['type', 'text']);
const STREAM_OPTIONS_FIELDS = new Set(['include_usage']);
const REQUEST_FIELDS = new Set([
  'model', 'messages', 'stream', 'stream_options', 'n', 'tools', 'tool_choice',
  'temperature', 'top_p', 'max_tokens', 'max_completion_tokens',
  'presence_penalty', 'frequency_penalty', 'user', 'stop',
]);

class OpenAICompatError extends Error {
  constructor(status, code, message) {
    super(redactSecrets(message));
    this.status = status;
    this.code = code;
  }
}

function fail(status, code, message) {
  throw new OpenAICompatError(status, code, message);
}

function plain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exact(value, allowed) {
  return plain(value) && Object.keys(value).every(key => allowed.has(key));
}

function utf8(value) {
  return typeof value?.isWellFormed !== 'function' || value.isWellFormed();
}

function textContent(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value) || value.length > 64) return null;
  const parts = [];
  for (const part of value) {
    if (!exact(part, TEXT_PART_FIELDS) || part.type !== 'text' || typeof part.text !== 'string') return null;
    parts.push(part.text);
  }
  return parts.join('');
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > MAX_MESSAGES) {
    fail(400, 'invalid_messages', `messages must contain 1–${MAX_MESSAGES} text messages.`);
  }
  const normalized = [];
  let totalBytes = 0;
  for (const message of messages) {
    const allowedFields = message?.role === 'assistant' ? ASSISTANT_MESSAGE_FIELDS : MESSAGE_FIELDS;
    if (!exact(message, allowedFields) || !['system', 'developer', 'user', 'assistant'].includes(message.role)) {
      fail(400, 'unsupported_message', 'Only system, developer, user and assistant text messages are supported.');
    }
    if (message.role === 'assistant' && message.reasoning_content !== undefined
      && message.reasoning_content !== null && message.reasoning_content !== '') {
      fail(400, 'unsupported_message', 'Non-empty assistant reasoning_content is not supported.');
    }
    const content = textContent(message.content);
    if (content === null || !utf8(content) || content.includes('\0')) {
      fail(400, 'unsupported_content_type', 'Content must be plain text or an array of text parts.');
    }
    totalBytes += Buffer.byteLength(content);
    if (totalBytes > MAX_TOTAL_TEXT_BYTES) {
      fail(413, 'input_too_large', 'Chat text must be at most 64 KiB in total.');
    }
    // Discard system/developer messages before admission so external callers cannot override Bot persona.
    if (message.role === 'user' || message.role === 'assistant') {
      normalized.push(Object.freeze({ role: message.role, content }));
    }
  }
  const last = normalized.at(-1);
  if (!last || last.role !== 'user' || Buffer.byteLength(last.content) < 1 || !last.content.trim()) {
    fail(400, 'invalid_messages', 'The last user message must be non-empty text.');
  }
  if (Buffer.byteLength(last.content) > MAX_CURRENT_USER_BYTES) {
    fail(413, 'input_too_large', 'The current user message must be at most 16 KiB.');
  }
  return Object.freeze(normalized);
}

function validateOptionalSamplingParams(value) {
  const finiteIn = (field, min, max) => {
    const raw = value[field];
    if (raw === undefined || raw === null) return;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < min || raw > max) {
      fail(400, 'unsupported_parameter', `${field} must be a number between ${min} and ${max}.`);
    }
  };
  finiteIn('temperature', 0, 2);
  finiteIn('top_p', 0, 1);
  finiteIn('presence_penalty', -2, 2);
  finiteIn('frequency_penalty', -2, 2);
  for (const field of ['max_tokens', 'max_completion_tokens']) {
    const raw = value[field];
    if (raw !== undefined && raw !== null && (!Number.isInteger(raw) || raw < 1 || raw > 131072)) {
      fail(400, 'unsupported_parameter', `${field} must be an integer between 1 and 131072.`);
    }
  }
  if (value.user !== undefined && value.user !== null) {
    if (typeof value.user !== 'string' || value.user.length > 128 || !utf8(value.user) || /[\x00-\x1f\x7f]/.test(value.user)) {
      fail(400, 'unsupported_parameter', 'user must be a valid short identifier string.');
    }
  }
  if (value.stop !== undefined && value.stop !== null) {
    const validStopStr = s => typeof s === 'string' && s.length <= 64 && utf8(s) && !s.includes('\0');
    const ok = validStopStr(value.stop)
      || (Array.isArray(value.stop) && value.stop.length <= 4 && value.stop.every(validStopStr));
    if (!ok) fail(400, 'unsupported_parameter', 'stop must be a string or an array of up to 4 short strings.');
  }
}

/**
 * Validate and normalize an OpenAI Chat Completions text-only request for `published.chat@1`.
 *
 * @param {unknown} value
 */
function normalizeOpenAIChatRequest(value) {
  if (!exact(value, REQUEST_FIELDS)) fail(400, 'unsupported_parameter', 'The request contains an unsupported field.');
  if (typeof value.model !== 'string' || !value.model || value.model.length > 128 || /[\x00-\x1f\x7f]/.test(value.model)) {
    fail(400, 'invalid_model', 'model must be an authorized publication ID.');
  }
  if (value.stream !== undefined && typeof value.stream !== 'boolean') fail(400, 'invalid_stream', 'stream must be boolean.');
  if (value.stream_options !== undefined) {
    if (value.stream !== true || !exact(value.stream_options, STREAM_OPTIONS_FIELDS)
      || typeof value.stream_options.include_usage !== 'boolean') {
      fail(400, 'unsupported_parameter', 'stream_options is only supported with stream=true and boolean include_usage.');
    }
  }
  if (value.n !== undefined && value.n !== 1) fail(400, 'unsupported_parameter', 'Only n=1 is supported.');
  if (value.tools !== undefined && (!Array.isArray(value.tools) || value.tools.length !== 0)) {
    fail(400, 'unsupported_tools', 'Tools are not available on this endpoint.');
  }
  if (value.tool_choice !== undefined && value.tool_choice !== 'none') {
    fail(400, 'unsupported_tools', 'Only tool_choice="none" is supported.');
  }
  validateOptionalSamplingParams(value);
  return Object.freeze({
    model: value.model,
    messages: normalizeMessages(value.messages),
    stream: value.stream === true,
  });
}

function singletonHeader(req, name, status, code) {
  let count = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() === name) count++;
  }
  if (count > 1 || Array.isArray(req.headers[name])) fail(status, code, 'Invalid request headers.');
  return req.headers[name];
}

function validateTarget(req, config) {
  const host = singletonHeader(req, 'host', 403, 'INVALID_HOST');
  let target;
  try {
    if (!host || !/^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(?::[0-9]{1,5})?$/.test(host)) throw new Error();
    target = new URL(`http://${host}`);
  } catch {
    fail(403, 'INVALID_HOST', 'Request host is not allowed.');
  }
  if (!config.allowedHosts.includes(target.hostname)) fail(403, 'INVALID_HOST', 'Request host is not allowed.');
  const origin = singletonHeader(req, 'origin', 403, 'INVALID_ORIGIN');
  if (origin !== undefined && !config.allowedOrigins.includes(origin)) {
    fail(403, 'INVALID_ORIGIN', 'Request origin is not allowed.');
  }
  return origin;
}

function validateHeaders(req, { body = false } = {}) {
  const seen = new Set();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase();
    const val = req.rawHeaders[i + 1];
    if (seen.has(name) || /[\x00-\x08\x0a-\x1f\x7f]/.test(val)) fail(400, 'invalid_headers', 'Invalid request headers.');
    seen.add(name);
  }
  if (seen.has('trailer') || seen.has('content-range') || seen.has('range')
    || (!body && seen.has('idempotency-key'))
    || (seen.has('transfer-encoding') && !/^chunked$/i.test(req.headers['transfer-encoding']))
    || (seen.has('content-length') && (!/^\d+$/.test(req.headers['content-length']) || !Number.isSafeInteger(Number(req.headers['content-length']))))) {
    fail(400, 'invalid_headers', 'Invalid request headers.');
  }
}

function readBearer(req) {
  const authorization = singletonHeader(req, 'authorization', 401, 'invalid_api_key');
  if (typeof authorization !== 'string' || authorization.length > 1031
    || !/^Bearer [A-Za-z0-9._~+\/-]+=*$/i.test(authorization)) {
    fail(401, 'invalid_api_key', 'A valid Bot Studio service credential is required.');
  }
  return authorization.slice(7);
}

function readJson(req) {
  if (req.headers['content-encoding'] && req.headers['content-encoding'].toLowerCase() !== 'identity') {
    fail(415, 'unsupported_media_type', 'Only uncompressed JSON requests are supported.');
  }
  if (!/^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
    fail(415, 'unsupported_media_type', 'Content-Type must be application/json.');
  }
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) fail(413, 'request_too_large', 'Request body exceeds 96 KiB.');
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const cleanup = () => {
      req.off('data', data);
      req.off('end', end);
      req.off('error', error);
      req.off('aborted', aborted);
    };
    const error = () => {
      cleanup();
      reject(new OpenAICompatError(400, 'invalid_body', 'Could not read request body.'));
    };
    const aborted = () => error();
    const data = chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        cleanup();
        req.resume();
        reject(new OpenAICompatError(413, 'request_too_large', 'Request body exceeds 96 KiB.'));
      } else {
        chunks.push(chunk);
      }
    };
    const end = () => {
      cleanup();
      try {
        resolve(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
      } catch {
        reject(new OpenAICompatError(400, 'invalid_json', 'Request body must be valid JSON.'));
      }
    };
    req.on('data', data).once('end', end).once('error', error).once('aborted', aborted);
  });
}

function errorType(status) {
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'server_error';
  return 'invalid_request_error';
}

function openAIError(error) {
  const status = Number.isInteger(error?.status) ? error.status : 503;
  const rawCode = typeof error?.code === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(error.code)
    ? error.code : 'internal_error';
  const message = status >= 500
    ? (rawCode === 'run_observation_timeout'
      ? '没有收到结果，任务可能仍在运行，请先核查。'
      : rawCode === 'run_outcome_unknown'
        ? '任务结果未知，请先按原 Run ID 核查。'
        : 'Bot Studio could not complete the request. Check the original Run before retrying.')
    : redactSecrets(typeof error?.message === 'string' ? error.message : 'Request failed.');
  return {
    status,
    body: { error: { message, type: errorType(status), code: rawCode, param: null } },
  };
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function findMatchingGrant(service, token) {
  const grants = service?.config?.grants;
  if (!Array.isArray(grants) || typeof token !== 'string' || token.length < 24 || token.length > 1024) {
    fail(401, 'invalid_api_key', 'A valid Bot Studio service credential is required.');
  }
  const digest = hashToken(token);
  const bytes = Buffer.from(digest, 'hex');
  for (const grant of grants) {
    if (typeof grant?.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(grant.tokenHash)) {
      if (timingSafeEqual(bytes, Buffer.from(grant.tokenHash, 'hex'))) {
        return grant;
      }
    }
  }
  fail(401, 'invalid_api_key', 'A valid Bot Studio service credential is required.');
}

function hasChatGrantScopes(grant) {
  const scopes = Array.isArray(grant?.scopes) ? grant.scopes : [];
  return scopes.includes('bot:invoke') && scopes.includes('bot:read');
}

function assembleSubmissionText(messages) {
  if (messages.length === 1) return messages[0].content;
  const lines = messages.map(m => (m.role === 'user' ? 'User: ' : 'Assistant: ') + m.content);
  return lines.join('\n\n');
}

function sseChunk(id, created, model, delta, finishReason) {
  return 'data: ' + JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }) + '\n\n';
}

function splitText(text) {
  const chunks = [];
  let chunk = '';
  for (const ch of text) {
    if (chunk && Buffer.byteLength(chunk + ch) > 4096) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

async function writeChunk(res, value, context) {
  context.assertAuthorized();
  if (res.destroyed) return false;
  try {
    if (res.write(value)) return true;
  } catch {
    return false;
  }
  return new Promise(resolve => {
    const finish = writable => {
      res.off('drain', drained);
      res.off('close', closed);
      res.off('error', closed);
      resolve(writable);
    };
    const drained = () => finish(!res.destroyed && !res.writableEnded);
    const closed = () => finish(false);
    res.once('drain', drained).once('close', closed).once('error', closed);
  });
}

/**
 * Attach OpenAI Chat Completions compatibility (`published.chat@1`: `GET /v1/models`,
 * `POST /v1/chat/completions`) onto an `@openbot/bot-service` HTTP server without modifying
 * vendored `@openbot/bot-service` internals.
 *
 * @param {{ server: import('node:http').Server }} botServer
 * @param {{ service: object, getOpenAIChatConfig?: () => { enabled?: boolean, observationTimeoutMs?: number, pollIntervalMs?: number } }} options
 */
function attachOpenAIChatCompat(botServer, { service, getOpenAIChatConfig, isDailyQuotaExceeded } = {}) {
  const httpServer = botServer?.server;
  if (!httpServer || typeof httpServer.listeners !== 'function') {
    throw new TypeError('attachOpenAIChatCompat requires botServer.server');
  }
  const upstreamListeners = httpServer.listeners('request');
  httpServer.removeAllListeners('request');

  const resolveConfig = () => {
    const raw = typeof getOpenAIChatConfig === 'function' ? getOpenAIChatConfig() : {};
    return {
      enabled: raw?.enabled === true,
      observationTimeoutMs: Number.isInteger(raw?.observationTimeoutMs) ? raw.observationTimeoutMs : 45000,
      pollIntervalMs: Number.isInteger(raw?.pollIntervalMs) ? raw.pollIntervalMs : 50,
    };
  };

  async function handleModels(req, res) {
    validateHeaders(req);
    const token = readBearer(req);
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      fail(405, 'method_not_allowed', 'Method not allowed.');
    }
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) {
      fail(400, 'invalid_body', 'This request does not accept a body.');
    }
    const grant = findMatchingGrant(service, token);
    const ctx = service.authorize(grant.publicationId, token);
    // Validate grant health via read-only status lookup without mutating state.
    await service.invoke(ctx, 'status', {});
    const data = hasChatGrantScopes(ctx.grant)
      ? [{ id: ctx.publication.id, object: 'model', created: 0, owned_by: 'openbot' }]
      : [];
    if (res.destroyed) return;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ object: 'list', data }));
  }

  async function handleCompletion(req, res) {
    validateHeaders(req, { body: true });
    const token = readBearer(req);
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      fail(405, 'method_not_allowed', 'Method not allowed.');
    }
    const suppliedKey = singletonHeader(req, 'idempotency-key', 400, 'invalid_idempotency_key');
    if (suppliedKey !== undefined && (typeof suppliedKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(suppliedKey))) {
      fail(400, 'invalid_idempotency_key', 'Idempotency-Key must contain 16–128 printable ASCII characters without whitespace.');
    }
    const grant = findMatchingGrant(service, token);
    const parsed = normalizeOpenAIChatRequest(await readJson(req));
    const publications = Array.isArray(service?.config?.publications) ? service.config.publications : [];
    const matchedPublication = publications.find(pub => pub?.id === grant.publicationId) || null;
    const isBotAlias = Boolean(matchedPublication?.botId && parsed.model === 'bot:' + matchedPublication.botId);
    if ((grant.publicationId !== parsed.model && !isBotAlias) || !hasChatGrantScopes(grant)) {
      fail(404, 'model_not_found', 'The requested model is not available.');
    }
    const ctx = service.authorize(grant.publicationId, token);
    const text = assembleSubmissionText(parsed.messages);
    if (Buffer.byteLength(text) > MAX_SUBMIT_TEXT_CHARS) {
      fail(413, 'input_too_large', `Chat prompt must be at most ${MAX_SUBMIT_TEXT_CHARS} bytes.`);
    }

    const requestId = suppliedKey
      ? 'chat_' + createHash('sha256').update(grant.id + ':' + suppliedKey).digest('hex').slice(0, 32)
      : 'chat_' + randomUUID().replace(/-/g, '');
    const conversationId = 'openai_' + createHash('sha256').update(grant.id + ':' + grant.publicationId).digest('hex').slice(0, 24);

    let submitted;
    try {
      submitted = await service.invoke(ctx, 'submit', { requestId, conversationId, text });
    } catch (error) {
      if (error?.code === 'REQUEST_CONFLICT') {
        fail(409, 'idempotency_conflict', 'Idempotency-Key was already used with different request content.');
      }
      if (error?.status === 429) {
        if (typeof isDailyQuotaExceeded === 'function' && isDailyQuotaExceeded(grant.id)) {
          fail(429, 'DAILY_QUOTA_EXCEEDED', 'Daily request quota exceeded for this credential.');
        }
        fail(429, 'rate_limit_exceeded', 'Rate limit or queue limit exceeded.');
      }
      throw error;
    }

    const job = submitted?.request;
    if (!job || typeof job.id !== 'string') {
      fail(503, 'authority_unavailable', 'The Run authority did not return a valid receipt.');
    }
    res.setHeader('X-OpenBot-Run-Id', job.id);

    const cfg = resolveConfig();
    const observation = new AbortController();
    const disconnected = () => {
      if (!res.writableEnded) observation.abort();
    };
    res.once('close', disconnected);

    try {
      const deadline = Date.now() + cfg.observationTimeoutMs;
      let current = job;
      while (true) {
        if (current.status === 'done') {
          const replyText = typeof current.text === 'string' ? current.text : '';
          if (!replyText.trim() || Buffer.byteLength(replyText) > MAX_OUTPUT_BYTES) {
            fail(503, 'run_outcome_unknown', 'The Run did not contain a valid final answer.');
          }
          break;
        }
        if (current.status === 'interrupted') {
          fail(503, 'run_outcome_unknown', 'The Run outcome is unknown.');
        }
        if (current.status === 'failed' || current.status === 'canceled') {
          fail(502, 'run_failed', 'The Run did not succeed.');
        }
        if (Date.now() >= deadline) {
          fail(504, 'run_observation_timeout', '没有收到结果，任务可能仍在运行，请先核查。');
        }
        const remaining = deadline - Date.now();
        try {
          await delay(Math.min(cfg.pollIntervalMs, Math.max(1, remaining)), undefined, { signal: observation.signal });
        } catch (error) {
          if (observation.signal.aborted) return;
          throw error;
        }
        const polled = await service.observeAcceptedResult(ctx, job.id);
        current = polled.request;
      }

      const completionId = 'chatcmpl-' + job.id;
      const created = Number.isSafeInteger(current.createdAt) && current.createdAt >= 0
        ? Math.floor(current.createdAt / 1000)
        : Math.floor(Date.now() / 1000);
      const replyText = current.text;

      service.assertCurrent(ctx, service.config);
      if (!parsed.stream) {
        if (res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          id: completionId,
          object: 'chat.completion',
          created,
          model: parsed.model,
          choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
        }));
        return;
      }

      const activeCtx = { assertAuthorized: () => service.assertCurrent(ctx, service.config) };
      if (res.destroyed) return;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      });
      if (!await writeChunk(res, sseChunk(completionId, created, parsed.model, { role: 'assistant', content: '' }, null), activeCtx)) return;
      for (const piece of splitText(replyText)) {
        if (!await writeChunk(res, sseChunk(completionId, created, parsed.model, { content: piece }, null), activeCtx)) return;
      }
      if (!await writeChunk(res, sseChunk(completionId, created, parsed.model, {}, 'stop'), activeCtx)) return;
      await writeChunk(res, 'data: [DONE]\n\n', activeCtx);
      if (!res.destroyed) res.end();
    } finally {
      res.off('close', disconnected);
    }
  }

  httpServer.on('request', async (req, res) => {
    const targetUrl = req.url ?? '';
    const isCompatPath = targetUrl === '/v1/models' || targetUrl === '/v1/chat/completions';
    if (!isCompatPath) {
      for (const fn of upstreamListeners) fn.call(httpServer, req, res);
      return;
    }

    const cfg = resolveConfig();
    if (!cfg.enabled) {
      for (const fn of upstreamListeners) fn.call(httpServer, req, res);
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const origin = validateTarget(req, service.config.listen);
      if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      if (req.method === 'OPTIONS' && origin) {
        const expectedMethod = targetUrl === '/v1/models' ? 'GET' : 'POST';
        const requestedMethod = singletonHeader(req, 'access-control-request-method', 400, 'INVALID_PREFLIGHT');
        const requestedHeaders = singletonHeader(req, 'access-control-request-headers', 400, 'INVALID_PREFLIGHT');
        const allowedHeaders = ['authorization', 'content-type', 'idempotency-key'];
        if (requestedMethod !== expectedMethod
          || (requestedHeaders && requestedHeaders.split(',').some(v => !allowedHeaders.includes(v.trim().toLowerCase())))) {
          fail(400, 'INVALID_PREFLIGHT', 'Invalid cross-origin preflight request.');
        }
        res.writeHead(204, {
          'Access-Control-Allow-Methods': expectedMethod,
          'Access-Control-Allow-Headers': allowedHeaders.join(', '),
          Vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
        });
        res.end();
        return;
      }
      if (targetUrl === '/v1/models') await handleModels(req, res);
      else await handleCompletion(req, res);
    } catch (error) {
      const mapped = openAIError(error);
      if (!req.complete && !res.headersSent) {
        res.setHeader('Connection', 'close');
        req.resume();
      }
      if (mapped.status === 401 && !res.headersSent) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="openbot-publication"');
      }
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(mapped.status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(mapped.body));
      } else if (res.headersSent && !res.writableEnded) {
        res.end();
      }
    }
  });

  return { CAPABILITY };
}

module.exports = {
  CAPABILITY,
  normalizeOpenAIChatRequest,
  openAIError,
  attachOpenAIChatCompat,
};
