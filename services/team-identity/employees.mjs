import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

const PREFIX = '/api/auth/employees';
const RESERVED = 'employees.invalid';
const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };
const json = (body, status = 200, headers = {}) => Response.json(body, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers } });
export const internalEmail = value => typeof value === 'string' && value.toLowerCase().split('@').at(-1) === RESERVED;
export function employeeNumber(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.trim())) fail('HT_EMPLOYEE_INVALID_INPUT');
  return value.trim().toLowerCase();
}
function password(value) {
  if (typeof value !== 'string' || value.length < 12 || value.length > 128 || value.includes('\0')) fail('HT_PASSWORD_POLICY');
  return value;
}
function realEmail(value) {
  if (typeof value !== 'string' || value.length > 254 || !/^[^@\s]+@[^@\s]+$/.test(value) || internalEmail(value)) fail('HT_EMPLOYEE_INVALID_INPUT');
  return value.toLowerCase();
}
function fields(value, allowed) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).some(key => !allowed.includes(key))) fail('HT_EMPLOYEE_INVALID_INPUT');
}
export async function readEmployeeBody(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) fail('HT_EMPLOYEE_INVALID_INPUT', 415);
  let size = 0, chunks = [];
  if (request.body) for await (const chunk of request.body) { size += chunk.length; if (size > 8192) fail('HT_EMPLOYEE_INVALID_INPUT', 413); chunks.push(chunk); }
  try { const value = JSON.parse(Buffer.concat(chunks).toString('utf8')); fields(value, Object.keys(value)); return value; }
  catch (error) { if (error.code) throw error; fail('HT_EMPLOYEE_INVALID_INPUT'); }
}

/** Reuses Better Auth's credential hashing, username login, OTP and signed sessions.
 * The private flags below are never accepted from public user input. */
export function createEmployeeAccounts({ auth, db, issuer, emailEnabled }) {
  const userById = id => db.prepare('SELECT * FROM user WHERE id = ?').get(id);
  const credential = id => db.prepare("SELECT * FROM account WHERE userId = ? AND providerId = 'credential'").get(id);
  const bindingProof = new AsyncLocalStorage();
  let queue = Promise.resolve(), closed = false;
  const serial = fn => { const result = queue.then(() => { if (closed) fail('HT_EMPLOYEE_UNAVAILABLE', 503); return fn(); }); queue = result.catch(() => {}); return result; };
  db.exec('CREATE TABLE IF NOT EXISTS employeeRateLimit (key TEXT PRIMARY KEY, startedAt INTEGER NOT NULL, count INTEGER NOT NULL)');
  function rate(key, max, window = 60000) {
    const now = Date.now(), row = db.prepare('SELECT * FROM employeeRateLimit WHERE key = ?').get(key);
    if (!row || row.startedAt + window <= now) db.prepare('INSERT INTO employeeRateLimit(key,startedAt,count) VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET startedAt=excluded.startedAt,count=1').run(key, now);
    else { if (row.count >= max) fail('HT_EMPLOYEE_RATE_LIMIT', 429); db.prepare('UPDATE employeeRateLimit SET count=count+1 WHERE key=?').run(key); }
    // The global bucket bounds attacker-chosen usernames; expired rows are not retained.
    db.prepare('DELETE FROM employeeRateLimit WHERE startedAt < ?').run(now - 86400000);
  }
  function eligible(user) {
    if (!user) return false;
    if (user.accountType === 'employee') {
      if (!user.username || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(user.username)) return false;
      if (user.mustChangePassword && !(user.passwordResetExpiresAt > Date.now())) return false;
      return internalEmail(user.email) ? !user.emailVerified : Boolean(user.emailVerified);
    }
    return Boolean(user.emailVerified) && !internalEmail(user.email);
  }
  function publicUser(user) {
    return { id: user.id, name: user.name, email: internalEmail(user.email) ? null : user.email,
      emailVerified: Boolean(user.emailVerified), accountType: user.accountType === 'employee' ? 'employee' : 'email',
      employeeNumber: user.username || null, isAccountAdmin: Boolean(user.isAccountAdmin),
      mustChangePassword: Boolean(user.mustChangePassword), hasPassword: Boolean(credential(user.id)?.password) };
  }
  function stillAuthorized(session, { admin = false, allowPending = false, hash } = {}) {
    const row = db.prepare('SELECT * FROM session WHERE id = ? AND userId = ?').get(session.session.id, session.user.id);
    const user = userById(session.user.id);
    if (!row || Date.parse(row.expiresAt) <= Date.now() || !eligible(user)) fail('HT_AUTH_REQUIRED', 401);
    if (!allowPending && user.mustChangePassword) fail('HT_PASSWORD_CHANGE_REQUIRED', 403);
    if (admin && !user.isAccountAdmin) fail('HT_ACCOUNT_ADMIN_REQUIRED', 403);
    if (hash && credential(user.id)?.password !== hash) fail('HT_AUTH_REQUIRED', 401);
    return user;
  }
  async function authorize(headers, options) {
    if (!/^Bearer [^\s]{1,8192}$/i.test(headers.get('authorization') || '')) fail('HT_AUTH_REQUIRED', 401);
    const session = await auth.api.getSession({ headers, query: { disableCookieCache: true } });
    if (!session?.session?.id) fail('HT_AUTH_REQUIRED', 401);
    stillAuthorized(session, options); return session;
  }
  async function provePassword(session, value, options) {
    if (typeof value !== 'string' || value.length > 128) fail('HT_INVALID_CREDENTIALS', 401);
    const record = credential(session.user.id), context = await auth.$context;
    if (!record?.password || !await context.password.verify({ hash: record.password, password: value })) fail('HT_INVALID_CREDENTIALS', 401);
    stillAuthorized(session, { ...options, hash: record.password }); return record.password;
  }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  async function login(number, value) {
    const before = db.prepare('SELECT * FROM user WHERE username = ?').get(number), hash = before && credential(before.id)?.password;
    const response = await auth.handler(new Request(issuer + '/api/auth/sign-in/username', { method: 'POST',
      headers: { 'content-type': 'application/json', origin: issuer }, body: JSON.stringify({ username: number, password: value }) }));
    const token = response.headers.get('set-auth-token');
    if (!response.ok || !token || !before || !hash) fail('HT_INVALID_CREDENTIALS', 401);
    const session = await auth.api.getSession({ headers: new Headers({ authorization: 'Bearer ' + token }), query: { disableCookieCache: true } });
    const current = userById(before.id);
    if (!session?.session?.id || session.user.id !== before.id || credential(before.id)?.password !== hash || !eligible(current)) {
      if (session?.session?.id) db.prepare('DELETE FROM session WHERE id=?').run(session.session.id);
      fail('HT_INVALID_CREDENTIALS', 401);
    }
    return json({ ok: true, user: publicUser(current) }, 200, { 'set-auth-token': token });
  }
  async function create(input, actor, bootstrap = false) {
    fields(input, ['employeeNumber', 'name', 'password']);
    const number = employeeNumber(input.employeeNumber), value = password(input.password);
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 120 || /[\x00-\x1f\x7f]/.test(input.name)) fail('HT_EMPLOYEE_INVALID_INPUT');
    const hash = await (await auth.$context).password.hash(value), id = randomUUID(), now = new Date().toISOString();
    try { transaction(() => {
      if (bootstrap) { if (db.prepare('SELECT id FROM user WHERE isAccountAdmin=1 LIMIT 1').get()) fail('HT_ADMIN_ALREADY_INITIALIZED', 409); }
      else stillAuthorized(actor, { admin: true });
      if (db.prepare('SELECT id FROM user WHERE username=?').get(number)) fail('HT_EMPLOYEE_EXISTS', 409);
      db.prepare('INSERT INTO user (id,name,email,emailVerified,createdAt,updatedAt,username,displayUsername,accountType,isAccountAdmin,mustChangePassword,passwordResetExpiresAt) VALUES (?,?,?,0,?,?,?,?,?,?,1,?)')
        .run(id, input.name.trim(), randomUUID() + '@' + RESERVED, now, now, number, number, 'employee', bootstrap ? 1 : 0, Date.now() + 7 * 86400000);
      db.prepare("INSERT INTO account (id,accountId,providerId,userId,password,createdAt,updatedAt) VALUES (?,?,'credential',?,?,?,?)").run(randomUUID(), id, id, hash, now, now);
    }); } catch (error) { if (String(error.code).startsWith('SQLITE_CONSTRAINT')) fail('HT_EMPLOYEE_EXISTS', 409); throw error; }
    return { ok: true, employee: { ...publicUser(userById(id)), canResetPassword: !bootstrap } };
  }
  async function execute(route, request, input) {
    if (route === '/sign-in') {
      fields(input, ['employeeNumber', 'password']); const number = employeeNumber(input.employeeNumber);
      if (typeof input.password !== 'string' || !input.password || input.password.length > 128) fail('HT_INVALID_CREDENTIALS', 401);
      rate('login:' + number, 10); return login(number, input.password);
    }
    const pendingAllowed = route === '/change-password';
    const session = await authorize(request.headers, { allowPending: pendingAllowed, admin: route.startsWith('/admin/') });
    rate(route + ':' + session.user.id, route.includes('email') ? 5 : 30);
    if (route === '/admin/create') return json(await create(input, session));
    if (route === '/admin/list') {
      fields(input, []);
      const rows = db.prepare("SELECT * FROM user WHERE accountType='employee' AND isAccountAdmin=0 ORDER BY username LIMIT 501").all();
      return json({ ok: true, employees: rows.slice(0, 500).map(user => ({ ...publicUser(user), canResetPassword: true })), truncated: rows.length > 500 });
    }
    if (route === '/admin/get') {
      fields(input, ['employeeNumber']); const user = db.prepare("SELECT * FROM user WHERE username=? AND accountType='employee' AND isAccountAdmin=0").get(employeeNumber(input.employeeNumber));
      if (!user) fail('HT_EMPLOYEE_NOT_FOUND', 404); return json({ ok: true, employee: publicUser(user) });
    }
    if (route === '/admin/reset-password') {
      fields(input, ['employeeNumber', 'newPassword', 'adminPassword']);
      const number = employeeNumber(input.employeeNumber), value = password(input.newPassword);
      const actorHash = await provePassword(session, input.adminPassword, { admin: true });
      const hash = await (await auth.$context).password.hash(value);
      transaction(() => {
        stillAuthorized(session, { admin: true, hash: actorHash });
        const target = db.prepare("SELECT * FROM user WHERE username=? AND accountType='employee' AND isAccountAdmin=0").get(number);
        if (!target) fail('HT_EMPLOYEE_NOT_FOUND', 404);
        const now = new Date().toISOString();
        db.prepare("UPDATE account SET password=?,updatedAt=? WHERE userId=? AND providerId='credential'").run(hash, now, target.id);
        db.prepare('UPDATE user SET mustChangePassword=1,passwordResetExpiresAt=?,updatedAt=? WHERE id=?').run(Date.now() + 7 * 86400000, now, target.id);
        db.prepare('DELETE FROM session WHERE userId=?').run(target.id);
      });
      return json({ ok: true });
    }
    if (route === '/set-credentials') {
      fields(input, ['employeeNumber', 'password']); const number = employeeNumber(input.employeeNumber), value = password(input.password);
      if (!session.user.emailVerified || internalEmail(session.user.email)) fail('HT_AUTH_REQUIRED', 401);
      const hash = await (await auth.$context).password.hash(value);
      transaction(() => {
        const user = stillAuthorized(session);
        if (credential(user.id) || user.username) fail('HT_CREDENTIALS_ALREADY_SET', 409);
        if (db.prepare('SELECT id FROM user WHERE username=?').get(number)) fail('HT_EMPLOYEE_EXISTS', 409);
        const now = new Date().toISOString();
        db.prepare('UPDATE user SET username=?,displayUsername=?,updatedAt=? WHERE id=?').run(number, number, now, user.id);
        db.prepare("INSERT INTO account (id,accountId,providerId,userId,password,createdAt,updatedAt) VALUES (?,?,'credential',?,?,?,?)").run(randomUUID(), user.id, user.id, hash, now, now);
        db.prepare('DELETE FROM session WHERE userId=?').run(user.id);
      });
      return login(number, value);
    }
    if (route === '/change-password') {
      fields(input, ['currentPassword', 'newPassword']); const value = password(input.newPassword);
      if (value === input.currentPassword) fail('HT_PASSWORD_POLICY');
      const oldHash = await provePassword(session, input.currentPassword, { allowPending: true });
      const hash = await (await auth.$context).password.hash(value);
      let number;
      transaction(() => {
        const user = stillAuthorized(session, { allowPending: true, hash: oldHash }); number = user.username;
        if (!number) fail('HT_CREDENTIALS_ALREADY_SET', 409);
        const now = new Date().toISOString();
        db.prepare("UPDATE account SET password=?,updatedAt=? WHERE userId=? AND providerId='credential'").run(hash, now, user.id);
        db.prepare('UPDATE user SET mustChangePassword=0,passwordResetExpiresAt=0,updatedAt=? WHERE id=?').run(now, user.id);
        db.prepare('DELETE FROM session WHERE userId=?').run(user.id);
      });
      return login(number, value);
    }
    if (route === '/request-email' || route === '/confirm-email') {
      fields(input, route === '/request-email' ? ['email', 'currentPassword'] : ['email', 'currentPassword', 'otp']);
      if (!emailEnabled) fail('HT_MAIL_UNAVAILABLE', 503);
      const email = realEmail(input.email), oldHash = await provePassword(session, input.currentPassword);
      const user = stillAuthorized(session, { hash: oldHash });
      if (user.accountType !== 'employee' || !internalEmail(user.email) || user.emailVerified) fail('HT_EMAIL_ALREADY_BOUND', 409);
      if (route === '/request-email') {
        await auth.api.requestEmailChangeEmailOTP({ headers: request.headers, body: { newEmail: email } });
        return json({ ok: true });
      }
      if (typeof input.otp !== 'string' || !/^\d{6}$/.test(input.otp)) fail('HT_EMAIL_VERIFICATION_FAILED');
      try { await bindingProof.run({ session, hash: oldHash, email }, () => auth.api.changeEmailEmailOTP({ headers: request.headers, body: { newEmail: email, otp: input.otp } })); }
      catch { fail('HT_EMAIL_VERIFICATION_FAILED'); }
      transaction(() => { stillAuthorized(session, { hash: oldHash }); db.prepare('DELETE FROM session WHERE userId=?').run(user.id); });
      return login(user.username, input.currentPassword);
    }
    fail('HT_EMPLOYEE_NOT_FOUND', 404);
  }
  return {
    publicUser, eligible,
    runExclusive: serial,
    beforeUserUpdate(data) {
      const proof = bindingProof.getStore();
      if (proof && data.email !== undefined) {
        const user = stillAuthorized(proof.session, { hash: proof.hash });
        if (!internalEmail(user.email) || user.emailVerified || data.email !== proof.email || data.emailVerified !== true) fail('HT_EMAIL_VERIFICATION_FAILED');
      }
      return { data };
    },
    sessionAllowed(id) { return eligible(userById(id)); },
    bootstrapAdmin(input) { return serial(() => create(input, null, true)); },
    recoverAdmin(input) { return serial(async () => {
      fields(input, ['employeeNumber', 'password']); const number = employeeNumber(input.employeeNumber), value = password(input.password);
      const hash = await (await auth.$context).password.hash(value);
      transaction(() => {
        const user = db.prepare("SELECT * FROM user WHERE username=? AND accountType='employee' AND isAccountAdmin=1").get(number);
        if (!user) fail('HT_EMPLOYEE_NOT_FOUND', 404);
        const now = new Date().toISOString();
        db.prepare("UPDATE account SET password=?,updatedAt=? WHERE userId=? AND providerId='credential'").run(hash, now, user.id);
        db.prepare('UPDATE user SET mustChangePassword=1,passwordResetExpiresAt=?,updatedAt=? WHERE id=?').run(Date.now() + 7 * 86400000, now, user.id);
        db.prepare('DELETE FROM session WHERE userId=?').run(user.id);
      });
      return { ok: true, employeeNumber: number, mustChangePassword: true };
    }); },
    async session(headers, { allowPending = false } = {}) {
      try { const session = await authorize(new Headers(headers), { allowPending }); return { user: publicUser(userById(session.user.id)), session: { id: session.session.id, expiresAt: session.session.expiresAt, createdAt: session.session.createdAt } }; }
      catch (error) { if (['HT_AUTH_REQUIRED', 'HT_PASSWORD_CHANGE_REQUIRED'].includes(error.code)) return null; throw error; }
    },
    async handle(request) {
      const url = new URL(request.url);
      if (!url.pathname.startsWith(PREFIX + '/')) return null;
      try {
        if (url.origin !== issuer || url.search || url.pathname.includes('%') || url.pathname.includes('//')) fail('HT_EMPLOYEE_INVALID_INPUT');
        const route = url.pathname.slice(PREFIX.length);
        if (route === '/capabilities' && request.method === 'GET') return json({ ok: true, passwordLogin: true, emailLogin: emailEnabled, emailBinding: emailEnabled });
        if (request.method !== 'POST') fail('HT_EMPLOYEE_INVALID_INPUT', 405);
        if (request.headers.get('origin') !== issuer) fail('HT_EMPLOYEE_ORIGIN_FORBIDDEN', 403);
        rate('global', 120);
        const input = await readEmployeeBody(request);
        return await serial(() => execute(route, request, input));
      } catch (error) { const code = /^HT_[A-Z_]+$/.test(error.code || '') ? error.code : 'HT_EMPLOYEE_UNAVAILABLE'; return json({ ok: false, code, error: code }, error.status || (code === 'HT_EMPLOYEE_UNAVAILABLE' ? 503 : 400)); }
    },
    close() { closed = true; },
  };
}
