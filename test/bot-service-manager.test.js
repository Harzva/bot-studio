'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { Config } = require('../src/config');
const { BotServiceManager } = require('../src/bot-service-manager');

// Resolve the official SDK through the installed module, never an experiment checkout.
const serviceRequire = createRequire(require.resolve('@openbot/bot-service'));
const sdk = Promise.all(['@modelcontextprotocol/sdk/client/index.js', '@modelcontextprotocol/sdk/client/streamableHttp.js']
  .map(name => import(pathToFileURL(serviceRequire.resolve(name)).href)));
const options = { timeout: 15000 };
const terminal = new Set(['done', 'failed', 'canceled', 'interrupted']);
const aguiSdk = import('@ag-ui/client');
const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server.address().port); });
});
const closeServer = server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
async function freePort() { const server = http.createServer(); const port = await listen(server); await closeServer(server); return port; }
async function until(check, label, timeout = 3500) {
  const deadline = Date.now() + timeout;
  do { const value = await check(); if (value) return value; await delay(20); } while (Date.now() < deadline);
  assert.fail('Timed out: ' + label);
}
async function canBind(port) { const server = http.createServer(); await listen(server, port); await closeServer(server); }
const request = (id, text = 'hello') => ({ requestId: id, conversationId: 'same-conversation', text });
const webProfile = 'fixture-deepseek';
const publicPage = 'https://www.rfc-editor.org/rfc/rfc9110';
const webSource = { url: publicPage, title: 'HTTP Semantics' };
function toolMessage(name, args) {
  return { role: 'assistant', content: null, tool_calls: [
    { id: 'call_fixture', type: 'function', function: { name, arguments: JSON.stringify(args) } }
  ] };
}
const stateSeed = () => ({ version: 6, primaryBotId: 'support', activeId: 'OTHER_BOT_PRIVATE_ID', shared: {
  files: [{ name: 'PRIVATE_SHARED_FILE', content: 'PRIVATE_SHARED_CONTENT' }], skills: [{ name: 'PRIVATE_SHARED_SKILL' }] },
  bots: ['support', 'OTHER_BOT_PRIVATE_ID'].map(id => ({ id, name: id === 'support' ? 'Support Bot' : 'OTHER_BOT_PRIVATE_NAME',
    providerId: 'fixture', model: 'fixture-model', harness: 'legacy', toolsEnabled: true,
    persona: id === 'support' ? 'PUBLISHED_PERSONA' : 'OTHER_BOT_PRIVATE_PERSONA',
    messages: [{ role: 'user', text: 'PRIVATE_DESKTOP_HISTORY' }], summary: { text: 'PRIVATE_DESKTOP_SUMMARY', upTo: 1 },
    memory: { profile: 'PRIVATE_DESKTOP_MEMORY', journal: ['PRIVATE_DESKTOP_JOURNAL'] },
    files: [{ name: 'PRIVATE_DESKTOP_FILE', content: 'PRIVATE_DESKTOP_FILE_CONTENT' }],
    skills: [{ name: 'PRIVATE_DESKTOP_SKILL', content: 'PRIVATE_DESKTOP_SKILL_CONTENT' }] })) });

async function fixture(t, managerOptions = {}) {
  const { modelReply, ...managerConfig } = managerOptions;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-bot-service-manager-'));
  const f = { home, state: stateSeed(), calls: [], slow: [], errors: [], clients: [], managers: [] };
  f.model = http.createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions'); assert.equal(req.headers.authorization, 'Bearer fixture-only-key');
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(body.model, 'fixture-model');
      const text = body.messages.filter(message => message.role === 'user').at(-1)?.content;
      assert.equal(typeof text, 'string'); f.calls.push(body);
      if (modelReply) {
        const message = await modelReply(body, text);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] }));
        return;
      }
      assert.deepEqual(body.tools || [], []);
      const respond = () => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'fixture-' + f.calls.length, object: 'chat.completion', model: 'fixture-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'FIXTURE_RESULT: ' + text }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } }));
      };
      if (text.startsWith('SLOW_')) {
        const held = { text, res, respond, closed: false }; f.slow.push(held); res.on('close', () => { held.closed = true; });
      } else respond();
    } catch (error) {
      f.errors.push(error.message);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Owned model fixture failed' } }));
    }
  });
  t.after(async () => {
    try {
      await Promise.allSettled(f.clients.map(client => client.close()));
      // Cleanup also breaks an intentionally held fixture response if an assertion failed.
      f.model.closeAllConnections();
      await Promise.all(f.managers.map(manager => manager.close()));
      if (f.model.listening) await closeServer(f.model);
      assert.deepEqual(f.errors, []);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  const modelPort = await listen(f.model);
  f.config = new Config(home);
  assert.equal(f.config.upsertProfile({ id: 'fixture', baseUrl: `http://127.0.0.1:${modelPort}/v1`, model: 'fixture-model', apiKey: 'fixture-only-key' }).ok, true);
  f.newManager = overrides => {
    const manager = new BotServiceManager({ home, config: f.config, getState: () => f.state, ...managerConfig, ...overrides });
    f.managers.push(manager); return manager;
  };
  f.manager = f.newManager();
  f.port = await freePort();
  await f.manager.configure({ port: f.port });
  f.publish = async (botId = 'support') => {
    const status = await f.manager.publish({ botId });
    return status.publications.find(p => p.botId === botId).id;
  };
  f.grant = (publicationId, name = 'Alice', readOnly = false) => f.manager.grant({ publicationId, name, readOnly, requestsPerMinute: 600 });
  f.api = async (token, method, route, body) => {
    const response = await fetch(f.manager.status().url + route, { method, signal: AbortSignal.timeout(4000),
      headers: { Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  f.mcp = async (publicationId, token) => {
    const [{ Client }, { StreamableHTTPClientTransport }] = await sdk;
    const client = new Client({ name: 'owned-native-service-test', version: '1.0.0' }); f.clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp/' + publicationId, f.manager.status().url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } }
    }));
    return client;
  };
  f.call = async (client, name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return JSON.parse(result.content.find(value => value.type === 'text').text);
  };
  f.done = (token, root, id) => until(async () => {
    const result = await f.api(token, 'GET', root + '/requests/' + id);
    assert.equal(result.status, 200);
    return terminal.has(result.body.request.status) ? result.body : null;
  }, 'real model response');
  return f;
}

async function prepareWeb(f, modelTools = ['web_search', 'web_read'], directTools = ['web_search', 'web_read']) {
  assert.equal(f.config.upsertProfile({ id: webProfile, baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash', apiKey: 'owned-tool-fixture' }).ok, true);
  const pub = await f.publish();
  const p = '/v1/bots/' + pub;
  const policy = (revision, model, direct) => f.manager.setWebPolicy({ publicationId: pub, expectedRevision: revision,
    modelTools: model, directTools: direct, profileId: webProfile });
  await policy(0, modelTools, directTools);
  const model = await f.grant(pub);
  const direct = directTools.length ? await f.manager.grant({ publicationId: pub, name: 'direct-only', directTools, requestsPerMinute: 600 }) : null;
  await f.manager.start();
  return { pub, p, model, direct, policy };
}

test('published research model chooses search/read; REST and MCP direct calls share the tool but not Bot authority', options, async t => {
  const events = [];
  const f = await fixture(t, {
    modelReply(body, text) {
      assert.deepEqual(body.tools.map(item => item.function.name), ['web_search', 'web_read']);
      assert.doesNotMatch(JSON.stringify(body.messages), /PRIVATE_DESKTOP|PRIVATE_SHARED|OTHER_BOT_PRIVATE/);
      const output = body.messages.at(-1);
      if (output.role === 'tool') {
        assert.match(output.content, /rfc9110/);
        return { role: 'assistant', content: 'Found HTTP Semantics. A fake citation is https://unverified.example.com/.' };
      }
      return text.includes('读取') ? toolMessage('web_read', { url: publicPage }) : toolMessage('web_search', { query: 'HTTP Semantics' });
    },
    webFetch: async (url, request) => {
      events.push({ url, args: JSON.parse(request.body) });
      return Response.json(url.endsWith('/search') ? { results: [{ ...webSource, snippet: 'HTTP semantics' }] }
        : { title: webSource.title, content: 'Public RFC content' });
    }
  });
  const { pub, p, model, direct } = await prepareWeb(f);
  for (const [id, text] of [['find', '搜索 HTTP 语义的规范'], ['read', '读取 ' + publicPage]]) {
    const sent = await f.api(model.token, 'POST', p + '/requests', { requestId: id, conversationId: id, text });
    assert.equal(sent.status, 200);
    const done = await f.done(model.token, p, sent.body.request.id);
    assert.equal(done.request.status, 'done');
    assert.deepEqual(done.request.sources, [webSource]);
  }
  const calls = f.calls.length;
  const denied = await f.api(model.token, 'POST', p + '/tools/web_search', { query: 'HTTP Semantics' });
  assert.equal(denied.status, 403);
  assert.equal((await f.api(model.token, 'POST', p + '/tools/submit', request('not-a-tool'))).status, 404);
  assert.equal((await f.api(direct.token, 'POST', p + '/requests', request('direct-denied'))).status, 403);
  const mcp = await f.mcp(pub, direct.token);
  assert.deepEqual((await mcp.listTools()).tools.map(tool => tool.name), ['web_search', 'web_read']);
  assert.equal((await mcp.callTool({ name: 'openbot_submit', arguments: {} })).isError, true);
  const directHttp = await f.api(direct.token, 'POST', p + '/tools/web_search', { query: 'HTTP Semantics' });
  assert.equal(directHttp.status, 200);
  assert.deepEqual(directHttp.body.sources, [webSource]);
  const directMcp = await f.call(mcp, 'web_search', { query: 'HTTP Semantics' });
  assert.deepEqual(directMcp, directHttp.body);
  assert.equal(f.calls.length, calls);
  assert.deepEqual(events.map(event => event.url.split('/').at(-1)), ['search', 'fetch', 'search', 'search']);
});

test('unlisted model tools never reach the provider; publication and credential revocation discard late responses', options, async t => {
  let active, finish;
  const seen = [];
  const f = await fixture(t, {
    modelReply(body, text) {
      assert.deepEqual(body.tools?.map(row => row.function.name) || [], text === 'after-revoke' ? [] : ['web_search']);
      if (body.messages.at(-1).role === 'tool' || text === 'after-revoke') return { role: 'assistant', content: 'No verified sources.' };
      if (text === 'try-read') return toolMessage('web_read', { url: publicPage });
      return toolMessage('web_search', { query: text });
    },
    webFetch: async (_url, req) => {
      seen.push(req.signal);
      active = req.signal;
      return new Promise(resolve => { finish = () => resolve(Response.json({ results: [webSource] })); });
    }
  });
  const { p, pub, model, direct, policy } = await prepareWeb(f, ['web_search'], ['web_search']);
  const mcp = await f.mcp(pub, direct.token);
  assert.deepEqual((await mcp.listTools()).tools.map(tool => tool.name), ['web_search']);
  const send = async (id, text = id) => {
    const r = await f.api(model.token, 'POST', p + '/requests', { requestId: id, conversationId: id, text });
    assert.equal(r.status, 200);
    return r.body.request.id;
  };
  const unlisted = await send('try-read');
  const unlistedDone = await f.done(model.token, p, unlisted);
  assert.equal(unlistedDone.request.status, 'done');
  assert.equal(unlistedDone.request.sources, undefined);
  assert.equal(seen.length, 0);
  const id = await send('slow-model');
  await until(() => active, 'web tool started');
  const queued = await f.api(model.token, 'POST', p + '/requests', { requestId: 'queued', conversationId: 'slow-model', text: 'queued' });
  assert.equal(queued.body.request.status, 'queued');
  await policy(1, [], []);
  assert.equal(active.aborted, true);
  finish();
  assert.equal((await f.done(model.token, p, id)).request.status, 'canceled');
  assert.equal((await f.done(model.token, p, queued.body.request.id)).request.status, 'canceled');
  assert.equal((await f.done(model.token, p, id)).request.sources, undefined);
  assert.equal((await f.api(direct.token, 'POST', p + '/tools/web_search', { query: 'denied' })).status, 401);
  await assert.rejects(mcp.listTools());
  await f.done(model.token, p, await send('after-revoke'));
  assert.equal(seen.length, 1);
  await policy(2, ['web_search'], ['web_search']);
  assert.equal(await send('slow-model'), id);
  assert.equal((await f.api(direct.token, 'POST', p + '/tools/web_search', { query: 'old grant' })).status, 401);
  assert.equal(seen.length, 1, 'regrant must not replay original receipt');
  const newDirect = await f.manager.grant({ publicationId: pub, name: 'new-direct', directTools: ['web_search'], requestsPerMinute: 600 });
  active = undefined;
  const pending = f.api(newDirect.token, 'POST', p + '/tools/web_search', { query: 'slow direct' });
  await until(() => active, 'direct started');
  await f.manager.revoke({ grantId: newDirect.grantId });
  assert.equal(active.aborted, true);
  finish();
  const canceled = await pending;
  assert.equal(canceled.body.ok, false);
  assert.equal(canceled.body.sources, undefined);
  assert.equal((await f.api(newDirect.token, 'POST', p + '/tools/web_search', { query: 'revoked' })).status, 401);
});

test('web policy accepts only the official tool credential origin', options, async t => {
  const f = await fixture(t);
  const pub = await f.publish();
  assert.equal(f.config.upsertProfile({ id: webProfile, baseUrl: 'https://api.deepseek.comv1',
    model: 'fixture-model', apiKey: 'not-a-deepseek-credential' }).ok, true);
  await assert.rejects(f.manager.setWebPolicy({ publicationId: pub, expectedRevision: 0,
    modelTools: ['web_search'], directTools: [], profileId: webProfile }), { code: 'PUBLISHED_WEB_NOT_CONFIGURED' });
  assert.equal(f.manager.status().publications[0].webPolicy.revision, 0);
});

test('HTTP and MCP reject an old direct response if policy changes after the service call settles', options, async t => {
  let afterInvoke;
  const f = await fixture(t, {
    webFetch: async () => Response.json({ results: [webSource] }),
    loadModule: async () => {
      const mod = await import('@openbot/bot-service');
      return { ...mod, createService: async (...args) => {
        const service = await mod.createService(...args), invoke = service.invoke.bind(service);
        service.invoke = async (...input) => {
          const result = await invoke(...input);
          if (input[1] === 'web_search') await afterInvoke();
          return result;
        };
        return service;
      } };
    }
  });
  const { pub, p, direct, policy } = await prepareWeb(f, ['web_search'], ['web_search']);
  // Change only model permission. The same direct bearer remains valid and
  // the vendored service does not reload, so its own generation cannot fence this.
  afterInvoke = () => policy(1, [], ['web_search']);
  const httpResult = await f.api(direct.token, 'POST', p + '/tools/web_search', { query: 'valid' });
  assert.equal(httpResult.status, 403);
  assert.equal(httpResult.body.sources, undefined);
  const mcp = await f.mcp(pub, direct.token);
  afterInvoke = () => policy(2, ['web_search'], ['web_search']);
  const mcpResult = await mcp.callTool({ name: 'web_search', arguments: { query: 'valid' } });
  assert.equal(mcpResult.isError, true);
  assert.equal(mcpResult.structuredContent.sources, undefined);
});

async function allTextFiles(directory) {
  let text = '';
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    text += entry.isDirectory() ? await allTextFiles(filename) : fs.readFileSync(filename, 'utf8');
  }
  return text;
}

test('native manager publishes a private capability once; live API/MCP share receipts and isolate callers/context', options, async t => {
  const f = await fixture(t), manager = f.manager;
  assert.equal(manager.status().running, false); assert.equal(manager.status().port, f.port);
  const publication = await f.publish(), root = '/v1/bots/' + publication;
  await f.publish(); assert.equal(manager.status().publications.length, 1, 'repeat publish is idempotent');
  const alice = await f.grant(publication), bob = await f.grant(publication, 'Bob'), reader = await f.grant(publication, 'Reader', true);
  assert.notEqual(alice.token, bob.token); assert.match(alice.token, /^obs_/);
  const stored = JSON.parse(fs.readFileSync(manager.file, 'utf8'));
  assert.equal(stored.publications[0].grants[0].tokenHash, createHash('sha256').update(alice.token).digest('hex'));
  assert.equal(fs.statSync(manager.file).mode & 0o777, 0o600);
  assert(!JSON.stringify(manager.status()).includes('tokenHash'));
  assert(!JSON.stringify(manager.status()).includes(alice.token));
  assert.equal((await manager.start()).running, true);
  await assert.rejects(manager.configure({ port: await freePort() }), { code: 'STOP_REQUIRED' });
  const client = await f.mcp(publication, alice.token);
  assert.equal((await client.listTools()).tools.length, 4);
  assert.equal((await f.call(client, 'openbot_status')).backend, 'openbot');
  assert.equal((await f.api(reader.token, 'GET', root)).status, 200);
  assert.equal((await f.api(reader.token, 'POST', root + '/requests', request('reader-submit'))).status, 403);
  const first = await f.api(alice.token, 'POST', root + '/requests', request('shared-id', 'ALICE_HISTORY_SECRET'));
  assert.equal(first.status, 200);
  const done = await f.done(alice.token, root, first.body.request.id);
  assert.equal(done.request.status, 'done'); assert.match(done.request.text, /FIXTURE_RESULT: ALICE_HISTORY_SECRET/);
  const duplicate = await f.call(client, 'openbot_submit', { request_id: 'shared-id', conversation_id: 'same-conversation', text: 'ALICE_HISTORY_SECRET' });
  assert.equal(duplicate.duplicate, true); assert.equal(duplicate.request.id, first.body.request.id); assert.equal(f.calls.length, 1);
  const same = await f.call(client, 'openbot_result', { request_id: first.body.request.id }); assert.deepEqual(same.request, done.request);
  const follow = await f.call(client, 'openbot_submit', { request_id: 'follow', conversation_id: 'same-conversation', text: 'ALICE_FOLLOWUP' });
  assert.equal((await f.done(alice.token, root, follow.request.id)).request.status, 'done');
  assert(JSON.stringify(f.calls[1].messages).includes('ALICE_HISTORY_SECRET'));
  const b = await f.api(bob.token, 'POST', root + '/requests', request('shared-id', 'BOB_OWN_HISTORY'));
  assert.equal((await f.done(bob.token, root, b.body.request.id)).request.status, 'done');
  assert.notEqual(b.body.request.id, first.body.request.id);
  assert(!JSON.stringify(f.calls[2].messages).includes('ALICE_'));
  for (const [method, suffix, body] of [['GET', '', undefined], ['POST', '/cancel', {}]]) {
    assert.equal((await f.api(bob.token, method, root + '/requests/' + first.body.request.id + suffix, body)).status, 404);
  }
  assert.equal((await f.api(reader.token, 'POST', root + '/requests/' + first.body.request.id + '/cancel', {})).status, 403);
  const prompts = JSON.stringify(f.calls);
  assert(prompts.includes('PUBLISHED_PERSONA')); assert(!prompts.includes('PRIVATE_')); assert(!prompts.includes('OTHER_BOT_'));
  assert(f.calls.every(call => !call.tools?.length));
  const persisted = await allTextFiles(manager.home);
  for (const secret of [alice.token, bob.token, reader.token, 'fixture-only-key']) assert(!persisted.includes(secret));
  const upstream = fs.readFileSync(manager.credentialFile(alice.grantId), 'utf8');
  assert.match(upstream, /^obi_/); assert.equal(fs.statSync(manager.credentialFile(alice.grantId)).mode & 0o777, 0o600);
  assert(manager.status().metrics.requests > 0);
  await client.close();
  await manager.stop(); assert.equal(manager.status().running, false); await canBind(f.port);
  assert.equal(fs.existsSync(path.join(manager.home, 'state/service.lock')), false);
  assert(manager.status().metrics.requests > 0, 'stopped service retains actual metrics');
  await manager.close();
  f.manager = f.newManager(); assert.equal(f.manager.status().running, false, 'app restart never starts listener automatically');
  assert(!JSON.stringify(f.manager.status()).includes(alice.token));
  await f.manager.start();
  const afterRestart = await f.api(alice.token, 'POST', root + '/requests', request('shared-id', 'ALICE_HISTORY_SECRET'));
  assert.equal(afterRestart.body.duplicate, true); assert.equal(afterRestart.body.request.id, first.body.request.id); assert.equal(f.calls.length, 3);
});

test('MCP validates service tool schemas and rejects invalid submits without model access', options, async t => {
  const f = await fixture(t), publication = await f.publish(), grant = await f.grant(publication);
  await f.manager.start();
  const client = await f.mcp(publication, grant.token);
  const { tools } = await client.listTools();
  const schema = tools.find(tool => tool.name === 'openbot_submit').inputSchema;
  assert.equal(schema.type, 'object');
  assert.ok(schema.required.includes('text'));
  for (const args of [
    { request_id: 'invalid-empty', conversation_id: 'validation', text: '' },
    { request_id: 'invalid-type', conversation_id: 'validation', text: 42 },
    { request_id: 'invalid-missing', conversation_id: 'validation' },
  ]) {
    const result = await client.callTool({ name: 'openbot_submit', arguments: args });
    assert.equal(result.isError, true, JSON.stringify(result));
  }
  assert.equal(f.calls.length, 0);
  const submitted = await f.call(client, 'openbot_submit', {
    request_id: 'valid-after-rejections', conversation_id: 'validation', text: 'VALID_SCHEMA_REQUEST',
  });
  const done = await f.done(grant.token, '/v1/bots/' + publication, submitted.request.id);
  assert.equal(done.request.status, 'done');
  assert.match(done.request.text, /FIXTURE_RESULT: VALID_SCHEMA_REQUEST/);
  assert.equal(f.calls.length, 1);
});

test('revoking a caller cancels a real in-flight model request and blocks existing MCP authority', options, async t => {
  const f = await fixture(t), pub = await f.publish(), root = '/v1/bots/' + pub;
  const alice = await f.grant(pub), bob = await f.grant(pub, 'Bob'); await f.manager.start();
  const client = await f.mcp(pub, alice.token);
  await f.call(client, 'openbot_submit', { request_id: 'slow-revoke', conversation_id: 'slow', text: 'SLOW_REVOKE' });
  const held = await until(() => f.slow[0], 'held model call');
  const gateway = f.manager.gateway;
  assert.equal(gateway.data.jobs[0].status, 'running');
  await f.manager.revoke({ grantId: alice.grantId });
  await until(() => held.closed && gateway.active.size === 0, 'abort of revoked model call');
  assert.equal(gateway.data.jobs[0].status, 'canceled'); assert.equal(gateway.data.jobs[0].text, '');
  held.respond();
  assert.equal((await f.api(alice.token, 'GET', root)).status, 401);
  await assert.rejects(client.callTool({ name: 'openbot_status', arguments: {} }));
  assert.equal((await f.api(bob.token, 'GET', root)).status, 200);
  assert(!f.manager.status().publications[0].grants.some(g => g.id === alice.grantId));
  assert(!fs.readFileSync(gateway.file, 'utf8').includes('FIXTURE_RESULT: SLOW_REVOKE'));
});

for (const mutation of ['cli', 'delete']) test('live Bot ' + mutation + ' invalidates and cancels the running publication', options, async t => {
  const f = await fixture(t), pub = await f.publish(), root = '/v1/bots/' + pub, alice = await f.grant(pub);
  await f.manager.start();
  await f.api(alice.token, 'POST', root + '/requests', request('slow-' + mutation, 'SLOW_' + mutation));
  const held = await until(() => f.slow[0], 'held model call'), gateway = f.manager.gateway;
  if (mutation === 'cli') f.state.bots[0].agent = { id: 'not-a-real-cli' }; else f.state.bots = f.state.bots.filter(b => b.id !== 'support');
  f.manager.sync();
  await until(() => held.closed && gateway.active.size === 0, 'Bot mutation abort');
  assert.equal(gateway.data.jobs[0].status, 'canceled'); assert.equal(f.manager.status().publications[0].available, false);
  const denied = await f.api(alice.token, 'POST', root + '/requests', request('must-not-replay'));
  assert(denied.status >= 400); assert.equal(f.calls.length, 1);
  await assert.rejects(f.manager.publish({ botId: 'support' }), { code: mutation === 'cli' ? 'CLI_ACP_UNSUPPORTED' : 'BOT_NOT_FOUND' });
});

test('occupied ports fail closed and can recover; serialized start/stop and close release listener and state lock', options, async t => {
  const f = await fixture(t), pub = await f.publish(); await f.grant(pub);
  const occupied = http.createServer(); await listen(occupied, f.port);
  try {
    await assert.rejects(f.manager.start(), { code: 'EADDRINUSE' });
    assert.equal(f.manager.status().running, false); assert.equal(f.manager.gateway, null);
    assert.equal(fs.existsSync(path.join(f.manager.home, 'state/service.lock')), false);
  } finally { await closeServer(occupied); }
  await f.manager.start();
  const transitions = await Promise.all([f.manager.stop(), f.manager.start(), f.manager.stop(), f.manager.start()]);
  assert.deepEqual(transitions.map(s => s.running), [false, true, false, true]);
  await Promise.all([f.manager.close(), f.manager.close()]);
  assert.equal(f.manager.status().running, false); await canBind(f.port);
  assert.equal(fs.existsSync(path.join(f.manager.home, 'state/service.lock')), false);
  await assert.rejects(f.manager.start(), { code: 'SERVICE_CLOSED' });
});

test('close during asynchronous startup never leaves a port or lock behind, and rejects queued restart', options, async t => {
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const reached = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, { loadModule: async () => { entered(); await gate; return import('@openbot/bot-service'); } });
  const pub = await f.publish(); await f.grant(pub);
  const starting = f.manager.start(); await reached;
  assert.equal(f.manager.isBusy(), true, 'pending startup must keep the owner process alive');
  const stopped = f.manager.stop(); const restarted = f.manager.start();
  const closing = f.manager.close();
  const all = Promise.allSettled([starting, stopped, restarted, closing]); release();
  const outcomes = await all;
  assert.equal(outcomes[0].status, 'rejected'); assert.equal(outcomes[0].reason.code, 'SERVICE_CLOSED');
  assert.equal(outcomes[1].status, 'rejected'); assert.equal(outcomes[1].reason.code, 'SERVICE_CLOSED');
  assert.equal(outcomes[2].status, 'rejected'); assert.equal(outcomes[2].reason.code, 'SERVICE_CLOSED');
  assert.equal(outcomes[3].status, 'fulfilled');
  assert.equal(f.manager.status().running, false); await canBind(f.port);
  assert.equal(fs.existsSync(path.join(f.manager.home, 'state/service.lock')), false);
});

test('corrupt owner settings refuse backup fallback and never reopen a saved listener', options, async t => {
  const f = await fixture(t), pub = await f.publish(); const alice = await f.grant(pub);
  await f.manager.start(); await f.manager.close();
  const original = fs.readFileSync(f.manager.file, 'utf8');
  fs.writeFileSync(f.manager.file + '.bak', original, { mode: 0o600 });
  fs.writeFileSync(f.manager.file, '{broken settings', { mode: 0o600 });
  const cold = f.newManager();
  assert.equal(cold.status().running, false); assert.equal(cold.status().publications.length, 0); assert(cold.status().error);
  await assert.rejects(cold.start(), { code: 'STATE_UNAVAILABLE' });
  await assert.rejects(cold.configure({ port: f.port }), { code: 'STATE_UNAVAILABLE' });
  assert.equal(fs.readFileSync(cold.file, 'utf8'), '{broken settings');
  assert(!JSON.stringify(cold.status()).includes(alice.token)); await canBind(f.port);
});

test('stopping an active request persists interruption; removing its last publication cancels and closes the endpoint', options, async t => {
  const f = await fixture(t), pub = await f.publish(), root = '/v1/bots/' + pub, alice = await f.grant(pub);
  await f.manager.start();
  const first = await f.api(alice.token, 'POST', root + '/requests', request('stop-active', 'SLOW_STOP'));
  assert.equal(first.status, 200);
  const held = await until(() => f.slow[0], 'held request before stop'), gateway = f.manager.gateway;
  await f.manager.stop();
  await until(() => held.closed && gateway.active.size === 0, 'model connection closes on stop');
  assert.equal(gateway.data.jobs[0].status, 'interrupted'); assert.equal(f.manager.status().running, false);
  assert.equal(f.manager.status().publications[0].recent[0].status, 'interrupted'); await canBind(f.port);
  await f.manager.start();
  const duplicate = await f.api(alice.token, 'POST', root + '/requests', request('stop-active', 'SLOW_STOP'));
  assert.equal(duplicate.body.duplicate, true); assert.equal(duplicate.body.request.status, 'interrupted');
  assert.equal(duplicate.body.request.id, first.body.request.id); assert.equal(f.calls.length, 1);
  await f.api(alice.token, 'POST', root + '/requests', request('remove-active', 'SLOW_REMOVE'));
  const second = await until(() => f.slow[1], 'held request before unpublish'), resumedGateway = f.manager.gateway;
  await f.manager.remove({ publicationId: pub });
  await until(() => second.closed && resumedGateway.active.size === 0, 'model connection closes on unpublish');
  assert.equal(resumedGateway.data.jobs[1].status, 'canceled');
  assert.equal(f.manager.status().publications.length, 0); assert.equal(f.manager.status().running, false);
  assert.equal(fs.existsSync(path.join(f.manager.home, 'state/service.lock')), false); await canBind(f.port);
});

test('failed grant reload closes ingress, revokes the unreturned binding and rolls back owner settings', options, async t => {
  const f = await fixture(t), pub = await f.publish(), alice = await f.grant(pub); await f.manager.start();
  f.manager.service.reload = async () => { throw new Error('owned reload storage failure'); };
  await assert.rejects(f.grant(pub, 'Never delivered'), { code: 'SERVICE_RELOAD_FAILED' });
  assert.equal(f.manager.status().running, false); await canBind(f.port);
  const grants = JSON.parse(fs.readFileSync(f.manager.file, 'utf8')).publications[0].grants;
  assert.deepEqual(grants.map(g => g.id), [alice.grantId]);
  assert.deepEqual(f.manager.status().publications[0].grants.map(g => g.id), [alice.grantId]);
  const bindings = f.manager.gateway.data.bindings;
  assert.equal(bindings.length, 2); assert.equal(bindings.find(b => b.id !== alice.grantId).enabled, false);
  assert.equal(bindings.find(b => b.id === alice.grantId).enabled, true);
  await f.manager.start();
  assert.equal((await f.api(alice.token, 'GET', '/v1/bots/' + pub)).status, 200);
});

// The real catalog supplies routing only; external sessions keep their own journal.
test('published API binding drift cancels its isolated session without using personal outcomes', options, async t => {
  const { ExecutorCatalog } = require('../src/executor-catalog');
  const f = await fixture(t);
  const catalog = new ExecutorCatalog({resolveApiBinding: bot => ({executorId:bot.harness || 'dsh',
    model:bot.model || f.config.effective(bot.providerId).model})});
  f.manager.bindingForBot = bot => catalog.bindingForBot(bot);
  const bot = f.state.bots[0];
  bot.executorBinding = {schema:1, executorId:'legacy', transport:null, model:'fixture-model',revision:0,generation:0};
  bot.executorState = {status:'unknown',runId:'personal-uncertain'};
  const personal = JSON.stringify({messages:bot.messages,memory:bot.memory,outcome:bot.executorState});
  const pub = await f.publish(), root = '/v1/bots/' + pub, alice = await f.grant(pub);
  await f.manager.start();
  await f.api(alice.token,'POST',root+'/requests',request('binding-drift','SLOW_BINDING'));
  const held=await until(()=>f.slow[0],'isolated model started');
  bot.executorBinding.model='changed-without-matching-config';
  f.manager.sync();
  await until(()=>held.closed && f.manager.gateway.active.size===0,'binding mismatch aborts external request');
  assert.equal(f.manager.availability(bot),'EXECUTOR_BINDING_CHANGED');
  assert.equal(f.manager.gateway.data.jobs[0].status,'canceled');
  await assert.rejects(f.manager.publish({botId:bot.id}),{code:'EXECUTOR_BINDING_CHANGED'});
  assert.equal(JSON.stringify({messages:bot.messages,memory:bot.memory,outcome:bot.executorState}),personal);
  assert.equal(f.calls.length,1);
  bot.executorBinding.model='fixture-model';
  assert.equal(f.manager.availability(bot),'');
  f.manager.bindingForBot=async value=>catalog.bindingForBot(value);
  assert.equal(f.manager.availability(bot),'EXECUTOR_BINDING_CHANGED','asynchronous routing checks fail closed');
});

test('Agent-started API service keeps serving after its settings turn ends', options, async t => {
  const { createSettingsCommitContext } = require('../src/agent-settings-commit-context');
  const context = createSettingsCommitContext();
  const f = await fixture(t, { beforeMutation: context.assertCurrent }), pub = await f.publish();
  const grant = await f.grant(pub), controller = new AbortController();
  await context.run({ signal: controller.signal, assertAuthorized() {} }, () => f.manager.start());
  controller.abort();
  const root = '/v1/bots/' + pub;
  const sent = await f.api(grant.token, 'POST', root + '/requests', request('after-settings-turn'));
  assert.equal(sent.status, 200);
  assert.equal((await f.done(grant.token, root, sent.body.request.id)).request.status, 'done');
});

async function observeOfficial(f, publication, token, handle) {
  const { HttpAgent } = await aguiSdk, events = [];
  const agent = new HttpAgent({ url: f.manager.status().url + '/v1/bots/' + publication + '/ag-ui/observe', headers: { Authorization: 'Bearer ' + token }, threadId: 'desktop-test', initialMessages: [] });
  await agent.runAgent({ runId: 'observe-' + Date.now(), forwardedProps: { openbot: { operation: 'observe', requestHandle: handle } } }, { onEvent: ({ event }) => events.push(event) });
  return events;
}

test('AG-UI owner switch defaults off, persists, requires stop and can clear its backwards-compatible setting', options, async t => {
  const f = await fixture(t), publication = await f.publish(), grant = await f.grant(publication);
  assert.equal(f.manager.status().agUiEnabled, false);
  assert.equal(f.manager.status().publications[0].agUiUrl, '');
  await f.manager.configure({ agUiEnabled: true });
  const saved = f.newManager(); assert.equal(saved.status().agUiEnabled, true); await saved.close();
  await f.manager.start();
  assert.match(f.manager.status().publications[0].agUiUrl, /\/ag-ui\/observe$/);
  await assert.rejects(f.manager.configure({ agUiEnabled: false }), { code: 'STOP_REQUIRED' });
  await f.manager.stop(); await f.manager.configure({ agUiEnabled: false });
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(f.manager.file)), 'agUiEnabled'), false);
  await f.manager.start();
  const response = await fetch(f.manager.status().url + '/v1/bots/' + publication + '/ag-ui/observe', { method: 'POST', headers: { Authorization: 'Bearer ' + grant.token, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 404); await response.arrayBuffer();
});

test('packaged service AG-UI adapter reuses actual desktop Gateway/executor receipt without private context', options, async t => {
  const f = await fixture(t), publication = await f.publish(), grant = await f.grant(publication);
  await f.manager.configure({ agUiEnabled: true }); await f.manager.start();
  const accepted = await f.api(grant.token, 'POST', '/v1/bots/' + publication + '/requests', request('agui-one'));
  const events = await observeOfficial(f, publication, grant.token, accepted.body.request.id);
  assert.deepEqual(events.at(-1).outcome, { type: 'success' });
  assert.match(events.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => e.delta).join(''), /FIXTURE_RESULT/);
  const duplicate = await f.api(grant.token, 'POST', '/v1/bots/' + publication + '/requests', request('agui-one'));
  assert.equal(duplicate.body.duplicate, true); assert.equal(f.calls.length, 1);
  const text = JSON.stringify(f.calls) + JSON.stringify(events);
  assert.equal(/PRIVATE_DESKTOP|PRIVATE_SHARED|OTHER_BOT_PRIVATE/.test(text), false);
  assert.equal(JSON.stringify(events).includes('ext_'), false);
});

test('AG-UI cancellation comes from original authority; restarting the manager never replays it', { timeout: 20000 }, async t => {
  const f = await fixture(t), publication = await f.publish(), grant = await f.grant(publication);
  await f.manager.configure({ agUiEnabled: true }); await f.manager.start();
  const accepted = await f.api(grant.token, 'POST', '/v1/bots/' + publication + '/requests', request('cancel-agui', 'SLOW_AGUI'));
  await until(() => f.slow.length, 'original model entered');
  const observing = observeOfficial(f, publication, grant.token, accepted.body.request.id);
  await delay(80);
  const canceled = await f.api(grant.token, 'POST', '/v1/bots/' + publication + '/requests/' + accepted.body.request.id + '/cancel', {});
  assert.equal(canceled.body.request.status, 'canceled');
  assert.deepEqual((await observing).at(-1).outcome, { type: 'cancelled' });
  await f.manager.stop(); await f.manager.start();
  assert.deepEqual((await observeOfficial(f, publication, grant.token, accepted.body.request.id)).at(-1).outcome, { type: 'cancelled' });
  assert.equal(f.calls.length, 1);
});

// Preserve the real server/config flow; redirect only the fixture port so
// tests never bind the formal desktop service port.
async function autoStartFixture(t) {
  const port = await freePort();
  const f = await fixture(t, { loadModule: async () => {
    const mod = await import('@openbot/bot-service');
    return { ...mod, createBotServer: options => mod.createBotServer({ ...options, port }) };
  } });
  await f.manager.configure({ port: 4818 });
  return f;
}

test('approved sole publication restores once after close; explicit stop persists off', options, async t => {
  const f = await autoStartFixture(t), pub = await f.publish(); await f.grant(pub);
  const grant = await f.grant(pub, 'kept'), revoked = await f.grant(pub, 'revoked');
  await f.manager.revoke({ grantId: revoked.grantId });
  await f.manager.start();
  await assert.rejects(f.manager.setAutoStart({ publicationId: 'pub_other' }), { code: 'AUTO_START_SCOPE_DENIED' });
  await assert.rejects(f.manager.setAutoStart({ publicationId: pub, extra: true }), { code: 'INVALID_ARGUMENT' });
  const enabled = await f.manager.setAutoStart({ publicationId: pub });
  assert.equal(enabled.autoStart.publicationId, pub);
  assert.equal(fs.statSync(f.manager.autoStartFile).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.manager.autoStartFile, 'utf8')), { version: 1, publicationId: pub });
  await f.manager.close();
  const cold = f.newManager();
  f.manager = cold;
  assert.equal(cold.status().running, false);
  assert.equal(cold.status().autoStart.publicationId, pub);
  assert.equal((await cold.restoreAutoStart()).running, true);
  assert.equal((await cold.restoreAutoStart()).running, true, 'restore is attempted once per process');
  assert.equal((await f.api(grant.token, 'GET', '/v1/bots/' + pub)).status, 200);
  assert.equal((await f.api(revoked.token, 'GET', '/v1/bots/' + pub)).status, 401);
  const stopped = await cold.stop();
  assert.equal(stopped.running, false);
  assert.equal(stopped.autoStart.publicationId, null);
  assert.equal(JSON.parse(fs.readFileSync(cold.autoStartFile, 'utf8')).publicationId, null);
  await cold.close();
  const reopened = f.newManager();
  await reopened.restoreAutoStart();
  assert.equal(reopened.status().running, false);
  assert.equal(reopened.status().autoStart.publicationId, null);
});

test('auto-start defaults off and malformed or missing state fails closed without backups', options, async t => {
  const f = await autoStartFixture(t), pub = await f.publish(); await f.grant(pub);
  assert.equal(fs.existsSync(f.manager.autoStartFile), false);
  assert.equal(f.manager.status().autoStart.publicationId, null);
  await f.manager.restoreAutoStart();
  assert.equal(f.manager.status().running, false);
  await f.manager.close();
  fs.writeFileSync(f.manager.autoStartFile, '{broken auto-start', { mode: 0o600 });
  fs.writeFileSync(f.manager.autoStartFile + '.bak', JSON.stringify({ version: 1, publicationId: pub }), { mode: 0o600 });
  const corrupt = f.newManager();
  assert.equal(corrupt.status().autoStart.publicationId, null);
  assert.equal(corrupt.status().autoStart.error, 'AUTO_START_UNAVAILABLE');
  await corrupt.restoreAutoStart();
  assert.equal(corrupt.status().running, false);
  assert.equal(fs.readFileSync(corrupt.autoStartFile, 'utf8'), '{broken auto-start');
  const disabled = await corrupt.setAutoStart({ publicationId: null });
  assert.equal(disabled.autoStart.publicationId, null);
  assert.equal(JSON.parse(fs.readFileSync(corrupt.autoStartFile, 'utf8')).publicationId, null);
});

test('auto-start refuses ineligible, missing and scope-drifted publications', options, async t => {
  const f = await autoStartFixture(t), pub = await f.publish(); await f.grant(pub);
  await f.manager.start();
  await f.manager.setAutoStart({ publicationId: pub });
  await assert.rejects(f.manager.publish({ botId: 'OTHER_BOT_PRIVATE_ID' }), { code: 'AUTO_START_SCOPE_DENIED' });
  await assert.rejects(f.manager.configure({ port: await freePort() }), { code: 'STOP_REQUIRED' });
  await assert.rejects(f.manager.configure({ agUiEnabled: true }), { code: 'STOP_REQUIRED' });
  await f.manager.stop();
  await f.manager.configure({ port: await freePort() });
  fs.writeFileSync(f.manager.autoStartFile, JSON.stringify({ version: 1, publicationId: pub }), { mode: 0o600 });
  const drifted = f.newManager();
  await drifted.restoreAutoStart();
  assert.equal(drifted.status().running, false);
  assert.equal(drifted.status().autoStart.publicationId, pub, 'drift does not silently clear the preference');
  await drifted.close();

  fs.writeFileSync(f.manager.autoStartFile, JSON.stringify({ version: 1, publicationId: 'pub_missing' }), { mode: 0o600 });
  const missing = f.newManager();
  await missing.restoreAutoStart();
  assert.equal(missing.status().running, false);
  await missing.close();

  fs.writeFileSync(f.manager.autoStartFile, JSON.stringify({ version: 1, publicationId: pub }), { mode: 0o600 });
  await assert.rejects(f.manager.configure({ port: 4818 }), { code: 'AUTO_START_SCOPE_DENIED' });
  await f.manager.setAutoStart({ publicationId: null });
  await f.manager.configure({ port: 4818 });
  fs.writeFileSync(f.manager.autoStartFile, JSON.stringify({ version: 1, publicationId: pub }), { mode: 0o600 });
  const ineligible = f.newManager();
  f.state.bots[0].agent = { id: 'cli' };
  await assert.rejects(ineligible.restoreAutoStart(), { code: 'CLI_ACP_UNSUPPORTED' });
  assert.equal(ineligible.status().running, false);
  await assert.rejects(ineligible.setAutoStart({ publicationId: pub }), { code: 'CLI_ACP_UNSUPPORTED' });
  assert.equal(JSON.parse(fs.readFileSync(ineligible.autoStartFile, 'utf8')).publicationId, pub);
});

test('removing the configured publication clears auto-start before removal', options, async t => {
  const f = await autoStartFixture(t), pub = await f.publish(); await f.grant(pub);
  await f.manager.start();
  await f.manager.setAutoStart({ publicationId: pub });
  await f.manager.remove({ publicationId: pub });
  assert.equal(f.manager.status().publications.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(f.manager.autoStartFile, 'utf8')).publicationId, null);
  const settings = JSON.parse(fs.readFileSync(f.manager.file, 'utf8'));
  assert.deepEqual(Object.keys(settings).sort(), ['port', 'publications', 'version']);
  await f.manager.close();
  const cold = f.newManager();
  await cold.restoreAutoStart();
  assert.equal(cold.status().running, false);
});


test('auto-start does not bind if the Bot changes while the service loads', options, async t => {
  const f = await autoStartFixture(t), pub = await f.publish(); await f.grant(pub);
  await f.manager.start(); await f.manager.setAutoStart({ publicationId: pub }); await f.manager.close();
  let entered, resume, bound = false;
  const loading = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const cold = f.newManager({ loadModule: async () => {
    entered(); await gate;
    const mod = await import('@openbot/bot-service');
    return { ...mod, createBotServer: () => { bound = true; throw new Error('must not bind'); } };
  } });
  const restored = cold.restoreAutoStart(); await loading;
  f.state.bots[0].agent = { id: 'changed' }; resume();
  await assert.rejects(restored, { code: 'CLI_ACP_UNSUPPORTED' });
  assert.equal(bound, false); assert.equal(cold.status().running, false);
});

test('R16 legacy settings.json compatibility, service.json strict schema exclusion, tombstone without tokenHash, and credential cleanup', options, async t => {
  const f = await fixture(t);
  const pubRes = await f.manager.publish({ botId: 'support' });
  const pubId = pubRes.publications[0].id;

  // 1. Legacy settings.json without createdAt/lastUsedAt/keySuffix/expiresAt or revokedGrants loads cleanly
  const legacyHash = createHash('sha256').update('obs_legacy-token-1234').digest('hex');
  fs.writeFileSync(f.manager.file, JSON.stringify({
    version: 1,
    port: f.manager.data.port,
    publications: [{
      id: pubId,
      botId: 'support',
      name: 'Support Bot',
      grants: [{ id: 'caller_legacy1', name: 'Legacy Caller', scopes: ['bot:read'], requestsPerMinute: 60, tokenHash: legacyHash }]
    }]
  }), { mode: 0o600 });
  const legacyMgr = f.newManager();
  assert.equal(legacyMgr.storageError, false);
  const legacyStatus = legacyMgr.status();
  assert.equal(legacyStatus.publications[0].grants[0].createdAt, null);
  assert.equal(legacyStatus.publications[0].grants[0].keySuffix, null);
  assert.deepEqual(legacyStatus.publications[0].revokedGrants, []);
  await legacyMgr.close();

  // 2. Grant with expiresInDays stores lifecycle metadata in settings.json/status(), excludes them from service.json, and unlinks credential file on revoke
  const created = await f.manager.grant({ publicationId: pubId, name: 'Expiring Key', readOnly: false, requestsPerMinute: 60, expiresInDays: 7 });
  assert.equal(created.ok, true);
  assert.ok(fs.existsSync(f.manager.credentialFile(created.grantId)));
  const activeGrant = created.status.publications[0].grants.find(g => g.id === created.grantId);
  assert.equal(activeGrant.keySuffix, created.token.slice(-4));
  assert.equal(Number.isSafeInteger(activeGrant.createdAt), true);
  assert.equal(activeGrant.lastUsedAt, null);
  assert.equal(Number.isSafeInteger(activeGrant.expiresAt) && activeGrant.expiresAt > activeGrant.createdAt, true);

  await f.manager.start();
  const serviceJson = JSON.parse(fs.readFileSync(f.manager.configFile, 'utf8'));
  const svcGrant = serviceJson.grants.find(g => g.id === created.grantId);
  assert.deepEqual(Object.keys(svcGrant).sort(), ['id', 'publicationId', 'requestsPerMinute', 'scopes', 'tokenHash', 'upstream']);

  // Revoke archives tombstone without tokenHash or raw token, unlinks credentialFile
  const revoked = await f.manager.revoke({ grantId: created.grantId });
  assert.equal(fs.existsSync(f.manager.credentialFile(created.grantId)), false);
  const tomb = revoked.publications[0].revokedGrants[0];
  assert.equal(tomb.id, created.grantId);
  assert.equal(tomb.keySuffix, created.token.slice(-4));
  assert.equal(tomb.reason, 'revoked');
  assert.equal(Object.hasOwn(tomb, 'tokenHash'), false);
  const serializedAll = JSON.stringify(revoked);
  assert.equal(serializedAll.includes(created.token), false);
  assert.equal(serializedAll.includes('tokenHash'), false);
});

test('R16 double-lock expiry rejects inline before reload, purges expired grant from service.json, and handles non-fatal lastUsedAt flush', options, async t => {
  const f = await fixture(t);
  const pubId = (await f.manager.publish({ botId: 'support' })).publications[0].id;
  await f.manager.start();

  // Create valid grant first, verify live HTTP works & records lastUsedAt
  const good = await f.manager.grant({ publicationId: pubId, name: 'Active Caller', readOnly: false, requestsPerMinute: 60, expiresInDays: 30 });
  const apiUrl = f.manager.status().publications[0].apiUrl;
  const okResp = await fetch(apiUrl, { headers: { Authorization: 'Bearer ' + good.token } });
  assert.equal(okResp.status, 200);
  const afterUse = f.manager.status().publications[0].grants.find(g => g.id === good.grantId);
  assert.equal(Number.isSafeInteger(afterUse.lastUsedAt), true);

  // Non-fatal throttled lastUsedAt flush failure must never fail requests or set storageError
  f.manager.lastUsedFlushAt = 0;
  const origFile = f.manager.file;
  f.manager.file = path.join(f.home, 'missing-dir-for-flush', 'settings.json');
  f.manager.recordGrantUsed(good.grantId, Date.now() + 120_000);
  assert.equal(f.manager.storageError, false);
  f.manager.file = origFile;

  // Load a live binding first, then advance only the expiry clock. A slow
  // disk can otherwise consume the entire lifetime before reload sees it.
  const now = Date.now();
  const expiresAt = now + 86_400_000;
  const exp = await f.manager.grant({ publicationId: pubId, name: 'Expired Caller', readOnly: false, requestsPerMinute: 60, expiresAt });
  assert.equal(f.manager.grantAuthorizations().some(a => a.grantId === exp.grantId), true);
  const wallClock = Date.now;
  t.mock.method(Date, 'now', () => wallClock() + expiresAt - now);
  assert.equal(f.manager.grantAuthorizations().some(a => a.grantId === exp.grantId), false);
  await f.manager.writeServiceConfig();
  const svcAfterWrite = JSON.parse(fs.readFileSync(f.manager.configFile, 'utf8'));
  assert.equal(svcAfterWrite.grants.some(g => g.id === exp.grantId), false);

  // Inline HTTP request triggers FORBIDDEN (403) or 401 after async reload and archives expired tombstone
  const expResp = await fetch(apiUrl, { headers: { Authorization: 'Bearer ' + exp.token } });
  assert.equal([401, 403].includes(expResp.status), true);
  await until(() => f.manager.status().publications[0].revokedGrants.some(r => r.id === exp.grantId && r.reason === 'expired'), 'expired grant tombstone archived');
});

test('R17 stopInternal closes gateway even if server.close() throws', options, async t => {
  const f = await fixture(t);
  let gatewayClosed = false;
  f.manager.server = { close: async () => { throw new Error('close boom'); } };
  f.manager.service = { close: async () => {}, metrics: () => null };
  f.manager.gateway = { close: async () => { gatewayClosed = true; }, data: { jobs: [] } };
  await assert.rejects(() => f.manager.stopInternal(), /close boom/);
  assert.equal(gatewayClosed, true);
  assert.equal(f.manager.server, null);
  assert.equal(f.manager.gateway, null);
});

test('Step 1 dailyRequestLimit persists in settings/status, excludes service.json, enforces HTTP 429 without double-counting idempotency, and keeps CLI/Codex blocked', options, async t => {
  const f = await fixture(t);
  f.state.bots.push({
    id: 'codex-bot', name: 'Codex Bot', providerId: 'fixture', model: 'fixture-model',
    harness: 'legacy', agent: { id: 'codex' }, toolsEnabled: true, executionLocation: 'local'
  });
  await assert.rejects(() => f.manager.publish({ botId: 'codex-bot' }), { code: 'CLI_ACP_UNSUPPORTED' });

  await f.manager.configure({ openAIChatEnabled: true });
  const pubId = await f.publish('support');
  await assert.rejects(
    () => f.manager.grant({ publicationId: pubId, name: 'Bad Quota', readOnly: false, requestsPerMinute: 60, dailyRequestLimit: 0 }),
    { code: 'INVALID_ARGUMENT' }
  );
  const friend = await f.manager.grant({ publicationId: pubId, name: 'Friend Quota', readOnly: false, requestsPerMinute: 60, dailyRequestLimit: 2 });
  await f.manager.start();

  const status0 = f.manager.status();
  assert.equal(status0.publications[0].openAIBaseUrl, status0.url + '/v1');
  const grant0 = status0.publications[0].grants.find(g => g.id === friend.grantId);
  assert.equal(grant0.dailyRequestLimit, 2);
  assert.equal(grant0.todayRequests, 0);

  const svcJson = JSON.parse(fs.readFileSync(f.manager.configFile, 'utf8'));
  const svcGrant = svcJson.grants.find(g => g.id === friend.grantId);
  assert.deepEqual(Object.keys(svcGrant).sort(), ['id', 'publicationId', 'requestsPerMinute', 'scopes', 'tokenHash', 'upstream']);

  const r1 = await f.api(friend.token, 'POST', `/v1/bots/${pubId}/requests`, request('daily-q-1', 'FIRST'));
  assert.equal(r1.status, 200);
  const r1Dup = await f.api(friend.token, 'POST', `/v1/bots/${pubId}/requests`, request('daily-q-1', 'FIRST'));
  assert.equal(r1Dup.status, 200);
  assert.equal(r1Dup.body.duplicate, true);
  assert.equal(f.manager.status().publications[0].grants.find(g => g.id === friend.grantId).todayRequests, 1);

  const r2 = await f.api(friend.token, 'POST', `/v1/bots/${pubId}/requests`, request('daily-q-2', 'SECOND'));
  assert.equal(r2.status, 200);
  assert.equal(f.manager.status().publications[0].grants.find(g => g.id === friend.grantId).todayRequests, 2);

  const r3 = await f.api(friend.token, 'POST', `/v1/bots/${pubId}/requests`, request('daily-q-3', 'THIRD'));
  assert.equal(r3.status, 429);

  const reloaded = f.newManager();
  const relGrant = reloaded.status().publications[0].grants.find(g => g.id === friend.grantId);
  assert.equal(relGrant.dailyRequestLimit, 2);
  assert.equal(relGrant.todayRequests, 2);
  await reloaded.close();
});

test('a published Chat API request observes the accepted job without spending the caller limit', options, async t => {
  const f = await fixture(t);
  await f.manager.configure({ openAIChatEnabled: true });
  const model = await f.publish('support');
  const grant = await f.manager.grant({ publicationId: model, name:'Low quota client', readOnly:false, requestsPerMinute:10, dailyRequestLimit:1 });
  await f.manager.start();
  const completion = fetch(f.manager.status().url + '/v1/chat/completions', {
    method:'POST',
    headers:{ authorization:'Bearer ' + grant.token, 'content-type':'application/json' },
    body:JSON.stringify({ model, stream:true, messages:[{role:'user',content:'SLOW_CHAT_OBSERVATION'}] }),
    signal:AbortSignal.timeout(10000)
  });
  for (let attempt=0; !f.slow.length && attempt<200; attempt+=1) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(f.slow.length,1);
  // A held job spans more polls than the caller's minute quota.
  await new Promise(resolve => setTimeout(resolve, 750));
  f.slow[0].respond();
  const response = await completion;
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type'),/^text\/event-stream/);
  const body = await response.text();
  assert.match(body,/SLOW_CHAT_OBSERVATION/);
  assert.match(body,/data: \[DONE\]/);
  assert.equal(f.calls.length,1);
  assert.equal(f.manager.getTodayRequests(grant.grantId),1);
  for (let remaining=9; remaining>0; remaining-=1) {
    const list = await fetch(f.manager.status().url + '/v1/models', {headers:{ authorization:'Bearer '+grant.token }});
    assert.equal(list.status,200);
    await list.text();
  }
  const limited = await fetch(f.manager.status().url + '/v1/models', {headers:{ authorization:'Bearer '+grant.token }});
  assert.equal(limited.status,429);
  await limited.text();
});
