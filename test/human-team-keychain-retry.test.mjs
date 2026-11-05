import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import clientModule from '../src/human-team-client.js';

const { HumanTeamClient } = clientModule;
const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
// These transport tests inject a synthetic decryptor. Real Keychain/prompt
// behavior is verified separately against the managed packaged App.
async function fixture(t, extra = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ht-keychain-retry-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const settings = { schema: 'openbot.human-team-client/1', identityURL: 'https://identity.example',
    nodeURL: 'https://node.example', credential: Buffer.from('owned-synthetic-cipher').toString('base64'), ...extra };
  const file = path.join(dir, 'settings.json');
  await fs.writeFile(file, JSON.stringify(settings), { mode: 0o600 });
  return { dir, file, settings, open: options => new HumanTeamClient({ dir, encrypt: () => { throw Error('Unexpected encryption'); }, ...options }) };
}

test('declined decryption preserves ciphertext and blocks polling and the next process before crypto', async t => {
  const f = await fixture(t); let calls = 0;
  const decrypt = () => { calls++; throw Error('PRIVATE-KEYCHAIN-DIAGNOSTIC'); };
  assert.throws(() => f.open({ decrypt }), { code: 'HT_SECURE_STORAGE_RETRY_REQUIRED' });
  const saved = await fs.readFile(f.file, 'utf8');
  assert.deepEqual(JSON.parse(saved), { ...f.settings, secureStorageRetryRequired: true });
  assert.equal((await fs.stat(f.file)).mode & 0o777, 0o600);
  assert.equal(saved.includes('PRIVATE-KEYCHAIN-DIAGNOSTIC'), false);
  for (let i = 0; i < 4; i++) assert.throws(() => f.open({ decrypt }), { code: 'HT_SECURE_STORAGE_RETRY_REQUIRED' });
  assert.equal(calls, 1);
  assert.equal(await fs.readFile(f.file, 'utf8'), saved);
  const child = await exec(process.execPath, ['-e', `
    const {HumanTeamClient}=require(process.argv[1]);
    try { new HumanTeamClient({dir:process.argv[2],encrypt:()=>{throw Error('CRYPTO_CALLED')},decrypt:()=>{throw Error('CRYPTO_CALLED')}}); process.exitCode=2; }
    catch(e) { if(e.code!=='HT_SECURE_STORAGE_RETRY_REQUIRED') throw e; console.log(e.code); }
  `, path.join(root, 'src/human-team-client.js'), f.dir], { timeout: 10000 });
  assert.equal(child.stdout.trim(), 'HT_SECURE_STORAGE_RETRY_REQUIRED');
  assert.equal(await fs.readFile(f.file, 'utf8'), saved);
});

test('explicit retry failure stays paused; success clears only the pause and reuses the original ciphertext', async t => {
  const f = await fixture(t, { secureStorageRetryRequired: true }); let attempts = 0;
  assert.throws(() => f.open({ retrySecureStorage: true, decrypt: () => { attempts++; throw Error('denied'); } }), { code: 'HT_SECURE_STORAGE_RETRY_REQUIRED' });
  assert.equal(JSON.parse(await fs.readFile(f.file, 'utf8')).secureStorageRetryRequired, true);
  const client = f.open({ retrySecureStorage: true, decrypt: bytes => {
    attempts++; assert.equal(bytes.toString('base64'), f.settings.credential); return 'owned.synthetic-session';
  } });
  try { assert.equal(client.authorization(), 'Bearer owned.synthetic-session'); }
  finally { client.close(); }
  const { secureStorageRetryRequired, ...original } = f.settings;
  assert.deepEqual(JSON.parse(await fs.readFile(f.file, 'utf8')), original);
  assert.equal(attempts, 2);
});

test('structurally invalid ciphertext is never decrypted or rewritten as a retry request', async t => {
  const f = await fixture(t, { credential: 'not base64!' });
  const before = await fs.readFile(f.file, 'utf8');
  assert.throws(() => f.open({ retrySecureStorage: true, decrypt: () => assert.fail('must not decrypt invalid input') }), { code: 'HT_CLIENT_UNSAFE_STORE' });
  assert.equal(await fs.readFile(f.file, 'utf8'), before);
});

test('an empty account store does not initialize system encryption', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ht-empty-keychain-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const forbidden = () => assert.fail('empty store must not access crypto');
  const client = new HumanTeamClient({ dir, encrypt: forbidden, decrypt: forbidden });
  try { assert.deepEqual(await client.status(), { ok: true, configured: false, signedIn: false }); }
  finally { client.close(); }
});

async function mainGetter(open) {
  const source = await fs.readFile(path.join(root, 'main.js'), 'utf8');
  const functions = source.slice(source.indexOf('function retryHumanTeamSecureStorage()'), source.indexOf('function getTeamModeService()'));
  assert.ok(functions.includes('function getHumanTeamDesktop()'));
  let closing = false;
  const context = vm.createContext({ path, process: { env: {} }, app: { getPath: () => '/owned/profile' },
    assertExecutionOpen() { if (closing) throw Object.assign(Error('closed'), { code: 'APP_CLOSED' }); },
    uiText: (zh, en) => en, createHumanTeamModel: () => ({}), createHumanTeamDesktop: open,
    remoteExecution: null, safeStorage: {}, currentState: { bots: [], primaryBotId: '' } });
  vm.runInContext('let humanTeamDesktopPromise=null,humanTeamSecureStorageBlocked=false,humanTeamSecureStorageRetry=false;\n' + functions, context);
  return { get: () => context.getHumanTeamDesktop(), retry: () => context.retryHumanTeamSecureStorage(), close: () => { closing = true; } };
}

test('actual main getter coalesces concurrent opens and latches failures until one explicit retry', async () => {
  const options = []; let release;
  const pending = new Promise((_, reject) => { release = reject; });
  const service = { handle: async () => ({ ok: true }) };
  const g = await mainGetter(input => { options.push(input); return options.length === 1 ? pending : service; });
  const a = g.get(), b = g.get(); assert.equal(a, b);
  release(Object.assign(Error('PRIVATE'), { code: 'HT_SECURE_STORAGE_RETRY_REQUIRED' }));
  for (const result of await Promise.allSettled([a, b])) assert.equal(result.reason.code, 'HT_SECURE_STORAGE_RETRY_REQUIRED');
  for (let i = 0; i < 5; i++) await assert.rejects(g.get(), { code: 'HT_SECURE_STORAGE_RETRY_REQUIRED' });
  assert.equal(options.length, 1); assert.equal(options[0].retrySecureStorage, false);
  g.retry(); assert.equal(await g.get(), service); assert.equal(options.length, 2);
  assert.equal(options[1].retrySecureStorage, true); assert.equal(await g.get(), service);
  g.close(); assert.throws(g.retry, { code: 'APP_CLOSED' });
  assert.throws(g.get, { code: 'APP_CLOSED' });
});

test('non-storage startup errors retain normal recoverability without granting a secure-storage retry', async () => {
  const options = [];
  const g = await mainGetter(input => { options.push(input); if (options.length === 1) throw Object.assign(Error('offline'), { code: 'HT_CLIENT_NETWORK' }); return {}; });
  await assert.rejects(g.get(), { code: 'HT_CLIENT_NETWORK' });
  await g.get(); assert.equal(options.length, 2); assert.equal(options[1].retrySecureStorage, false);
});
