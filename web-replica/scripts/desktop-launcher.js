'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { parseArgs, resolveLaunchPaths } = require('../bin/botstudio-web');

// Request the one-use ticket in process. Neither the persistent bearer nor
// the server's JSON response belongs in shell arguments or a startup log.
async function checkServer(origin, paths, expectedPid) {
  let response;
  try {
    response = await fetch(origin + '/api/v1/healthz', { redirect: 'error', signal: AbortSignal.timeout(1000) });
  } catch (err) {
    if (err.cause?.code === 'ECONNREFUSED') return null;
    throw new Error('Unable to confirm the local server');
  }
  const mismatch = () => new Error('The active port does not match the requested BotStudio Web profile');
  if (!response.ok) throw mismatch();
  const health = await response.json();
  const filename = path.join(paths.stateDir, 'web-secret.json');
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let state;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 65536) throw mismatch();
    state = JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally { fs.closeSync(fd); }
  if (!health?.ok || health.app !== 'bot-studio-web' || !health.profileHash ||
      health.profileHash !== state.profileHash || !Number.isInteger(health.pid) || health.pid <= 0 ||
      health.pid !== state.pid || (expectedPid && health.pid !== expectedPid) ||
      state.dataDir !== paths.dataDir || origin !== 'http://' + state.host + ':' + state.port ||
      !/^[a-f0-9]{64}$/i.test(state.secret)) throw mismatch();
  process.kill(state.pid, 0);
  return state;
}

async function launch(env = process.env) {
  const extras = (env.BOTSTUDIO_WEB_EXTRA_ARGS || '').trim().split(/\s+/).filter(Boolean);
  const args = ['--host', env.BOTSTUDIO_WEB_HOST || '127.0.0.1', '--port', env.BOTSTUDIO_WEB_PORT || '3182', ...extras];
  const opts = parseArgs(args);
  if (!['127.0.0.1', 'localhost'].includes(opts.host) || !opts.port || opts.help || opts.installDesktopShortcut) {
    throw new Error('The desktop launcher requires a fixed local loopback endpoint');
  }
  const paths = resolveLaunchPaths(opts);
  const origin = 'http://' + opts.host + ':' + opts.port;
  let state = await checkServer(origin, paths);
  if (!state) {
    fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
    const log = path.join(paths.stateDir, 'web-startup.log');
    const fd = fs.openSync(log, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    let child;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077)) throw new Error('Unsafe Web startup log');
      child = spawn(process.execPath, [require.resolve('../bin/botstudio-web'),
        ...args.filter(a => a !== '--print-url'), '--no-open'], { detached: true, stdio: ['ignore', fd, fd], env });
    } finally { fs.closeSync(fd); }
    child.unref();
    for (let attempt = 0; attempt < 50 && !state; attempt++) {
      await delay(200);
      if (child.exitCode !== null || child.signalCode) break;
      state = await checkServer(origin, paths, child.pid);
    }
    if (!state) throw new Error('Web startup did not complete. Check the private web-startup.log in the state directory.');
  }

  console.log('PID=' + state.pid);
  const printUrl = opts.printUrl || env.BOTSTUDIO_WEB_PRINT_URL === '1';
  if (env.BOTSTUDIO_WEB_NO_OPEN === '1' && !printUrl) return;
  const response = await fetch(origin + '/auth/ticket', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2000),
    headers: { Authorization: 'Bearer ' + state.secret }
  });
  if (!response.ok) throw new Error('Local Web ticket was declined');
  const result = await response.json();
  if (!result.ok || !/^[\w-]{32}$/.test(result.ticket) ||
      result.url !== origin + '/auth/bootstrap?ticket=' + result.ticket) throw new Error('Invalid Web launch ticket');
  if (printUrl) console.log('TICKET_URL=' + result.url);
  if (env.BOTSTUDIO_WEB_NO_OPEN !== '1') {
    await promisify(execFile)('/usr/bin/open', [result.url]).catch(() => { throw new Error('Unable to open BotStudio Web'); });
  }
}
if (require.main === module) launch().catch(error => {
  console.error('[BotStudio-Web] ' + (error instanceof SyntaxError ? 'Invalid local Web state or response' : error.message));
  process.exitCode = 1;
});
