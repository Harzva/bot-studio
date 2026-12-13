'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createPlatformAccountServer } = require('../src/platform-account-server');
const { SCHEMA, TRANSCRIPT_SHARE_MAX_BYTES } = require('../src/transcript-share');
const { project } = require('../src/profile-package');
const { loadConfig } = require('../services/platform-account/start.cjs');

const route = '/v1/transcript/shares';
const profileRoute = '/v1/profile/shares';
const oneDay = 86_400_000;
const token = () => randomBytes(32).toString('base64url');
const sample = () => ({ schema: SCHEMA, botName: '稿件助手', messages: [
  { role: 'user', text: '能整理这三点吗？' },
  { role: 'bot', text: '当然。\n1. 范围\n2. 核对\n3. 交付' },
] });
const newShare = () => ({ id: randomUUID(), token: token(), days: 1, transcript: sample() });

async function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-share-server-'));
  let clock = 1_900_000_000_000;
  let authority;
  const now = () => clock;
  async function start() {
    await authority?.close();
    authority = await createPlatformAccountServer({ directory, now, ...options });
  }
  const database = () => new DatabaseSync(path.join(directory, 'platform-account.sqlite'));
  // Device/session rows model a completed login while keeping all tests offline.
  function account() {
    const accountId = randomUUID(), deviceId = randomUUID(), key = token();
    const db = database();
    try {
      db.prepare('INSERT INTO accounts (id, display_name, login) VALUES (?, ?, ?)').run(accountId, 'Fixture user', 'fixture');
      db.prepare('INSERT INTO devices (id, owner, name, created_at) VALUES (?, ?, ?, ?)').run(deviceId, accountId, 'Fixture device', clock);
      db.prepare('INSERT INTO sessions (digest, device_id, expires_at) VALUES (?, ?, ?)')
        .run(createHash('sha256').update(key).digest('hex'), deviceId, clock + 31 * oneDay);
    } finally { db.close(); }
    return key;
  }
  function request(pathname, { headers = {}, body, auth, method = body ? 'POST' : 'GET' } = {}) {
    return fetch(authority.url + pathname, { method, headers: { ...headers,
      ...(body ? { 'content-type': 'application/json' } : {}), ...(auth ? { authorization: 'Bearer ' + auth } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
  }
  t.after(async () => { await authority?.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await start();
  return { directory, database, account, request, start, url: () => authority.url, advance: delta => { clock += delta; } };
}

test('deployed conversations have an independent opt-in and no disabled table', async t => {
  const f = await fixture(t, { profileSharing: true });
  assert.deepEqual(await (await f.request(route + '/capability')).json(), { enabled: false });
  assert.deepEqual(await (await f.request(profileRoute + '/capability')).json(), { enabled: true });
  assert.equal((await f.request(route + '/create', { body: newShare(), auth: f.account() })).status, 404);
  assert.equal((await f.request('/t/' + randomUUID())).status, 404);
  const db = f.database();
  try { assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'transcript_shares'").get(), undefined); }
  finally { db.close(); }
  const wx = path.join(f.directory, 'test-wechat.json');
  fs.writeFileSync(wx, JSON.stringify({ app_id: 'wxsynthetic123456', app_secret: 'syntheticSecretOnly123456' }), { mode: 0o600 });
  const config = path.join(f.directory, 'test-service.json');
  const base = { enabled: true, public_origin: 'https://wave.sh.cn/openbot-account', trusted_proxy: true,
    port: 14860, data_dir: path.join(f.directory, 'data'), wechat_config_file: wx, profile_sharing: true };
  const write = value => fs.writeFileSync(config, JSON.stringify(value), { mode: 0o600 });
  write(base);
  assert.equal(loadConfig(config).transcriptSharing, false);
  write({ ...base, transcript_sharing: true });
  assert.equal(loadConfig(config).transcriptSharing, true);
  write({ ...base, transcript_sharing: 'true' });
  assert.throws(() => loadConfig(config), /invalid service configuration/);
});

test('transcript uses immutable snapshots, separate share kinds, owner revocation and exact deadline', async t => {
  const f = await fixture(t, { transcriptSharing: true, profileSharing: true });
  const author = f.account(), other = f.account();
  const input = newShare();
  const create = (body = input, auth = author) => f.request(route + '/create', { body, auth });
  const read = ({ id, token, ...rest } = input) => f.request(route + '/read', { body: { id, token }, ...rest });
  const revoke = (id, auth = author) => f.request(route + '/revoke', { body: { id }, auth });
  const list = auth => f.request(route, { auth });
  assert.deepEqual(await (await f.request(route + '/capability')).json(), { enabled: true });
  assert.equal((await create(input, '')).status, 401);
  const first = await create();
  assert.equal(first.status, 200);
  const { share } = await first.json();
  assert.deepEqual(share.summary, { botName: '稿件助手', messageCount: 2 });
  assert.equal(share.expiresAt - share.createdAt, oneDay);
  assert.deepEqual(await (await create()).json(), { share });
  assert.equal((await create(input, other)).status, 409);
  const changed = structuredClone(input);
  changed.transcript.messages[1].text = '编辑后的对话';
  assert.equal((await create(changed)).status, 409);
  assert.equal((await list('')).status, 401);
  assert.deepEqual(await (await list(author)).json(), { shares: [share] });
  assert.deepEqual(await (await list(other)).json(), { shares: [] });
  const profilePackage = project({ selection: { scope: 'custom', botIds: ['writer'] }, state: {
    bots: [{ id: 'writer', name: '写稿助手', persona: '只问一件事。', skills: [] }], shared: {},
  }, config: { profiles: [] }, spaces: [] });
  const otherKind = await f.request(profileRoute + '/create', { body: { id: input.id, token: input.token, days: 7, profilePackage }, auth: author });
  assert.equal(otherKind.status, 200);
  const retired = newShare();
  assert.equal((await create(retired)).status, 200);
  await f.start();
  const reopened = await read();
  assert.equal(reopened.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await reopened.json(), { share, transcript: input.transcript });
  assert.equal((await revoke(retired.id, other)).status, 404);
  assert.deepEqual(await (await revoke(retired.id)).json(), { ok: true });
  assert.equal((await create(retired)).status, 410);
  for (const bad of [{ id: input.id, token: token() }, { id: randomUUID(), token: token() }, retired]) {
    const result = await read(bad);
    assert.equal(result.status, 404);
    assert.deepEqual(await result.json(), { error: 'transcript_share_unavailable' });
  }
  f.advance(oneDay - 1);
  assert.equal((await read()).status, 200);
  f.advance(1);
  assert.equal((await read()).status, 404);
  const kept = await f.request(profileRoute + '/read', { body: { id: input.id, token: input.token } });
  assert.equal(kept.status, 200);
  assert.deepEqual((await kept.json()).profilePackage, profilePackage);
  await f.start();
  assert.deepEqual(await (await list(author)).json(), { shares: [] });
  const db = f.database();
  try {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM transcript_shares WHERE payload IS NULL AND payload_bytes = 0
      AND json_extract(summary, '$.botName') IS NULL`).get().n, 2);
    assert.ok(db.prepare('SELECT token_digest FROM transcript_shares WHERE id = ?').get(input.id).token_digest ===
      createHash('sha256').update(input.token).digest('hex'));
  } finally { db.close(); }
});

test('blocks unselected fields, role injection and oversized snapshots while reading only same-origin browser requests', async t => {
  const f = await fixture(t, { transcriptSharing: true });
  const auth = f.account(), input = newShare();
  const create = body => f.request(route + '/create', { body, auth });
  const body = { id: input.id, token: input.token };
  const visible = '<img src=x onerror="window.executed=1">\n工作完成。';
  input.transcript.messages[1].text = visible + '\n<think>not shared</think>';
  assert.equal((await create(input)).status, 200);
  const sameOrigin = { origin: f.url(), 'sec-fetch-site': 'same-origin' };
  const result = await f.request(route + '/read', { headers: sameOrigin, body });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).transcript.messages[1].text, visible);
  for (const headers of [{ ...sameOrigin, origin: 'https://not-the-share-origin.invalid' },
    { ...sameOrigin, 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-origin' }]) {
    assert.equal((await f.request(route + '/read', { headers, body })).status, 403);
  }
  assert.equal((await f.request(profileRoute + '/read', { headers: sameOrigin, body })).status, 403);
  assert.equal((await f.request(route + '/create', { headers: sameOrigin, body: input, auth })).status, 403);
  assert.equal((await f.request(route, { headers: sameOrigin, auth })).status, 403);
  assert.equal((await f.request(route + '/read', { headers: sameOrigin, method: 'OPTIONS' })).status, 403);
  const hidden = newShare();
  hidden.transcript.messages[1].tool = 'read_file';
  const invalidRole = newShare();
  invalidRole.transcript.messages[0].role = 'system';
  assert.equal((await create(hidden)).status, 400);
  assert.equal((await create(invalidRole)).status, 400);
  const oversized = newShare();
  oversized.transcript.messages[1].text = 'x'.repeat(TRANSCRIPT_SHARE_MAX_BYTES + 1);
  const tooLarge = await create(oversized);
  assert.equal(tooLarge.status, 413);
  assert.deepEqual(await tooLarge.json(), { error: 'transcript_share_too_large' });
  const embeddedToken = newShare();
  embeddedToken.transcript.messages[0].text = embeddedToken.token;
  assert.equal((await create(embeddedToken)).status, 400);
});

test('proxied landing renders a bounded template and accepts exact configured host and HTTPS origin', async t => {
  const host = 'transcripts.example.test', prefix = '/account';
  const f = await fixture(t, { transcriptSharing: true, trustedProxy: true,
    wechat: { publicOrigin: 'https://' + host + prefix, appId: 'fixture', exchange: async () => ({ openid: 'fixture' }) } });
  const id = randomUUID();
  const raw = (pathname, { method = 'GET', origin, body, expectedHost = host } = {}) => new Promise((resolve, reject) => {
    const json = body ? JSON.stringify(body) : undefined;
    const req = http.request(f.url() + pathname, { method, headers: { host: expectedHost,
      'sec-fetch-site': body ? 'same-origin' : 'cross-site', ...(origin ? { origin } : {}),
      ...(json ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) } : {}),
    } }, res => {
      res.setEncoding('utf8');
      let content = '';
      res.on('data', data => { content += data; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, content }));
    });
    req.on('error', reject);
    req.end(json);
  });
  const target = prefix + '/t/' + id;
  const landing = await raw(target);
  assert.equal(landing.status, 200);
  assert.equal(landing.headers['cache-control'], 'no-store');
  assert.equal(landing.headers['referrer-policy'], 'no-referrer');
  assert.match(landing.headers['content-security-policy'], /connect-src 'self'/);
  assert.equal(landing.headers['x-robots-tag'], 'noindex, nofollow, noarchive');
  assert.equal(landing.content.includes(id), false);
  assert.match(landing.content, /text\.textContent = message\.text/);
  assert.equal((await raw(target, { method: 'HEAD' })).content, '');
  assert.equal((await raw('/t/' + id)).status, 404);
  assert.equal((await raw(target, { expectedHost: 'other.example.test' })).status, 403);
  const args = { method: 'POST', origin: 'https://' + host, body: { id, token: token() } };
  assert.equal((await raw(prefix + route + '/read', args)).status, 404);
  assert.equal((await raw(prefix + route + '/read', { ...args, origin: 'http://' + host })).status, 403);
  assert.equal((await raw(prefix + route + '/read?x=y', args)).status, 403);
});
