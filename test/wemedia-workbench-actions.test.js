'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');
const { validateExtraSchema } = require('../src/tools');
const { createWemediaWorkbenchActions } = require('../src/wemedia-workbench-actions');

const fixtureCookie = 'dsh-auth-fixture=not-a-real-owner-cookie.12345';

function privateFile(t) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'wemedia-actions-test-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  return path.join(temporary, 'wemedia-actions.json');
}

function save(file, config) {
  fs.writeFileSync(file, JSON.stringify({ version: 1, botId: 'grok-wemediabot', ...config }), { mode: 0o600 });
}

function writeJson(response, value) {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

async function listen(t, handler) {
  const server = http.createServer(handler);
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { port: server.address().port, cookie: fixtureCookie };
}

test('reads only private local credentials and changes the binding revision after rotation', (t) => {
  const file = privateFile(t);
  const service = createWemediaWorkbenchActions({ file });
  assert.equal(service.read(), null);
  save(file, { harzva: { port: 18745, cookie: fixtureCookie } });
  const view = service.read();
  assert.equal(view.botId, 'grok-wemediabot');
  assert.equal(view.panels.length, 1);
  assert.doesNotThrow(() => validateExtraSchema(view.panels[0].actions[0].inputSchema));
  assert.equal(JSON.stringify(view).includes(fixtureCookie), false);
  save(file, { harzva: { port: 18745, cookie: fixtureCookie + 'changed' } });
  assert.notEqual(view.revision, service.read().revision);
  fs.chmodSync(file, 0o644);
  assert.throws(() => service.read(), { code: 'WEMEDIA_BINDING_INVALID' });
  fs.chmodSync(file, 0o600);
  fs.renameSync(file, file + '.old');
  fs.symlinkSync(file + '.old', file);
  assert.throws(() => service.read(), { code: 'WEMEDIA_BINDING_INVALID' });
});

test('only the two registered actions use authorized local endpoints and project bounded metadata', async (t) => {
  const file = privateFile(t);
  const rootLabel = 'SanDisk · BotStudio 视频工坊';
  const libraryItem = { itemId: 'library:' + 'a'.repeat(64), rootLabel, readOnly: true, title: '样片', kind: 'video', bytes: 172 };
  const calls = [];
  const harzva = await listen(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    calls.push({ method: request.method, url: request.url, authenticated: request.headers.cookie === fixtureCookie, input });
    writeJson(response, {
      type: 'server-response', rpcId: input.rpcId,
      result: { ok: true, value: { ok: true, value: {
        items: [{ ...libraryItem, privatePath: '/Users/root/secret' }, { ...libraryItem, rootLabel: 'Other' }],
      } } },
    });
  });
  const mediaDesk = await listen(t, (request, response) => {
    calls.push({ method: request.method, url: request.url, authenticated: request.headers.cookie === fixtureCookie });
    writeJson(response, { state: { items: [
      { id: 'sample_1', title: '办公选题', status: 'idea', kind: 'image', sample: true, body: 'private draft' },
      { id: 'sample_2', title: '办公草稿', status: 'draft', kind: 'image', sample: true },
      { id: 'sample_3', title: '旅游选题', status: 'idea', kind: 'image', sample: true },
    ] } });
  });
  save(file, { harzva, mediaDesk });
  const actions = createWemediaWorkbenchActions({ file }).read();
  const harzvaPanel = 'wemedia-harzva/materials';
  const mediaDeskPanel = 'wemedia-community/ideas';
  await assert.rejects(actions.execute(harzvaPanel, 'channel_start_action', {}), { code: 'DSH_WORKBENCH_ACTION_UNAVAILABLE' });
  await assert.rejects(actions.execute(harzvaPanel, 'list_materials', { query: 'foo', root: 'elsewhere' }), { code: 'BAD_ARGS' });
  await assert.rejects(actions.execute(mediaDeskPanel, 'list_ideas', { limit: 200 }), { code: 'BAD_ARGS' });
  assert.equal(calls.length, 0);
  const materials = await actions.execute(harzvaPanel, 'list_materials', { query: '样片', kind: 'video', limit: 3 });
  assert.deepEqual(materials, { root: rootLabel, items: [{ itemId: libraryItem.itemId, title: '样片', kind: 'video', bytes: 172 }], hasMore: false, partial: false });
  assert.deepEqual(calls[0], { method: 'POST', url: '/api/wemedia/request', authenticated: true, input: {
    type: 'client-request', rpcId: calls[0].input.rpcId, method: 'wemedia/request',
    payload: { args: { request: { operation: 'library_list', pageSize: 3, query: '样片', kind: 'video' } } },
  } });
  const ideas = await actions.execute(mediaDeskPanel, 'list_ideas', { query: '办公' });
  assert.deepEqual(ideas, { total: 1, items: [{ id: 'sample_1', title: '办公选题', kind: 'image', sample: true }] });
  assert.deepEqual(calls[1], { method: 'GET', url: '/media-desk/state', authenticated: true });
});

test('reports denied logins and never follows a redirect with owner credentials', async (t) => {
  const file = privateFile(t);
  let calls = 0;
  let status = 401;
  const mediaDesk = await listen(t, (_, response) => {
    calls += 1;
    response.writeHead(status, { location: '/another-endpoint' });
    response.end();
  });
  save(file, { mediaDesk });
  const actions = createWemediaWorkbenchActions({ file }).read();
  await assert.rejects(actions.execute('wemedia-community/ideas', 'list_ideas', {}), { code: 'WEMEDIA_AUTH_REQUIRED' });
  status = 302;
  await assert.rejects(actions.execute('wemedia-community/ideas', 'list_ideas', {}), { code: 'WEMEDIA_RESPONSE_INVALID' });
  assert.equal(calls, 2);
});

test('does not project reflected credentials in display text or identifiers', async (t) => {
  const file = privateFile(t);
  const component = 'syntheticCredentialPayloadForFixture';
  const rawCookieValue = `v1.${component}.fixtureSignature`;
  const otherCookie = 'dsh-auth-another=fixtureCookieFromAnotherSession';
  const mediaDesk = await listen(t, (_, response) => {
    writeJson(response, { state: { items: [
      { id: 'normal-id', title: '长'.repeat(230) + rawCookieValue, status: 'idea', kind: otherCookie },
      { id: component, title: 'Projected identifier contains the credential', status: 'idea', kind: 'image' },
      { id: 'seed_1', title: '正常素材', status: 'idea', kind: 'image', sample: true },
    ] } });
  });
  save(file, { mediaDesk: { ...mediaDesk, cookie: 'dsh-auth-fixture=' + rawCookieValue } });
  const actions = createWemediaWorkbenchActions({ file }).read();
  assert.deepEqual(await actions.execute('wemedia-community/ideas', 'list_ideas', {}), { total: 2, items: [
    { id: 'normal-id', title: '[已隐藏登录凭据]', kind: '[已隐藏登录凭据]', sample: false },
    { id: 'seed_1', title: '正常素材', kind: 'image', sample: true },
  ] });
});
