#!/usr/bin/env node
'use strict';

// Online owner client: never opens a second writable Node home.
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');

function argsOf(argv) {
  const args = { _: [] };
  const flags = new Set(['url', 'bot', 'actions', 'label', 'through']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (!flags.has(key) || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('Invalid command option. Use --help.');
      args[key] = argv[++i];
    } else args._.push(arg);
  }
  return args;
}
function baseUrl(raw) {
  let url;
  try { url = new URL(raw); } catch (_) { throw new Error('Invalid Node URL.'); }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))) throw new Error('Use an HTTPS Node origin; HTTP is allowed only on loopback.');
  return url.origin;
}
async function run(argv, env = process.env) {
  const args = argsOf(argv);
  if (args.help || !args._.length) {
    process.stdout.write('Bot Studio application authorizations (running Node required)\n' +
      'Set BOTSTUDIO_NODE_URL/OPENBOT_NODE_URL and BOTSTUDIO_NODE_TOKEN/OPENBOT_NODE_TOKEN; use HTTPS outside loopback.\n' +
      'status | connect github | begin github | poll AUTH_ID | cancel AUTH_ID\n' +
      'token github [--label NAME] (read provider token from stdin, never arguments)\n' +
      'grant CONNECTION --bot BOT --actions github.profile.read,github.repos.list\n' +
      'revoke CONNECTION --bot BOT | disconnect CONNECTION\n' +
      'call CONNECTION --bot BOT --actions github.profile.read (owner act-as; read only)\n' +
      'audit | audit-prune --through EVENT_ID (export audit first)\n');
    return;
  }
  const shapes = {
    status: [1, []], audit: [1, []], 'audit-prune': [1, ['through']],
    connect: [2, ['label']], begin: [2, ['label']], token: [2, ['label']], poll: [2, []], cancel: [2, []],
    grant: [2, ['bot','actions']], revoke: [2, ['bot']], disconnect: [2, []], call: [2, ['bot','actions']]
  };
  const shape = shapes[args._[0]];
  if (!shape || args._.length !== shape[0] || Object.keys(args).some(k => !['_','url',...shape[1]].includes(k))) {
    throw new Error('Invalid command arguments. Use --help.');
  }
  const url = baseUrl(args.url || env.BOTSTUDIO_NODE_URL || env.OPENBOT_NODE_URL || 'http://127.0.0.1:4718');
  const token = String(env.BOTSTUDIO_NODE_TOKEN || env.OPENBOT_NODE_TOKEN || '');
  if (!token || /[\r\n]/.test(token)) throw new Error('Set BOTSTUDIO_NODE_TOKEN or OPENBOT_NODE_TOKEN to the Node owner credential.');
  const lifetime = new AbortController();
  let flowId;
  const onStop = () => lifetime.abort();
  process.once('SIGINT', onStop); process.once('SIGTERM', onStop);
  async function request(endpoint, body, signal = lifetime.signal) {
    let response;
    try {
      response = await fetch(url + '/api/v1/app-connections' + endpoint, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)])
      });
      const chunks = []; let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) throw new Error('oversize');
        chunks.push(chunk);
      }
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const value = JSON.parse(bodyText);
      if (!response.ok || value.ok !== true) {
        const code = typeof value.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(value.code) ? value.code : 'REQUEST_FAILED';
        throw Object.assign(new Error('Application authorization request failed (' + code + ').'), { publicError: true });
      }
      return value;
    } catch (error) {
      if (error.publicError) throw error;
      throw new Error(lifetime.signal.aborted ? 'Operation canceled.' : 'Could not complete the Node request.');
    }
  }
  const print = value => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  try {
    const [command, target] = args._;
    if (command === 'status') print(await request(''));
    else if (command === 'audit') print(await request('/audit'));
    else if (command === 'audit-prune') print(await request('/audit-prune', { throughId: args.through }));
    else if (command === 'token') {
      if (target !== 'github') throw new Error('Only github is supported in this release.');
      const stat = fs.fstatSync(0);
      if (stat.isFile() && stat.size > 8192) throw new Error('Provider credential input is too large.');
      const chunks = []; let bytes = 0;
      for await (const chunk of process.stdin) { bytes += chunk.length; if (bytes > 8192) throw new Error('Provider credential input is too large.'); chunks.push(chunk); }
      const accessToken = Buffer.concat(chunks).toString('utf8').trim();
      print(await request('/token', { providerId: target, accessToken, label: args.label }));
    } else if (command === 'begin' || command === 'connect') {
      if (target !== 'github') throw new Error('Only github is supported in this release.');
      let state = await request('/authorize', { providerId: target, label: args.label });
      flowId = state.authorizationId;
      print(state);
      if (command === 'begin') { flowId = null; return; }
      process.stderr.write('Open the verificationUri above and enter userCode to approve GitHub access.\n');
      while (state.status !== 'connected') {
        if (!['pending', 'slow_down'].includes(state.status) || !Number.isFinite(state.expiresAt) || Date.now() >= state.expiresAt) throw new Error('Authorization expired; start a new connection.');
        await delay(Math.max(1000, Math.min(65000, Number(state.pollAfterMs) || 5000)), undefined, { signal: lifetime.signal });
        state = await request('/poll', { authorizationId: flowId });
      }
      flowId = null; print(state);
    } else if (command === 'poll' || command === 'cancel') print(await request('/' + command, { authorizationId: target }));
    else if (command === 'grant') print(await request('/grant', { connectionId: target, botId: args.bot, actions: String(args.actions || '').split(',') }));
    else if (command === 'revoke') print(await request('/revoke', { connectionId: target, botId: args.bot }));
    else if (command === 'disconnect') print(await request('/disconnect', { connectionId: target }));
    else if (command === 'call') print(await request('/call', { connectionId: target, botId: args.bot, action: args.actions || 'github.profile.read', params: {} }));
    else throw new Error('Unknown command. Use --help.');
  } finally {
    if (flowId) await request('/cancel', { authorizationId: flowId }, AbortSignal.timeout(5000)).catch(() => {});
    process.removeListener('SIGINT', onStop); process.removeListener('SIGTERM', onStop);
  }
}
if (require.main === module) run(process.argv.slice(2)).catch(error => {
  // Errors may originate in fetch/JSON/stdin; do not print their input or stack.
  process.stderr.write(error?.publicError ? error.message + '\n' : 'Bot Studio authorization command did not complete. Check the Node status and --help.\n');
  process.exitCode = 1;
});
module.exports = { run, argsOf, baseUrl };
