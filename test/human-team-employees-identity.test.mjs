import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createIdentityService } from '../services/team-identity/index.mjs';
import teamModule from '../src/human-team-server.js';
import { deferred } from './fixtures/team-sso-idp.mjs';
const { createHumanTeamServer } = teamModule;
const passwords = { adminTemp: 'Admin-initial-2026!', admin: 'Admin-permanent-2026!', temp: 'Staff-initial-2026!', staff: 'Staff-permanent-2026!', reset: 'Staff-reset-2026!', next: 'Staff-after-reset-2026!' };

async function fixture(t, emailEnabled = false) {
  const dir = await mkdtemp(join(tmpdir(), 'openbot-employees-identity-')), sent = [], failures = [], observers = new Map();
  let identity, baseURL, sequence = 0;
  const server = createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      observers.get(req.url)?.resolve();
      const response = await identity.handler(new Request(baseURL + req.url, { method: req.method, headers: req.headers,
        ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: Buffer.concat(chunks) }) }));
      const headers = Object.fromEntries(response.headers);
      if (response.headers.getSetCookie().length) headers['set-cookie'] = response.headers.getSetCookie();
      res.writeHead(response.status, headers); res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) { failures.push(error); res.writeHead(500); res.end('{}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); baseURL = `http://127.0.0.1:${server.address().port}`;
  const options = { dir: join(dir, 'identity'), baseURL, secret: 'employee-identity-test-private-secret-long32', emailEnabled,
    ...(emailEnabled ? { sendOTP: async code => sent.push(code) } : {}) };
  identity = await createIdentityService(options);
  const team = await createHumanTeamServer({ dir: join(dir, 'business'), identityURL: baseURL, companyData: false });
  t.after(async () => { await team.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); identity.close(); await rm(dir, { recursive: true, force: true }); assert.deepEqual(failures, []); });
  const req = (path, body, token, headers = {}) => fetch(baseURL + '/api/auth' + path, { method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
    headers: { ...(body === undefined ? {} : { origin: baseURL, 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = async (path, body, token) => { const response = await req(path, body, token); assert.equal(response.status, 200, await response.clone().text()); return response.json(); };
  async function login(number, password) {
    const response = await req('/employees/sign-in', { employeeNumber: number, password });
    assert.equal(response.status, 200, await response.clone().text());
    const token = response.headers.get('set-auth-token'); assert.ok(token?.includes('.')); assert.equal(response.headers.get('set-cookie'), null);
    const body = await response.json(); assert.equal(JSON.stringify(body).includes('@employees.invalid'), false);
    return { token, body };
  }
  async function rotate(token, currentPassword, newPassword) {
    const response = await req('/employees/change-password', { currentPassword, newPassword }, token);
    assert.equal(response.status, 200, await response.clone().text()); const next = response.headers.get('set-auth-token'); assert.ok(next?.includes('.'));
    return { token: next, body: await response.json() };
  }
  async function admin() {
    const created = await identity.bootstrapAdmin({ employeeNumber: 'Boss.001', name: 'Account administrator', password: passwords.adminTemp });
    const first = await login('BOSS.001', passwords.adminTemp), changed = await rotate(first.token, passwords.adminTemp, passwords.admin);
    return { ...changed, created, initialToken: first.token };
  }
  async function staff(adminToken, number = 'e001') {
    const created = await json('/employees/admin/create', { employeeNumber: number, name: 'Employee ' + number, password: passwords.temp }, adminToken);
    const first = await login(number, passwords.temp), ready = await rotate(first.token, passwords.temp, passwords.staff);
    return { ...ready, created, initialToken: first.token };
  }
  async function business(token, action, value = {}) {
    const response = await fetch(team.url + '/api/human-team/' + action, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(value) });
    return { status: response.status, body: await response.json() };
  }
  const db = fn => { const connection = new DatabaseSync(join(dir, 'identity', 'identity.sqlite')); try { return fn(connection); } finally { connection.close(); } };
  const op = value => ({ ...value, operationId: `employee-identity-${++sequence}` });
  async function otp(email) {
    await json('/email-otp/send-verification-otp', { email, type: 'sign-in' });
    const response = await req('/sign-in/email-otp', { email, otp: sent.at(-1).otp, name: email.split('@')[0] });
    assert.equal(response.status, 200, await response.clone().text()); return { token: response.headers.get('set-auth-token'), body: await response.json() };
  }
  return { dir, baseURL, sent, req, json, login, rotate, admin, staff, business, db, op, otp,
    observe(path) { const seen = deferred(); observers.set('/api/auth' + path, seen); return seen.promise; },
    get identity() { return identity; }, async restart() { identity.close(); identity = await createIdentityService(options); } };
}

async function gateEmailUpdate(f, userId, email) {
  const context = await f.identity.auth.$context, adapter = context.internalAdapter, original = adapter.updateUser;
  const entered = deferred(), release = deferred();
  adapter.updateUser = async function (id, data) {
    if (id === userId && data.email === email) { entered.resolve(); await release.promise; }
    return original.call(adapter, id, data);
  };
  return { entered: entered.promise, release: release.resolve, restore() { release.resolve(); adapter.updateUser = original; } };
}

test('mail-free controlled bootstrap is one-time and pending password sessions cannot enter business', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.json('/employees/capabilities'), { ok: true, passwordLogin: true, emailLogin: false, emailBinding: false });
  const created = await f.identity.bootstrapAdmin({ employeeNumber: 'ROOT.001', name: 'Bootstrap admin', password: passwords.adminTemp });
  assert.equal(created.employee.isAccountAdmin, true); assert.equal(created.employee.mustChangePassword, true); assert.equal(created.employee.email, null);
  await assert.rejects(f.identity.bootstrapAdmin({ employeeNumber: 'second', name: 'No second admin', password: passwords.adminTemp }), { code: 'HT_ADMIN_ALREADY_INITIALIZED' });
  const signed = await f.login(' root.001 ', passwords.adminTemp);
  assert.equal((await f.business(signed.token, 'state')).status, 401);
  const blocked = await f.req('/employees/admin/create', { employeeNumber: 'forbidden', name: 'Denied', password: passwords.temp }, signed.token);
  assert.equal(blocked.status, 403);
  const ready = await f.rotate(signed.token, passwords.adminTemp, passwords.admin);
  assert.equal(ready.body.user.id, created.employee.id); assert.equal(ready.body.user.mustChangePassword, false);
  assert.equal((await f.business(ready.token, 'state')).status, 200);
  assert.equal(await f.json('/get-session', undefined, signed.token), null, 'password change revokes all old sessions');
  await f.restart();
  await assert.rejects(f.identity.bootstrapAdmin({ employeeNumber: 'third', name: 'Still forbidden', password: passwords.adminTemp }), { code: 'HT_ADMIN_ALREADY_INITIALIZED' });
  assert.equal((await f.req('/email-otp/send-verification-otp', { email: 'nobody@example.test', type: 'sign-in' })).status, 503);
  assert.equal(f.sent.length, 0);
});

test('pure intranet employee create/list/get/assign/change/reset work without mail and revoke old sessions', async t => {
  const f = await fixture(t), admin = await f.admin();
  const team = await f.business(admin.token, 'createTeam', f.op({ name: 'Intranet studio' })); assert.equal(team.status, 200);
  const created = await f.json('/employees/admin/create', { employeeNumber: 'E001', name: 'Intranet employee', password: passwords.temp }, admin.token);
  assert.equal(created.employee.isAccountAdmin, false); assert.equal(created.employee.mustChangePassword, true);
  assert.equal(created.employee.email, null); assert.equal(created.employee.employeeNumber, 'e001');
  const listing = await f.json('/employees/admin/list', {}, admin.token);
  assert.equal(listing.employees.length, 1); assert.equal(listing.employees[0].id, created.employee.id);
  const lookup = await f.json('/employees/admin/get', { employeeNumber: 'E001' }, admin.token);
  assert.equal(lookup.employee.id, created.employee.id);
  assert.equal((await f.req('/employees/admin/create', { employeeNumber: 'evil-admin', name: 'No escalation', password: passwords.temp, isAccountAdmin: true }, admin.token)).status, 400);
  const assigned = await f.business(admin.token, 'addEmployee', f.op({ teamId: team.body.result.teamId, employeeNumber: 'e001', departmentIds: [] })); assert.equal(assigned.status, 200);
  const first = await f.login('e001', passwords.temp); assert.equal((await f.business(first.token, 'state')).status, 401);
  const ready = await f.rotate(first.token, passwords.temp, passwords.staff);
  assert.equal(ready.body.user.id, created.employee.id);
  assert.equal((await f.business(ready.token, 'state')).body.teams[0].id, team.body.result.teamId);
  const another = await f.login('e001', passwords.staff);
  assert.equal((await f.req('/employees/admin/reset-password', { employeeNumber: 'e001', newPassword: passwords.reset, adminPassword: 'wrong-password-value' }, admin.token)).status, 401);
  assert.ok((await f.json('/get-session', undefined, ready.token)).user);
  await f.json('/employees/admin/reset-password', { employeeNumber: 'e001', newPassword: passwords.reset, adminPassword: passwords.admin }, admin.token);
  for (const token of [first.token, ready.token, another.token]) assert.equal(await f.json('/get-session', undefined, token), null);
  assert.equal((await f.req('/employees/sign-in', { employeeNumber: 'e001', password: passwords.staff })).status, 401);
  const reset = await f.login('e001', passwords.reset); assert.equal(reset.body.user.mustChangePassword, true);
  assert.equal((await f.business(reset.token, 'state')).status, 401);
  f.db(db => db.prepare('UPDATE user SET passwordResetExpiresAt=? WHERE id=?').run(Date.now() - 1000, created.employee.id));
  assert.equal(await f.json('/get-session', undefined, reset.token), null);
  assert.equal((await f.req('/employees/sign-in', { employeeNumber: 'e001', password: passwords.reset })).status, 401);
  assert.equal((await f.req('/employees/admin/reset-password', { employeeNumber: 'boss.001', newPassword: passwords.reset, adminPassword: passwords.admin }, admin.token)).status, 404);
  assert.equal((await f.req('/employees/request-email', { email: 'employee@example.test', currentPassword: passwords.reset }, admin.token)).status, 503);
  assert.equal(f.sent.length, 0);
});

test('public bypasses cannot create privileged employee identities or authenticate unverified and reserved emails', async t => {
  const f = await fixture(t, true), admin = await f.admin();
  const bodies = {
    '/sign-up/email': { email: 'hacker@example.test', password: passwords.staff, name: 'Hacker', accountType: 'employee', isAccountAdmin: true },
    '/sign-in/email': { email: 'hacker@example.test', password: passwords.staff }, '/sign-in/username': { username: 'boss.001', password: passwords.admin },
    '/request-password-reset': { email: 'hacker@example.test' }, '/reset-password': { token: 'forged', newPassword: passwords.staff },
    '/change-password': { currentPassword: passwords.admin, newPassword: passwords.staff }, '/update-user': { isAccountAdmin: true },
    '/email-otp/change-email': { newEmail: 'hacker@example.test', otp: '000000' }, '/employees/bootstrap': { employeeNumber: 'hacker', password: passwords.staff },
  };
  for (const [route, body] of Object.entries(bodies)) {
    const response = await f.req(route, body, admin.token); assert.ok(response.status >= 400, route); assert.equal(response.headers.get('set-auth-token'), null);
  }
  for (const input of [
    { email: 'x@employees.invalid', type: 'sign-in' }, { email: 'x@example.test', type: 'sign-in', isAccountAdmin: true },
  ]) assert.equal((await f.req('/email-otp/send-verification-otp', input)).status, 400);
  const created = await f.json('/employees/admin/create', { employeeNumber: 'unverified', name: 'Unverified', password: passwords.temp }, admin.token);
  for (const [email, type] of [['unverified@example.test', 'email'], ['fake@employees.invalid', 'email']]) {
    f.db(db => db.prepare('UPDATE user SET email=?,accountType=?,emailVerified=0 WHERE id=?').run(email, type, created.employee.id));
    const response = await f.req('/employees/sign-in', { employeeNumber: 'unverified', password: passwords.temp });
    assert.equal(response.status, 401); assert.equal(response.headers.get('set-auth-token'), null);
  }
  assert.equal(f.sent.length, 0);
});

test('real email binding requires current password and OTP, keeps user/team identity and rotates sessions', async t => {
  const f = await fixture(t, true), admin = await f.admin(), staff = await f.staff(admin.token);
  const team = await f.business(staff.token, 'createTeam', f.op({ name: 'Before email binding' })); assert.equal(team.status, 200);
  const email = 'bound@example.test';
  assert.equal((await f.req('/employees/request-email', { email, currentPassword: 'wrong-password-value' }, staff.token)).status, 401);
  assert.equal(f.sent.length, 0);
  await f.json('/employees/request-email', { email, currentPassword: passwords.staff }, staff.token);
  assert.equal(f.sent.at(-1).email, email); assert.match(f.sent.at(-1).otp, /^\d{6}$/);
  const otp = f.sent.at(-1).otp, wrong = otp === '000000' ? '111111' : '000000';
  assert.equal((await f.req('/employees/confirm-email', { email, currentPassword: 'wrong-password-value', otp }, staff.token)).status, 401);
  assert.ok((await f.req('/employees/confirm-email', { email, currentPassword: passwords.staff, otp: wrong }, staff.token)).status >= 400);
  assert.ok((await f.req('/employees/confirm-email', { email: 'another@example.test', currentPassword: passwords.staff, otp }, staff.token)).status >= 400);
  const confirmed = await f.req('/employees/confirm-email', { email, currentPassword: passwords.staff, otp }, staff.token);
  assert.equal(confirmed.status, 200, await confirmed.clone().text()); const token = confirmed.headers.get('set-auth-token'); assert.ok(token);
  const body = await confirmed.json(); assert.equal(body.user.id, staff.body.user.id); assert.equal(body.user.email, email); assert.equal(body.user.emailVerified, true);
  assert.equal(await f.json('/get-session', undefined, staff.token), null);
  assert.equal((await f.business(token, 'state')).body.teams[0].id, team.body.result.teamId);
  assert.ok((await f.req('/employees/confirm-email', { email, currentPassword: passwords.staff, otp }, token)).status >= 400, 'OTP replay cannot relink or rotate again');
  const byEmail = await f.otp(email); assert.equal(byEmail.body.user.id, body.user.id);
  assert.equal(JSON.stringify(await f.json('/employees/admin/list', {}, admin.token)).includes('employees.invalid'), false);
});

test('binding an existing verified email cannot merge users; self-service credentials preserve email identity and cannot steal a number', async t => {
  const f = await fixture(t, true), admin = await f.admin();
  const existing = await f.otp('existing@example.test');
  const existingOTP = f.sent.at(-1).otp;
  const staff = await f.staff(admin.token);
  const request = await f.req('/employees/request-email', { email: 'existing@example.test', currentPassword: passwords.staff }, staff.token);
  if (request.status === 200) {
    const mail = f.sent.findLast(row => row.email === 'existing@example.test' && row.type !== 'sign-in');
    const response = await f.req('/employees/confirm-email', { email: 'existing@example.test', currentPassword: passwords.staff, otp: mail?.otp || existingOTP }, staff.token);
    assert.ok(response.status >= 400); assert.equal(response.headers.get('set-auth-token'), null);
  } else assert.ok(request.status >= 400);
  assert.notEqual(staff.body.user.id, existing.body.user.id);
  assert.equal((await f.json('/get-session', undefined, staff.token)).user.email, null);
  const conflict = await f.req('/employees/set-credentials', { employeeNumber: 'e001', password: passwords.next }, existing.token);
  assert.equal(conflict.status, 409);
  const self = await f.req('/employees/set-credentials', { employeeNumber: 'SELF.001', password: passwords.next }, existing.token);
  assert.equal(self.status, 200, await self.clone().text()); const selfToken = self.headers.get('set-auth-token');
  const body = await self.json(); assert.equal(body.user.id, existing.body.user.id); assert.equal(body.user.accountType, 'email'); assert.equal(body.user.employeeNumber, 'self.001'); assert.equal(body.user.isAccountAdmin, false);
  assert.equal(await f.json('/get-session', undefined, existing.token), null);
  assert.equal((await f.login('self.001', passwords.next)).body.user.id, existing.body.user.id);
  assert.equal((await f.req('/employees/admin/reset-password', { employeeNumber: 'self.001', newPassword: passwords.reset, adminPassword: passwords.admin }, admin.token)).status, 404);
  assert.equal((await f.req('/employees/admin/get', { employeeNumber: 'self.001' }, admin.token)).status, 404);
  assert.equal((await f.req('/employees/admin/list', {}, selfToken)).status, 403);
});

test('local administrator recovery only resets the selected admin, revokes its sessions and requires a new password', async t => {
  const f = await fixture(t), admin = await f.admin(), otherAdminSession = await f.login('boss.001', passwords.admin);
  const employee = await f.staff(admin.token);
  await assert.rejects(f.identity.recoverAdmin({ employeeNumber: 'e001', password: passwords.reset }), { code: 'HT_EMPLOYEE_NOT_FOUND' });
  assert.ok((await f.json('/get-session', undefined, employee.token)).user, 'ordinary employee is not changed by a forbidden recovery');
  const recovered = await f.identity.recoverAdmin({ employeeNumber: 'BOSS.001', password: passwords.reset });
  assert.deepEqual(recovered, { ok: true, employeeNumber: 'boss.001', mustChangePassword: true });
  for (const token of [admin.token, otherAdminSession.token]) assert.equal(await f.json('/get-session', undefined, token), null);
  assert.equal((await f.json('/get-session', undefined, employee.token)).user.id, employee.body.user.id, 'recovering an admin does not revoke ordinary employees');
  assert.equal((await f.req('/employees/sign-in', { employeeNumber: 'boss.001', password: passwords.admin })).status, 401);
  const pending = await f.login('boss.001', passwords.reset);
  assert.equal(pending.body.user.id, admin.created.employee.id); assert.equal(pending.body.user.isAccountAdmin, true); assert.equal(pending.body.user.mustChangePassword, true);
  assert.equal((await f.business(pending.token, 'state')).status, 401);
  const ready = await f.rotate(pending.token, passwords.reset, passwords.next);
  assert.equal(ready.body.user.id, admin.created.employee.id); assert.equal(ready.body.user.mustChangePassword, false);
  assert.equal((await f.business(ready.token, 'state')).status, 200);
  const raw = await f.req('/employees/recover-admin', { employeeNumber: 'boss.001', password: passwords.temp }, ready.token);
  assert.ok(raw.status >= 400); assert.equal(raw.headers.get('set-auth-token'), null, 'controlled recovery has no public HTTP equivalent');
  assert.equal((await f.login('e001', passwords.staff)).body.user.id, employee.body.user.id);
});

test('public email confirmation and raw sign-out respect their authorization order', async t => {
  await t.test('confirmation entered before sign-out commits binding first', async sub => {
    const f = await fixture(sub, true), admin = await f.admin(), staff = await f.staff(admin.token), email = 'ordered-binding@example.test';
    await f.json('/employees/request-email', { email, currentPassword: passwords.staff }, staff.token);
    const gate = await gateEmailUpdate(f, staff.body.user.id, email);
    try {
      const confirm = f.req('/employees/confirm-email', { email, currentPassword: passwords.staff, otp: f.sent.at(-1).otp }, staff.token);
      await Promise.race([gate.entered, confirm.then(response => { throw Error('binding returned before mutation gate: ' + response.status); })]);
      const signOutSeen = f.observe('/sign-out'), signOut = f.req('/sign-out', {}, staff.token);
      await signOutSeen;
      assert.ok((await f.json('/get-session', undefined, staff.token))?.user, 'queued sign-out cannot revoke a session underneath an in-flight authorized mutation');
      gate.release();
      const [bound, loggedOut] = await Promise.all([confirm, signOut]);
      assert.equal(bound.status, 200, await bound.clone().text()); assert.equal(loggedOut.status, 200);
      assert.equal(await f.json('/get-session', undefined, staff.token), null);
      const candidate = bound.headers.get('set-auth-token'); assert.ok(candidate);
      assert.equal((await f.json('/get-session', undefined, candidate)).user.email, email);
      assert.equal(f.db(db => db.prepare('SELECT email FROM user WHERE id=?').get(staff.body.user.id).email), email);
    } finally { gate.restore(); }
  });
  await t.test('completed sign-out prevents later confirmation from writing email', async sub => {
    const f = await fixture(sub, true), admin = await f.admin(), staff = await f.staff(admin.token), email = 'after-signout@example.test';
    await f.json('/employees/request-email', { email, currentPassword: passwords.staff }, staff.token);
    await f.json('/sign-out', {}, staff.token);
    const response = await f.req('/employees/confirm-email', { email, currentPassword: passwords.staff, otp: f.sent.at(-1).otp }, staff.token);
    assert.equal(response.status, 401); assert.equal(response.headers.get('set-auth-token'), null);
    assert.equal(f.db(db => db.prepare('SELECT emailVerified FROM user WHERE id=?').get(staff.body.user.id).emailVerified), 0);
    assert.equal((await f.login('e001', passwords.staff)).body.user.email, null);
  });
});

test('session expiration after OTP consumption prevents the actual email mutation', async t => {
  const f = await fixture(t, true), admin = await f.admin(), staff = await f.staff(admin.token), email = 'expired-binding@example.test';
  await f.json('/employees/request-email', { email, currentPassword: passwords.staff }, staff.token);
  const before = f.db(db => db.prepare('SELECT id FROM verification').all().map(row => row.id));
  assert.ok(before.length > 0);
  const session = await f.json('/get-session', undefined, staff.token), gate = await gateEmailUpdate(f, staff.body.user.id, email), otp = f.sent.at(-1).otp;
  try {
    const confirming = f.req('/employees/confirm-email', { email, currentPassword: passwords.staff, otp }, staff.token);
    await Promise.race([gate.entered, confirming.then(response => { throw Error('binding returned before mutation gate: ' + response.status); })]);
    const remaining = f.db(db => db.prepare('SELECT id FROM verification').all().map(row => row.id));
    assert.equal(before.some(id => remaining.includes(id)), false, 'real OTP was consumed before the gated mutation');
    f.db(db => db.prepare('UPDATE session SET expiresAt=? WHERE id=?').run(new Date(Date.now() - 1000).toISOString(), session.session.id));
    gate.release();
    const response = await confirming; assert.ok(response.status >= 400); assert.equal(response.headers.get('set-auth-token'), null);
    const user = f.db(db => db.prepare('SELECT email,emailVerified FROM user WHERE id=?').get(staff.body.user.id));
    assert.notEqual(user.email, email); assert.equal(user.emailVerified, 0);
    const fresh = await f.login('e001', passwords.staff); assert.equal(fresh.body.user.email, null);
    const replay = await f.req('/employees/confirm-email', { email, currentPassword: passwords.staff, otp }, fresh.token);
    assert.ok(replay.status >= 400, 'a fresh session cannot replay the already consumed OTP');
  } finally { gate.restore(); }
});

test('employee passwords and duplicate names fail safely and login throttling survives restart', async t => {
  const f = await fixture(t), admin = await f.admin();
  assert.equal((await f.req('/employees/admin/create', { employeeNumber: 'weak', name: 'Weak denied', password: 'short' }, admin.token)).status, 400);
  await f.json('/employees/admin/create', { employeeNumber: 'duplicate', name: 'First employee', password: passwords.temp }, admin.token);
  assert.equal((await f.req('/employees/admin/create', { employeeNumber: 'DUPLICATE', name: 'Cannot overwrite', password: passwords.reset }, admin.token)).status, 409);
  assert.equal((await f.json('/employees/admin/list', {}, admin.token)).employees.length, 1);
  for (let index = 0; index < 10; index++) {
    const response = await f.req('/employees/sign-in', { employeeNumber: 'missing-user', password: passwords.temp });
    assert.equal(response.status, 401); assert.equal(response.headers.get('set-auth-token'), null);
  }
  assert.equal((await f.req('/employees/sign-in', { employeeNumber: 'missing-user', password: passwords.temp })).status, 429);
  await f.restart();
  assert.equal((await f.req('/employees/sign-in', { employeeNumber: 'missing-user', password: passwords.temp })).status, 429);
});

test('eight-character passwords support bootstrap, change and restart; shorter and oversized passwords remain rejected', async t => {
  const f = await fixture(t);
  for (const password of ['Abcd123', 'x'.repeat(129)]) {
    await assert.rejects(f.identity.bootstrapAdmin({ employeeNumber: 'boundary', name: 'Boundary', password }), error => error.code === 'HT_PASSWORD_POLICY');
  }
  await f.identity.bootstrapAdmin({ employeeNumber: 'boundary', name: 'Boundary', password: 'Abcd1234' });
  const first = await f.login('boundary', 'Abcd1234');
  for (const newPassword of ['Abcd123', 'x'.repeat(129)]) {
    const response = await f.req('/employees/change-password', { currentPassword: 'Abcd1234', newPassword }, first.token);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'HT_PASSWORD_POLICY');
  }
  const changed = await f.rotate(first.token, 'Abcd1234', 'Newp5678');
  assert.equal(changed.body.user.mustChangePassword, false);
  await f.restart();
  assert.equal((await f.login('boundary', 'Newp5678')).body.user.mustChangePassword, false);
  assert.equal((await f.req('/employees/sign-in', { employeeNumber: 'boundary', password: 'Abcd1234' })).status, 401);
});
