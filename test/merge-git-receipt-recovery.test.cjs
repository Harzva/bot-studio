'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync,spawn}=require('node:child_process');
const {once}=require('node:events');
const child=path.join(__dirname,'fixtures','merge-receipt-git-fixture.cjs');
const target='refs/botstudio-test/integration',sourceRef='refs/botstudio-test/source';
const git=(cwd,args,input)=>{const r=spawnSync('git',args,{cwd,encoding:'utf8',input});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
function fixture(t){
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'botstudio-ref-recovery-')));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const cwd=path.join(dir,'repo');
 fs.mkdirSync(cwd);
 const g=(...args)=>git(cwd,args);
 g('init','-b','main');g('config','user.name','Fixture');g('config','user.email','fixture@example.invalid');
 g('config','core.hooksPath','/dev/null');fs.writeFileSync(path.join(cwd,'input.txt'),'base\n');
 g('add','.');g('commit','-m','checked out main never touched again');
 const base=g('rev-parse','HEAD'),tree=g('rev-parse','HEAD^{tree}');
 const object=(msg,...parents)=>git(cwd,['commit-tree',tree,...parents.flatMap(x=>['-p',x])],msg+'\n');
 const branchOnly=object('approved source',base), result=object('approved result',base,branchOnly), alternate=object('not the approved result',base,branchOnly);
 assert.notEqual(alternate,result);assert.equal(g('rev-parse',result+'^{tree}'),g('rev-parse',alternate+'^{tree}'));
 g('update-ref',target,base);g('update-ref',sourceRef,branchOnly);
 fs.writeFileSync(path.join(dir,'test-fixture-only'),'synthetic only\n',{flag:'wx'});
 fs.writeFileSync(path.join(dir,'approved-intent.json'),JSON.stringify({base,source:branchOnly,result,tree}),{flag:'wx',flush:true});
 const ledgerPath=path.join(dir,'isolated-workspace-ledger.sqlite');
 const invoke=(...args)=>spawnSync(process.execPath,[child,...args],{cwd,encoding:'utf8'});
 const read=()=>{const r=invoke('reconcile');assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
 const receipt=()=>path.join(dir,'app-receipt.json');
 const verifyMain=()=>{assert.equal(g('rev-parse','main'),base);assert.equal(g('status','--porcelain'),'');};
 async function killAt(point,marker){
  const p=spawn(process.execPath,[child,'publish',point],{cwd,stdio:['ignore','pipe','pipe']});
  const exit=once(p,'exit');
  const output=once(p.stdout,'data');
  try{
   const got=await Promise.race([output,exit.then(([code])=>{throw Error('Exited before test barrier: '+code);})]);
   assert.equal(String(got[0]).trim(),marker);
   assert.equal(p.kill('SIGKILL'),true);
   assert.deepEqual(await exit,[null,'SIGKILL']);
  }finally{if(p.exitCode===null&&p.signalCode===null)p.kill('SIGKILL');}
 }
 return {g,base,object,result,alternate,receipt,verifyMain,killAt,read,invoke,ledgerPath};
}

test('Git result survives loss of app receipt and another routine fast-forward', {timeout:10000},async t=>{
 const f=fixture(t);
 await f.killAt('after','AFTER_GIT_BEFORE_APP_RECEIPT');
 assert.equal(fs.existsSync(f.receipt()),false);
 assert.equal(f.g('rev-parse',target),f.result);
 const later=f.object('later independent change',f.result);
 f.g('update-ref',target,later,f.result);
 const v=f.read();
 assert.deepEqual(v,{state:'confirmed',operation:v.operation,result:f.result});
 assert.notEqual(v.result,f.g('rev-parse',target));
 assert.deepEqual(f.read(),v);
 assert.equal(f.g('rev-parse',target),later);
 assert.equal(fs.existsSync(f.receipt()),false);
 f.verifyMain();
});

test('interruption before Git and stale CAS leave no matching receipt; never replay', {timeout:10000},async t=>{
 const f=fixture(t);
 await f.killAt('before','BEFORE_GIT');
 const v=f.read();assert.equal(v.state,'unknown');
 assert.equal(f.g('rev-parse',target),f.base);
 const competitor=f.object('other candidate won',f.base);
 f.g('update-ref',target,competitor,f.base);
 const r=f.invoke('publish','complete');
 assert.equal(r.status,3);
 assert.equal(f.g('rev-parse',target),competitor);
 assert.deepEqual(f.read(),v);
 assert.equal(fs.existsSync(f.receipt()),false);
 f.verifyMain();
});

test('same tree or a receipt with wrong reachability cannot replace exact result proof',async t=>{
 const f=fixture(t);
 const n=f.read();
 const receipt='refs/botstudio-test/receipt/'+n.operation;
 f.g('update-ref',target,f.alternate,f.base);
 f.g('update-ref',receipt,f.alternate);
 assert.equal(f.read().state,'unknown');
 f.g('update-ref',receipt,f.result,f.alternate);
 assert.equal(f.read().state,'unknown');
 assert.equal(f.g('rev-parse',target),f.alternate);
 f.verifyMain();
});

test('a late Git receipt settles only its own approved SQLite work item after reopening', {timeout:12000}, async t=>{
 const {open}=require('./fixtures/merge-recovery-ledger.cjs');
 const f=fixture(t);
 let wsp=open(f.ledgerPath);
 t.after(()=>wsp?.close());
 const put=(id,scope,run,lease,revision)=>wsp.db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,NULL)').run(id,scope,run,lease,revision,'awaiting_review');
 put('original','project-fixture','run-01','lease-01',4);
 put('neighbor','project-fixture','run-02','lease-02',4);
 const operation=f.read().operation;
 const claim={operation,planDigest:'reviewed-plan-a',scope:'project-fixture',taskId:'original',runId:'run-01',leaseId:'lease-01',expectedRevision:4};
 wsp.accept(claim,f.result);
 assert.equal(wsp.recover(claim,f.read).state,'unknown');
 assert.equal(wsp.row('original').merge_result,null);
 wsp.close();wsp=null;
 await f.killAt('after','AFTER_GIT_BEFORE_APP_RECEIPT');
 f.g('update-ref',target,f.object('later head',f.result),f.result);
 wsp=open(f.ledgerPath);
 const proof=()=>f.read();
 for(const [k,v] of Object.entries({scope:'other-project',taskId:'neighbor',runId:'run-02',leaseId:'lease-02',planDigest:'reviewed-plan-b',expectedRevision:5})){
  assert.equal(wsp.recover({...claim,[k]:v},()=>assert.fail('Unapproved scope must not query the receipt')).state,'denied');
 }
 const saved=wsp.recover(claim,proof);
 assert.deepEqual(saved,{state:'confirmed',result:f.result,duplicate:false});
 assert.equal(wsp.row('original').review_state,'awaiting_review');
 assert.equal(wsp.row('original').revision,5);
 assert.equal(wsp.row('neighbor').revision,4);
 assert.equal(wsp.row('neighbor').merge_result,null);
 wsp.close();wsp=open(f.ledgerPath);
 assert.deepEqual(wsp.recover(claim,proof),{...saved,duplicate:true});
 assert.equal(wsp.row('original').revision,5);
 assert.equal(fs.existsSync(f.receipt()),false);
 f.verifyMain();
});

test('re-review between proof and SQLite compare-and-set cannot adopt a stale Git result',{timeout:10000},async t=>{
 const {open}=require('./fixtures/merge-recovery-ledger.cjs');
 const f=fixture(t);
 const wsp=open(f.ledgerPath);
 t.after(()=>wsp.close());
 wsp.db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,NULL)').run('task','project','run-a','lease-a',1,'awaiting_review');
 const claim={operation:f.read().operation,planDigest:'approved-a',scope:'project',taskId:'task',runId:'run-a',leaseId:'lease-a',expectedRevision:1};
 wsp.accept(claim,f.result);
 assert.equal(f.invoke('publish','complete').status,0);
 const swept=wsp.recover(claim,()=>{
   const proof=f.read(),competing=open(f.ledgerPath);
   try{competing.db.prepare('UPDATE tasks SET revision=revision+1,lease=? WHERE id=?').run('lease-b','task');}
   finally{competing.close();}
   return proof;
 });
 assert.equal(swept.state,'stale_review');
 assert.equal(wsp.row('task').merge_result,null);
 assert.equal(wsp.row('task').lease,'lease-b');
 assert.equal(wsp.db.prepare('SELECT state FROM accepted').get().state,'approved');
 assert.equal(f.g('rev-parse',target),f.result);
 f.verifyMain();
});
