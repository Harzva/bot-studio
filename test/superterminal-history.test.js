'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createSuperterminalHost} = require('../src/superterminal-host');
const {createSuperterminalDependency} = require('../src/superterminal-tools');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read) {
  for (let i = 0; i < 120; i++) { const result = await read(); if (result) return result; await delay(25); }
  throw new Error('Real PTY evidence timed out');
}
async function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ob-history-')));
  const host = createSuperterminalHost({home});
  t.after(async () => { await host.close(); fs.rmSync(home, {recursive: true, force: true}); });
  await host.install(); await host.enable();
  const scope = {botId:'worker', cwd:home}, approvals = [];
  const invoke = createSuperterminalDependency({host:()=>host,scope:()=>scope,isPrimary:()=>false,
    guard:()=>{},approve:request=>{approvals.push(request);return true;}});
  const call = (operation, args={}) => invoke({operation,json:JSON.stringify(args)});
  return {home,host,scope,approvals,call};
}
test('real PTY blocks, search, replay approval, input fences and BOT isolation', {timeout:15000}, async t => {
  const f = await fixture(t);
  const terminal = await f.call('open',{requestId:'first',launcher:'shell'});
  const {lease} = await f.call('claim',{terminalId:terminal.id,viewerId:'test'});
  const commands = async () => f.host.invoke(f.scope,'commands',{terminalId:terminal.id,lastN:50});
  await until(async () => (await commands()).status === 'ready');
  const command = 'printf "REPLAY_%s\\n" OK; printf x >> replay-proof';
  await f.call('write',{terminalId:terminal.id,lease,sequence:0,data:command+'\r'});
  const record = await until(async () => (await commands()).records.find(r=>r.status==='succeeded'));
  assert.equal(record.command,command); assert.match(record.output,/REPLAY_OK/);
  assert.equal(record.exitCode,0); assert.ok(record.durationMs>=0);
  assert.equal((await f.call('commands',{terminalId:terminal.id,query:'replay_ok',status:'succeeded'})).records.length,1);
  assert.equal((await f.call('commands',{terminalId:terminal.id,query:'not-present'})).records.length,0);
  await assert.rejects(f.host.invoke({...f.scope,botId:'foreign'},'commands',{terminalId:terminal.id}));
  const replay = {terminalId:terminal.id,commandId:record.id,lease,sequence:1};
  await assert.rejects(f.host.invoke({...f.scope,botId:'foreign'},'rerun',replay));
  assert.equal((await f.call('rerun',replay)).nextSequence,2);
  assert.equal(f.approvals.at(-1).args.command,command);
  assert.equal(f.approvals.at(-1).risk,'danger');
  await until(async () => (await commands()).records.filter(r=>r.status==='succeeded').length===2);
  assert.equal(fs.readFileSync(path.join(f.home,'replay-proof'),'utf8'),'xx');
  await assert.rejects(f.call('rerun',replay),/顺序/);
  await f.call('write',{terminalId:terminal.id,lease,sequence:2,data:'printf UNFINISHED'});
  await assert.rejects(f.call('rerun',{...replay,sequence:3}),/空闲/);
  assert.equal(fs.readFileSync(path.join(f.home,'replay-proof'),'utf8'),'xx');
  const human = await f.call('claim',{terminalId:terminal.id,viewerId:'human'});
  await assert.rejects(f.call('rerun',{...replay,sequence:3}),/控制权/);
  await f.call('close',{terminalId:terminal.id,lease:human.lease});
  assert.equal((await f.host.status()).activeTerminals,0);
});
test('every BOT can configure its own defaults, revisions persist and global settings remain primary-only', async t => {
  const f = await fixture(t), other = {...f.scope,botId:'other'};
  const original = await f.call('settings');
  const saved = await f.call('settingsUpdate',{expectedRevision:original.revision,rows:35,cols:122,defaultLauncher:'shell'});
  assert.equal(saved.settings.rows,35);
  assert.equal((await f.host.invoke(other,'settings')).settings.rows,24);
  await assert.rejects(f.call('settingsUpdate',{expectedRevision:original.revision,rows:40}),{code:'REVISION_CONFLICT'});
  await assert.rejects(f.call('settingsUpdate',{expectedRevision:saved.revision,cwd:'/'}),{code:'TERMINAL_SCOPE'});
  await assert.rejects(f.call('configure',{expectedRevision:saved.revision,rows:40}),{code:'TERMINAL_FORBIDDEN'});
  const term = await f.call('open',{requestId:'configured'});
  assert.equal(term.rows,35);assert.equal(term.cols,122);
  await f.host.close();
  const restarted = createSuperterminalHost({home:f.home});
  try {
    assert.equal((await restarted.status()).enabled,false);
    await restarted.enable();
    assert.equal((await restarted.invoke(f.scope,'settings')).settings.rows,35);
    assert.equal((await restarted.invoke(other,'settings')).settings.rows,24);
    assert.deepEqual((await restarted.invoke(f.scope,'list')).terminals,[]);
  } finally { await restarted.close(); }
});
test('replay fences concurrent takeover, unfinished/mutated records and uncertain write', async () => {
  const {ScopedTerminalCore} = await import('../vendor/dsh-superterminal-openbot/scoped-core.mjs');
  const core = new ScopedTerminalCore(), owner = {id:'worker'}, writes = [];
  let foreground = async () => ({processGroupId:123});
  const entry = {id:'t',launcher:'shell',state:'running',lease:'lease',sequence:0,
    commands:{status:'ready',promptRevision:1,active:null,records:[{id:'r',command:'echo ok',status:'succeeded',commandTruncated:false}]},
    handle:{pid:123,inspectForeground:()=>foreground(),write:async text=>writes.push(text)}};
  core.owned(owner).entries.set('t',entry);
  const input = {terminalId:'t',commandId:'r',lease:'lease',sequence:0};
  for (const mutation of [{command:'echo a\necho b'},{commandTruncated:true},{status:'running'},{status:'interrupted'}]) {
    const record = entry.commands.records[0];const saved={...record};Object.assign(record,mutation);
    await assert.rejects(core.rerun(owner,input));Object.assign(record,saved);
  }
  foreground = async () => {await core.claim(owner,{terminalId:'t',viewerId:'human'});return {processGroupId:123};};
  await assert.rejects(core.rerun(owner,input),/控制权/);assert.deepEqual(writes,[]);
  entry.lease='lease';foreground=async()=>({processGroupId:123});
  await assert.rejects(core.rerun(owner,input,undefined,()=>{throw Error('revoked')}),/revoked/);
  entry.handle.write=async()=>{throw Error('delivery unknown')};
  await assert.rejects(core.rerun(owner,input),/delivery unknown/);
  assert.equal(entry.sequence,1);
  await assert.rejects(core.rerun(owner,input),/顺序/);assert.deepEqual(writes,[]);
});
