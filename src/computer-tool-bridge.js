'use strict';

// One turn owns one private transport. The agent receives tool schemas, never
// a choice of Bot, execution host, socket, or credential.
const net = require('node:net');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const LIMITS = Object.freeze({ requestBytes: 256 * 1024, responseBytes: 8 * 1024 * 1024,
  imageBytes: 4 * 1024 * 1024, pending: 64, requests: 4096, connections: 8, socketPathBytes: 96 });
const ENV = Object.freeze({ endpoint: 'OPENBOT_COMPUTER_BRIDGE_ENDPOINT', key: 'OPENBOT_COMPUTER_BRIDGE_KEY' });
const RESERVED = new Set(['botId', 'hostId', 'nodeId', 'port', 'endpoint', 'socketPath', 'credential']);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const idKey = id => (typeof id === 'string' && id.length <= 256) || (typeof id === 'number' && Number.isSafeInteger(id)) ? JSON.stringify(id) : null;
const errorReply = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const resultReply = (id, result) => ({ jsonrpc: '2.0', id, result });
function failure(code) { const error = new Error(code); error.code = code; return error; }
function toolFailure(code) { return { isError: true, content: [{ type: 'text', text: code }], structuredContent: { ok: false, code } }; }

// This deliberately supports the small JSON Schema vocabulary used by our
// own tools. Unknown schema constructs fail at bridge creation, rather than
// silently weakening validation for a future tool.
function checkSchema(schema, depth = 0) {
  if (!object(schema) || depth > 12) throw failure('BRIDGE_BAD_SCHEMA');
  const known = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'minimum', 'maximum',
    'minLength', 'maxLength', 'minItems', 'maxItems', 'description', 'title', 'default']);
  if (Object.keys(schema).some(key => !known.has(key))) throw failure('BRIDGE_BAD_SCHEMA');
  if (!['object', 'array', 'string', 'integer', 'number', 'boolean', 'null'].includes(schema.type)) throw failure('BRIDGE_BAD_SCHEMA');
  if (schema.type === 'object') {
    if (schema.additionalProperties !== false || !object(schema.properties || {})) throw failure('BRIDGE_BAD_SCHEMA');
    if (schema.required && (!Array.isArray(schema.required) || schema.required.some(key => typeof key !== 'string' || !own(schema.properties || {}, key)))) throw failure('BRIDGE_BAD_SCHEMA');
    for (const [key, child] of Object.entries(schema.properties || {})) {
      if (['__proto__', 'constructor', 'prototype'].includes(key) || RESERVED.has(key)) throw failure('BRIDGE_BAD_SCHEMA');
      checkSchema(child, depth + 1);
    }
  }
  if (schema.type === 'array') checkSchema(schema.items, depth + 1);
}
function validValue(schema, value, depth = 0) {
  if (depth > 16) return false;
  if (schema.enum && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) return false;
  if (schema.type === 'object') {
    if (!object(value)) return false;
    const properties = schema.properties || {};
    return (schema.required || []).every(key => own(value, key)) && Object.keys(value).every(key =>
      own(properties, key) && !RESERVED.has(key) && validValue(properties[key], value[key], depth + 1));
  }
  if (schema.type === 'array') return Array.isArray(value) && value.length <= (schema.maxItems ?? 1024) &&
    value.length >= (schema.minItems ?? 0) && value.every(item => validValue(schema.items, item, depth + 1));
  if (schema.type === 'string') return typeof value === 'string' && value.length <= (schema.maxLength ?? LIMITS.requestBytes) && value.length >= (schema.minLength ?? 0);
  if (schema.type === 'number' || schema.type === 'integer') return typeof value === 'number' && Number.isFinite(value) &&
    (schema.type !== 'integer' || Number.isSafeInteger(value)) && value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
  return schema.type === 'null' ? value === null : typeof value === 'boolean';
}

function imageBlock(url) {
  if (typeof url !== 'string') return null;
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
  if (!match || match[2].length > Math.ceil(LIMITS.imageBytes / 3) * 4) throw failure('BRIDGE_IMAGE_LIMIT');
  const bytes = Buffer.from(match[2], 'base64');
  const signature = match[1] === 'png' ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) :
    match[1] === 'jpeg' ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 :
      bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!signature || bytes.length > LIMITS.imageBytes || bytes.toString('base64') !== match[2]) throw failure('BRIDGE_IMAGE_INVALID');
  return { type: 'image', mimeType: 'image/' + match[1], data: match[2] };
}
function toMcpResult(value) {
  const outcome = object(value) && own(value, 'outcome') ? value.outcome : value;
  if (outcome == null) return toolFailure('TOOL_UNAVAILABLE');
  const images = [];
  const structured = JSON.parse(JSON.stringify(object(outcome) ? outcome : { value: outcome }, (key, item) => {
    if (key === 'dataUrl') {
      const image = imageBlock(item);
      if (image) {
        if (images.length) throw failure('BRIDGE_IMAGE_LIMIT');
        images.push(image);
      }
      return undefined;
    }
    return item;
  }));
  const text = JSON.stringify(structured);
  if (Buffer.byteLength(text) > LIMITS.responseBytes / 4) throw failure('BRIDGE_RESULT_LIMIT');
  const result = { content: [{ type: 'text', text }, ...images], structuredContent: structured,
    ...(structured.ok === false || structured.isError === true ? { isError: true } : {}) };
  if (Buffer.byteLength(JSON.stringify(result)) + 512 > LIMITS.responseBytes) throw failure('BRIDGE_RESULT_LIMIT');
  return result;
}

async function createComputerToolBridge(options) {
  const o = options || {};
  const serverName = o.serverName === undefined ? 'openbot_browser' : o.serverName;
  if (!['openbot_browser', 'openbot_settings', 'app_observation', 'android_phone', 'openbot_computer'].includes(serverName)) throw failure('BRIDGE_BAD_OPTIONS');
  if (!path.isAbsolute(o.nodePath || '') || typeof o.call !== 'function' || !Array.isArray(o.tools) || !o.tools.length || o.tools.length > 64) throw failure('BRIDGE_BAD_OPTIONS');
  if (o.signal && o.signal.aborted) throw failure('ABORTED');
  const tools = [], byName = new Map();
  for (const entry of o.tools) {
    if (!object(entry) || !/^[a-z][a-z0-9_]{0,63}$/.test(entry.name) || byName.has(entry.name)) throw failure('BRIDGE_BAD_TOOL');
    const schema = JSON.parse(JSON.stringify(entry.inputSchema || entry.params));
    checkSchema(schema);
    if (schema.type !== 'object') throw failure('BRIDGE_BAD_SCHEMA');
    const tool = { name: entry.name, description: String(entry.description || entry.desc || '').slice(0, 8000), inputSchema: schema };
    tools.push(tool); byName.set(tool.name, tool);
  }
  const key = crypto.randomBytes(32).toString('hex');
  const sessionId = crypto.randomBytes(12).toString('hex');
  // macOS sockaddr_un has a small byte limit. Node/libuv may truncate an
  // overlong path and report EINVAL, ENOENT or EADDRINUSE depending on the
  // truncated name. Pick the root before allocating anything; never listen on
  // a truncated address or weaken the private directory/credential boundary.
  const tempRoot = os.tmpdir();
  const shortRoot = process.platform !== 'win32' &&
    Buffer.byteLength(path.join(tempRoot, 'ob-tool-XXXXXX', 's')) > LIMITS.socketPathBytes;
  const privateDir = await fs.mkdtemp(path.join(shortRoot ? '/tmp' : tempRoot, 'ob-tool-'));
  const proxyPath = path.join(privateDir, 'proxy.cjs');
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\openbot-tool-' + sessionId : path.join(privateDir, 's');
  let closed = false, closePromise, queue = Promise.resolve(), pending = 0, accepted = 0;
  const connections = new Set(), seen = new Set(), requests = new Map();
  let server;
  function send(socket, value) {
    if (socket.destroyed || !socket.writable) return;
    const line = JSON.stringify(value) + '\n';
    if (Buffer.byteLength(line) > LIMITS.responseBytes) { socket.destroy(); return; }
    // Avoid unbounded buffering if a client refuses to read results.
    if (socket.writableLength + Buffer.byteLength(line) > LIMITS.responseBytes * 2) { socket.destroy(); return; }
    socket.write(line);
  }
  async function run(socket, request, state) {
    const id = request.id;
    if (closed || state.controller.signal.aborted || socket.destroyed) return;
    if (request.method === 'initialize') {
      if (!object(request.params) || typeof request.params.protocolVersion !== 'string') return send(socket, errorReply(id, -32602, 'Invalid initialize parameters'));
      const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
      state.connection.initialized = true;
      return send(socket, resultReply(id, { protocolVersion: versions.includes(request.params.protocolVersion) ? request.params.protocolVersion : '2025-03-26',
        capabilities: { tools: {} }, serverInfo: { name: serverName, version: '1.0.0' } }));
    }
    if (request.method === 'ping') return send(socket, resultReply(id, {}));
    if (!state.connection.initialized) return send(socket, errorReply(id, -32002, 'Server not initialized'));
    if (request.method === 'tools/list') return send(socket, resultReply(id, { tools }));
    if (request.method !== 'tools/call') return send(socket, errorReply(id, -32601, 'Method not found'));
    const params = request.params;
    if (!object(params) || Object.keys(params).some(key => !['name', 'arguments', '_meta'].includes(key)) || typeof params.name !== 'string' || !byName.has(params.name)) return send(socket, errorReply(id, -32602, 'Unknown tool or invalid parameters'));
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!validValue(byName.get(params.name).inputSchema, args)) return send(socket, errorReply(id, -32602, 'Invalid tool arguments'));
    const callId = sessionId + ':' + idKey(id);
    const context = { name: params.name, args, id: callId };
    try {
      if (o.guard && await o.guard({ ...context, phase: 'before' }) === false) throw failure('SCOPE_CHANGED');
      if (closed || state.controller.signal.aborted || socket.destroyed) throw failure('ABORTED');
      const value = await o.call(params.name, args, callId, { signal: state.controller.signal });
      if (closed || state.controller.signal.aborted || socket.destroyed) throw failure('ABORTED');
      if (o.guard && await o.guard({ ...context, phase: 'after' }) === false) throw failure('SCOPE_CHANGED');
      if (closed || state.controller.signal.aborted || socket.destroyed) throw failure('ABORTED');
      send(socket, resultReply(id, toMcpResult(value)));
    } catch (error) {
      // A host exception may include paths or credentials. Only an opaque code
      // leaves this boundary; normal policy failures are explicit tool results.
      const code = state.controller.signal.aborted ? 'ABORTED' : /^[A-Z][A-Z0-9_]{0,63}$/.test(error && error.code) ? error.code : 'TOOL_FAILED';
      send(socket, resultReply(id, toolFailure(code)));
    }
  }
  function receive(socket, connection, line) {
    let envelope;
    try { envelope = JSON.parse(line); } catch (_) { socket.destroy(); return; }
    if (!object(envelope) || typeof envelope.key !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.key) ||
      !crypto.timingSafeEqual(Buffer.from(envelope.key), Buffer.from(key))) { socket.destroy(); return; }
    const request = envelope.request;
    if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') return send(socket, errorReply(null, -32600, 'Invalid Request'));
    if (!own(request, 'id')) {
      if (request.method === 'notifications/cancelled' && object(request.params)) {
        const found = requests.get(idKey(request.params.requestId));
        if (found && found.socket === socket) found.controller.abort();
      }
      return;
    }
    const identity = idKey(request.id);
    if (identity === null) return send(socket, errorReply(null, -32600, 'Invalid request id'));
    if (closed) return send(socket, errorReply(request.id, -32000, 'Turn closed'));
    if (seen.has(identity)) return send(socket, errorReply(request.id, -32600, 'Duplicate request id'));
    if (accepted >= LIMITS.requests || pending >= LIMITS.pending) return send(socket, errorReply(request.id, -32000, 'Request limit reached'));
    accepted++; pending++; seen.add(identity);
    const state = { socket, connection, controller: new AbortController() };
    requests.set(identity, state);
    queue = queue.then(() => run(socket, request, state)).catch(() => {
      send(socket, errorReply(request.id, -32603, 'Internal error'));
    }).finally(() => { pending--; requests.delete(identity); });
  }
  async function close() {
    if (closePromise) return closePromise;
    closed = true;
    if (o.signal) o.signal.removeEventListener('abort', onAbort);
    for (const state of requests.values()) state.controller.abort();
    for (const socket of connections) {
      // A normal turn shutdown is EOF. Give the stdio proxy a chance to flush
      // and exit naturally; a non-cooperating local peer still has a deadline.
      const timeout = setTimeout(() => socket.destroy(), 1000);
      timeout.unref(); socket.once('close', () => clearTimeout(timeout)); socket.end();
    }
    const stopped = new Promise(resolve => { if (server && server.listening) server.close(resolve); else resolve(); });
    closePromise = Promise.all([queue, stopped]).then(() => fs.rm(privateDir, { recursive: true, force: true }));
    return closePromise;
  }
  function onAbort() { void close().catch(() => {}); }
  try {
    await fs.chmod(privateDir, 0o700);
    // ASAR-aware fs reads bundled source; the external Node process executes
    // only this fixed copy in our private directory, without user config.
    await fs.writeFile(proxyPath, await fs.readFile(path.join(__dirname, 'computer-tool-proxy.cjs')), { mode: 0o600, flag: 'wx' });
    server = net.createServer(socket => {
      if (closed || connections.size >= LIMITS.connections) { socket.destroy(); return; }
      connections.add(socket);
      const connection = { initialized: false };
      let buffer = Buffer.alloc(0);
      // Authentication must happen promptly even for a local transport.
      socket.setTimeout(10000, () => socket.destroy());
      socket.on('error', () => {});
      socket.on('close', () => {
        connections.delete(socket);
        for (const state of requests.values()) if (state.socket === socket) state.controller.abort();
      });
      socket.on('data', chunk => {
        if (closed) return;
        buffer = Buffer.concat([buffer, chunk]);
        let newline;
        while ((newline = buffer.indexOf(10)) !== -1) {
          if (newline > LIMITS.requestBytes + 128) { socket.destroy(); return; }
          const line = buffer.subarray(0, newline).toString('utf8'); buffer = buffer.subarray(newline + 1);
          if (!line.trim()) continue;
          receive(socket, connection, line);
          // Authenticated long-running tools may legitimately outlast idle IO.
          if (!socket.destroyed) socket.setTimeout(0);
        }
        if (buffer.length > LIMITS.requestBytes + 128) socket.destroy();
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(endpoint, () => { server.removeListener('error', reject); resolve(); });
    });
    server.on('error', () => { void close().catch(() => {}); });
    if (process.platform !== 'win32') await fs.chmod(endpoint, 0o600);
    if (o.signal) o.signal.addEventListener('abort', onAbort, { once: true });
    if (o.signal && o.signal.aborted) { await close(); throw failure('ABORTED'); }
    const nodeEnv = Array.isArray(o.nodeEnv) ? o.nodeEnv : Object.entries(o.nodeEnv || {}).map(([name, value]) => ({ name, value }));
    if (nodeEnv.some(entry => !object(entry) || typeof entry.name !== 'string' || typeof entry.value !== 'string' || Object.values(ENV).includes(entry.name))) throw failure('BRIDGE_BAD_ENV');
    return { mcpServers: [{ name: serverName, command: o.nodePath, args: [proxyPath],
      env: [...nodeEnv.map(entry => ({ name: entry.name, value: entry.value })), { name: ENV.endpoint, value: endpoint }, { name: ENV.key, value: key }] }],
      get closed() { return closed; }, close, drain: () => queue };
  } catch (error) {
    await close();
    throw failure(/^[A-Z][A-Z0-9_]+$/.test(error && error.code) ? error.code : 'BRIDGE_START_FAILED');
  }
}

module.exports = { createComputerToolBridge, toMcpResult, LIMITS, ENV };
