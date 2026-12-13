'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {serviceFixture}=require('./fixtures/native-handoff-workspace.cjs');

test('concurrent linked worktrees preserve same-name outputs while delayed receipt repairs only the original task after reopen', {timeout:30000}, async t=>{
  const scope={spaceId:'personal',scopeRevision:1};
  const ledger=[];
  const ready=Promise.withResolvers();
  const arrived=new Set();
  let allowed;
  const f=await serviceFixture(t,{claudeTarget:true,execute:async input=>{
    input.beforeExecute();
    const entry=allowed.get(input.thread.id);
    assert.ok(entry);
    assert.equal(input.cwd,entry.cwd);
    assert.equal(input.thread.executionBinding.choiceId,entry.choice);
    ledger.push({threadId:input.thread.id,runId:input.runId,choice:entry.choice});
    await input.onSession({transport:'cli',sessionId:null,sessionMode:'oneshot'});
    input.onDispatch();
    arrived.add(input.thread.id);
    if(arrived.size===2)ready.resolve();
    const timer=setTimeout(()=>ready.reject(Error('Independent worktree did not reach the parallel execution barrier')),7000);
    try{await ready.promise;}finally{clearTimeout(timer);}
    fs.writeFileSync(path.join(input.cwd,'same-output.txt'),entry.marker,{flag:'wx',mode:0o600});
    return {text:entry.marker,transport:'cli',sessionId:null,sessionMode:'oneshot'};
  }});
  const git=(cwd,...args)=>execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null',...args],{
    cwd,encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{PATH:'/usr/bin:/bin',HOME:f.home,
      GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}}).trim();
  git(f.rootPath,'init','-q');
  git(f.rootPath,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','fixture');
  const dirA=path.join(f.home,'linked-a'),dirB=path.join(f.home,'linked-b');
  git(f.rootPath,'worktree','add','-qb','fixture-a',dirA);
  git(f.rootPath,'worktree','add','-qb','fixture-b',dirB);
  assert.equal(git(dirA,'rev-parse','--path-format=absolute','--git-common-dir'),
    git(dirB,'rev-parse','--path-format=absolute','--git-common-dir'));
  const project=f.command('createProject','paired-project',{name:'Synthetic linked worktrees'}).entity;
  const bots=structuredClone(f.snapshot.bots);
  function make(label,bot,choice,cwd){
    const root=f.service.bindRoot({...scope,projectId:project.id,operationId:'root-'+label},cwd).entity;
    const botRef=f.bot(bot);
    const task=f.command('createTask','task-'+label,{ownerBotRef:botRef,primaryProjectId:project.id,goal:'Write one synthetic fixture file'}).entity;
    const origin=f.createThread('origin-'+label,bot,{botRef:undefined,participatingBotRef:botRef,primaryProjectId:project.id,
      rootId:root.id,executionChoice:choice,taskId:task.id});
    const delegated=f.command('delegateTask','delegate-'+label,{taskId:task.id,returnThreadId:origin.id,
      executionChoice:choice,rootId:root.id,goal:'Write one named artifact'});
    return {cwd,choice,marker:'output-'+label,root,delegated,origin};
  }
  const a=make('a','b1','cli-default',dirA), b=make('b','b2','claude-cli',dirB);
  assert.notEqual(a.root.filesystemIdentity,b.root.filesystemIdentity);
  assert.equal(a.delegated.returnThreadId,a.origin.id);
  assert.equal(b.delegated.returnThreadId,b.origin.id);
  assert.notEqual(a.delegated.returnThreadId,b.delegated.returnThreadId);
  allowed=new Map([[a.delegated.thread.id,a],[b.delegated.thread.id,b]]);
  const send=(entry,id)=>f.execute(entry.delegated.thread,'run-'+id,'Fixture task '+id);
  const returnOrig=f.service.returnDelegatedResult.bind(f.service);
  f.service.returnDelegatedResult=(runtime,messageId)=>{
    if(runtime.threadId===a.delegated.thread.id)throw Object.assign(Error('Delayed synthetic receipt'),{code:'FIXTURE_RETURN_DELAYED'});
    return returnOrig(runtime,messageId);
  };
  const [first,second]=await Promise.all([send(a,'a'),send(b,'b')]);
  assert.equal(first.status,'done');
  assert.equal(first.returnStatus,'needs_repair');
  assert.equal(second.status,'done');
  assert.equal(second.returnStatus,'returned');
  const rows=entry=>f.service.transcripts.read({spaceId:'personal',threadId:entry.delegated.returnThreadId}).messages.filter(row=>row.resultRef);
  assert.equal(rows(a).length,0);
  assert.deepEqual(rows(b).map(row=>row.resultRef.runId),[second.id]);
  const bThreadBefore=f.service.thread('personal',b.delegated.thread.id);
  await f.restart();
  const repair=()=>f.command('repairReturn','paired-a-explicit-repair',{runId:first.id});
  assert.equal(repair().entity.returnStatus,'returned');
  assert.equal(repair().duplicate,true);
  assert.deepEqual(rows(a).map(row=>row.resultRef.runId),[first.id]);
  assert.deepEqual(rows(b).map(row=>row.resultRef.runId),[second.id]);
  assert.deepEqual(f.service.thread('personal',b.delegated.thread.id),bThreadBefore);
  assert.deepEqual(f.snapshot.bots,bots);
  assert.deepEqual(new Set(ledger.map(item=>item.runId)),new Set([first.id,second.id]));
  assert.equal(ledger.length,2);
  assert.equal(git(dirA,'branch','--show-current'),'fixture-a');
  assert.equal(git(dirB,'branch','--show-current'),'fixture-b');
  assert.equal(git(dirA,'status','--porcelain'),'?? same-output.txt');
  assert.equal(git(dirB,'status','--porcelain'),'?? same-output.txt');
  assert.equal(git(f.rootPath,'status','--porcelain'),'');
  assert.equal(fs.readFileSync(path.join(dirA,'same-output.txt'),'utf8'),a.marker);
  assert.equal(fs.readFileSync(path.join(dirB,'same-output.txt'),'utf8'),b.marker);
});
