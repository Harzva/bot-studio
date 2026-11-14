'use strict';

// Explicit opt-in. Reads only the selected vendor credential in-process;
// never copies it to the temporary profile or writes it to evidence.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const { BotServiceManager } = require('../src/bot-service-manager');
const profileFile = process.argv[2];
const model = process.argv[3];
const official = /^https:\/\/api\.deepseek\.com\/?(?:(?:v1|anthropic)\/?)?$/;
if (!profileFile || !model || !/^[a-zA-Z0-9_.\/-]+$/.test(model)) {
  process.stderr.write('Usage: node test/published-web-live.cjs <existing-private-config> <Magpie-model>\n');
  process.exit(2);
}

async function main() {
  const stat = fs.lstatSync(profileFile);
  assert(stat.isFile() && !(stat.mode & 0o077) && stat.uid === process.getuid() && stat.size < 1024 * 1024);
  const credentials = JSON.parse(fs.readFileSync(profileFile, 'utf8')).profiles
    .filter(p => p.apiKey && official.test(p.baseUrl));
  assert.equal(credentials.length, 1, 'Expected one existing official DeepSeek connection');
  const { apiKey, baseUrl } = credentials[0];
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'published-web-live-'));
  const bot = { id: 'research', name: 'Research Bot', harness: 'legacy', providerId: 'magpie',
    persona: '你是研究助手。需要事实时使用本轮提供的工具，报告真实来源。' };
  const modelEvents = [], webEvents = [];
  // Private loopback model relay observes only tool names. Auth is the local
  // Magpie gateway identity; the web credential is never passed to the model.
  const modelRelay = http.createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const response = await fetch('http://127.0.0.1:3425/v1/chat/completions', {
        method: 'POST', headers: { Authorization: 'Bearer magpie', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, model, ...(model.startsWith('deepseek/') ? { thinking: { type: 'disabled' } } : {}) }),
        signal: AbortSignal.timeout(50000)
      });
      const payload = await response.json();
      modelEvents.push({ status: response.status, toolNames: (payload.choices?.[0]?.message?.tool_calls || []).map(c => c.function?.name) });
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    } catch (_) { res.writeHead(502); res.end('{}'); }
  });
  const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  let manager, mcp;
  try {
    const modelPort = await listen(modelRelay);
    const reservation = http.createServer();
    const port = await listen(reservation); await close(reservation);
    manager = new BotServiceManager({ home, getState: () => ({ bots: [bot] }), config: { effective: id => id === 'official-web'
      ? { apiKey, baseUrl, source: 'profile' }
      : { apiKey: 'isolated-model-relay', baseUrl: 'http://127.0.0.1:' + modelPort + '/v1', model, source: 'profile' } },
    webFetch: async (url, request) => {
      const response = await fetch(url, request);
      webEvents.push({ endpoint: new URL(url).pathname, status: response.status });
      return response;
    } });
    await manager.configure({ port });
    const pub = (await manager.publish({ botId: bot.id })).publications[0].id;
    const policy = (expectedRevision, names) => manager.setWebPolicy({ publicationId: pub, expectedRevision,
      modelTools: names, directTools: names, profileId: 'official-web' });
    await policy(0, ['web_search','web_read']);
    const chat = await manager.grant({ publicationId: pub, name: 'chat', readOnly: false, requestsPerMinute: 600 });
    const direct = await manager.grant({ publicationId: pub, name: 'tools', directTools: ['web_search','web_read'], requestsPerMinute: 600 });
    const { url } = await manager.start();
    const base = url + '/v1/bots/' + pub;
    const api = async (token, route, body) => {
      const response = await fetch(base + route, { method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(24000),
        headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, data: await response.json() };
    };
    const submit = async (requestId, text) => {
      const start = await api(chat.token, '/requests', { requestId, conversationId: requestId, text });
      assert.equal(start.status, 200);
      for (let i = 0; i < 100; i++) {
        const { data } = await api(chat.token, '/requests/' + start.data.request.id);
        const request = data.request;
        if (!['queued','running'].includes(request.status)) return request;
        await delay(650);
      }
      throw Object.assign(new Error('Original request did not settle'), { code: 'WAIT_TIMEOUT' });
    };
    const read = await submit('read-rfc', '请阅读 https://www.rfc-editor.org/rfc/rfc9110 ，用一句话概括这份文档。');
    const search = await submit('search-rfc', '请搜索定义 HTTP Semantics 的 RFC，告诉我编号并附来源。');
    console.log(JSON.stringify({ model, runs: [read, search].map(r => ({
      id: r.id, status: r.status, code: r.error?.code, text: r.text, sources: r.sources
    })), modelEvents, webEvents }));
    assert.equal(read.status, 'done');
    assert.equal(search.status, 'done');
    assert(read.sources?.some(s => /rfc9110/.test(s.url)));
    assert(search.sources?.some(s => /rfc9110/.test(s.url)));
    assert(modelEvents.some(e => e.toolNames.includes('web_read')));
    assert(modelEvents.some(e => e.toolNames.includes('web_search')));
    const count = modelEvents.length;
    assert.equal((await api(chat.token, '/tools/web_search', { query: 'RFC 9110' })).status, 403);
    assert.equal((await api(direct.token, '/requests', { requestId: 'blocked', conversationId: 'blocked', text: 'hello' })).status, 403);
    const directHttp = await api(direct.token, '/tools/web_search', { query: 'RFC 9110 HTTP Semantics' });
    assert.equal(directHttp.status, 200);
    assert(directHttp.data.sources.some(s => /rfc9110/.test(s.url)));
    const requireService = createRequire(require.resolve('@openbot/bot-service'));
    const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
      '@modelcontextprotocol/sdk/client/index.js','@modelcontextprotocol/sdk/client/streamableHttp.js'
    ].map(name => import(pathToFileURL(requireService.resolve(name)).href)));
    mcp = new Client({ name: 'publication-live-acceptance', version: '1.0.0' });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp/' + pub),
      { requestInit: { headers: { Authorization: 'Bearer ' + direct.token } } }));
    assert.deepEqual((await mcp.listTools()).tools.map(t => t.name), ['web_search','web_read']);
    const directMcp = await mcp.callTool({ name: 'web_read', arguments: { url: 'https://www.rfc-editor.org/rfc/rfc9110' } });
    assert(!directMcp.isError && directMcp.structuredContent.sources.some(s => /rfc9110/.test(s.url)));
    assert.equal(modelEvents.length, count);
    await policy(1, []);
    assert.equal((await api(direct.token, '/tools/web_search', { query: 'RFC 9110' })).status, 401);
    await assert.rejects(mcp.listTools());
    console.log(JSON.stringify({ directRest: directHttp.data.sources.find(s => /rfc9110/.test(s.url)),
      directMcp: directMcp.structuredContent.sources[0], modelCallsDuringDirect: 0, revoked: true, webEvents }));
  } finally {
    await mcp?.close();
    await manager?.close();
    if (modelRelay.listening) await close(modelRelay);
    fs.rmSync(home, { recursive: true, force: true });
  }
}
main().catch(error => {
  process.stderr.write(JSON.stringify({ ok: false, code: error.code || 'LIVE_ACCEPTANCE_FAILED',
    line: error.stack?.split('\n').find(line => line.includes('published-web-live.cjs')) }) + '\n');
  process.exitCode = 1;
});
