'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const {EventEmitter} = require('node:events');
const {botbarView} = require('../src/botbar-state');
const {BotBarWindow} = require('../src/botbar-window');
const geometry = require('../src/botbar-layout');
const displays = [{id: 1, scaleFactor: 2, workArea: {x: 0, y: 24, width: 1440, height: 876}},
  {id: 2, scaleFactor: 1, workArea: {x: -1280, y: -80, width: 1280, height: 1024}}];
function fixture(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obb-')), handles = new Map(), screen = new EventEmitter();
  screen.displays = displays; screen.getAllDisplays = () => screen.displays;
  class Window extends EventEmitter {
    constructor(options) { super(); this.options = options; this.bounds = {...options}; this.webContents = new EventEmitter(); this.webContents.mainFrame = {}; this.sent = [];
      this.webContents.send = (...args) => this.sent.push(args); this.webContents.setWindowOpenHandler = fn => { this.openHandler = fn; }; }
    isDestroyed() { return !!this.dead; } loadFile(file) { this.file = file; } showInactive() {} setTitle(title) { this.title = title; }
    getBounds() { return this.bounds; } setBounds(bounds) { this.bounds = {...bounds}; }
    destroy() { this.dead = true; this.emit('closed'); }
  }
  const state = {activeId: 'a', bots: [{id: 'a', name: 'A', avatar: 'agent-openai'}, {id: 'b', name: 'B'}]};
  const opened = []; let allowed = true;
  const options = {dir, root: path.resolve(__dirname, '..'), BrowserWindow: Window, screen,
    ipcMain: {handle: (name, fn) => handles.set(name, fn), removeHandler: name => handles.delete(name)},
    getView: () => botbarView(state), openMain: id => opened.push(id), ...extra, assertAvailable: () => { if (!allowed) throw Error('revoked'); }};
  const bar = new BotBarWindow(options);
  t.after(() => { bar.dispose(); fs.rmSync(dir, {recursive: true, force: true}); });
  return {bar, dir, handles, screen, state, options, opened, revoke: () => { allowed = false; }};
}
test('multi-BOT projection reuses status precedence and excludes private fields', () => {
  const a = new AbortController(), b = new AbortController(); a.botId = 'a'; b.botId = 'b'; b.companionReceived = true;
  const state = {activeId: 'b', apiKey: 'PRIVATE', bots: [{id: 'a', name: '<A>', apiKey: 'PRIVATE', avatar: 'agent-deepseek', messages: ['PRIVATE']},
    {id: 'b', name: 'B', avatar: '../../private'}, {id: 'c', name: 'C'}, {id: 'a', name: 'duplicate'}]};
  const result = botbarView(state, [{botId: 'c', status: 'queued', prompt: 'PRIVATE'}], new Map([['a1', a], ['b1', b]]),
    new Map([['approval', {runId: 'a1', arguments: 'PRIVATE'}]]));
  assert.deepEqual(result.bots.map(bot => bot.id), ['a', 'b', 'c']);
  assert.deepEqual(result.bots.map(bot => bot.status), ['waiting', 'working', 'queued']);
  assert.equal(result.bots[0].avatar, 'agent-deepseek'); assert.equal(result.bots[1].avatar, 'orbit');
  assert.equal(result.activeId, 'b'); assert(!JSON.stringify(result).includes('PRIVATE'));
});
test('invalid IDs and large lists are bounded with explicit truncation', () => {
  const state = {bots: [{id: '__proto__'}, ...Array.from({length: 520}, (_, i) => ({id: 'bot' + i}))]};
  const result = botbarView(state); assert.equal(result.bots.length, 512); assert.equal(result.total, 520); assert.equal(result.truncated, true);
  assert.deepEqual(botbarView().bots, []);
});
test('hidden BOTs stay hidden while the effective primary remains reachable', () => {
  const view = botbarView({primaryBotId: 'a', bots: [{id: 'a'}, {id: 'b'}, {id: 'c'}], hiddenBotIds: ['a', 'b']});
  assert.deepEqual(view.bots.map(bot => bot.id), ['a', 'c']); assert.equal(view.total, 2);
});
test('four-edge placement stays inside DIP work areas at different scales and offsets', () => {
  for (const d of displays) for (const edge of geometry.EDGES) for (const offset of [0, .25, .5, 1]) for (const expanded of [false, true]) {
    const placed = geometry.layout({displayId: String(d.id), edge, offset}, displays, 20, expanded), b = placed.bounds, a = d.workArea;
    assert(b.x >= a.x && b.y >= a.y && b.x + b.width <= a.x + a.width && b.y + b.height <= a.y + a.height);
    if (edge === 'left') assert.equal(b.x, a.x); if (edge === 'right') assert.equal(b.x + b.width, a.x + a.width);
    if (edge === 'top') assert.equal(b.y, a.y); if (edge === 'bottom') assert.equal(b.y + b.height, a.y + a.height);
    assert.equal(placed.orientation, ['left', 'right'].includes(edge) ? 'vertical' : 'horizontal');
  }
});
test('continuous drag switches monitors/edges, preserves the grab point and resists corner jitter', () => {
  const left = geometry.pointPlacement({x: -1278, y: 400}, displays, 3, {edge: 'bottom', grabFraction: .25});
  assert.equal(left.displayId, '2'); assert.equal(left.edge, 'left');
  const leftLayout = geometry.layout(left, displays, 3);
  assert(Math.abs(leftLayout.bounds.y + leftLayout.bounds.height * .25 - 400) <= 1);
  const bottom = geometry.pointPlacement({x: 1000, y: 898}, displays, 3, {edge: 'left', grabFraction: .5});
  assert.equal(bottom.displayId, '1'); assert.equal(bottom.edge, 'bottom');
  const corner = geometry.pointPlacement({x: 1439, y: 25}, displays, 3, {edge: 'top'});
  assert.equal(corner.edge, 'top');
  assert.throws(() => geometry.pointPlacement({x: NaN, y: 0}, displays, 3));
});
test('removed displays and tiny work areas remain reachable without scaling twice', () => {
  const placed = geometry.layout({displayId: 'removed', edge: 'right', offset: Infinity}, [{id: 3, workArea: {x: 0, y: 40, width: 240, height: 180}}], 12, true);
  assert.equal(placed.displayId, '3'); assert.deepEqual(placed.bounds, {x: 0, y: 40, width: 240, height: 180});
  assert.equal(placed.capacity, 1);
});
test('only the sandboxed owned main frame can invoke BotBar IPC; revoked plugins cannot navigate', t => {
  const f = fixture(t); f.bar.show();
  assert.equal(f.bar.window.options.webPreferences.sandbox, true); assert.equal(f.bar.window.options.webPreferences.nodeIntegration, false);
  assert.deepEqual(f.bar.window.openHandler(), {action: 'deny'});
  const invoke = f.handles.get('botbar:open'), event = {sender: f.bar.window.webContents, senderFrame: f.bar.window.webContents.mainFrame};
  assert.throws(() => invoke({sender: {}}, 'a')); assert.throws(() => invoke({...event, senderFrame: {}}, 'a'));
  invoke(event, 'b'); assert.deepEqual(f.opened, ['b']);
  f.state.bots = f.state.bots.filter(bot => bot.id !== 'b'); assert.throws(() => invoke(event, 'b'), /不存在/);
  f.revoke(); assert.throws(() => invoke(event, 'a'), /revoked/); assert.deepEqual(f.opened, ['b']);
});
test('drag previews do not write; cancel restores; release persists normalized placement', t => {
  const f = fixture(t); f.bar.show(); f.bar.configure({name: '我的 BOT 仓'});
  const before = fs.readFileSync(f.bar.file, 'utf8'), old = {...f.bar.settings.placement}, b = f.bar.window.getBounds();
  f.bar.startDrag({x: b.x + 24, y: b.y + 15});
  f.bar.moveDrag({x: -1279, y: 400}); assert.equal(f.bar.view().layout.edge, 'left');
  assert.equal(fs.readFileSync(f.bar.file, 'utf8'), before); f.bar.endDrag(true); assert.deepEqual(f.bar.settings.placement, old);
  f.bar.startDrag({x: b.x + 24, y: b.y + 15}); f.bar.moveDrag({x: 900, y: 25}); f.bar.endDrag(false);
  assert.equal(JSON.parse(fs.readFileSync(f.bar.file)).placement.edge, 'top');
  assert.equal(f.bar.drag, null);
});
test('name/motion and placement survive restart without reopening a window or changing BOT names', t => {
  const f = fixture(t); f.bar.show(); f.bar.configure({name: 'Bot HUD', motion: false}); f.bar.dock('left'); f.bar.setExpanded(true); f.bar.dispose();
  const restored = new BotBarWindow(f.options); t.after(() => restored.dispose());
  assert.equal(restored.status().visible, false); assert.equal(restored.settings.name, 'Bot HUD'); assert.equal(restored.settings.motion, false);
  restored.show(); assert.equal(restored.view().layout.edge, 'left'); assert.equal(restored.expanded, false);
  assert.equal(f.state.bots[0].name, 'A');
});
test('configuration during a drag cancels the preview before saving preferences', t => {
  const f = fixture(t); f.bar.show(); f.bar.configure({name: 'Saved'});
  const before = {...f.bar.settings.placement};
  f.bar.startDrag({x: 500, y: 800}); f.bar.moveDrag({x: -1279, y: 400});
  assert.equal(f.bar.view().layout.edge, 'left');
  f.bar.configure({motion: false});
  assert.equal(f.bar.drag, null); assert.deepEqual(f.bar.settings.placement, before);
  const persisted = JSON.parse(fs.readFileSync(f.bar.file));
  assert.deepEqual(persisted.placement, before); assert.equal(persisted.motion, false);
});
test('failed writes roll back configuration and drag while preserving existing persisted data', t => {
  const f = fixture(t); f.bar.show(); f.bar.configure({name: 'Saved'});
  const before = fs.readFileSync(f.bar.file, 'utf8'), old = {...f.bar.settings.placement};
  f.bar.persist = () => { throw Error('disk full'); };
  assert.throws(() => f.bar.configure({name: 'Lost'}), /disk full/); assert.equal(f.bar.settings.name, 'Saved');
  f.bar.startDrag({x: 500, y: 800}); f.bar.moveDrag({x: 3, y: 300}); assert.throws(() => f.bar.endDrag(false), /disk full/);
  assert.deepEqual(f.bar.settings.placement, old); assert.equal(fs.readFileSync(f.bar.file, 'utf8'), before);
});
test('display removal cancels dragging and cleanup removes windows, timers and IPC handlers', t => {
  const f = fixture(t); f.bar.show(); f.bar.startDrag({x: 500, y: 800}); f.bar.moveDrag({x: -1279, y: 350});
  f.screen.displays = [displays[0]]; f.screen.emit('display-removed'); assert.equal(f.bar.drag, null);
  assert(f.bar.window.getBounds().x >= 0); const window = f.bar.window;
  f.bar.dispose(); assert.equal(window.isDestroyed(), true); assert.equal(f.handles.size, 0); assert.equal(f.screen.listenerCount('display-removed'), 0);
});
test('configuration rejects malformed values rather than silently converting them', t => {
  const f = fixture(t);
  for (const input of [null, {name: ''}, {name: 'x'.repeat(41)}, {name: 'a\nb'}, {motion: 'yes'}, {html: 'bad'}]) assert.throws(() => f.bar.configure(input));
  assert.throws(() => f.bar.dock('free')); assert.throws(() => f.bar.setExpanded(1));
});
const teamSnapshot = (id = 'owner') => ({connection:'connected',account:{id,name:id},teams:[{id:'team',name:'Team'}],
  members:[{id:'person-'+id,accountId:id,name:id,botId:'digital-'+id,teamId:'team'}],
  rooms:[{id:'room',teamId:'team',name:'Shared group',members:[{id:'person-'+id,presence:'online',mode:{enabled:false,available:false}}]}],messages:[],tasks:[],taskProtocol:1});
test('people first, separate digital navigation, and plugin status does not expose team data', async t => {
  const opened=[];
  const f=fixture(t,{readCollaboration:async()=>teamSnapshot(),openCollaboration:target=>opened.push(target)});
  f.bar.show(); await f.bar.updateCollaboration();
  assert.equal(f.bar.view().section,'people'); assert.equal(f.bar.view().collaboration.people[0].digitalBotId,'digital-owner');
  await f.bar.open({kind:'digital',id:'person-owner',accountId:'owner'});
  assert.deepEqual(opened[0],{teamId:'team',roomId:'room',accountId:'owner',memberId:'person-owner',digital:true});
  assert.equal(f.bar.status().botCount,2); assert.equal(f.bar.status().collaboration,undefined);
  await assert.rejects(f.bar.open({kind:'person',id:'person-owner',accountId:'other'}),/账号/);
});
test('logout invalidation discards a late snapshot from the old account', async t => {
  let resolve;
  const f=fixture(t,{readCollaboration:()=>new Promise(r=>{resolve=r;})});f.bar.show();
  const old=f.bar.updateCollaboration(); f.bar.invalidateCollaboration();
  f.bar.readCollaboration=async()=>teamSnapshot('next');await f.bar.updateCollaboration();
  resolve(teamSnapshot('private-old'));await old;
  assert.equal(f.bar.view().collaboration.account.id,'next');assert(!JSON.stringify(f.bar.view()).includes('private-old'));
  f.bar.readCollaboration=async()=>({connection:'signed-out'});await f.bar.updateCollaboration();
  assert.equal(f.bar.view().collaboration.account,null);assert.deepEqual(f.bar.view().collaboration.people,[]);
});
test('task IPC rejects stale account and disabled capabilities before any write', async t => {
  const writes=[];const f=fixture(t,{readCollaboration:async()=>teamSnapshot(),runCollaboration:async(...args)=>{writes.push(args);return {ok:true};}});
  f.bar.show();await f.bar.updateCollaboration();
  const invoke=f.handles.get('botbar:collaborate'),event={sender:f.bar.window.webContents,senderFrame:f.bar.window.webContents.mainFrame};
  await assert.rejects(invoke(event,{action:'assignTask',accountId:'other',input:{}})); assert.equal(writes.length,0);
  await invoke(event,{action:'assignTask',accountId:'owner',input:{title:'Allowed'}});assert.equal(writes.length,1);
  f.revoke();assert.throws(()=>invoke(event,{action:'assignTask',accountId:'owner',input:{}}),/revoked/);assert.equal(writes.length,1);
});
test('late task details cannot reappear after a team account change', async t => {
  const task={id:'task',roomId:'room',teamId:'team',title:'Task',createdBy:'owner',assigneeAccountId:'owner',assigneeMemberId:'person-owner',status:'assigned',revision:1};
  let complete;
  const f=fixture(t,{readCollaboration:async()=>({...teamSnapshot(),tasks:[task]}),readCollaborationTask:()=>new Promise(r=>{complete=r;})});
  f.bar.show();await f.bar.updateCollaboration();
  const invoke=f.handles.get('botbar:task'),event={sender:f.bar.window.webContents,senderFrame:f.bar.window.webContents.mainFrame};
  assert.throws(()=>invoke({sender:{}},{taskId:'task',accountId:'owner'}));
  const pending=invoke(event,{taskId:'task',accountId:'owner'});
  f.bar.invalidateCollaboration();f.bar.readCollaboration=async()=>teamSnapshot('next');await f.bar.updateCollaboration();
  complete({task:{...task,details:true,description:'PRIVATE-OLD-ACCOUNT'}});
  await assert.rejects(pending,/账号/);assert(!JSON.stringify(f.bar.view()).includes('PRIVATE-OLD-ACCOUNT'));
});
