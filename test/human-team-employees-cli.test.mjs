import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { mkdtemp, writeFile, readFile, chmod, symlink, link, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const exec = promisify(execFile), root = join(import.meta.dirname, '..');
const secret = 'cli-only-private-identity-secret-at-least32';
const initial = 'CLI-initial-password-2026!', permanent = 'CLI-permanent-password-2026!', recovery = 'CLI-recovery-password-2026!';

async function environment() {
  const probe = createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const url = `http://127.0.0.1:${port}`, env = { ...process.env, MAIL_PROVIDER: 'none', BETTER_AUTH_SECRET: secret, BETTER_AUTH_URL: url };
  for (const name of Object.keys(env)) if (/^(SMTP_|AGENTLY_|OPENBOT_SSO_CONFIG$|BETTER_AUTH_TRUSTED_ORIGINS$)/.test(name)) delete env[name];
  return { port, url, env };
}
async function manage(command, data, file, env, cwd = root) {
  try { const result = await exec(process.execPath, [join(root, 'services/team-identity/manage-employees.mjs'), command, '--data', data, '--file', file], { cwd, env, timeout: 15000, maxBuffer: 65536 }); return { code: 0, ...result }; }
  catch (error) { return { code: error.code, stdout: error.stdout || '', stderr: error.stderr || '' }; }
}
function safeOutput(result) {
  for (const value of [secret, initial, permanent, recovery]) assert.equal((result.stdout + result.stderr).includes(value), false, 'administration output must never include a private input');
  assert.equal((result.stdout + result.stderr).includes('employees.invalid'), false);
}
async function daemon(data, config) {
  const child = spawn(process.execPath, [join(root, 'services/team-identity/cli.mjs'), '--data', data, '--host', '127.0.0.1', '--port', String(config.port)], { cwd: root, env: config.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('isolated identity daemon did not become ready')), 15000);
    child.stdout.on('data', chunk => { stdout += chunk; if (stdout.includes('OpenBot identity listening')) { clearTimeout(timer); resolve(); } });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', () => { clearTimeout(timer); reject(Error('isolated identity daemon exited before readiness')); });
  });
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const result = await Promise.race([exited, new Promise((_, reject) => { const timer = setTimeout(() => reject(Error('isolated daemon did not stop')), 10000); timer.unref(); })]);
    assert.equal(result.code, 0, 'owned daemon must release its lock after normal termination'); safeOutput({ stdout, stderr });
  }
  try { await ready; return { stop, child }; } catch (error) { if (child.exitCode === null) child.kill('SIGTERM'); await exited; throw error; }
}

test('actual employee administration processes bootstrap once, reject a live daemon lock and recover offline without leaking credentials', { timeout: 60000 }, async t => {
  const work = await mkdtemp(join(tmpdir(), 'openbot-employees-cli-')), data = join(work, 'data'), file = join(work, 'private-admin.json'), config = await environment();
  let running;
  t.after(async () => { if (running) await running.stop(); await rm(work, { recursive: true, force: true }); });
  await writeFile(file, JSON.stringify({ employeeNumber: 'OFFICE.ADMIN', name: 'Offline operator', password: initial }), { mode: 0o600 });
  const boot = await manage('bootstrap-admin', data, file, config.env); safeOutput(boot); assert.equal(boot.code, 0, boot.stderr);
  assert.deepEqual(JSON.parse(boot.stdout), { ok: true, employeeNumber: 'office.admin', mustChangePassword: true });
  const duplicate = await manage('bootstrap-admin', data, file, config.env); safeOutput(duplicate); assert.notEqual(duplicate.code, 0); assert.match(duplicate.stderr, /HT_ADMIN_ALREADY_INITIALIZED/);
  running = await daemon(data, config);
  const request = (path, body, token) => fetch(config.url + '/api/auth' + path, { method: body === undefined ? 'GET' : 'POST', headers: { ...(body === undefined ? {} : { origin: config.url, 'content-type': 'application/json' }), ...(token ? { authorization: 'Bearer ' + token } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const capability = await request('/employees/capabilities'); assert.equal(capability.status, 200); assert.deepEqual(await capability.json(), { ok: true, passwordLogin: true, emailLogin: false, emailBinding: false });
  assert.equal((await request('/email-otp/send-verification-otp', { email: 'mail-disabled@example.test', type: 'sign-in' })).status, 503);
  const signed = await request('/employees/sign-in', { employeeNumber: 'office.admin', password: initial }); assert.equal(signed.status, 200);
  const pending = await signed.json(), initialToken = signed.headers.get('set-auth-token'); assert.equal(pending.user.isAccountAdmin, true); assert.equal(pending.user.mustChangePassword, true); assert.equal(pending.user.email, null);
  const changed = await request('/employees/change-password', { currentPassword: initial, newPassword: permanent }, initialToken); assert.equal(changed.status, 200);
  const oldToken = changed.headers.get('set-auth-token'), userId = (await changed.json()).user.id;
  const second = await request('/employees/sign-in', { employeeNumber: 'office.admin', password: permanent }); assert.equal(second.status, 200); const secondToken = second.headers.get('set-auth-token');
  const lockBefore = await readFile(join(data, '.node-instance.lock'));
  await writeFile(file, JSON.stringify({ employeeNumber: 'office.admin', password: recovery }), { mode: 0o600 });
  const locked = await manage('reset-admin-password', data, file, config.env); safeOutput(locked); assert.notEqual(locked.code, 0);
  assert.deepEqual(await readFile(join(data, '.node-instance.lock')), lockBefore, 'a rejected writer cannot replace or clear the running daemon lock');
  assert.ok((await (await request('/get-session', undefined, oldToken)).json()).user);
  await running.stop(); running = null;
  const recovered = await manage('reset-admin-password', data, file, config.env); safeOutput(recovered); assert.equal(recovered.code, 0, recovered.stderr);
  assert.deepEqual(JSON.parse(recovered.stdout), { ok: true, employeeNumber: 'office.admin', mustChangePassword: true });
  running = await daemon(data, config);
  for (const token of [initialToken, oldToken, secondToken]) assert.equal(await (await request('/get-session', undefined, token)).json(), null);
  assert.equal((await request('/employees/sign-in', { employeeNumber: 'office.admin', password: permanent })).status, 401);
  const recoveredLogin = await request('/employees/sign-in', { employeeNumber: 'office.admin', password: recovery }); assert.equal(recoveredLogin.status, 200);
  const recoveredUser = await recoveredLogin.json(); assert.equal(recoveredUser.user.id, userId); assert.equal(recoveredUser.user.mustChangePassword, true);
  assert.equal((await request('/employees/admin/list', {}, recoveredLogin.headers.get('set-auth-token'))).status, 403, 'recovery cannot bypass mandatory password change');
});

test('actual administration rejects relative, permissive, linked and non-regular input files before writing identity data', { timeout: 60000 }, async t => {
  const work = await mkdtemp(join(tmpdir(), 'openbot-employees-cli-private-')), config = await environment();
  t.after(() => rm(work, { recursive: true, force: true }));
  const contents = JSON.stringify({ employeeNumber: 'private.admin', name: 'Private file', password: initial });
  for (const kind of ['relative', 'mode0644', 'mode0400', 'symlink', 'hardlink', 'directory']) {
    const file = join(work, kind + '.json'), data = join(work, 'data-' + kind);
    if (kind === 'directory') await mkdir(file, { mode: 0o700 });
    else if (kind === 'symlink') { const target = join(work, 'target.json'); await writeFile(target, contents, { mode: 0o600 }); await symlink(target, file); }
    else { await writeFile(file, contents, { mode: 0o600 }); if (kind.startsWith('mode')) await chmod(file, kind === 'mode0644' ? 0o644 : 0o400); if (kind === 'hardlink') await link(file, join(work, 'second-link.json')); }
    const result = await manage('bootstrap-admin', data, kind === 'relative' ? kind + '.json' : file, config.env, work);
    safeOutput(result); assert.notEqual(result.code, 0, kind + ' must fail closed');
    await assert.rejects(readFile(join(data, 'identity.sqlite')), { code: 'ENOENT' }, kind + ' cannot mutate the identity store');
  }
});
