'use strict';
const fs = require('node:fs');
const readline = require('node:readline');
const mode = process.env.FAKE_HOME_MODE || 'normal';
const log = value => { if (process.env.FAKE_HOME_LOG) fs.appendFileSync(process.env.FAKE_HOME_LOG, JSON.stringify(value) + '\n'); };
log({ pid: process.pid, argv: process.argv.slice(2), env: Object.fromEntries(['CODEX_HOME', 'CODEX_SQLITE_HOME', 'CODEX_CONFIG_OVERRIDE', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_ACCESS_TOKEN', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'PATH'].map(key => [key, process.env[key] || null])) });
const send = message => { try { process.stdout.write(JSON.stringify(message) + '\n'); } catch (_) {} };
const notify = (method, params) => send({ method, params });
let configReads = 0;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.id == null) return;
  log({ method: message.method, params: message.params });
  const result = value => send({ id: message.id, result: value });
  if (message.method === 'initialize') result({ userAgent: 'codex/0.163.0' });
  else if (message.method === 'config/read') {
    if (process.env.FAKE_CONFIG_MODE === 'hang') return;
    result(require('./codex-plan-config-response.cjs')(++configReads));
  }
  else if (message.method === 'account/read') {
    if (mode === 'exit') return process.exit(1);
    const reply = () => result({ account: { type: 'chatgpt', email: 'fixture@example.com', planType: 'plus', accessToken: 'FAKE_TOKEN_SECRET' }, requiresOpenaiAuth: true, refreshToken: 'FAKE_REFRESH_SECRET' });
    if (mode === 'slow-read') setTimeout(reply, 180); else reply();
  } else if (message.method === 'account/login/start') {
    const id = 'fixture-login';
    const completed = () => notify('account/login/completed', { loginId: id, success: mode !== 'failed', error: 'FAKE_TOKEN_SECRET', accessToken: 'FAKE_TOKEN_SECRET' });
    if (['early', 'failed'].includes(mode)) completed();
    const reply = () => result(message.params.type === 'chatgpt' ? {
      type: 'chatgpt', loginId: id, authUrl: mode === 'bad-url' ? 'https://attacker.example/auth' : 'https://auth.openai.com/authorize?state=FAKE_STATE', accessToken: 'FAKE_TOKEN_SECRET'
    } : { type: 'chatgptDeviceCode', loginId: id, verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGH', deviceCode: 'FAKE_DEVICE_SECRET' });
    if (mode === 'hang-login') return;
    if (mode === 'slow-login') setTimeout(reply, 180); else reply();
    if (mode === 'login-exit') setTimeout(() => process.exit(1), 20);
    if (mode === 'complete') setTimeout(() => { completed(); notify('account/updated', { authMode: 'chatgpt', planType: 'plus', accessToken: 'FAKE_TOKEN_SECRET' }); }, 30);
  } else if (message.method === 'account/login/cancel') {
    if (mode === 'cancel-fail') send({ id: message.id, error: { code: -32603, message: 'FAKE_TOKEN_SECRET' } });
    else result({ status: 'canceled', token: 'FAKE_TOKEN_SECRET' });
  } else send({ id: message.id, error: { code: -32601, message: 'unsupported' } });
});
process.stdin.on('end', () => process.exit(0));
