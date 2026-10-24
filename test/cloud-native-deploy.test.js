'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

test('native services share the host and use two non-root service processes', () => {
  const manager = read('deploy/desktop/openbot-desktops.service');
  const node = read('deploy/node/openbot-node-native.service');
  for (const unit of [manager, node]) {
    assert.match(unit, /^User=openbot$/m);
    assert.match(unit, /^Group=openbot$/m);
    assert.match(unit, /^KillMode=control-group$/m);
    assert.doesNotMatch(unit, /docker|PrivateTmp|ProtectSystem|RootDirectory|PrivateNetwork|RestrictNamespaces|NoNewPrivileges/);
  }
  assert.match(manager, /RuntimeDirectory=openbot-desktops/);
  assert.match(manager, /desktop-runtime\/shared-host\.js/);
  assert.match(node, /Requires=openbot-desktops\.service/);
  assert.match(node, /deploy\/node\/run-native\.sh --no-channels/);
  assert.doesNotMatch(manager, /@\.service/);
});

test('native entrypoint preserves Node lease/auth flags and loopback address', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-native-entry-owned-'));
  try {
    const home = path.join(tmp, 'home'); fs.mkdirSync(home);
    const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin);
    const config = path.join(tmp, 'desktop.json'); fs.writeFileSync(config, '{}');
    const argsFile = path.join(tmp, 'args');
    const stub = (name, body) => { const file = path.join(bin, name); fs.writeFileSync(file, '#!/bin/sh\n' + body); fs.chmodSync(file, 0o755); return file; };
    stub('id', 'echo 10001\n');
    stub('flock', 'exit 0\n');
    const node = stub('node-owned', 'printf "%s\\n" "$@" > "$OWNED_ARGS"\n');
    const browser = stub('chromium-owned', 'exit 0\n');
    const result = spawnSync('/bin/sh', [path.join(root, 'deploy/node/run-native.sh'), '--no-channels'], {
      encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH,
        OPENBOT_NODE_EXECUTABLE: node, OPENBOT_DATA_DIR: home,
        OPENBOT_BROWSER_EXECUTABLE: browser, OPENBOT_DESKTOP_CONFIG: config, OWNED_ARGS: argsFile }
    });
    assert.equal(result.status, 0, result.stderr);
    const args = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
    assert.deepEqual(args.slice(1), ['serve', '--home', home, '--host', '127.0.0.1', '--port', '4718', '--with-browser', '--browser', browser, '--with-desktop', '--desktop-config', config, '--no-channels']);
    assert.equal(args[0], path.join(root, 'node/index.js'));
    assert.ok(fs.existsSync(path.join(home, '.node-native.lock')));
    assert.ok(!fs.existsSync(path.join(home, '.node-instance.lock')));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('native installer retains verification/cancel journal and pinned browser install', () => {
  const source = read('deploy/desktop/install.py');
  assert.match(source, /hashlib\.sha256\(data\)\.hexdigest\(\)==expected\[name\]/);
  assert.match(source, /os\.killpg\(p\.pid,signal\.SIGTERM\)/);
  assert.match(source, /'runuser','--user','openbot'/);
  assert.match(source, /'ci','--omit=dev','--ignore-scripts','--engine-strict'/);
  assert.match(source, /'install','--no-shell','chromium'/);
  assert.match(source, /'playwright-core'\)=='1\.62\.1'/);
  assert.match(source, /browser,'--headless'/);
  assert.match(source, /sandboxProbe/);
  assert.match(source, /NEEDRESTART_MODE=l/);
  assert.match(source, /'--no-upgrade'/);
  assert.doesNotMatch(source, /--no-sandbox|curl|docker|xfdesktop4|xfce4-panel|xfce4-appfinder/);
  assert.match(source, /'xfwm4','thunar','mousepad'/);
  const inspect = read('deploy/desktop/inspect.py');
  assert.match(inspect, /Debian 12\+ 或 Ubuntu 22\.04\+/);
  assert.match(inspect, /22,19,0/);
  assert.doesNotMatch(inspect, /docker/);
});
