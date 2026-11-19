'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createPlatformAccountServer } = require('../src/platform-account-server');
const { createProfileShareStore, PROFILE_SHARE_MAX_BYTES } = require('../src/profile-share-server');
const { loadConfig } = require('../services/platform-account/start.cjs');
const { project } = require('../src/profile-package');
const { defaultProfile } = require('../src/workspace-meta-profile');

const rootRoute = '/v1/profile/shares';
const day = 86_400_000;
const token = () => randomBytes(32).toString('base64url');

function makeProfile(name = 'Fixture Writer') {
  return project({ selection: { scope: 'custom', botIds: ['writer'] }, state: {
    bots: [{ id: 'writer', name, persona: 'Write an outline.', skills: [] }], shared: {},
  }, config: { profiles: [] }, spaces: [], now: 1 });
}

function newShare(overrides = {}) {
  return { id: randomUUID(), token: token(), days: 1, profilePackage: makeProfile(), ...overrides };
}

async function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-share-server-'));
  let clock = 1_900_000_000_000;
  let authority;
  let owner = '12345';
  let serial = 0;
  const identities = new Map();
  const provider = {
    async beginDevice() {
      const deviceCode = 'synthetic-' + ++serial;
      identities.set(deviceCode, owner);
      return { deviceCode, userCode: 'TEST-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 1 };
    },
    async pollDevice({ deviceCode }) {
      return { status: 'authorized', accessToken: deviceCode, scopes: ['read:user'], tokenType: 'bearer', expiresIn: null };
    },
    async identify({ accessToken }) {
      const id = identities.get(accessToken);
      const login = 'fixture' + id;
      return { id, login, displayName: id === '12345' ? 'Fixture publisher' : login };
    },
  };
  async function restart(profileSharing) {
    await authority?.close();
    authority = await createPlatformAccountServer({ directory, provider, now: () => clock, ...options, profileSharing });
  }
  async function request(route, { body, auth, method = body === undefined ? 'GET' : 'POST', headers = {} } = {}) {
    return fetch(authority.url + route, { method, headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(auth ? { authorization: 'Bearer ' + auth } : {}), ...headers,
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async function login(id = '12345') {
    owner = id;
    const start = await request('/v1/auth/github/start', { body: { deviceName: 'Fixture desktop' } });
    assert.equal(start.status, 200);
    const { flowId, flowProof } = await start.json();
    clock += 1001;
    const response = await request('/v1/auth/github/poll', { body: { flowId, flowProof } });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.status, 'authorized');
    return result.token;
  }
  t.after(async () => { await authority?.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await restart(options.profileSharing);
  return { directory, request, restart, login, advance: (ms) => { clock += ms; }, url: () => authority.url };
}

test('share feature is opt-in through the server and launcher', async t => {
  const f = await fixture(t);
  assert.deepEqual(await (await f.request(rootRoute + '/capability')).json(), { enabled: false });
  assert.equal((await f.request(rootRoute)).status, 404);
  assert.equal((await f.request(rootRoute + '/read', { body: newShare() })).status, 404);
  assert.equal((await f.request('/s/' + randomUUID())).status, 404);
  const db = new DatabaseSync(path.join(f.directory, 'platform-account.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'profile_shares'").get(), undefined); }
  finally { db.close(); }
  const wx = path.join(f.directory, 'test-wechat.json');
  fs.writeFileSync(wx, JSON.stringify({ app_id: 'wxsynthetic123456', app_secret: 'syntheticSecretOnly123456' }), { mode: 0o600 });
  const config = path.join(f.directory, 'test-service.json');
  const configured = { enabled: true, public_origin: 'https://wave.sh.cn/openbot-account', trusted_proxy: true,
    port: 14860, data_dir: path.join(f.directory, 'data'), wechat_config_file: wx };
  const write = value => fs.writeFileSync(config, JSON.stringify(value), { mode: 0o600 });
  write(configured);
  assert.equal(loadConfig(config).profileSharing, false);
  write({ ...configured, profile_sharing: true });
  assert.equal(loadConfig(config).profileSharing, true);
  write({ ...configured, profile_sharing: 'true' });
  assert.throws(() => loadConfig(config), /invalid service configuration/);
});

test('create and list are authenticated, replay-safe and scoped to the owner', async t => {
  const f = await fixture(t, { profileSharing: true });
  const input = newShare({ days: 7 });
  const unauthorized = await f.request(rootRoute + '/create', { body: input });
  assert.equal(unauthorized.status, 401);
  assert.equal((await f.request(rootRoute)).status, 401);
  assert.deepEqual(await (await f.request(rootRoute + '/capability')).json(), { enabled: true });
  const owner = await f.login();
  const other = await f.login('98765');
  const create = (body, auth = owner) => f.request(rootRoute + '/create', { body, auth });
  const results = await Promise.all([create(input), create(input)]);
  assert.deepEqual(results.map(response => response.status), [200, 200]);
  const [created, replayed] = await Promise.all(results.map(response => response.json()));
  assert.deepEqual(created, replayed);
  assert.deepEqual(Object.keys(created.share), ['id', 'createdAt', 'expiresAt', 'publisherName', 'summary']);
  assert.equal(created.share.publisherName, 'Fixture publisher');
  assert.equal(created.share.expiresAt - created.share.createdAt, 7 * day);
  assert.equal(created.share.summary.bots, 1);
  const retry = structuredClone(input);
  retry.profilePackage.profile.exportedAt++;
  assert.deepEqual(await (await create(retry)).json(), created);
  for (const conflict of [{ ...input, token: token() }, { ...input, days: 30 }, { ...input, profilePackage: makeProfile('Changed') }]) {
    const rejected = await create(conflict);
    assert.equal(rejected.status, 409);
    assert.deepEqual(await rejected.json(), { error: 'profile_share_conflict' });
  }
  assert.equal((await create(input, other)).status, 409);
  assert.deepEqual(await (await f.request(rootRoute, { auth: owner })).json(), {
    shares: [{ ...created.share, botNames: ['Fixture Writer'], workspaceNames: [] }],
  });
  assert.deepEqual(await (await f.request(rootRoute, { auth: other })).json(), { shares: [] });
  const otherShare = await (await create(newShare(), other)).json();
  assert.equal(otherShare.share.publisherName, 'Bot Studio 用户');
  assert.equal(JSON.stringify(otherShare).includes('fixture98765'), false);
  assert.equal((await create(newShare({ publisherName: 'unverified override' }))).status, 400);
  const db = new DatabaseSync(path.join(f.directory, 'platform-account.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT token_digest, payload FROM profile_shares WHERE id = ?').get(input.id);
    assert.equal(row.token_digest, createHash('sha256').update(input.token).digest('hex'));
    assert.equal(row.payload.includes(input.token), false);
  } finally { db.close(); }
});

test('recipients can read with the link token until exact expiry or explicit revocation across restarts', async t => {
  const f = await fixture(t, { profileSharing: true });
  const owner = await f.login();
  const other = await f.login('98765');
  const opened = newShare();
  const retiring = newShare();
  const create = body => f.request(rootRoute + '/create', { body, auth: owner });
  const revoke = (id, auth = owner) => f.request(rootRoute + '/revoke', { body: { id }, auth });
  const read = ({ id, token }) => f.request(rootRoute + '/read', { body: { id, token } });
  const created = await create(opened);
  assert.equal(created.status, 200);
  assert.equal((await create(retiring)).status, 200);
  const recorded = await created.json();
  assert.equal(recorded.share.expiresAt - recorded.share.createdAt, day);
  await f.restart(false);
  assert.equal((await read(opened)).status, 404);
  await f.restart(true);
  const readBack = await read(opened);
  assert.equal(readBack.status, 200);
  assert.equal(readBack.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await readBack.json(), { ...recorded, profilePackage: opened.profilePackage });
  for (const invalid of [{ ...opened, token: token() }, { ...opened, id: randomUUID() }]) {
    const result = await read(invalid);
    assert.equal(result.status, 404);
    assert.deepEqual(await result.json(), { error: 'profile_share_unavailable' });
  }
  assert.equal((await revoke(retiring.id, other)).status, 404);
  assert.equal(await (await revoke(retiring.id)).text(), '{"ok":true}');
  assert.equal((await revoke(retiring.id)).status, 200);
  assert.equal((await read(retiring)).status, 404);
  assert.equal((await create(retiring)).status, 410);
  f.advance(day - 1);
  assert.equal((await read(opened)).status, 200);
  f.advance(1);
  assert.equal((await read(opened)).status, 404);
  assert.equal((await create(opened)).status, 410);
  await f.restart(true);
  assert.deepEqual(await (await f.request(rootRoute, { auth: owner })).json(), { shares: [] });
  const db = new DatabaseSync(path.join(f.directory, 'platform-account.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM profile_shares WHERE payload IS NULL AND payload_bytes = 0
      AND json_extract(summary, '$.publisherName') IS NULL AND json_extract(summary, '$.botNames') IS NULL`).get().n, 2);
  }
  finally { db.close(); }
});

test('publish validates portable content and limits request bytes while keeping the legacy account limit', async t => {
  const f = await fixture(t, { profileSharing: true });
  const owner = await f.login();
  const create = body => f.request(rootRoute + '/create', { body, auth: owner });
  const unauthorizedFields = newShare();
  unauthorizedFields.profilePackage.profile.bots[0].messages = [{ text: 'fixture message' }];
  const privateText = newShare();
  privateText.profilePackage.profile.bots[0].persona = 'API_KEY=syntheticprivatevalue';
  const privatePath = newShare();
  privatePath.profilePackage.profile.bots[0].persona = 'Use /Volumes/fixture/workspace';
  const shareToken = newShare();
  shareToken.profilePackage.profile.bots[0].persona = shareToken.token;
  const safeRedactionPlaceholder = newShare();
  safeRedactionPlaceholder.profilePackage.profile.bots[0].persona = 'api_key = [REDACTED]';
  assert.equal((await create(safeRedactionPlaceholder)).status, 200);
  for (const input of [unauthorizedFields, privateText, privatePath, shareToken, newShare({ days: '7' }), newShare({ token: 'bad' })]) {
    const invalid = await create(input);
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.text()).includes('syntheticprivatevalue'), false);
  }
  const largeProfile = makeProfile();
  const template = largeProfile.profile.bots.pop();
  const portableBytes = () => Buffer.byteLength(JSON.stringify(largeProfile));
  for (let remaining = PROFILE_SHARE_MAX_BYTES - portableBytes(); remaining >= 0; remaining = PROFILE_SHARE_MAX_BYTES - portableBytes()) {
    largeProfile.profile.bots.push({ ...template, id: 'writer-' + largeProfile.profile.bots.length,
      persona: 'x'.repeat(Math.min(7_500, remaining + 1)) });
  }
  assert.ok(portableBytes() > PROFILE_SHARE_MAX_BYTES && portableBytes() < PROFILE_SHARE_MAX_BYTES + 1_024);
  const tooLarge = await create(newShare({ profilePackage: largeProfile }));
  assert.equal(tooLarge.status, 413);
  assert.deepEqual(await tooLarge.json(), { error: 'profile_share_too_large' });
  // Send only the headers so a prompt 413 is not raced by an oversized body write.
  const rejectDeclaredLength = (route, length) => new Promise((resolve, reject) => {
    const req = http.request(f.url() + route, { method: 'POST', headers: { authorization: 'Bearer ' + owner,
      'content-type': 'application/json', 'content-length': length } }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(await rejectDeclaredLength(rootRoute + '/create', PROFILE_SHARE_MAX_BYTES + 4097), 413);
  assert.equal(await rejectDeclaredLength('/v1/sync/write', 400_000), 413);
  assert.equal((await f.request(rootRoute + '/read', { body: { id: randomUUID(), token: token(), oversized: 'x'.repeat(1024) } })).status, 413);
  assert.equal((await f.request(rootRoute + '/read?token=example', { body: { id: randomUUID(), token: token() } })).status, 400);
  assert.equal((await f.request(rootRoute + '/read', { method: 'GET' })).status, 405);
});

test('storage quotas reject the next active share and release room on revoke', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=ON; CREATE TABLE accounts(id TEXT PRIMARY KEY) STRICT; INSERT INTO accounts VALUES (\'owner\')');
    const fail = (status, code) => { throw Object.assign(new Error(code), { status }); };
    const store = createProfileShareStore(db, { now: () => 1_900_000_000_000, fail });
    const shares = Array.from({ length: 30 }, () => newShare());
    for (const share of shares) store.create('owner', share);
    assert.throws(() => store.create('owner', newShare()), { status: 429, message: 'profile_share_quota' });
    assert.equal(store.list('owner').shares.length, 30);
    store.revoke('owner', { id: shares[0].id });
    assert.ok(store.create('owner', newShare()).share.id);
    assert.equal(store.list('owner').shares.length, 30);
  } finally { db.close(); }
});

test('publisher evidence and list summaries are bounded, privacy-filtered and additive', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=ON; CREATE TABLE accounts(id TEXT PRIMARY KEY) STRICT; INSERT INTO accounts VALUES (\'owner\')');
    const fail = (status, code) => { throw Object.assign(new Error(code), { status }); };
    const store = createProfileShareStore(db, { now: () => 1_900_000_000_000, fail });
    const profilePackage = makeProfile();
    const template = profilePackage.profile.bots[0];
    for (let index = 2; index <= 4; index++) {
      profilePackage.profile.bots.push({ ...template, id: 'writer-' + index, name: 'Writer ' + index });
    }
    profilePackage.workspaces = Array.from({ length: 4 }, (_, index) => ({ id: 'workspace-' + index,
      name: '工作空间'.repeat(30), leaderBotId: 'writer', members: [{ botId: 'writer' }], profile: defaultProfile(), bindings: {} }));
    const input = newShare({ profilePackage });
    const { share } = store.create('owner', input, { displayName: 'member@fixture.invalid', login: 'account' });
    assert.equal(share.publisherName, 'Bot Studio 用户');
    assert.equal(Object.hasOwn(share, 'botNames'), false);
    assert.equal(Object.hasOwn(store.read(input).share, 'workspaceNames'), false);
    const [listed] = store.list('owner').shares;
    assert.deepEqual(listed.botNames, ['Fixture Writer', 'Writer 2', 'Writer 3']);
    assert.equal(listed.workspaceNames.length, 3);
    assert.ok(listed.workspaceNames.every(name => name.length === 64));
    assert.deepEqual(listed.summary, share.summary);

    // Existing summary rows containing only counts remain readable.
    db.prepare('UPDATE profile_shares SET summary = ? WHERE id = ?').run(JSON.stringify(share.summary), input.id);
    const [legacy] = store.list('owner').shares;
    assert.deepEqual(legacy, { ...share, botNames: [], workspaceNames: [] });
  } finally { db.close(); }
});

test('landing page honors the configured host and prefix and exposes no Profile data', async t => {
  const host = 'profiles.example.test';
  const prefix = '/account';
  const f = await fixture(t, { profileSharing: true, trustedProxy: true,
    wechat: { publicOrigin: 'https://' + host + prefix, appId: 'fixture', exchange: async () => ({ openid: 'fixture' }) } });
  const id = randomUUID();
  const raw = async (route, overrides = {}) => new Promise((resolve, reject) => {
    const req = http.request(f.url() + route, { method: overrides.method || 'GET',
      headers: { host: overrides.host || host, 'sec-fetch-site': 'cross-site' } }, res => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', data => { body += data; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
  const pathname = prefix + '/s/' + id;
  const page = await raw(pathname);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /script-src 'sha256-.*'; style-src 'sha256-/);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal(page.headers['x-robots-tag'], 'noindex, nofollow, noarchive');
  assert.match(page.body, /location\.hash/);
  assert.match(page.body, /navigator\.clipboard\.writeText/);
  assert.doesNotMatch(page.body, new RegExp(id));
  assert.equal((await raw(pathname, { method: 'HEAD' })).body, '');
  assert.equal((await raw(pathname, { host: 'wrong.example.test' })).status, 403);
  assert.equal((await raw('/s/' + id)).status, 404);
  assert.equal((await raw(prefix + rootRoute + '/read')).status, 403, 'browser API guard remains active');
});
