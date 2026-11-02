import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import serverModule from '../src/human-team-server.js';
import principalModule from '../src/human-team-principal.js';
import assetModule from '../vendor/zhitro-wave/src/server.cjs';
import { deferred } from './fixtures/team-sso-idp.mjs';
const { createHumanTeamServer } = serverModule;
const { checkedPrincipal } = principalModule;

async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'openbot-employees-business-'));
  const baseEmployee = { email: null, emailVerified: false, accountType: 'employee', isAccountAdmin: false, mustChangePassword: false };
  const users = {
    admin: { ...baseEmployee, id: 'admin-id', employeeNumber: 'sysadmin', name: 'Account admin', isAccountAdmin: true },
    bob: { ...baseEmployee, id: 'bob-id', employeeNumber: 'e001', name: 'Bob Employee' },
    carol: { ...baseEmployee, id: 'carol-id', employeeNumber: 'e002', name: 'Carol Pending', mustChangePassword: true },
    legacy: { id: 'legacy-id', name: 'Legacy Owner', email: 'legacy@example.test', emailVerified: true },
  };
  const behavior = {}, lookupCalls = [], sessionCalls = [];
  let origin, sequence = 0;
  const identity = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const key = req.headers.authorization?.replace('Bearer ', ''), user = users[key];
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/api/auth/get-session') {
      sessionCalls.push({ authorization: req.headers.authorization, body: Buffer.concat(chunks).toString() });
      behavior.sessionSeen?.resolve();
      return json(200, user ? { user, session: { id: `session-${key}`, expiresAt: new Date(Date.now() + 600000).toISOString() } } : null);
    }
    if (req.url === '/api/auth/employees/admin/get' && req.method === 'POST') {
      const body = JSON.parse(Buffer.concat(chunks)); lookupCalls.push({ body, authorization: req.headers.authorization, origin: req.headers.origin });
      if (!user?.isAccountAdmin) return json(403, { ok: false, code: 'HT_FORBIDDEN' });
      behavior.lookupStarted?.resolve(); if (behavior.lookupGate) await behavior.lookupGate.promise;
      if (behavior.lookupResponse) {
        res.writeHead(behavior.lookupResponse.status, behavior.lookupResponse.headers || { 'content-type': 'application/json' });
        return res.end(behavior.lookupResponse.body || '');
      }
      const employee = behavior.employee || Object.values(users).find(row => row.employeeNumber === body.employeeNumber);
      return employee ? json(200, { ok: true, employee }) : json(404, { ok: false, code: 'HT_EMPLOYEE_NOT_FOUND' });
    }
    json(404, { ok: false });
  });
  await new Promise(resolve => identity.listen(0, '127.0.0.1', resolve)); origin = `http://127.0.0.1:${identity.address().port}`;
  const service = await createHumanTeamServer({ dir: join(dir, 'business'), identityURL: origin, ...options });
  t.after(async () => {
    behavior.lookupGate?.resolve(); await service.close(); identity.closeAllConnections();
    await new Promise(resolve => identity.close(resolve)); await rm(dir, { recursive: true, force: true });
  });
  const op = value => ({ ...value, operationId: `employee-op-${++sequence}` });
  const request = async (who, action, value = {}, route = '/api/human-team/') => {
    const response = await fetch(service.url + route + action, { method: 'POST', headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' }, body: JSON.stringify(value) });
    return { status: response.status, body: await response.json() };
  };
  const call = async (...args) => { const result = await request(...args); assert.equal(result.status, 200, JSON.stringify(result)); return result.body; };
  const metadata = async () => JSON.parse(await readFile(join(dir, 'business', 'teams.json'), 'utf8'));
  const principal = who => checkedPrincipal({ ...users[who], issuer: origin, sessionId: `session-${who}` });
  return { dir, origin, service, users, behavior, lookupCalls, sessionCalls, request, call, op, metadata, principal };
}

test('employee sessions with no email reach team and assets through fixed identity verification; forced password change is denied', async t => {
  const f = await fixture(t); f.users.bob.name = '';
  const created = (await f.call('bob', 'createTeam', f.op({ name: 'Employee team' }))).result;
  const initial = await f.call('bob', 'state');
  assert.equal(initial.account.name, 'e001'); assert.equal(initial.account.email, null); assert.equal(initial.account.employeeNumber, 'e001');
  assert.equal(initial.account.accountType, 'employee');
  assert.equal((await f.request('bob', 'overview', { teamId: created.teamId, scope: 'self' }, '/api/assets/')).status, 200);
  assert.equal((await f.request('bob', 'state', {}, '/api/team/')).status, 200, 'mounted assets host accepts the same employee principal');
  const standalone = await assetModule.createService({ dir: join(f.dir, 'standalone'), openbotRoot: join(import.meta.dirname, '..'), identityURL: f.origin });
  try {
    const response = await fetch(standalone.url + '/api/team/createTeam', { method: 'POST', headers: { authorization: 'Bearer bob', 'content-type': 'application/json' }, body: JSON.stringify(f.op({ name: 'Standalone employee' })) });
    assert.equal(response.status, 200, 'standalone vendor remote verifier accepts employee identity without email');
  } finally { await standalone.close(); }
  f.users.bob.email = 'bob@example.test'; f.users.bob.emailVerified = true;
  assert.equal((await f.call('bob', 'state')).account.id, initial.account.id, 'adding a verified email cannot change issuer+subject identity');
  f.users.bob.emailVerified = false;
  assert.equal((await f.request('bob', 'state')).status, 401, 'employee must not carry an unverified real or placeholder email');
  f.users.bob.email = 'internal@employees.invalid'; f.users.bob.emailVerified = true;
  assert.equal((await f.request('bob', 'state')).status, 401, 'reserved placeholders cannot become verified real identities');
  f.users.bob.emailVerified = false;
  f.users.bob.email = null; f.users.bob.mustChangePassword = true;
  assert.equal((await f.request('bob', 'state')).status, 401);
  assert.equal((await f.request('bob', 'overview', { teamId: created.teamId, scope: 'self' }, '/api/assets/')).status, 401);
  const legacy = await f.call('legacy', 'state');
  f.users.legacy.employeeNumber = 'LEG.001';
  const linked = await f.call('legacy', 'state');
  assert.equal(linked.account.id, legacy.account.id, 'adding employee credentials keeps the verified-email account identity');
  assert.equal(linked.account.accountType, 'email'); assert.equal(linked.account.employeeNumber, 'leg.001');
  assert.ok(f.sessionCalls.every(row => row.body === ''), 'identity receives no business body');
});

test('account admin can assign an existing pending employee atomically with department scopes and idempotent receipts', async t => {
  const f = await fixture(t), team = (await f.call('admin', 'createTeam', f.op({ name: 'Studio' }))).result;
  const dept = (await f.call('admin', 'createDepartment', f.op({ teamId: team.teamId, name: 'Writing', createGroup: true }))).result;
  await f.call('admin', 'sendMessage', f.op({ roomId: team.roomId, text: 'Private before joining' }));
  await f.call('admin', 'sendMessage', f.op({ roomId: dept.roomId, text: 'Department before joining' }));
  const input = f.op({ teamId: team.teamId, employeeNumber: ' E002 ', departmentIds: [dept.departmentId] });
  const pair = await Promise.all([f.call('admin', 'addEmployee', input), f.call('admin', 'addEmployee', input)]);
  assert.equal(pair[0].result.memberId, pair[1].result.memberId);
  assert.equal(pair.filter(row => row.result.duplicate === true).length, 1);
  assert.equal(f.lookupCalls.length, 2);
  assert.ok(f.lookupCalls.every(row => row.authorization === 'Bearer admin' && row.origin === f.origin && JSON.stringify(row.body) === '{"employeeNumber":"e002"}'));
  const state = await f.call('admin', 'state'), employee = state.members.find(row => row.employeeNumber === 'e002');
  assert.equal(employee.name, 'Carol Pending'); assert.deepEqual(employee.departmentIds, [dept.departmentId]);
  assert.equal(state.members.filter(row => row.employeeNumber === 'e002').length, 1);
  assert.equal((await f.request('carol', 'state')).status, 401, 'membership cannot bypass forced first-password change');
  f.users.carol.mustChangePassword = false;
  assert.equal((await f.call('carol', 'state')).account.email, null);
  assert.deepEqual((await f.call('carol', 'messages', { roomId: team.roomId })).messages, []);
  assert.deepEqual((await f.call('carol', 'messages', { roomId: dept.roomId })).messages, []);
  await f.call('admin', 'sendMessage', f.op({ roomId: dept.roomId, text: 'Visible after joining' }));
  assert.deepEqual((await f.call('carol', 'messages', { roomId: dept.roomId })).messages.map(row => row.text), ['Visible after joining']);
  assert.equal((await f.request('admin', 'addEmployee', f.op({ teamId: team.teamId, employeeNumber: 'sysadmin', departmentIds: [] }))).status, 403);
  f.behavior.employee = { ...f.users.bob, isAccountAdmin: true };
  assert.equal((await f.request('admin', 'addEmployee', f.op({ teamId: team.teamId, employeeNumber: 'e001', departmentIds: [] }))).status, 403,
    'account-admin privilege, rather than the spelling of the employee number, excludes the target');
  delete f.behavior.employee;
  assert.throws(() => f.service.core.dispatch(f.principal('admin'), 'assignEmployee', { target: f.users.bob }), { code: 'HT_INVALID_ACTION' });
  const before = await f.metadata();
  assert.equal((await f.request('admin', 'addEmployee', f.op({ teamId: team.teamId, employeeNumber: 'e001', departmentIds: ['missing-department'] }))).status, 403);
  const after = await f.metadata();
  assert.equal(after.accounts.some(row => row.subject === 'bob-id'), before.accounts.some(row => row.subject === 'bob-id'), 'invalid department cannot partially register the target');
});

test('assignment requires both global account-admin and current target-team admin; request identity claims are rejected', async t => {
  const f = await fixture(t), ordinary = (await f.call('legacy', 'createTeam', f.op({ name: 'Ordinary owner team' }))).result;
  assert.equal((await f.request('legacy', 'addEmployee', f.op({ teamId: ordinary.teamId, employeeNumber: 'e001', departmentIds: [] }))).status, 403);
  assert.equal((await f.request('admin', 'addEmployee', f.op({ teamId: ordinary.teamId, employeeNumber: 'e001', departmentIds: [] }))).status, 403, 'global account admin cannot take over a foreign team');
  assert.equal(f.lookupCalls.length, 0, 'reject unauthorized requests before employee lookup');
  const own = (await f.call('admin', 'createTeam', f.op({ name: 'Admin owned' }))).result;
  for (const claims of [{ userId: 'forged' }, { isAccountAdmin: true }, { name: 'Injected', email: 'fake@example.test' }, { trustedEmployee: f.users.bob }]) {
    assert.equal((await f.request('admin', 'addEmployee', f.op({ teamId: own.teamId, employeeNumber: 'e001', departmentIds: [], ...claims }))).status, 400);
  }
  assert.equal(f.lookupCalls.length, 0);
  f.behavior.employee = { ...f.users.bob, employeeNumber: 'different' };
  assert.equal((await f.request('admin', 'addEmployee', f.op({ teamId: own.teamId, employeeNumber: 'e001', departmentIds: [] }))).status, 503);
  assert.equal((await f.call('admin', 'state')).members.length, 1);
  assert.equal((await f.call('legacy', 'state')).account.isAccountAdmin, undefined, 'team ownership is not an account-admin credential');
});

test('removed employee rejoins with new membership and cannot read pre-removal or absent-period history', async t => {
  const f = await fixture(t), team = (await f.call('admin', 'createTeam', f.op({ name: 'History isolation' }))).result;
  const assign = () => f.call('admin', 'addEmployee', f.op({ teamId: team.teamId, employeeNumber: 'e001', departmentIds: [] }));
  const first = (await assign()).result;
  await f.call('admin', 'sendMessage', f.op({ roomId: team.roomId, text: 'First membership' }));
  assert.equal((await f.call('bob', 'messages', { roomId: team.roomId })).messages.length, 1);
  await f.call('admin', 'removeMember', f.op({ teamId: team.teamId, memberId: first.memberId }));
  await f.call('admin', 'sendMessage', f.op({ roomId: team.roomId, text: 'While absent' }));
  assert.equal((await f.request('bob', 'messages', { roomId: team.roomId })).status, 403);
  const second = (await assign()).result; assert.notEqual(second.memberId, first.memberId);
  assert.deepEqual((await f.call('bob', 'messages', { roomId: team.roomId })).messages, []);
  await f.call('admin', 'sendMessage', f.op({ roomId: team.roomId, text: 'New membership' }));
  assert.deepEqual((await f.call('bob', 'messages', { roomId: team.roomId })).messages.map(row => row.text), ['New membership']);
});

test('session and account-admin revocation during employee lookup prevent membership commit', async t => {
  for (const revoked of ['session', 'account-admin']) await t.test(revoked, async sub => {
    const f = await fixture(sub), team = (await f.call('admin', 'createTeam', f.op({ name: 'Revoke race' }))).result;
    f.behavior.lookupStarted = deferred(); f.behavior.lookupGate = deferred();
    const pending = f.request('admin', 'addEmployee', f.op({ teamId: team.teamId, employeeNumber: 'e001', departmentIds: [] }));
    await f.behavior.lookupStarted.promise;
    if (revoked === 'session') delete f.users.admin; else f.users.admin.isAccountAdmin = false;
    f.behavior.lookupGate.resolve();
    assert.equal((await pending).status, revoked === 'session' ? 401 : 403);
    assert.equal((await f.metadata()).members.length, 1);
  });
});

test('team-admin transfer during employee lookup is rechecked synchronously before assignment', async t => {
  const f = await fixture(t), team = (await f.call('admin', 'createTeam', f.op({ name: 'Transfer race' }))).result;
  const invite = (await f.call('admin', 'createInvite', f.op({ teamId: team.teamId, departmentIds: [] }))).result;
  const joined = (await f.call('legacy', 'acceptInvite', f.op({ code: invite.code }))).result;
  f.behavior.lookupStarted = deferred(); f.behavior.lookupGate = deferred();
  const pending = f.request('admin', 'addEmployee', f.op({ teamId: team.teamId, employeeNumber: 'e001', departmentIds: [] }));
  await f.behavior.lookupStarted.promise;
  const current = (await f.call('admin', 'state')).teams[0];
  const transfer = (await f.call('admin', 'transferAdmin', f.op({ teamId: team.teamId, targetMemberId: joined.memberId, expectedRevision: current.revision }))).result;
  const updated = (await f.call('legacy', 'state')).teams[0];
  await f.call('legacy', 'acceptTransfer', f.op({ transferId: transfer.transferId, expectedRevision: updated.revision }));
  f.behavior.lookupGate.resolve(); assert.equal((await pending).status, 403);
  assert.equal((await f.metadata()).members.length, 2);
});

test('reading a partial request body cannot preserve an old account-admin credential', async t => {
  const f = await fixture(t), team = (await f.call('admin', 'createTeam', f.op({ name: 'Body race' }))).result;
  const body = JSON.stringify(f.op({ teamId: team.teamId, employeeNumber: 'e001', departmentIds: [] }));
  f.behavior.sessionSeen = deferred();
  let request;
  const response = new Promise((resolve, reject) => {
    request = http.request(f.service.url + '/api/human-team/addEmployee', { method: 'POST', headers: { authorization: 'Bearer admin', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) }));
    }); request.on('error', reject); request.write(body.slice(0, 10));
  });
  await f.behavior.sessionSeen.promise; f.users.admin.isAccountAdmin = false; request.end(body.slice(10));
  assert.equal((await response).status, 403); assert.equal(f.lookupCalls.length, 0);
});

test('fixed employee lookup never follows a credential-bearing redirect', async t => {
  const f = await fixture(t), team = (await f.call('admin', 'createTeam', f.op({ name: 'No redirect' }))).result;
  let hits = 0; const sink = http.createServer((req, res) => { hits++; res.end('{}'); });
  await new Promise(resolve => sink.listen(0, '127.0.0.1', resolve));
  t.after(async () => { sink.closeAllConnections(); await new Promise(resolve => sink.close(resolve)); });
  f.behavior.lookupResponse = { status: 302, headers: { location: `http://127.0.0.1:${sink.address().port}/steal` } };
  assert.equal((await f.request('admin', 'addEmployee', f.op({ teamId: team.teamId, employeeNumber: 'e001', departmentIds: [] }))).status, 503);
  assert.equal(hits, 0); assert.equal((await f.metadata()).members.length, 1);
});

test('host-injected employee resolver receives the actor credential and canonical employee key', async t => {
  const calls = [];
  const f = await fixture(t, { resolveEmployee: async (authorization, employeeNumber) => {
    calls.push({ authorization, employeeNumber });
    return { ok: true, employee: { id: 'injected-employee-' + employeeNumber, employeeNumber, accountType: 'employee', email: null, emailVerified: false, name: 'Injected trusted employee', isAccountAdmin: false, mustChangePassword: true } };
  } });
  const team = (await f.call('admin', 'createTeam', f.op({ name: 'Injected lookup' }))).result;
  await f.call('admin', 'addEmployee', f.op({ teamId: team.teamId, employeeNumber: ' EMP.001 ', departmentIds: [] }));
  assert.deepEqual(calls, [{ authorization: 'Bearer admin', employeeNumber: 'emp.001' }]);
  assert.equal((await f.call('admin', 'state')).members.find(row => row.employeeNumber === 'emp.001').name, 'Injected trusted employee');
  await f.call('admin', 'addEmployee', f.op({ teamId: team.teamId, employeeNumber: 'sysadmin', departmentIds: [] }));
  assert.ok((await f.call('admin', 'state')).members.some(row => row.employeeNumber === 'sysadmin' && row.name === 'Injected trusted employee'),
    'a number spelling does not grant account-admin privilege to an ordinary employee');
});

test('numeric abort codes from employee lookup remain a bounded unavailable response', async t => {
  const f = await fixture(t), team = (await f.call('admin', 'createTeam', f.op({ name: 'Lookup timeout' }))).result;
  const fetcher = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url === f.origin + '/api/auth/employees/admin/get') return Promise.reject(new DOMException('Aborted', 'AbortError'));
    return fetcher(url, options);
  });
  const response = await f.request('admin', 'addEmployee', f.op({ teamId: team.teamId, employeeNumber: 'e001', departmentIds: [] }));
  assert.equal(response.status, 503); assert.equal(response.body.code, 'HT_IDENTITY_UNAVAILABLE');
  assert.equal((await f.metadata()).members.length, 1);
});
