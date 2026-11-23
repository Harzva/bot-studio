'use strict';

const crypto = require('node:crypto');
const http = require('node:http');

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        if (part && typeof part.content === 'string') return part.content;
        return '';
      })
      .join('');
  }
  return '';
}

function parseDirectivePayload(text, tag) {
  const s = String(text || '');
  const escapedTag = String(tag || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const startRegex = new RegExp(`\\[${escapedTag}(?=\\s|\\])`);
  const match = startRegex.exec(s);
  if (!match) return null;
  const start = match.index + match[0].length;
  let depth = 1;
  let quote = null;
  let i = start;
  while (i < s.length && depth > 0) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && i + 1 < s.length) {
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
    } else {
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '[') {
        depth += 1;
      } else if (ch === ']') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    i += 1;
  }
  if (depth !== 0) return null;
  const raw = s.slice(start, i).trim();
  if (!raw) return {};
  if (raw.startsWith('{')) {
    try { return JSON.parse(raw); } catch (_) {}
  }
  const out = {};
  let pos = 0;
  while (pos < raw.length) {
    while (pos < raw.length && /\s/.test(raw[pos])) pos += 1;
    if (pos >= raw.length) break;
    const keyStart = pos;
    while (pos < raw.length && /[A-Za-z0-9_]/.test(raw[pos])) pos += 1;
    const key = raw.slice(keyStart, pos);
    if (!key) { pos += 1; continue; }
    while (pos < raw.length && /\s/.test(raw[pos])) pos += 1;
    if (raw[pos] !== '=') continue;
    pos += 1;
    while (pos < raw.length && /\s/.test(raw[pos])) pos += 1;
    if (pos >= raw.length) {
      out[key] = '';
      break;
    }
    const q = raw[pos];
    if (q === '"' || q === "'") {
      pos += 1;
      let val = '';
      while (pos < raw.length && raw[pos] !== q) {
        if (raw[pos] === '\\' && pos + 1 < raw.length) {
          const esc = raw[pos + 1];
          val += esc === 'n' ? '\n' : esc === 'r' ? '\r' : esc === 't' ? '\t' : esc;
          pos += 2;
        } else {
          val += raw[pos];
          pos += 1;
        }
      }
      if (raw[pos] === q) pos += 1;
      out[key] = val;
    } else {
      const valStart = pos;
      while (pos < raw.length && !/\s/.test(raw[pos])) pos += 1;
      out[key] = raw.slice(valStart, pos);
    }
  }
  return out;
}

function hasToolResultAfterLastUser(messages) {
  if (!Array.isArray(messages)) return null;
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      const content = messages[i].content;
      const isAnthropicToolResult = Array.isArray(content) && content.some(p => p?.type === 'tool_result');
      if (!isAnthropicToolResult) {
        lastUserIdx = i;
        break;
      }
    }
  }
  for (let i = messages.length - 1; i > lastUserIdx; i--) {
    const m = messages[i];
    if (m?.role === 'tool') {
      return extractTextContent(m.content);
    }
    if (m?.role === 'user' && Array.isArray(m.content)) {
      const tr = m.content.find(p => p?.type === 'tool_result');
      if (tr) return extractTextContent(tr.content);
    }
  }
  return null;
}

function getLastUserPrompt(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'user') {
      const isAnthropicToolResult = Array.isArray(m.content) && m.content.some(p => p?.type === 'tool_result');
      if (!isAnthropicToolResult) {
        return extractTextContent(m.content);
      }
    }
  }
  return '';
}

function createMockLlmServer() {
  const modelCalls = [];
  const heldRequests = [];
  let holdPredicate = null;
  let server = null;
  let port = 0;

  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  function buildCompletionDecision(body) {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastUserText = getLastUserPrompt(messages);
    const toolResultText = hasToolResultAfterLastUser(messages);

    if (lastUserText.includes('[FAIL_BOT]')) {
      return { kind: 'error', status: 500, message: 'fixture model rejected' };
    }
    if (toolResultText !== null) {
      return {
        kind: 'text',
        text: `LOOP_TOOL_DONE:${toolResultText}`,
      };
    }
    const listArgs = parseDirectivePayload(lastUserText, 'CALL_LOCAL_AGENT_LIST');
    if (listArgs) {
      const toolArgs = {};
      if (listArgs.projectId && listArgs.rootId) {
        toolArgs.codexProject = { projectId: listArgs.projectId, rootId: listArgs.rootId };
      }
      return {
        kind: 'tool_call',
        toolName: 'local_agent_list',
        toolArgs,
        callId: `call_${crypto.randomBytes(6).toString('hex')}`,
      };
    }
    const localAgentArgs = parseDirectivePayload(lastUserText, 'CALL_LOCAL_AGENT');
    if (localAgentArgs) {
      const toolArgs = {
        agentId: localAgentArgs.agentId || 'opencode',
        prompt: localAgentArgs.prompt || 'Execute delegated task',
      };
      if (localAgentArgs.taskId && localAgentArgs.rootId) {
        toolArgs.projectTask = {
          taskId: localAgentArgs.taskId,
          rootId: localAgentArgs.rootId,
          requestId: localAgentArgs.requestId || crypto.randomUUID(),
        };
      } else if (localAgentArgs.projectTask) {
        toolArgs.projectTask = localAgentArgs.projectTask;
      }
      return {
        kind: 'tool_call',
        toolName: 'local_agent_run',
        toolArgs,
        callId: `call_${crypto.randomBytes(6).toString('hex')}`,
      };
    }
    return {
      kind: 'text',
      text: `BOT_REPLY:${lastUserText}`,
    };
  }

  function sendOpenAiJson(res, id, model, decision) {
    if (res.destroyed || res.writableEnded) return;
    if (decision.kind === 'error') {
      res.writeHead(decision.status || 500, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ error: { message: decision.message || 'fixture error', type: 'server_error' } }));
      return;
    }
    const message = decision.kind === 'tool_call'
      ? {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: decision.callId,
            type: 'function',
            function: { name: decision.toolName, arguments: JSON.stringify(decision.toolArgs) },
          }],
        }
      : { role: 'assistant', content: decision.text };
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({
      id,
      object: 'chat.completion',
      model: model || 'fixture-model',
      choices: [{
        index: 0,
        message,
        finish_reason: decision.kind === 'tool_call' ? 'tool_calls' : 'stop',
      }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  }

  async function sendOpenAiSse(res, id, model, decision, { chunkDelayMs = 10 } = {}) {
    if (res.destroyed || res.writableEnded) return;
    if (decision.kind === 'error') {
      sendOpenAiJson(res, id, model, decision);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'close',
    });
    const emit = obj => {
      if (!res.destroyed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
      }
    };
    if (decision.kind === 'tool_call') {
      const argStr = JSON.stringify(decision.toolArgs);
      emit({
        id,
        object: 'chat.completion.chunk',
        model: model || 'fixture-model',
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{
              index: 0,
              id: decision.callId,
              type: 'function',
              function: { name: decision.toolName, arguments: argStr },
            }],
          },
          finish_reason: null,
        }],
      });
      await wait(chunkDelayMs);
      emit({
        id,
        object: 'chat.completion.chunk',
        model: model || 'fixture-model',
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      });
    } else {
      const text = String(decision.text || '');
      const mid = Math.max(1, Math.floor(text.length / 2));
      const parts = text.length > 4 ? [text.slice(0, mid), text.slice(mid)] : [text];
      emit({
        id,
        object: 'chat.completion.chunk',
        model: model || 'fixture-model',
        choices: [{ index: 0, delta: { role: 'assistant', content: parts[0] }, finish_reason: null }],
      });
      if (parts[1]) {
        await wait(chunkDelayMs);
        emit({
          id,
          object: 'chat.completion.chunk',
          model: model || 'fixture-model',
          choices: [{ index: 0, delta: { content: parts[1] }, finish_reason: null }],
        });
      }
      await wait(chunkDelayMs);
      emit({
        id,
        object: 'chat.completion.chunk',
        model: model || 'fixture-model',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      });
    }
    if (!res.destroyed && !res.writableEnded) {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }

  function sendAnthropicJson(res, id, model, decision) {
    if (res.destroyed || res.writableEnded) return;
    if (decision.kind === 'error') {
      res.writeHead(decision.status || 500, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: decision.message || 'fixture error' } }));
      return;
    }
    const content = decision.kind === 'tool_call'
      ? [{ type: 'tool_use', id: decision.callId, name: decision.toolName, input: decision.toolArgs }]
      : [{ type: 'text', text: decision.text }];
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({
      id,
      type: 'message',
      role: 'assistant',
      model: model || 'fixture-claude',
      content,
      stop_reason: decision.kind === 'tool_call' ? 'tool_use' : 'end_turn',
      usage: { input_tokens: 10, output_tokens: 5 },
    }));
  }

  async function sendAnthropicSse(res, id, model, decision) {
    if (res.destroyed || res.writableEnded) return;
    if (decision.kind === 'error') {
      sendAnthropicJson(res, id, model, decision);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'close',
    });
    const emit = (event, data) => {
      if (!res.destroyed && !res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };
    emit('message_start', {
      type: 'message_start',
      message: { id, type: 'message', role: 'assistant', model: model || 'fixture-claude', content: [] },
    });
    if (decision.kind === 'tool_call') {
      emit('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: decision.callId, name: decision.toolName, input: {} },
      });
      emit('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(decision.toolArgs) },
      });
      emit('content_block_stop', { type: 'content_block_stop', index: 0 });
      emit('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } });
    } else {
      emit('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      emit('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: decision.text } });
      emit('content_block_stop', { type: 'content_block_stop', index: 0 });
      emit('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } });
    }
    emit('message_stop', { type: 'message_stop' });
    if (!res.destroyed && !res.writableEnded) res.end();
  }

  server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && pathname === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [{ id: 'fixture-model', object: 'model', owned_by: 'dual-perspective-e2e' }],
      }));
      return;
    }
    if (req.method !== 'POST' || !['/v1/chat/completions', '/v1/messages'].includes(pathname)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Unknown path: ${pathname}` } }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid JSON' } }));
      return;
    }
    const callId = `mock-${modelCalls.length + 1}`;
    const lastUserText = getLastUserPrompt(body.messages);
    const toolResult = hasToolResultAfterLastUser(body.messages);
    const callRecord = {
      id: callId,
      index: modelCalls.length,
      pathname,
      model: body.model || 'fixture-model',
      stream: Boolean(body.stream),
      lastUserText,
      hasToolResult: toolResult !== null,
      aborted: false,
      completed: false,
      createdAt: Date.now(),
    };
    modelCalls.push(callRecord);

    req.on('close', () => {
      if (!callRecord.completed && !res.writableEnded) {
        callRecord.aborted = true;
      }
    });

    const isAnthropic = pathname === '/v1/messages';
    const shouldHold =
      lastUserText.includes('[SLOW_BOT]') ||
      lastUserText.includes('[HOLD_REQUEST]') ||
      (typeof holdPredicate === 'function' && holdPredicate(callRecord, body));

    if (shouldHold) {
      let resolveGate;
      const gatePromise = new Promise(resolve => { resolveGate = resolve; });
      const entry = {
        id: callId,
        index: callRecord.index,
        isAnthropic,
        body,
        callRecord,
        req,
        res,
        resolve: (overrideText = null) => {
          resolveGate({ action: 'reply', overrideText });
        },
        abort: (status = 499) => {
          resolveGate({ action: 'abort', status });
        },
      };
      heldRequests.push(entry);
      const outcome = await gatePromise;
      if (res.destroyed || res.writableEnded || callRecord.aborted) return;
      if (outcome.action === 'abort') {
        res.writeHead(outcome.status || 499, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ error: { message: 'Request aborted by fixture gate' } }));
        callRecord.aborted = true;
        return;
      }
      const decision = outcome.overrideText !== null
        ? { kind: 'text', text: String(outcome.overrideText) }
        : { kind: 'text', text: `BOT_REPLY:${lastUserText}` };
      if (isAnthropic) {
        if (body.stream) await sendAnthropicSse(res, callId, body.model, decision);
        else sendAnthropicJson(res, callId, body.model, decision);
      } else {
        if (body.stream) await sendOpenAiSse(res, callId, body.model, decision);
        else sendOpenAiJson(res, callId, body.model, decision);
      }
      callRecord.completed = true;
      return;
    }

    const decision = buildCompletionDecision(body);
    if (isAnthropic) {
      if (body.stream) await sendAnthropicSse(res, callId, body.model, decision);
      else sendAnthropicJson(res, callId, body.model, decision);
    } else {
      if (body.stream) await sendOpenAiSse(res, callId, body.model, decision);
      else sendOpenAiJson(res, callId, body.model, decision);
    }
    callRecord.completed = true;
  });

  return {
    modelCalls,
    heldRequests,
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      port = server.address().port;
      return {
        port,
        origin: `http://127.0.0.1:${port}`,
        baseUrl: `http://127.0.0.1:${port}/v1`,
      };
    },
    get origin() {
      return `http://127.0.0.1:${port}`;
    },
    get baseUrl() {
      return `http://127.0.0.1:${port}/v1`;
    },
    setHoldPredicate(fn) {
      holdPredicate = fn;
    },
    async waitForHeldCount(minCount = 1, timeoutMs = 15000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const active = heldRequests.filter(h => !h.callRecord.completed && !h.callRecord.aborted);
        if (active.length >= minCount) return active;
        await wait(40);
      }
      throw new Error(`Timeout waiting for ${minCount} held LLM request(s); currently ${heldRequests.length}`);
    },
    releaseRequest(idx = 0, overrideText = null) {
      const entry = typeof idx === 'string'
        ? heldRequests.find(h => h.id === idx)
        : heldRequests[idx];
      if (!entry) throw new Error(`No held request at ${idx}`);
      entry.resolve(overrideText);
    },
    releaseAll(overrideText = null) {
      for (const h of heldRequests) {
        if (!h.callRecord.completed && !h.callRecord.aborted) h.resolve(overrideText);
      }
    },
    abortRequest(idx = 0) {
      const entry = typeof idx === 'string'
        ? heldRequests.find(h => h.id === idx)
        : heldRequests[idx];
      if (!entry) throw new Error(`No held request at ${idx}`);
      entry.abort();
    },
    reset() {
      modelCalls.length = 0;
      heldRequests.length = 0;
      holdPredicate = null;
    },
    async close() {
      this.releaseAll();
      if (server) {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(() => resolve()));
      }
    },
  };
}

module.exports = { createMockLlmServer, parseDirectivePayload };
