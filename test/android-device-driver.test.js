'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAndroidDeviceDriver, parseTree } = require('../src/android-device-driver');
const xml = '<hierarchy rotation="0"><node text="" resource-id="root" package="com.android.settings" class="android.widget.FrameLayout" bounds="[0,0][100,200]" enabled="true"><node text="中文 &amp; &quot;test&quot;" content-desc="搜索" resource-id="search" package="com.android.settings" class="android.widget.EditText" bounds="[1,2][99,40]" enabled="true" clickable="true" password="false" /></node></hierarchy>';
test('tree parser preserves hierarchy, exact Unicode and safe target semantics', () => {
  const nodes = parseTree(xml); assert.equal(nodes.length, 2); assert.equal(nodes[1].parentIndex, 0); assert.equal(nodes[1].text, '中文 & "test"'); assert.equal(nodes[1].editable, true); assert.deepEqual(nodes[1].bounds, [1, 2, 99, 40]);
  assert.throws(() => parseTree('<hierarchy/>'), /unavailable/);
  assert.equal(parseTree(xml.replace('android.widget.EditText', 'android.widget.AutoCompleteTextView'))[1].editable, true);
  assert.equal(parseTree(xml.replace('android.widget.EditText', 'android.widget.MultiAutoCompleteTextView'))[1].editable, true);
});
test('fixed adb capture calls propagate cancellation and parse actual PNG dimensions', async () => {
  const calls = [], signal = new AbortController().signal;
  const png = Buffer.alloc(24); Buffer.from('89504e470d0a1a0a', 'hex').copy(png); png.writeUInt32BE(100, 16); png.writeUInt32BE(200, 20);
  const driver = createAndroidDeviceDriver({ adbPath: '/host/adb', runner: async (file, args, opts) => {
    calls.push({ file, args, opts }); if (!args.includes('rm')) assert.equal(opts.signal, signal);
    if (args.includes('devices')) return 'List of devices attached\nsecret device product:test model:ELP_AN00\n';
    if (args.includes('policy')) return '';
    if (args.includes('dumpsys')) return 'mCurrentFocus=Window{123 u0 com.android.settings/.Settings}';
    if (args.includes('dump')) return 'UI hierchary dumped to: ' + args.at(-1);
    if (args.includes('cat')) return xml;
    if (args.includes('size')) return 'Physical size: 100x200';
    if (args.includes('screencap')) return png;
    return '';
  } });
  assert.equal((await driver.discover({ signal }))[0].name, 'ELP AN00');
  const o = await driver.observe('secret', { signal }); assert.equal(o.foregroundPackage, 'com.android.settings'); assert.equal(o.dataUrl, 'data:image/png;base64,' + png.toString('base64')); assert.deepEqual(o.dimensions, { width: 100, height: 200 });
  assert.ok(calls.every(c => c.file === '/host/adb')); assert.equal(calls.length, 10);
  const dumpPath = calls.find(c => c.args.includes('dump')).args.at(-1);
  assert.match(dumpPath, /^\/sdcard\/openbot-window-[a-f0-9-]+\.xml$/);
  assert.equal(calls.at(-1).args.at(-1), dumpPath); assert.ok(calls.at(-1).args.includes('rm'));
});
test('launch, key and Unicode worker expose fixed commands only, no arbitrary shell', async () => {
  const calls = []; const driver = createAndroidDeviceDriver({ adbPath: '/host/adb', pythonPath: '/host/python', runner: async (...args) => { calls.push(args); return args[1].includes('resolve-activity') ? 'com.sankuai.meituan/.MainActivity\n' : ''; } });
  await driver.perform('secret', 'launch', { packageName: 'com.sankuai.meituan' }); assert.ok(calls[0][1].includes('--user')); assert.ok(calls[0][1].includes('0'));
  await driver.perform('secret', 'home'); assert.deepEqual(calls[2][1], ['-s', 'secret', 'shell', 'input', 'keyevent', '3']);
  await driver.perform('secret', 'type', { text: '中文$(never-shell)', elementIndex: 1, target: {} }); assert.equal(calls[3][0], '/host/python'); assert.equal(calls[3][1].length, 2); assert.equal(calls[3][1][0], '-c'); assert.equal(calls[3][1][1], require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'android-uiautomator.py'), 'utf8')); assert.ok(!calls[3][1].join(' ').includes('中文$(never-shell)')); assert.equal(JSON.parse(calls[3][2].input).text, '中文$(never-shell)');
  await assert.rejects(driver.perform('secret', 'launch', { packageName: 'com.android.settings;rm -rf /' }), /Unsupported/);
  await assert.rejects(driver.perform('secret', 'shell', { command: 'id' }), /Unsupported/);
  await assert.rejects(driver.perform('secret;echo x', 'home'), /Invalid device/); assert.equal(calls.length, 4);
});
test('pre-aborted operation never spawns nonexistent executable', async () => {
  const controller = new AbortController(); controller.abort();
  const driver = createAndroidDeviceDriver({ adbPath: '/does-not-exist/adb' });
  await assert.rejects(driver.perform('secret', 'home', {}, { signal: controller.signal }), /cancelled before dispatch/);
});
test('fixed Python worker sends Unicode once and never retries ambiguous JSONRPC failure', () => {
  const { spawnSync } = require('node:child_process');
  const path = require('node:path');
  const source = `
import sys, io, json, types, runpy, importlib.metadata
importlib.metadata.version = lambda name: '3.5.0'
xml = '<hierarchy><node text="搜索" content-desc="" resource-id="search" package="com.android.settings" class="android.widget.AutoCompleteTextView" bounds="[0,0][100,100]" password="false" /></hierarchy>'
policy_override = ''
class Device:
    settings = {}
    _dev = object()
    _device_server_port = 9008
    def dump_hierarchy(self, **kw): return xml
    def shell(self, args):
        if args == ['dumpsys', 'window', 'policy']: return types.SimpleNamespace(output=policy_override)
        assert args == ['dumpsys', 'window', 'displays']
        return types.SimpleNamespace(output='Display: mDisplayId=2\\n  mCurrentFocus=Window{abc u0 com.private.other/.Activity}\\nDisplay: mDisplayId=0 (organized)\\n  mCurrentFocus=Window{def u0 com.android.settings/.Settings}')
    def __call__(self, **kw): return types.SimpleNamespace(selector=kw)
u2 = types.ModuleType('uiautomator2')
u2.connect_usb = lambda serial: Device()
core = types.ModuleType('uiautomator2.core')
calls = []
def send(*args):
    if args[2] == 'count': return 1
    assert 'description' not in args[3][0] and 'instance' not in args[3][0]
    calls.append(args)
    assert args[2] == 'setText' and args[3][1] == '北京美食'
core._jsonrpc_call = send
sys.modules['uiautomator2'] = u2
sys.modules['uiautomator2.core'] = core
request = {'serial':'secret', 'action':'type', 'text':'北京美食', 'elementIndex':0, 'target': {'text':'搜索', 'content-desc':'', 'resource-id':'search', 'package':'com.android.settings', 'class':'android.widget.AutoCompleteTextView', 'bounds':'[0,0][100,100]'}}
def execute():
    sys.stdin = io.TextIOWrapper(io.BytesIO(json.dumps(request).encode()))
    runpy.run_path(sys.argv[1], run_name='worker_test')['main']()
execute()
assert len(calls) == 1
calls.clear()
# Empty native text and description can both be null despite XML empty strings.
xml = xml.replace('text="搜索"', 'text=""')
request['target']['text'] = ''
def empty_text_send(*args):
    if args[2] == 'count': return 1
    assert 'text' not in args[3][0] and 'description' not in args[3][0]
    assert 'instance' not in args[3][0]
    calls.append(args)
core._jsonrpc_call = empty_text_send
execute()
assert len(calls) == 1
calls.clear()
policy_override = 'KeyguardServiceDelegate\\n showing=true\\n occluded=false\\nKeyguardStateMonitor\\n mIsShowing=true'
try:
    execute()
    raise AssertionError('expected Honor keyguard pause')
except ValueError as error:
    assert str(error) == 'Phone is locked'
assert len(calls) == 0
policy_override = ''
# Exact bounds validation picks one target, but the omitted transport fields
# would match another node with different bounds/text/description: refuse.
original_xml = xml
xml = xml.replace('</hierarchy>', '<node text="different" content-desc="different" resource-id="search" package="com.android.settings" class="android.widget.AutoCompleteTextView" bounds="[0,200][100,300]" password="false" /></hierarchy>')
try:
    execute()
    raise AssertionError('expected broad XML selector rejection')
except ValueError as error:
    assert str(error) == 'Text transport selector ambiguous'
assert len(calls) == 0
xml = original_xml
# The server can see a duplicate outside this XML: its count must also be one.
def ambiguous_server(*args):
    assert args[2] == 'count'
    return 2
core._jsonrpc_call = ambiguous_server
try:
    execute()
    raise AssertionError('expected server selector rejection')
except ValueError as error:
    assert str(error) == 'Text transport selector ambiguous'
assert len(calls) == 0
def uncertain(*args):
    if args[2] == 'count': return 1
    calls.append(args)
    raise RuntimeError('response lost after action')
core._jsonrpc_call = uncertain
try:
    execute()
    raise AssertionError('expected propagation')
except RuntimeError as error:
    assert 'response lost' in str(error)
assert len(calls) == 1
calls.clear()
import tempfile
with tempfile.NamedTemporaryFile() as marker:
    request['stopPath'] = marker.name
    try:
        execute()
        raise AssertionError('expected stop fence')
    except RuntimeError as error:
        assert 'stopped before dispatch' in str(error)
assert len(calls) == 0
request.pop('stopPath')
def private_failure(*args):
    if args[2] == 'count': return 1
    raise RuntimeError('北京美食 private selector')
core._jsonrpc_call = private_failure
sys.stdin = io.TextIOWrapper(io.BytesIO(json.dumps(request).encode()))
original_stderr = sys.stderr
sys.stderr = io.StringIO()
try:
    runpy.run_path(sys.argv[1], run_name='__main__')
    raise AssertionError('expected worker exit')
except SystemExit as error:
    assert error.code == 1
error_output = sys.stderr.getvalue()
sys.stderr = original_stderr
assert '北京美食' not in error_output and 'private selector' not in error_output
assert 'RuntimeError' in error_output and 'Phone text operation failed' in error_output
print('single-dispatch-verified')
`;
  const result = spawnSync('python3', ['-c', source, path.join(__dirname, '..', 'src', 'android-uiautomator.py')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /single-dispatch-verified/);
});
test('failed UI dump with exit0 cannot reuse previous tree', async () => {
  let readOldTree = false, cleaned = false; const driver = createAndroidDeviceDriver({ runner: async (file, args) => {
    if (args.includes('policy')) return '';
    if (args.includes('dumpsys')) return 'mCurrentFocus=Window{123 u0 com.android.settings/.Settings}';
    if (args.includes('dump')) return 'ERROR: could not get idle state';
    if (args.includes('cat')) { readOldTree = true; return xml; }
    if (args.includes('rm')) cleaned = true;
    return '';
  } });
  await assert.rejects(driver.observe('secret'), /not confirmed/); assert.equal(readOldTree, false); assert.equal(cleaned, true);
});
test('foreground change during screenshot discards capture and cleans own XML', async () => {
  let focusCalls = 0, cleaned = false;
  const driver = createAndroidDeviceDriver({ runner: async (file, args) => {
    if (args.includes('policy')) return '';
    if (args.includes('dumpsys')) return ++focusCalls === 1 ? 'mCurrentFocus=Window{123 u0 com.android.settings/.Settings}' : 'mCurrentFocus=Window{124 u0 com.private.mail/.Inbox}';
    if (args.includes('dump')) return 'UI hierchary dumped to: ' + args.at(-1);
    if (args.includes('cat')) return xml;
    if (args.includes('size')) return 'Physical size: 100x200';
    if (args.includes('rm')) cleaned = true;
    return '';
  } });
  await assert.rejects(driver.observe('secret', { screenshot: false }), /pixels discarded/); assert.equal(cleaned, true);
});
test('shared stop guard after activity resolution prevents late launch dispatch', async () => {
  let stop = false; const calls = [];
  const driver = createAndroidDeviceDriver({ runner: async (file, args) => { calls.push(args); stop = true; return 'com.android.settings/.Settings'; } });
  await assert.rejects(driver.perform('secret', 'launch', { packageName: 'com.android.settings' }, { guard: () => { if (stop) throw new Error('shared lease stopped'); } }), /shared lease stopped/);
  assert.equal(calls.length, 1); assert.ok(calls[0].includes('resolve-activity'));
});
test('packager includes fingerprinted worker and Electron reads fixed source from ASAR for Python -c', async t => {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
  const { pathToFileURL } = require('node:url');
  const base = path.resolve(__dirname, '..');
  const { fingerprint, hash } = require('../src/build-fingerprint');
  const worker = fs.readFileSync(path.join(base, 'src', 'android-uiautomator.py'), 'utf8');
  assert.equal(fingerprint(base).files['src/android-uiautomator.py'], hash(Buffer.from(worker)));
  const packager = fs.readFileSync(path.join(base, 'scripts', 'package-mac.mjs'), 'utf8');
  const ignoreLiteral = /ignore:\s*(\[[^\n]+\])/.exec(packager)[1];
  const ignore = vm.runInNewContext(ignoreLiteral);
  const packageEntry = require.resolve('@electron/packager');
  const { userPathFilter, populateIgnoredPaths } = await import(pathToFileURL(path.join(path.dirname(packageEntry), 'copy-filter.js')).href);
  const filter = userPathFilter({ dir: base, out: path.join(os.tmpdir(), 'phone-packager-test-output'), prune: false, ...populateIgnoredPaths({ ignore }) });
  assert.equal(await filter(path.join(base, 'src', 'android-uiautomator.py')), true);
  assert.equal(await filter(path.join(base, 'scripts', 'android-uiautomator.py')), false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-worker-asar-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source'); fs.mkdirSync(path.join(source, 'src'), { recursive: true });
  fs.copyFileSync(path.join(base, 'src', 'android-device-driver.js'), path.join(source, 'src', 'android-device-driver.js'));
  fs.copyFileSync(path.join(base, 'src', 'android-uiautomator.py'), path.join(source, 'src', 'android-uiautomator.py'));
  const asar = await import('@electron/asar'); const archive = path.join(dir, 'app.asar'); await asar.createPackage(source, archive);
  assert.equal(asar.extractFile(archive, 'src/android-uiautomator.py').toString(), worker);
  const electron = require('electron');
  const script = `const assert=require('node:assert/strict'),fs=require('node:fs'); const archive=process.argv[1]; const worker=fs.readFileSync(archive+'/src/android-uiautomator.py','utf8'); const d=require(archive+'/src/android-device-driver.js').createAndroidDeviceDriver({pythonPath:'/fixed/host/python3',runner:async(file,args,opts)=>{assert.equal(file,'/fixed/host/python3');assert.deepEqual(args,['-c',worker]);assert.ok(!args.join(' ').includes('sentinel-user-text-中文'));assert.equal(JSON.parse(opts.input).text,'sentinel-user-text-中文');console.log('asar-worker-ready');}}); d.perform('private-serial','type',{text:'sentinel-user-text-中文',elementIndex:0,target:{}}).catch(e=>{console.error(e);process.exitCode=1;});`;
  const result = require('node:child_process').spawnSync(electron, ['-e', script, archive], { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 20000 });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /asar-worker-ready/);
});
test('Honor policy showing keyguard blocks capture despite underlying granted foreground', async () => {
  const calls = []; const driver = createAndroidDeviceDriver({ runner: async (file, args) => {
    calls.push(args);
    if (args.includes('policy')) return 'KeyguardServiceDelegate\n showing=true\n occluded=false\n KeyguardStateMonitor\n mIsShowing=true';
    throw new Error('Must not capture locked notifications');
  } });
  const result = await driver.observe('secret'); assert.equal(result.locked, true); assert.equal(result.dataUrl, undefined); assert.deepEqual(result.elements, []); assert.equal(calls.length, 1);
});
test('locking during capture discards pixels/tree after authoritative policy recheck', async () => {
  let policyCalls = 0, cleaned = false;
  const png = Buffer.alloc(24); Buffer.from('89504e470d0a1a0a', 'hex').copy(png); png.writeUInt32BE(100, 16); png.writeUInt32BE(200, 20);
  const driver = createAndroidDeviceDriver({ runner: async (file, args) => {
    if (args.includes('policy')) return ++policyCalls === 1 ? 'KeyguardServiceDelegate\n showing=false\nKeyguardStateMonitor\n mIsShowing=false' : 'KeyguardServiceDelegate\n showing=true\n occluded=false';
    if (args.includes('dumpsys')) return 'Display: mDisplayId=0\n mCurrentFocus=Window{abc u0 com.sankuai.meituan/.Main}';
    if (args.includes('dump')) return 'UI hierchary dumped to: ' + args.at(-1);
    if (args.includes('cat')) return xml.replace(/com.android.settings/g, 'com.sankuai.meituan');
    if (args.includes('size')) return 'Physical size: 100x200';
    if (args.includes('screencap')) return png;
    if (args.includes('rm')) cleaned = true;
    return '';
  } });
  const result = await driver.observe('secret'); assert.equal(result.locked, true); assert.equal(result.dataUrl, undefined); assert.deepEqual(result.elements, []); assert.equal(cleaned, true); assert.equal(policyCalls, 2);
});
