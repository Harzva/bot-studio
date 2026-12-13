#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const contract = require('../shared/contract');
const { runtimeRoot: defaultRuntimeRoot } = require('../shared/runtime-root');

const WEB_REPLICA_ROOT = path.resolve(__dirname, '..');
const REAL_USER_HOME = os.userInfo().homedir || os.homedir();
const PROD_OPENBOT_DIR = path.resolve(path.join(REAL_USER_HOME, 'Library', 'Application Support', 'openbot'));

const SEED_FILES = Object.freeze([
  'bots.json',
  'config.json',
  path.join('cli-bridge', 'personal-space-messages.json'),
  path.join('org-workspaces', 'organization-memory.json'),
  path.join('org-workspaces', 'conversations.json'),
  'tasks.json',
  'bot-health-center.json',
]);

function printHelp() {
  console.log(`Usage: botstudio-web [options]

Options:
  --host <host>               Bind host (default: ${contract.DEFAULT_HOST})
  --port <port>               Bind port (default: ${contract.DEFAULT_PORT}, 0 for ephemeral)
  --no-open                   Do not open browser automatically
  --home <dir>                Target explicit data directory
  --profile <name>            Use isolated profile under <runtimeRoot>/profiles/<name>
  --state-dir <dir>           Directory for 0600 web-secret.json & web-launch-url
  --readonly                  Force FENCED_READONLY mode
  --seed-from-prod            Copy read-only snapshot from Desktop openbot into --profile
  --install-desktop-shortcut  Create ~/Desktop/BotStudio-Web.command symlink and exit
  --release-drain             Enable owner-local SIGUSR2 release drain (isolated loopback profile)
  --test-echo-llm             Enable deterministic streaming test echo LLM responses
  --print-url                 Print one-time bootstrap ticket URL on startup
  -h, --help                  Show this help
`);
}

function parseArgs(argv) {
  const opts = {
    host: contract.DEFAULT_HOST,
    port: contract.DEFAULT_PORT,
    openBrowser: true,
    home: null,
    profile: null,
    stateDir: process.env.BOTSTUDIO_WEB_STATE_DIR || null,
    readonly: false,
    seedFromProd: false,
    installDesktopShortcut: false,
    testEchoLlm: false,
    releaseDrain: false,
    printUrl: false,
    help: false,
    hasServerFlags: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--no-open') {
      opts.openBrowser = false;
    } else if (arg === '--readonly') {
      opts.readonly = true;
      opts.hasServerFlags = true;
    } else if (arg === '--seed-from-prod') {
      opts.seedFromProd = true;
      opts.hasServerFlags = true;
    } else if (arg === '--install-desktop-shortcut') {
      opts.installDesktopShortcut = true;
    } else if (arg === '--release-drain') {
      opts.releaseDrain = true;
      opts.hasServerFlags = true;
    } else if (arg === '--test-echo-llm') {
      opts.testEchoLlm = true;
      opts.hasServerFlags = true;
    } else if (arg === '--print-url') {
      opts.printUrl = true;
      opts.hasServerFlags = true;
    } else if (arg === '--host' && i + 1 < argv.length) {
      opts.host = argv[++i];
      opts.hasServerFlags = true;
    } else if (arg.startsWith('--host=')) {
      opts.host = arg.slice('--host='.length);
      opts.hasServerFlags = true;
    } else if (arg === '--port' && i + 1 < argv.length) {
      opts.port = Number.parseInt(argv[++i], 10);
      opts.hasServerFlags = true;
    } else if (arg.startsWith('--port=')) {
      opts.port = Number.parseInt(arg.slice('--port='.length), 10);
      opts.hasServerFlags = true;
    } else if (arg === '--home' && i + 1 < argv.length) {
      opts.home = argv[++i];
      opts.hasServerFlags = true;
    } else if (arg.startsWith('--home=')) {
      opts.home = arg.slice('--home='.length);
      opts.hasServerFlags = true;
    } else if (arg === '--profile' && i + 1 < argv.length) {
      opts.profile = argv[++i];
      opts.hasServerFlags = true;
    } else if (arg.startsWith('--profile=')) {
      opts.profile = arg.slice('--profile='.length);
      opts.hasServerFlags = true;
    } else if (arg === '--state-dir' && i + 1 < argv.length) {
      opts.stateDir = argv[++i];
      opts.hasServerFlags = true;
    } else if (arg.startsWith('--state-dir=')) {
      opts.stateDir = arg.slice('--state-dir='.length);
      opts.hasServerFlags = true;
    } else {
      throw new Error(`Unknown or incomplete CLI option: ${arg}`);
    }
  }

  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    throw new Error(`Invalid --port: ${opts.port}`);
  }
  if (opts.profile !== null && (['.', '..'].includes(opts.profile) || !/^[A-Za-z0-9._-]{1,64}$/.test(opts.profile))) {
    throw new Error(`Invalid --profile name: ${opts.profile}`);
  }
  if (opts.profile && opts.home) {
    throw new Error('Cannot pass both --profile and --home');
  }
  if (opts.releaseDrain && (!opts.profile || opts.seedFromProd || opts.installDesktopShortcut || !['127.0.0.1','::1'].includes(opts.host))) {
    throw new Error('--release-drain requires an explicit isolated loopback profile with no seeding or install');
  }
  return opts;
}

function seedProfileFromProd(targetDataDir) {
  if (!fs.existsSync(PROD_OPENBOT_DIR)) {
    return { seeded: false, reason: 'prod_dir_missing', files: [] };
  }

  fs.mkdirSync(targetDataDir, { recursive: true, mode: 0o700 });
  const copied = [];
  for (const rel of SEED_FILES) {
    const src = path.join(PROD_OPENBOT_DIR, rel);
    const dst = path.join(targetDataDir, rel);
    if (fs.existsSync(dst)) continue;
    if (!fs.existsSync(src)) continue;
    const stat = fs.lstatSync(src);
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    const raw = fs.readFileSync(src);
    const tmp = `${dst}.seed.${crypto.randomBytes(6).toString('hex')}`;
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, raw);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, dst);
    copied.push(rel);
  }
  return { seeded: true, files: copied };
}

function installDesktopShortcut() {
  const desktopDir = path.join(REAL_USER_HOME, 'Desktop');
  const linkPath = path.join(desktopDir, 'BotStudio-Web.command');
  const targetPath = path.join(WEB_REPLICA_ROOT, 'scripts', 'BotStudio-Web.command');
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Launcher script not found: ${targetPath}`);
  }
  fs.mkdirSync(desktopDir, { recursive: true });
  try {
    const existing = fs.lstatSync(linkPath);
    if (existing.isSymbolicLink() || existing.isFile()) {
      fs.unlinkSync(linkPath);
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  fs.symlinkSync(targetPath, linkPath);
  return { linkPath, targetPath };
}

// No force-stop fallback. On timeout the same process accepts writes again
// and the release controller must treat the attempt as refused.
async function drainForRelease(server, {timeoutMs=5000,pollMs=50}={}) {
  const deadline=performance.now()+timeoutMs;
  do {
    const result=await server.closeForRelease({deadline});
    if(result.closed)return 'closed';
    const left=deadline-performance.now();
    if(left<=0)break;
    await delay(Math.min(left,pollMs));
  } while(performance.now()<deadline);
  if(!server.cancelReleaseDrain())throw Error('Release drain cancellation was not confirmed');
  return 'busy';
}

function resolveLaunchPaths(opts) {
  const runtimeRoot = defaultRuntimeRoot();
  let dataDir;
  let isolated;
  let stateDir;

  if (opts.profile) {
    dataDir = path.join(runtimeRoot, 'profiles', opts.profile);
    isolated = true;
    stateDir = opts.stateDir
      ? path.resolve(opts.stateDir)
      : path.join(runtimeRoot, 'state', opts.profile);
  } else if (opts.home) {
    dataDir = path.resolve(opts.home);
    isolated = dataDir !== PROD_OPENBOT_DIR;
    const homeHash = crypto.createHash('sha256').update(dataDir).digest('hex').slice(0, 16);
    stateDir = opts.stateDir
      ? path.resolve(opts.stateDir)
      : path.join(runtimeRoot, 'state', homeHash);
  } else {
    dataDir = PROD_OPENBOT_DIR;
    isolated = false;
    stateDir = opts.stateDir
      ? path.resolve(opts.stateDir)
      : path.join(runtimeRoot, 'default');
  }

  return { runtimeRoot, dataDir, isolated, stateDir };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[botstudio-web] ${err.message}`);
    process.exit(2);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (opts.installDesktopShortcut) {
    const installed = installDesktopShortcut();
    console.log(`[botstudio-web] desktop shortcut installed: ${installed.linkPath} -> ${installed.targetPath}`);
    if (!opts.hasServerFlags) {
      process.exit(0);
    }
  }

  const { runtimeRoot, dataDir, isolated, stateDir } = resolveLaunchPaths(opts);
  if (opts.profile && opts.seedFromProd) seedProfileFromProd(dataDir);

  // Require server AFTER resolving paths so pre-require env is clean
  const { createWebServer } = require('../server/index');
  const nativeLane = process.env.BOTSTUDIO_WEB_NATIVE_LANE==='1'
    ? require('../server/native-lane-bootstrap').openConfiguredNativeLane({
        stateDir,dataDir,enabled:true,isolated,host:opts.host,readonly:opts.readonly,
      }) : null;
  // This optional check is supplied only by the trusted local bootstrap.
  function requireActivation(){
    if(nativeLane?.assertActivationReady && nativeLane.assertActivationReady()!==true)
      throw Error('Reviewed native activation is no longer current.');
  }
  let webServer,bound;
  try {
    requireActivation();
    webServer = await createWebServer({
    host: opts.host,
    port: opts.port,
    dataDir,
    stateDir,
    runtimeRoot,
    isolated,
    readonly: opts.readonly,
    testEchoLlm: opts.testEchoLlm,
    ...(nativeLane ? {nativeHandoffOwnerAction:input=>{requireActivation();return nativeLane.ownerAction(input);},
      nativeHandoffReadiness:()=>{try{requireActivation();return nativeLane.readiness();}catch{return false;}},
      nativeHandoffReleaseIdle:nativeLane.releaseIdle,
      ...(nativeLane.releaseReview?{nativeHandoffReleaseReview:nativeLane.releaseReview}:{})}:{}),
  });

    requireActivation();
    bound = await webServer.listen();
    requireActivation();
  }catch(error){
    try{await webServer?.close();}catch{}
    try{await nativeLane?.close();}catch{}
    throw error;
  }
  let shuttingDown = false;
  let releaseInProgress = false;
  if(opts.releaseDrain){
    // Only the OS owner can submit this request. No HTTP/control token path.
    process.on('SIGUSR2',async()=>{
      if(shuttingDown||releaseInProgress)return;
      releaseInProgress=true;
      try{
        process.stdout.write('[botstudio-web] release-drain started\n');
        const result=await drainForRelease(webServer);
        if(result==='busy'){
          process.stdout.write('[botstudio-web] release-drain refused busy\n');
          return;
        }
        shuttingDown=true;
        await nativeLane?.close();
        process.stdout.write('[botstudio-web] release-drain complete\n',()=>process.exit(0));
      }catch{
        // A close failure is never a receipt for a release. The controller
        // must not install files based only on a PID disappearing.
        process.stderr.write('[botstudio-web] release-drain failed\n');
      }finally{releaseInProgress=false;}
    });
  }
  if (opts.printUrl) {
    const printedTicket = webServer.security.mintTicket();
    console.log(printedTicket.url);
  } else {
    console.log(
      `[botstudio-web] listening on ${bound.baseUrl} mode=${bound.mode} profileHash=${bound.profileHash} pid=${process.pid}`
    );
  }

  if (opts.openBrowser) {
    const openTicket = webServer.security.mintTicket();
    execFile('/usr/bin/open', [openTicket.url], (err) => {
      if (err) {
        console.error(`[botstudio-web] failed to open browser: ${err.message}`);
      }
    });
  }

  const shutdown = async (signal) => {
    if (shuttingDown || releaseInProgress) return;
    shuttingDown = true;
    try {
      await webServer.close();
    } catch (_) {} finally {
      try { await nativeLane?.close(); } catch (_) {}
    }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[botstudio-web] fatal: ${err?.stack || err?.message || err}`);
    process.exit(1);
  });
}

module.exports = { parseArgs, resolveLaunchPaths, seedProfileFromProd, installDesktopShortcut, drainForRelease };
