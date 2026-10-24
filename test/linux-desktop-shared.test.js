'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { LinuxDesktop, guiEnvironment, linuxComponentsAvailable, SESSION_MARKER } = require('../desktop-runtime/linux-desktop');

function directory(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'obs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function processes({ invalidDisplay = false, failDisplay = false, failBrowser = false, windowDelay = 0, failWindow = false } = {}) {
  const calls = [], events = [];
  let sequence = 1000000, display = 110;
  const spawnProcess = (file, args, options) => {
    const child = new EventEmitter();
    Object.assign(child, { pid: sequence++, exitCode: null, signalCode: null,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    child.stdio = [child.stdin, child.stdout, child.stderr, ...(options.stdio.length === 4 ? [new PassThrough()] : [])];
    const call = { file, args, options: { ...options, env: { ...options.env } }, child, signals: [] };
    calls.push(call);
    const exit = (code, signal = null) => {
      if (child.exitCode != null || child.signalCode) return;
      child.exitCode = code; child.signalCode = signal;
      child.emit('exit', code, signal); child.emit('close', code, signal);
    };
    child.kill = signal => { call.signals.push(signal); events.push({ file, signal }); setImmediate(() => exit(null, signal)); return true; };
    setImmediate(() => {
      if (file === '/test/chromium' && failBrowser) {
        child.emit('error', new Error('browser executable absent'));
        exit(1);
      } else if (file === 'Xvfb') {
        if (failDisplay) exit(1);
        else child.stdio[3].write(invalidDisplay ? 'bad-display\n' : String(display++) + '\n');
      } else if (file === 'xdotool') {
        if (args[0] === 'search') {
          setTimeout(() => { if (!failWindow) child.stdout.write('12345\n'); exit(failWindow ? 1 : 0); }, windowDelay);
        } else exit(0);
      } else if (file === 'dbus-daemon') child.stdout.write('unix:path=/private/session-bus\n');
      else if (['xauth', 'xdpyinfo', 'xprop'].includes(file)) {
        if (file === 'xprop') child.stdout.write('_NET_SUPPORTING_WM_CHECK(WINDOW): window id # 0xa\n');
        exit(0);
      }
    });
    return child;
  };
  return { spawnProcess, calls, events };
}
function backend(root, bot, processFixture, workspace) {
  const desktop = new LinuxDesktop({ home: path.join(root, bot), workspace: workspace || path.join(root, 'shared'),
    tempDir: root, chromium: '/test/chromium', spawnProcess: processFixture.spawnProcess });
  desktop.available = true;
  desktop.capture = async () => ({});
  desktop.closeOrphans = async () => {};
  return desktop;
}

test('component admission requires Linux and executable components, without Docker', () => {
  const checked = [];
  assert.equal(linuxComponentsAvailable('/browser', { platform: 'linux', access: value => checked.push(value) }), true);
  assert.deepEqual(checked, ['Xvfb', 'xauth', 'xdpyinfo', 'xprop', 'xdotool', 'xclip', 'scrot',
    'dbus-daemon', 'xfwm4', 'thunar', 'mousepad'].map(name => '/usr/bin/' + name).concat('/browser'));
  assert.equal(linuxComponentsAvailable('/browser', { platform: 'darwin', access() {} }), false);
  assert.equal(linuxComponentsAvailable('/browser', { platform: 'linux', access() { throw new Error('absent'); } }), false);
});

test('same-host starts allocate distinct displays and private GUI sessions with shared workspace', async t => {
  const root = directory(t), fixture = processes();
  const a = backend(root, 'a', fixture), b = backend(root, 'b', fixture);
  t.after(() => Promise.all([a.close(), b.close()]));
  await Promise.all([a.start(), b.start()]);
  assert.notEqual(a.env.DISPLAY, b.env.DISPLAY);
  assert.notEqual(a.env.XAUTHORITY, b.env.XAUTHORITY);
  assert.notEqual(a.env.XDG_RUNTIME_DIR, b.env.XDG_RUNTIME_DIR);
  assert.notEqual(a.env.TMPDIR, b.env.TMPDIR);
  assert.equal(a.env.TMPDIR, path.join(a.sessionDir, 'tmp'));
  assert.equal(fs.statSync(a.env.TMPDIR).mode & 0o777, 0o700);
  assert.equal(a.env.USER, os.userInfo().username);
  assert.equal(a.env.LOGNAME, os.userInfo().username);
  assert.notEqual(a.env[SESSION_MARKER], b.env[SESSION_MARKER]);
  assert.equal(a.workspace, b.workspace);
  assert.notEqual(a.home, b.home);
  assert.equal(fs.statSync(a.sessionDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(a.env.XAUTHORITY).mode & 0o777, 0o600);
  for (const call of fixture.calls.filter(call => call.file === 'Xvfb')) {
    assert.deepEqual(call.args.slice(0, 2), ['-displayfd', '3']);
    assert(call.args.includes('-auth'));
    assert(!call.args.includes('-ac'));
    assert(!call.args.includes(':99'));
    assert.equal(call.options.stdio[3], 'pipe');
    assert.equal(call.options.env.DISPLAY, undefined);
    assert.equal(call.options.env.SSH_AUTH_SOCK, undefined);
    assert.equal(call.options.env.DBUS_SESSION_BUS_ADDRESS, undefined);
    assert.equal(call.options.cwd, a.workspace);
    const auth = fixture.calls.filter(item => item.file === 'xauth' && item.args[1] === call.options.env.XAUTHORITY);
    assert.equal(auth.length, 2);
    assert.equal(auth[0].args.at(-1), auth[1].args.at(-1));
    assert.match(auth[1].args[3], /^:11[01]$/);
  }
  for (const file of ['/test/chromium', 'thunar', 'mousepad', 'xfdesktop', 'xfce4-panel']) {
    assert.equal(fixture.calls.some(call => call.file === file), false, file + ' must be on demand or absent');
  }
  const wm = fixture.calls.filter(call => call.file === 'xfwm4');
  assert.equal(wm.length, 2);
  assert(wm.every(call => call.args.includes('--compositor=off')));
  await a.launch('files');
  assert.equal(fixture.calls.filter(call => call.file === 'thunar').length, 1);
  assert.equal(fixture.calls.find(call => call.file === 'thunar').args[0], a.workspace);
  assert.equal(a.env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/private/session-bus');
});

for (const mode of ['invalidDisplay', 'failDisplay']) {
  test(`display allocation ${mode} cleans only its startup and retains shared data`, async t => {
    const root = directory(t), fixture = processes({ [mode]: true });
    const a = backend(root, 'a', fixture);
    fs.mkdirSync(a.workspace, { recursive: true });
    fs.writeFileSync(path.join(a.workspace, 'kept.txt'), 'shared');
    await assert.rejects(a.start(), { code: 'DESKTOP_DISPLAY_FAILED' });
    assert.equal(a.sessionDir, null);
    assert.equal(a.env, null);
    assert.equal(a.children.size, 0);
    assert.equal(fs.readFileSync(path.join(a.workspace, 'kept.txt'), 'utf8'), 'shared');
    assert.equal(fixture.calls.some(call => call.file === 'dbus-daemon'), false);
  });
}

test('browser is lazy, concurrent/repeated launch reuses one process and profile survives reopen', async t => {
  const root = directory(t), fixture = processes();
  const a = backend(root, 'a', fixture), b = backend(root, 'b', fixture);
  t.after(() => Promise.all([a.close(), b.close()]));
  await Promise.all([a.start(), b.start()]);
  await Promise.all([a.launch('browser'), a.launch('browser'), b.launch('browser')]);
  await a.launch('browser');
  let browsers = fixture.calls.filter(call => call.file === '/test/chromium');
  assert.equal(browsers.length, 2);
  assert.notEqual(browsers[0].args.find(arg => arg.startsWith('--user-data-dir=')), browsers[1].args.find(arg => arg.startsWith('--user-data-dir=')));
  const profile = path.join(a.home, 'chromium');
  fs.writeFileSync(path.join(profile, 'state'), 'persistent');
  const previousMarker = a.sessionMarker;
  await a.close();
  assert.equal(b.browser.exitCode, null);
  assert(browsers.find(call => call.options.env.HOME === a.home).signals.length >= 1);
  assert.equal(browsers.find(call => call.options.env.HOME === b.home).signals.length, 0);
  await a.start();
  assert.notEqual(a.sessionMarker, previousMarker);
  assert.equal(fs.readFileSync(path.join(profile, 'state'), 'utf8'), 'persistent');
  await a.launch('browser');
  browsers = fixture.calls.filter(call => call.file === '/test/chromium');
  assert.equal(browsers.length, 3);
  assert(browsers[2].args.includes('--user-data-dir=' + profile));
});

function proc(root, pid, marker, starttime = '123', uid = process.getuid()) {
  const dir = path.join(root, String(pid));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'status'), `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\nState:\tS (sleeping)\n`);
  fs.writeFileSync(path.join(dir, 'environ'), `HOME=/shared\0${SESSION_MARKER}=${marker}\0`);
  const fields = ['S', ...Array(18).fill('0'), starttime];
  fs.writeFileSync(path.join(dir, 'stat'), `${pid} (name with ) parentheses) ${fields.join(' ')}\n`);
}

test('orphan cleanup signals exact session marker only, preserving unrelated and sibling processes', async t => {
  const root = directory(t), signals = [];
  proc(root, 5001, 'mine'); proc(root, 5002, 'sibling'); proc(root, 5003, 'other');
  proc(root, 5004, 'mine', '456', process.getuid() + 1);
  const a = new LinuxDesktop({ procRoot: root, signalProcess(pid, signal) {
    signals.push([pid, signal]); fs.rmSync(path.join(root, String(pid)), { recursive: true });
  } });
  a.sessionMarker = 'mine';
  await a.closeOrphans();
  assert.deepEqual(signals, [[5001, 'SIGTERM']]);
  assert(fs.existsSync(path.join(root, '5002')));
  assert(fs.existsSync(path.join(root, '5003')));
  assert(fs.existsSync(path.join(root, '5004')));
});

test('orphan revalidation skips a reused PID and a marker changed after enumeration', async t => {
  const root = directory(t), signals = [];
  proc(root, 5001, 'mine'); proc(root, 5002, 'mine');
  const a = new LinuxDesktop({ procRoot: root, signalProcess: (...args) => signals.push(args) });
  a.sessionMarker = 'mine';
  const enumerate = a.ownedProcesses.bind(a);
  a.ownedProcesses = async () => {
    const found = await enumerate();
    proc(root, 5001, 'sibling', '999');
    proc(root, 5002, 'sibling');
    return found;
  };
  await a.closeOrphans();
  assert.deepEqual(signals, []);
});

test('an unconfirmed cleanup keeps session evidence and permits close retry', async t => {
  const root = directory(t), fixture = processes();
  const a = backend(root, 'a', fixture);
  await a.start();
  const session = a.sessionDir, env = a.env;
  a.closeOrphans = async () => { throw Object.assign(new Error('uncertain'), { code: 'DESKTOP_CLOSE_UNCONFIRMED' }); };
  await assert.rejects(a.close(), { code: 'DESKTOP_CLOSE_UNCONFIRMED' });
  assert.equal(a.sessionDir, session);
  assert.equal(a.env, env);
  assert(fs.existsSync(session));
  a.closeOrphans = async () => {};
  await a.close();
  assert.equal(a.sessionDir, null);
});


test('browser spawn failure is reported and a later launch can retry', async t => {
  const root = directory(t), fixture = processes({ failBrowser: true });
  const a = backend(root, 'a', fixture);
  t.after(() => a.close());
  await a.start();
  await assert.rejects(a.launch('browser'), { code: 'DESKTOP_COMPONENT_MISSING' });
  assert.equal(a.browserStarting, null);
  assert.equal(a.browser, null);
  await assert.rejects(a.launch('browser'), { code: 'DESKTOP_COMPONENT_MISSING' });
  assert.equal(fixture.calls.filter(call => call.file === '/test/chromium').length, 2);
});

test('direct-child termination skips a reused PID and never signals its process group', async t => {
  const root = directory(t), signals = [];
  proc(root, 5001, 'mine', '999');
  const a = new LinuxDesktop({ procRoot: root });
  const child = { pid: 5001, exitCode: null, signalCode: null, desktopIdentity: { starttime: '123' },
    kill: signal => signals.push(signal) };
  a.kill(child);
  assert.deepEqual(signals, []);
  child.desktopIdentity.starttime = '999';
  a.kill(child);
  assert.deepEqual(signals, ['SIGTERM']);
});

test('a stubborn owned orphan escalates with bounded unconfirmed result', async t => {
  const root = directory(t), signals = [];
  proc(root, 5001, 'mine');
  const a = new LinuxDesktop({ procRoot: root, signalProcess: (pid, signal) => signals.push([pid, signal]) });
  a.sessionMarker = 'mine';
  const started = Date.now();
  await assert.rejects(a.closeOrphans(), { code: 'DESKTOP_CLOSE_UNCONFIRMED' });
  assert(Date.now() - started < 5000);
  assert.equal(signals[0][1], 'SIGTERM');
  assert(signals.some(([, signal]) => signal === 'SIGKILL'));
  assert(signals.every(([pid]) => pid === 5001));
  assert.equal(a.sessionMarker, 'mine');
});

test('Linux /proc cleanup leaves real sibling and unrelated processes alive', { skip: process.platform !== 'linux' }, async t => {
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const marker = require('node:crypto').randomUUID();
  const children = [marker, marker + '-sibling', marker + '-unrelated'].map(value => spawn(process.execPath,
    ['-e', 'setInterval(() => {}, 1000)'], { env: { PATH: process.env.PATH, [SESSION_MARKER]: value }, stdio: 'ignore' }));
  t.after(async () => {
    await Promise.all(children.map(async child => {
      if (child.exitCode != null || child.signalCode) return;
      const ended = once(child, 'exit');
      child.kill('SIGKILL');
      await ended;
    }));
  });
  await Promise.all(children.map(child => once(child, 'spawn')));
  const a = new LinuxDesktop();
  a.sessionMarker = marker;
  await a.closeOrphans();
  assert(children[0].signalCode || children[0].exitCode != null);
  assert.equal(children[1].exitCode, null);
  assert.equal(children[1].signalCode, null);
  assert.equal(children[2].exitCode, null);
  assert.equal(children[2].signalCode, null);
  process.kill(children[1].pid, 0);
  process.kill(children[2].pid, 0);
});


test('GUI identity comes from OS account rather than inherited USER/LOGNAME and temp is private', () => {
  const previous = { USER: process.env.USER, LOGNAME: process.env.LOGNAME, TMPDIR: process.env.TMPDIR };
  Object.assign(process.env, { USER: 'spoofed-user', LOGNAME: 'spoofed-login', TMPDIR: '/host-temp' });
  try {
    const env = guiEnvironment('/bot/home', '/bot/session', ':12', '/bot/auth', 'marker');
    assert.equal(env.USER, os.userInfo().username);
    assert.equal(env.LOGNAME, os.userInfo().username);
    assert.equal(env.TMPDIR, '/bot/session/tmp');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});


test('app launch waits for a mapped own window then focuses it before input can run', async t => {
  const root = directory(t), fixture = processes({ windowDelay: 100 });
  const a = backend(root, 'a', fixture);
  t.after(() => a.close());
  await a.start();
  const launched = a.launch('editor');
  let done = false; launched.then(() => { done = true; });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(done, false);
  await launched;
  const app = fixture.calls.find(call => call.file === 'mousepad');
  const search = fixture.calls.find(call => call.file === 'xdotool' && call.args[0] === 'search');
  assert(search.args.includes('--onlyvisible'));
  assert(search.args.includes('--sync'));
  assert.deepEqual(search.args.slice(search.args.indexOf('--pid'), search.args.indexOf('--pid') + 2), ['--pid', String(app.child.pid)]);
  assert(fixture.calls.some(call => call.file === 'xdotool' && call.args.join(' ') === 'windowactivate --sync 12345'));
});

test('missing app window rejects launch without falsely reporting an observed ready app', async t => {
  const root = directory(t), fixture = processes({ failWindow: true });
  const a = backend(root, 'a', fixture);
  t.after(() => a.close());
  await a.start();
  await assert.rejects(a.launch('editor'), { code: 'DESKTOP_COMPONENT_FAILED' });
  assert(!fixture.calls.some(call => call.file === 'xdotool' && call.args[0] === 'windowactivate'));
});


test('long temporary roots fail diagnostically before GUI spawn and remove session scratch', async t => {
  const root = directory(t), fixture = processes();
  const a = backend(root, 'a', fixture);
  a.tempDir = path.join(root, 'x'.repeat(80));
  fs.mkdirSync(a.tempDir);
  await assert.rejects(a.start(), { code: 'DESKTOP_TEMP_PATH_TOO_LONG' });
  assert.equal(fixture.calls.length, 0);
  assert.equal(a.sessionDir, null);
  assert.deepEqual(fs.readdirSync(a.tempDir), []);
});


test('close lets Chromium exit while X11 and private D-Bus are still alive', async t => {
  const root = directory(t), fixture = processes();
  const a = backend(root, 'a', fixture);
  await a.start(); await a.launch('browser');
  await a.close();
  const browser = fixture.events.findIndex(item => item.file === '/test/chromium');
  const xserver = fixture.events.findIndex(item => item.file === 'Xvfb');
  const dbus = fixture.events.findIndex(item => item.file === 'dbus-daemon');
  assert(browser >= 0 && xserver > browser && dbus > browser);
});
