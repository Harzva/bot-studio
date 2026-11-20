'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const office = path.join(root, 'plugins/virtual-office');
const source = fs.readFileSync(process.env.OPENBOT_HABBLAUD_TEST_RUNTIME || path.join(office, 'renderer/habblaud-runtime.js'), 'utf8');

test('only the signed optional package supplies the Office renderer assets', () => {
  const manifest = require('../plugins/virtual-office/desktop-plugin.json');
  const html = fs.readFileSync(path.join(root, 'renderer/index.html'), 'utf8');
  const assets = [...manifest.rendererAssets.scripts, ...manifest.rendererAssets.styles];
  assert.equal(manifest.id, 'virtual-office');
  for (const asset of assets) {
    const bytes = fs.readFileSync(path.join(office, asset.path));
    assert.equal(bytes.length, asset.bytes, asset.path);
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), asset.sha256, asset.path);
    assert.equal(fs.existsSync(path.join(root, asset.path)), false, asset.path);
    assert.equal(html.includes('src="' + path.basename(asset.path) + '"'), false, asset.path);
    assert.equal(html.includes('href="' + path.basename(asset.path) + '"'), false, asset.path);
  }
  assert.equal(fs.existsSync(path.join(root, 'renderer/plugins/habblaud/runtime.js')), false);
  assert.equal(fs.existsSync(path.join(root, 'vendor/habblaud')), false);
});

test('all vendored upstream source files preserve pinned hashes and exclude upstream tests', () => {
  const manifest = require('../plugins/virtual-office/vendor/habblaud/SOURCE-MANIFEST.json');
  assert.equal(manifest.revision, 'faa1a012b5fbf632c66dc6801c5383e53a542406');
  for (const item of manifest.files) {
    assert.doesNotMatch(item.path, /\.test\.|^server\//);
    const bytes = fs.readFileSync(path.join(office, 'vendor/habblaud/upstream', item.path));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), item.sha256, item.path);
  }
});

test('runtime graph has no network constructors, loader, upstream service or environment access', () => {
  assert.doesNotMatch(source, /\b(?:fetch|WebSocket|EventSource|XMLHttpRequest|sendBeacon|Worker|SharedWorker|importScripts|eval|Function)\s*\(|\bimport\s*\(|\brequire\s*\(/);
  assert.doesNotMatch(source, /\b(?:window|globalThis|self|navigator)\s*\[|\.src\s*=|\.open\s*\(|process\.env|\/api\/stream/);
});

test('real engine consumes only projected snapshots, renders frames and releases listeners without network', async () => {
  const epoch=Date.now();let clock=epoch;
  class TestDate extends Date {constructor(...args){super(...(args.length?args:[clock]));}static now(){return clock;}}
  let nextFrame = 0;
  const frames = new Map();
  const listeners = new Set();
  const errors = [];
  const denied = [];
  const texts = [];
  const events = new Map();
  const storageKeys = [];
  let calls = 0;
  const localSvgLoads = [], svgDraws = [], avatarRequests = [];
  const deny = name => { denied.push(name); throw new Error('Forbidden capability: ' + name); };
  const target = () => ({
    addEventListener(type, cb) { events.set(cb, type); },
    removeEventListener(type, cb) { events.delete(cb); },
    dispatchEvent(event) { for(const [cb,type] of events) if(type===event.type)cb(event);return true; },
  });
  const commands = {
    measureText(text) { return { width: String(text).length * 7 }; },
    fillText(text) { texts.push(text); },
    createLinearGradient() { return { addColorStop() {} }; },
    createRadialGradient() { return { addColorStop() {} }; },
    getImageData(x, y, w, h) { return { data: new Uint8ClampedArray(w * h * 4) }; },
    setLineDash() {},
    drawImage(image) { calls++;if(image?.localSvg)svgDraws.push(image.src); },
  };
  const canvas = () => {
    const element={ ...target(), style:{}, dataset:{}, clientWidth:1100,clientHeight:720,width:1100,height:720,
      getContext:()=>context,getBoundingClientRect:()=>({left:0,top:0,width:1100,height:720}),
      setPointerCapture(){},releasePointerCapture(){},hasPointerCapture:()=>false};
    const context=new Proxy({...commands,canvas:element},{get(obj,key){return key in obj?obj[key]:()=>{calls++;};}});
    return element;
  };
  const localImage = () => ({...target(),complete:false,naturalWidth:0,naturalHeight:0,
    setAttribute(name,value){
      if(name==='alt'){assert.equal(value,'');return;}
      assert.equal(name,'src');assert.match(value,/^(?:data:image\/svg\+xml;charset=utf-8,|assets\/agent-hud\/openai-(?:light|dark)\.png$)/,'only inline SVG or the admitted local test PNG is permitted');
      localSvgLoads.push(value);this.src=value;this.localSvg=true;this.complete=true;this.naturalWidth=52;this.naturalHeight=52;this.onload?.();
    }});
  let darkMode=false;
  const sandbox = { ...target(), matchMedia:()=>({matches:darkMode}), console: { error: (...args) => errors.push(args), warn() {}, log() {} },
    AbortController, Event, Date:TestDate, Uint8ClampedArray, performance: { now: () => 0 },
    document: { ...target(), hidden: false, createElement(tag){if(tag==='img')return localImage();assert.equal(tag,'canvas');return canvas();}, activeElement: null },
    innerWidth: 1100, innerHeight: 720, devicePixelRatio: 1,
    requestAnimationFrame(cb) { const id = ++nextFrame; frames.set(id, cb); return id; },
    cancelAnimationFrame(id) { frames.delete(id); },
    ImageData: class { constructor(data, w, h) { this.data = data; this.width = w; this.height = h; } },
    localStorage: { getItem(key) { storageKeys.push(key); return null; }, setItem(key) { storageKeys.push(key); } },
    setTimeout, clearTimeout,
  };
  sandbox.OpenBotAgentAvatars=require('../renderer/openbot-agent-avatars');
  sandbox.OpenBotAvatars={displayFor:id=>id,defaultForId:()=> 'pal-orbit',meta:{}};
  sandbox.OpenBotCharacters={svg(id){avatarRequests.push(id);return '<svg xmlns="http://www.w3.org/2000/svg" width="52" height="52"><circle cx="26" cy="26" r="20"/></svg>';}};
  sandbox.window = sandbox;
  for (const name of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'Image', 'Worker', 'SharedWorker', 'require']) Object.defineProperty(sandbox, name, { get: () => deny(name) });
  Object.defineProperty(sandbox, 'navigator', { get: () => deny('navigator') });
  vm.runInNewContext(source, sandbox, { timeout: 10_000 });
  const runtime = sandbox.OpenBotHabblaudRuntime;
  assert.equal(typeof runtime.createWorld, 'function');
  assert.equal(runtime.initializeLocale('zh-CN'), 'zh-CN');
  const now = Date.now();
  const snapshot = { rev: 1, serverTime: now, rooms: [{ id: 'r', name: '本地空间', path: '', slot: 0, seed: 7, createdAt: now }], agents: [], accounts: [], meta: { demo: false, sources: [], startedAt: now, version: 'openbot' } };
  const store = { snapshot, on(type, cb) { assert.equal(type, 'snapshot'); listeners.add(cb); return () => listeners.delete(cb); } };
  const surface=canvas();
  const world = runtime.createWorld(surface, store);
  world.setOptions({ theme: 'none', dayNight: false, daylight: 'day', liveliness: 'calm' });
  const frame = time => { clock=epoch+time;const [id, cb] = frames.entries().next().value; frames.delete(id); cb(time); };
  frame(16);
  snapshot.agents.push({ id: 'bot1', kind: 'main', roomId: 'r', name: '伙伴', look: 'f', role: '伙伴', sessionId: 's', account: '', status: 'working', recent: [], tasks: [], startedAt: now, lastEventAt: now, statusSince: now, stats: { toolCalls: 0, tokensIn: 0, tokensOut: 0, subagents: 0 }, seed: 9, openbot:{avatar:'pal-orbit',color:'#54bff3',status:'working',light:'on'} });
  for (const listener of listeners) listener(snapshot);
  for (let i = 2; i < 60; i++) frame(i * 100);
    assert.equal(surface.dataset.officeActorRenderer,'openbot-svg');
    assert(localSvgLoads.length>0);assert(svgDraws.length>0);assert(avatarRequests.includes('orbit'));
  snapshot.agents[0].openbot.avatar='agent-openai';
  for(const listener of listeners)listener(snapshot);
  for(let i=60;i<65;i++)frame(i*100);
  assert(localSvgLoads.includes('assets/agent-hud/openai-light.png'));
  assert(!avatarRequests.includes('agent-openai'),'Agent robot must not silently become Peek');
  darkMode=true;frame(6500);
  assert(localSvgLoads.includes('assets/agent-hud/openai-dark.png'),'theme changes refresh the office image cache');
  world.select({ type: 'agent', id: 'bot1' });
  world.focusRoom('r'); world.overview();
  world.setSuspended(true); assert.equal(frames.size, 0);
  world.setSuspended(false); assert.equal(frames.size, 1);
  runtime.setLocale('en'); frame(6600);
  world.destroy();
  await Promise.resolve();
  assert.deepEqual(errors, [], JSON.stringify(errors));
  assert.deepEqual(denied, []);
  assert.equal(listeners.size, 0);
  assert.equal(frames.size, 0);
  assert.equal(events.size, 0);
  assert.ok(calls > 100, 'procedural art/canvas commands actually ran');
  assert.ok(texts.includes('前台') || texts.includes('茶水间'), 'Chinese core label rendered');
  assert.ok(texts.includes('Lobby') || texts.includes('Kitchen') || texts.includes('Reception'), 'English locale changed rendered core labels');
  assert.deepEqual(storageKeys, [], 'wallet has no persistent business data');
});
