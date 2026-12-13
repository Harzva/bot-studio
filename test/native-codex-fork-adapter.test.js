'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { parseNativeText, prepareCodexFork, CODEX_VERSION, CODEX_FORK_VERSIONS } = require('../src/native-codex-fork-adapter');

const jsonl = rows => Buffer.from(rows.map(x => JSON.stringify(x)).join('\n') + '\n');
const msg = (uuid,parentUuid,type,content,other = {}) =>
  ({ uuid,parentUuid,type,message:{role:type,content},...other });
const claude = jsonl([
  msg('a',null,'user','BS-SYNTHETIC-CLAUDE'),
  msg('b','a','assistant','obsolete branch'),
  msg('d','a','assistant',[{type:'thinking',thinking:'hidden'},{type:'text',text:'current reply'},{type:'tool_use',name:'DoNotRun'}]),
  msg('c','d','assistant','side branch',{isSidechain:true}),
]);
const agy = jsonl([
  {step_index:1,source:'USER_EXPLICIT',type:'USER_INPUT',content:'<USER_REQUEST>BS-SYNTHETIC-AGY</USER_REQUEST>'},
  {step_index:2,source:'MODEL',type:'PLANNER_RESPONSE',content:'intermediate answer'},
  {step_index:2,source:'MODEL',type:'PLANNER_RESPONSE',content:'final answer',thinking:'hidden'},
  {step_index:3,source:'MODEL',type:'TOOL_RESULT',content:'tool data'},
]);
function setup(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'botstudio-native-test-'));
  t.after(()=>fs.rmSync(root,{force:true,recursive:true}));
  const home=path.join(root,'codex'), cwd=path.join(root,'project'), profile=path.join(root,'empty-home');
  for(const d of [home,cwd,profile]) fs.mkdirSync(d,{mode:0o700});
  return {profile, input:{kind:'claude',raw:claude,operationId:'op-01',spaceId:'test-space',ownerBotId:'test-bot',threadId:'test-thread',
    timestamp:new Date().toISOString(),projectRoot:cwd,codexHome:home,codexVersion:CODEX_VERSION}};
}
test('reads only visible Claude active-branch and AGY final-step text',()=>{
  assert.deepEqual(parseNativeText('claude',claude),[{role:'user',text:'BS-SYNTHETIC-CLAUDE'},{role:'assistant',text:'current reply'}]);
  assert.deepEqual(parseNativeText('agy',agy),[{role:'user',text:'BS-SYNTHETIC-AGY'},{role:'assistant',text:'final answer'}]);
  assert.throws(()=>parseNativeText('claude',jsonl([msg('x','missing','user','x')])),{code:'BRIDGE_BRANCH_INCOMPLETE'});
  assert.throws(()=>parseNativeText('claude',jsonl([msg('x','x','user','x')])),{code:'BRIDGE_BRANCH_INVALID'});
  assert.throws(()=>parseNativeText('agy',Buffer.from([255])),{code:'BRIDGE_SOURCE_FORMAT'});
  assert.throws(()=>parseNativeText('agy',Buffer.alloc(9*1024*1024)),{code:'BRIDGE_SOURCE_SIZE'});
});
test('fork content and identity are stable across processes; wrong content never overwrites',t=>{
  const {input}=setup(t);
  assert.deepEqual(fs.readdirSync(input.codexHome),[]);
  const first=prepareCodexFork(input).publish();
  assert.equal(first.status,'created');
  const request=JSON.stringify({...input,raw:input.raw.toString('base64')});
  const adapter=require.resolve('../src/native-codex-fork-adapter');
  const child=spawnSync(process.execPath,['-e',
    "const i=JSON.parse(process.argv[1]);i.raw=Buffer.from(i.raw,'base64');console.log(JSON.stringify(require(process.argv[2]).prepareCodexFork(i).publish()))",request,adapter],{encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);
  const second=JSON.parse(child.stdout);
  assert.equal(second.nativeId,first.nativeId);
  assert.equal(second.path,first.path);
  assert.equal(second.status,'reused');
  const before=fs.readFileSync(first.path,'utf8');
  assert.throws(()=>prepareCodexFork({...input,kind:'agy',raw:agy}).publish(),{code:'BRIDGE_TARGET_CONFLICT'});
  assert.equal(fs.readFileSync(first.path,'utf8'),before);
  const lines=before.trim().split('\n').map(JSON.parse);
  assert.equal(lines[0].payload.id,first.nativeId);
  assert.equal(lines[0].payload.cwd,input.projectRoot);
  assert.equal(first.ownerBotId,input.ownerBotId);
  assert.equal(lines.filter(r=>r.type==='response_item').length,2);
  assert.equal(lines.filter(r=>r.type==='event_msg').length,2);
  assert.equal(before.includes('DoNotRun'),false);
  assert.equal(fs.statSync(first.path).mode & 0o777,0o600);
});
test('unknown versions and symlinked destinations are refused',t=>{
  const {input}=setup(t);
  assert.throws(()=>prepareCodexFork({...input,codexVersion:'0.0.0'}),{code:'BRIDGE_TARGET_VERSION_UNVERIFIED'});
  fs.symlinkSync(input.projectRoot,path.join(input.codexHome,'sessions'));
  assert.throws(()=>prepareCodexFork(input).publish(),{code:'BRIDGE_PATH_UNSAFE'});
  assert.deepEqual(fs.readdirSync(input.projectRoot),[]);
});
test('each verified native format records the actual target version without accepting nearby releases',t=>{
  const {input}=setup(t);
  for (const v of ['0.174.0-alpha.17','0.177.1']) {
    const saved=prepareCodexFork({...input,operationId:'check-'+v.replaceAll('.','-'),codexVersion:v}).publish();
    const header=JSON.parse(fs.readFileSync(saved.path,'utf8').split('\n')[0]);
    assert.equal(header.payload.cli_version,v);
  }
  for(const v of ['0.174.0','0.177.0','0.177.1-beta','0.177.2','0.177.1 extra',null]) {
    assert.throws(()=>prepareCodexFork({...input,codexVersion:v}),{code:'BRIDGE_TARGET_VERSION_UNVERIFIED'});
  }
});

test('Mac offline native read and cold resume for both readers', {skip:process.env.BOTSTUDIO_NATIVE_CODEX_SMOKE !== '1',timeout:25000}, async t=>{
  const {input,profile}=setup(t);
  const env={PATH:process.env.PATH,HOME:profile,CODEX_HOME:input.codexHome,LANG:'en_US.UTF-8',HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',ALL_PROXY:'http://127.0.0.1:1'};
  const v=spawnSync('codex',['--version'],{env,encoding:'utf8'});
  assert.equal(v.status,0,v.stderr);
  input.codexVersion=CODEX_FORK_VERSIONS.find(version=>v.stdout.trim()==='codex-cli '+version);
  assert.ok(input.codexVersion,'unverified Codex release');
  for(const [kind,raw,marker] of [['claude',claude,'BS-SYNTHETIC-CLAUDE'],['agy',agy,'BS-SYNTHETIC-AGY']]){
    const saved=prepareCodexFork({...input,kind,raw,operationId:'mac-'+kind}).publish();
    const p=spawn('codex',['app-server','--listen','stdio://'],{env,cwd:input.projectRoot,stdio:['pipe','pipe','ignore']});
    const events=createInterface({input:p.stdout}); const pending=new Map(); let next=0;
    events.on('line',l=>{try {const x=JSON.parse(l);pending.get(x.id)?.(x);}catch{}});
    const call=(method,params)=>new Promise((resolve,reject)=>{
      const id=++next;
      const timer=setTimeout(()=>{pending.delete(id);reject(new Error('Timeout: '+method));},4500);
      pending.set(id,v=>{clearTimeout(timer);pending.delete(id);v.error?reject(new Error(JSON.stringify(v.error))):resolve(v.result);});
      p.stdin.write(JSON.stringify({id,method,params})+'\n');
    });
    try{
      await call('initialize',{clientInfo:{name:'botstudio-offline-fork-smoke',version:'0.1.0'},capabilities:{experimentalApi:true}});
      p.stdin.write('{"method":"initialized"}\n');
      const a=await call('thread/read',{threadId:saved.nativeId,includeTurns:true});
      assert.equal(a.thread.id,saved.nativeId);
      assert.ok(JSON.stringify(a).includes(marker));
      const b=await call('thread/resume',{threadId:saved.nativeId,cwd:input.projectRoot,approvalPolicy:'never',sandbox:'read-only'});
      assert.equal(b.thread.id,saved.nativeId);
      const c=await call('thread/read',{threadId:saved.nativeId,includeTurns:true});
      assert.ok(JSON.stringify(c).includes(marker));
    }finally{
      const done=new Promise(resolve=>p.once('close',resolve));
      p.stdin.end();events.close();
      const timeout=setTimeout(()=>p.kill(),1500); await done; clearTimeout(timeout);
    }
  }
});
