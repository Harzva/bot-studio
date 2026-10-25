'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fleet = require('../src/fleet');
const { LOCK_NAME } = require('../src/node-instance-lock');

const entry = path.resolve(__dirname, '../node/index.js');
function cli(args, preload) {
  const child = spawn(process.execPath, [...(preload ? ['--require', preload] : []), entry, ...args],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const result = { child, stdout: '', stderr: '', ended: false };
  child.stdout.on('data', value => { result.stdout += value; });
  child.stderr.on('data', value => { result.stderr += value; });
  result.exit = new Promise(resolve => child.on('exit', (code, signal) => {
    result.ended = true; resolve({ code, signal });
  }));
  return result;
}
async function ready(p) {
  const end = Date.now() + 6000;
  while (!p.stdout.includes('已启动')) {
    if (p.ended || Date.now() > end) throw new Error('serve failed: ' + p.stdout + p.stderr);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
async function until(check) {
  const end = Date.now() + 6000;
  while (!check()) {
    if (Date.now() > end) throw new Error('expected child lifecycle state was not reached');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
function snapshot(dir) {
  if (!fs.existsSync(dir)) return null;
  return Object.fromEntries(fs.readdirSync(dir).sort().map(name => {
    const file = path.join(dir, name), stat = fs.lstatSync(file);
    return [name, stat.isDirectory() ? snapshot(file) : {
      mode: stat.mode, mtime: stat.mtimeMs, size: stat.size,
      hash: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    }];
  }));
}
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-node-cli-'));
  const home = path.join(dir, 'home');
  const children = [];
  t.after(async () => {
    await Promise.all(children.map(async p => { if (!p.ended) { p.child.kill('SIGKILL'); await p.exit; } }));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, home, start(args, preload) {
    const p = cli([...args, '--home', home], preload); children.push(p); return p;
  } };
}

const infoCases = [
  { args: ['--help'] }, { args: ['-h'] }, { args: ['help'] },
  { args: ['serve', '--help'] }, { args: ['--help', 'serve'] },
  { args: ['token', '--help'] }, { args: ['import', '-h'] },
  { args: ['--version'], version: true }, { args: ['-v'], version: true },
  { args: ['serve', '--version'], version: true },
  { args: ['--version', '--help'] }
];
async function assertReadonlyInfo(f) {
  const before = snapshot(f.home), marker = path.join(f.dir, 'info-side-effect');
  const preload = path.join(f.dir, 'info-guard.cjs');
  fs.writeFileSync(preload, `const Module=require('module'),fs=require('fs'),old=Module._load;
    function trip(action){fs.appendFileSync(${JSON.stringify(marker)},action+'\\n');throw Error('information command attempted '+action);}
    Module._load=function(request,parent){const value=old.apply(this,arguments);
      if(parent&&parent.filename===${JSON.stringify(entry)}){
        if(request==='./runtime')return {...value,NodeRuntime:class{constructor(){trip('runtime');}}};
        if(request==='./server')return {...value,createNodeServer(){trip('server');}};
        if(request==='../src/node-instance-lock')return {...value,acquireNodeInstanceLock(){trip('lock');}};
      }return value;};`);
  for (const { args, version } of infoCases) {
    const p = f.start(args, preload);
    const deadline = setTimeout(() => p.child.kill('SIGKILL'), 3000);
    try { assert.equal((await p.exit).code, 0, args.join(' ') + ': ' + p.stdout + p.stderr); }
    finally { clearTimeout(deadline); }
    if (version) assert.equal(p.stdout, require('../package.json').version + '\n');
    else assert.match(p.stdout, /^OpenBot Node\n[\s\S]*--version, -v/);
    assert.doesNotMatch(p.stdout, /已启动|obn_info_fixture/);
    assert.equal(p.stderr, '');
    assert(!fs.existsSync(marker), 'must not acquire a lock, construct runtime or create a server');
    assert.deepEqual(snapshot(f.home), before, args.join(' ') + ' must leave home unchanged');
  }
}

test('help and version flags exit without initializing a missing home, including command flags and help precedence', async t => {
  const f = fixture(t);
  await assertReadonlyInfo(f);
  assert.equal(snapshot(f.home), null);
});

test('help and version flags preserve existing identity and configuration without invoking runtime services', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.home);
  fs.writeFileSync(path.join(f.home, 'node.json'), JSON.stringify({ token: 'obn_info_fixture', name: 'existing' }), { mode: 0o600 });
  fs.writeFileSync(path.join(f.home, 'bots.json'), JSON.stringify({ bots: [], primaryBotId: 'preserved' }), { mode: 0o600 });
  await assertReadonlyInfo(f);
});

test('help and version flags work beside a running owner without taking its lock or stopping it', async t => {
  const f = fixture(t);
  const owner = f.start(['serve', '--port', '0', '--no-channels']);
  await ready(owner);
  await assertReadonlyInfo(f);
  assert.equal(owner.ended, false);
  assert(fs.existsSync(path.join(f.home, LOCK_NAME)));
  owner.child.kill('SIGTERM');
  assert.equal((await owner.exit).code, 0);
});

test('second serve and import reject before runtime construction; SIGTERM and SIGKILL allow safe restart', async t => {
  const f = fixture(t);
  const first = f.start(['serve', '--port', '0', '--no-channels']);
  await ready(first);
  const before = snapshot(f.home);
  const marker = path.join(f.dir, 'runtime-constructed');
  const preload = path.join(f.dir, 'runtime-guard.cjs');
  fs.writeFileSync(preload, `const Module=require('module'), fs=require('fs'), old=Module._load;
    Module._load=function(request,parent){const value=old.apply(this,arguments);
      if(request==='./runtime'&&parent&&parent.filename===${JSON.stringify(entry)})
        return {...value,NodeRuntime:class{constructor(){fs.writeFileSync(${JSON.stringify(marker)},'constructed');throw Error('runtime constructed')}}};
      return value;};`);
  const second = f.start(['serve', '--port', '0', '--no-channels'], preload);
  assert.equal((await second.exit).code, 1);
  assert.match(second.stdout, /Node home lock/);
  const bundle = path.join(f.dir, 'fleet.json');
  fs.writeFileSync(bundle, JSON.stringify(fleet.exportBundle({ bots: [] })));
  const importer = f.start(['import', '--in', bundle], preload);
  assert.equal((await importer.exit).code, 1);
  assert.match(importer.stdout, /Node home lock/);
  assert(!fs.existsSync(marker));
  assert.deepEqual(snapshot(f.home), before);
  first.child.kill('SIGTERM');
  assert.equal((await first.exit).code, 0);
  assert(!fs.existsSync(path.join(f.home, LOCK_NAME)));
  const secondOwner = f.start(['serve', '--port', '0', '--no-channels']);
  await ready(secondOwner);
  secondOwner.child.kill('SIGKILL'); await secondOwner.exit;
  assert(fs.existsSync(path.join(f.home, LOCK_NAME)));
  const thirdOwner = f.start(['serve', '--port', '0', '--no-channels']);
  await ready(thirdOwner);
  thirdOwner.child.kill('SIGINT');
  assert.equal((await thirdOwner.exit).code, 0);
});

test('token and export only read existing home files and never initialize a missing home', async t => {
  const f = fixture(t);
  const tokenMissing = f.start(['token']);
  assert.equal((await tokenMissing.exit).code, 1);
  assert.match(tokenMissing.stdout, /现有节点身份/);
  assert.equal(snapshot(f.home), null);
  const out = path.join(f.dir, 'fleet.json');
  const exportMissing = f.start(['export', '--out', out]);
  assert.equal((await exportMissing.exit).code, 1);
  assert.equal(snapshot(f.home), null);
  assert(!fs.existsSync(out));
  fs.mkdirSync(f.home);
  fs.writeFileSync(path.join(f.home, 'node.json'), JSON.stringify({ token: 'obn_existing', name: 'existing' }), { mode: 0o600 });
  fs.writeFileSync(path.join(f.home, 'bots.json'), JSON.stringify({ bots: [], shared: { files: [], skills: [] } }), { mode: 0o600 });
  const before = snapshot(f.home);
  const token = f.start(['token']);
  assert.equal((await token.exit).code, 0);
  assert.equal(token.stdout, 'obn_existing\n');
  const exported = f.start(['export', '--out', out]);
  assert.equal((await exported.exit).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')).bots, []);
  assert.deepEqual(snapshot(f.home), before);
});

test('export rejects home destinations, including symlink aliases and hardlinks', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.home);
  const bots = path.join(f.home, 'bots.json');
  fs.writeFileSync(bots, JSON.stringify({ bots: [] }), { mode: 0o600 });
  const alias = path.join(f.dir, 'alias');
  fs.symlinkSync(f.home, alias);
  const linkedFile = path.join(f.dir, 'linked-output');
  fs.symlinkSync(bots, linkedFile);
  const dangling = path.join(f.dir, 'dangling-output');
  fs.symlinkSync(path.join(f.home, 'new.json'), dangling);
  const hardlink = path.join(f.dir, 'hardlink-output');
  fs.linkSync(bots, hardlink);
  const before = snapshot(f.home);
  for (const out of [bots, path.join(alias, 'new.json'), linkedFile, dangling, hardlink]) {
    const exported = f.start(['export', '--out', out]);
    assert.equal((await exported.exit).code, 1);
    assert.match(exported.stdout, /export 只读|export 不覆盖硬链接/);
    assert.deepEqual(snapshot(f.home), before);
  }
});

test('listen failure closes runtime and releases ownership; standalone import also releases', async t => {
  const f = fixture(t);
  const first = f.start(['serve', '--port', '0', '--host', 'invalid host', '--no-channels']);
  assert.equal((await first.exit).code, 1);
  assert.match(first.stdout, /监听失败/);
  assert(!fs.existsSync(path.join(f.home, LOCK_NAME)));
  const bundle = path.join(f.dir, 'fleet.json');
  fs.writeFileSync(bundle, JSON.stringify(fleet.exportBundle({ bots: [{ id: 'one', name: 'One' }] })));
  const importer = f.start(['import', '--in', bundle]);
  assert.equal((await importer.exit).code, 0);
  assert(!fs.existsSync(path.join(f.home, LOCK_NAME)));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, 'bots.json'), 'utf8')).bots[0].id, 'one');
});

test('shutdown retains the gate until node.close resolves', async t => {
  const f = fixture(t);
  const marker = path.join(f.dir, 'closing');
  const preload = path.join(f.dir, 'slow-close.cjs');
  fs.writeFileSync(preload, `const Module=require('module'),fs=require('fs'),old=Module._load;
    Module._load=function(request,parent){const value=old.apply(this,arguments);
      if(request==='./server'&&parent&&parent.filename===${JSON.stringify(entry)})
        return {...value,createNodeServer(options){const node=value.createNodeServer(options),close=node.close;
          node.close=async()=>{fs.writeFileSync(${JSON.stringify(marker)},'closing');
            await new Promise(resolve=>setTimeout(resolve,400));return close();};return node;}};
      return value;};`);
  const first = f.start(['serve', '--port', '0', '--no-channels'], preload);
  await ready(first);
  first.child.kill('SIGTERM');
  await until(() => fs.existsSync(marker));
  const second = f.start(['serve', '--port', '0', '--no-channels']);
  assert.equal((await second.exit).code, 1);
  assert.match(second.stdout, /Node home lock/);
  assert(fs.existsSync(path.join(f.home, LOCK_NAME)));
  assert.equal((await first.exit).code, 0);
  assert(!fs.existsSync(path.join(f.home, LOCK_NAME)));
});

test('a hung close has a bounded process exit and leaves metadata for verified recovery', async t => {
  const f = fixture(t);
  const preload = path.join(f.dir, 'hung-close.cjs');
  fs.writeFileSync(preload, `const Module=require('module'),old=Module._load;
    Module._load=function(request,parent){const value=old.apply(this,arguments);
      if(request==='./server'&&parent&&parent.filename===${JSON.stringify(entry)})
        return {...value,createNodeServer(options){const node=value.createNodeServer(options);
          node.close=()=>new Promise(()=>{});return node;}};
      return value;};`);
  const first = f.start(['serve', '--port', '0', '--no-channels'], preload);
  await ready(first);
  const begin = Date.now();
  first.child.kill('SIGTERM');
  const timer = setTimeout(() => first.child.kill('SIGKILL'), 7000);
  try { assert.equal((await first.exit).code, 1); }
  finally { clearTimeout(timer); }
  assert(Date.now() - begin < 6500);
  assert.match(first.stdout, /停止超时/);
  assert(fs.existsSync(path.join(f.home, LOCK_NAME)));
  const next = f.start(['serve', '--port', '0', '--no-channels']);
  await ready(next);
  next.child.kill('SIGTERM');
  assert.equal((await next.exit).code, 0, next.stdout + next.stderr);
});

test('desktop-enabled serve allows profile flushing beyond the ordinary five-second shutdown budget', async t => {
  const f = fixture(t), preload = path.join(f.dir, 'desktop-close.cjs');
  fs.writeFileSync(preload, `const Module=require('module'),old=Module._load;
    Module._load=function(request,parent){const value=old.apply(this,arguments);
      if(parent&&parent.filename===${JSON.stringify(entry)}){
        if(request==='./runtime')return {...value,NodeRuntime:class extends value.NodeRuntime{
          constructor(options){super({...options,execution:false});}}};
        if(request==='./server')return {...value,createNodeServer(options){const node=value.createNodeServer(options),close=node.close;
          node.close=async()=>{await new Promise(resolve=>setTimeout(resolve,5500));return close();};return node;}};
      }return value;};`);
  const first = f.start(['serve', '--port', '0', '--no-channels', '--with-desktop'], preload);
  await ready(first);
  first.child.kill('SIGTERM');
  const timeout = setTimeout(() => first.child.kill('SIGKILL'), 9000);
  try { assert.equal((await first.exit).code, 0, first.stdout + first.stderr); }
  finally { clearTimeout(timeout); }
  assert.doesNotMatch(first.stdout, /停止超时/);
  assert(!fs.existsSync(path.join(f.home, LOCK_NAME)), 'writer lock releases only after normal close');
});
