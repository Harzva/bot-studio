'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createGuestRoomStore } = require('../src/guest-room-store');
const { createGuestRoomHttp, GUEST_ROOM_HTTP_BASE } = require('../src/guest-room-http');

const token = () => randomBytes(32).toString('base64url');
const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };

async function fixture(t, configuredOrigin) {
  const db = new DatabaseSync(':memory:');
  const ownerId = randomUUID(), ownerToken = token(), address = '127.0.0.1';
  let clock = 1700000000000;
  const now = () => clock;
  db.exec('CREATE TABLE accounts (id TEXT PRIMARY KEY) STRICT; PRAGMA foreign_keys = ON;');
  db.prepare('INSERT INTO accounts (id) VALUES (?)').run(ownerId);
  const store = createGuestRoomStore(db, { now, fail });
  const charges = [];
  const publicPrefix = '/authority';
  function respond(res, statusCode, value) {
    res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
    res.end(JSON.stringify(value));
  }
  const adapter = createGuestRoomHttp({ store, now, fail, respond,
    requireSession(req) {
      if (req.headers.authorization !== 'Bearer ' + ownerToken) fail(401, 'unauthorized');
      return { owner: ownerId };
    },
    async readJson(req, maxBytes) {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > maxBytes) fail(413, 'body_too_large');
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks));
    },
    charge(key, limit) { charges.push({ key, limit }); },
  });
  let publicOrigin = configuredOrigin;
  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url.startsWith(publicPrefix + '/')) fail(404, 'not_found');
      const pathname = req.url.slice(publicPrefix.length);
      if ((req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) &&
          !adapter.acceptsBrowser(req, pathname, publicOrigin)) fail(403, 'origin_not_allowed');
      await adapter.handle(req, res, { pathname, publicOrigin, publicPrefix, address });
    } catch (error) {
      respond(res, error.status || 500, { error: error.code || 'server_error' });
    }
  });
  await new Promise(resolve => server.listen(0, address, resolve));
  const { port } = server.address();
  publicOrigin ||= `http://${address}:${port}`;
  const host = new URL(publicOrigin).host;
  t.after(() => new Promise(resolve => {
    server.close(() => { db.close(); resolve(); });
    server.closeAllConnections();
  }));

  function request(action, body, headers = {}, method = 'POST') {
    const data = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request({ host: address, port, path: publicPrefix + GUEST_ROOM_HTTP_BASE + '/' + action,
        method, headers: { Host: host, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(chunks)) }));
      });
      req.on('error', reject);
      req.end(data);
    });
  }
  const account = { Authorization: 'Bearer ' + ownerToken };
  const browser = { Origin: publicOrigin, 'Sec-Fetch-Site': 'same-origin' };
  async function create(title = 'Guest chat') {
    const result = await request('create', { kind: 'chat', title, displayName: 'Owner', operationId: randomUUID() }, account);
    assert.equal(result.status, 200);
    return result.body.room;
  }
  async function invite(roomId, role = 'member') {
    const input = { roomId, inviteId: randomUUID(), token: token() };
    const result = await request('invite', { ...input, role, hours: 1, operationId: randomUUID() }, account);
    assert.equal(result.status, 200);
    assert.ok(!JSON.stringify(result.body).includes(input.token));
    return { ...input, sessionToken: token(), displayName: 'Guest', operationId: randomUUID() };
  }
  const redeem = input => request('redeem', input, browser);
  return { request, create, invite, redeem, account, browser, charges, publicPrefix,
    advance(ms) { clock += ms; } };
}

test('owner routes keep bearer authority and browser redemption sets a scoped cookie', async t => {
  const f = await fixture(t, 'https://rooms.example.test');
  const room = await f.create();
  const input = await f.invite(room.id, 'spectator');
  assert.equal((await f.request('redeem', input, f.account)).status, 403);
  assert.equal((await f.request('redeem', input, { ...f.browser, Origin: 'https://elsewhere.example.test' })).status, 403);
  assert.equal((await f.request('redeem', input, { ...f.browser, 'Sec-Fetch-Site': 'same-site' })).status, 403);
  assert.equal((await f.request('redeem', input, { ...f.browser, Host: 'elsewhere.example.test' })).status, 403);
  assert.equal((await f.request('redeem', input, { ...f.browser, ...f.account })).status, 403);
  const first = await f.redeem(input);
  assert.equal(first.status, 200);
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.deepEqual(first.headers['set-cookie'], [
    `__Secure-openbot-room-${room.id}=${input.sessionToken}; Path=${f.publicPrefix}/v1/rooms/; Max-Age=604800; HttpOnly; SameSite=Strict; Secure`,
  ]);
  assert.ok(!JSON.stringify(first.body).includes(input.sessionToken));
  assert.ok(!JSON.stringify(first.body).includes(input.token));
  const retry = await f.request('redeem', input, { Origin: f.browser.Origin });
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body, first.body);
  assert.deepEqual(retry.headers['set-cookie'], first.headers['set-cookie']);

  const cookie = first.headers['set-cookie'][0].split(';')[0];
  const guest = { ...f.browser, Cookie: cookie };
  assert.equal((await f.request('details', { roomId: room.id }, guest)).body.member.role, 'spectator');
  assert.equal((await f.request('send', { roomId: room.id, operationId: randomUUID(), text: 'Hello' }, guest)).status, 403);
  assert.equal((await f.request('revoke/member', { roomId: room.id, memberId: first.body.member.id, operationId: randomUUID() }, guest)).status, 403);
  assert.equal((await f.request('details', { roomId: room.id }, f.account)).body.member.role, 'owner');
  assert.equal((await f.request('details', { roomId: room.id }, { ...f.account, Cookie: cookie })).status, 403);
  assert.equal((await f.request('details', { roomId: room.id }, { Cookie: cookie })).status, 401);
  assert.equal((await f.request('details', { roomId: room.id }, { ...guest, Cookie: cookie + '; ' + cookie })).status, 401);
  assert.equal((await f.request('details', { roomId: room.id }, guest, 'GET')).status, 403);
  assert.equal((await f.request('details?replay=1', { roomId: room.id }, guest)).status, 403);
  assert.ok(f.charges.some(row => row.key.startsWith('rooms:/v1/rooms/invite:account:') && row.limit > 0));
  assert.ok(f.charges.every(row => !row.key.includes(input.token) && !row.key.includes(input.sessionToken)));
});

test('loopback guest resumes only its own room, loses access on revoke, and cannot redeem again', async t => {
  const f = await fixture(t);
  const room = await f.create(), other = await f.create('Other chat');
  const send = (text, actor = f.account) => f.request('send', { roomId: room.id, operationId: randomUUID(), text }, actor);
  assert.equal((await send('Before guest joined')).status, 200);
  const input = await f.invite(room.id);
  const first = await f.redeem(input);
  assert.equal(first.status, 200);
  assert.match(first.headers['set-cookie'][0], /^openbot-room-[^;]+; Path=\/authority\/v1\/rooms\/; Max-Age=604800; HttpOnly; SameSite=Strict$/);
  const cookie = first.headers['set-cookie'][0].split(';')[0];
  const guest = { ...f.browser, Cookie: cookie };
  assert.equal((await f.request('details', { roomId: other.id }, guest)).status, 401);
  assert.equal((await f.request('details', { roomId: other.id }, { ...guest, Cookie: cookie.replace(room.id, other.id) })).status, 404);
  assert.equal((await send('Guest joined', guest)).status, 200);
  assert.equal((await send('Owner reply')).status, 200);
  const page = await f.request('events', { roomId: room.id, limit: 1 }, guest);
  assert.equal(page.status, 200);
  assert.deepEqual(page.body.events.map(event => event.text), ['Guest joined']);
  const next = { roomId: room.id, cursor: page.body.cursor };
  assert.deepEqual((await f.request('events', next, guest)).body.events.map(event => event.text), ['Owner reply']);
  const member = { roomId: room.id, memberId: first.body.member.id, operationId: randomUUID() };
  assert.equal((await f.request('revoke/member', member, f.account)).status, 200);
  assert.deepEqual((await f.request('events', next, guest)).body, { error: 'room_unavailable' });
  assert.deepEqual((await send('Revoked guest', guest)).body, { error: 'room_unavailable' });
  assert.deepEqual((await f.redeem(input)).body, { error: 'room_invite_unavailable' });
});

test('expiring cookie and same-room idempotency never grant another write after expiry', async t => {
  const f = await fixture(t);
  const room = await f.create();
  const input = await f.invite(room.id);
  const initial = await f.redeem(input);
  assert.equal(initial.status, 200);
  f.advance(1000);
  const retry = await f.redeem(input);
  assert.match(retry.headers['set-cookie'][0], /; Max-Age=604799;/);
  assert.equal((await f.redeem({ ...input, displayName: 'Other' })).status, 409);
  assert.equal((await f.redeem({ ...input, sessionToken: token() })).status, 404);
  f.advance(604799000);
  const cookie = initial.headers['set-cookie'][0].split(';')[0];
  assert.equal((await f.request('details', { roomId: room.id }, { ...f.browser, Cookie: cookie })).status, 404);
  const expired = await f.redeem(input);
  assert.equal(expired.status, 404);
  assert.equal(expired.headers['set-cookie'], undefined);
});
