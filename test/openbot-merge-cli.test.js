'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawnSync}=require('node:child_process');

const cli=path.join(__dirname,'../tools/openbot-merge/cli.js');
const git=(cwd,...args)=>spawnSync('git',args,{cwd,encoding:'utf8'});

test('merge plan previews overlap and conflicts without changing either branch',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-merge-plan-'));
  try{
    assert.equal(git(dir,'init','-b','main').status,0);
    assert.equal(git(dir,'config','user.email','merge-test@example.invalid').status,0);
    assert.equal(git(dir,'config','user.name','Merge Test').status,0);
    fs.writeFileSync(path.join(dir,'owned.txt'),'base\n');
    fs.writeFileSync(path.join(dir,'package.json'),'{"version":"1.0.30"}\n');
    assert.equal(git(dir,'add','.').status,0);
    assert.equal(git(dir,'commit','-m','base').status,0);
    assert.equal(git(dir,'checkout','-b','feature').status,0);
    fs.writeFileSync(path.join(dir,'owned.txt'),'feature\n');
    assert.equal(git(dir,'commit','-am','feature').status,0);
    assert.equal(git(dir,'checkout','main').status,0);
    fs.writeFileSync(path.join(dir,'owned.txt'),'formal\n');
    assert.equal(git(dir,'commit','-am','formal').status,0);
    const before=git(dir,'status','--porcelain').stdout;
    const result=spawnSync(process.execPath,[cli,'plan','--repo',dir,'--ours','main','--theirs','feature','--json'],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    const plan=JSON.parse(result.stdout);
    assert.deepEqual(plan.overlap,['owned.txt']);
    assert.deepEqual(plan.conflictFiles,['owned.txt']);
    assert.equal(plan.cleanMerge,false);
    assert.equal(plan.ours.version,'1.0.30');
    assert.equal(git(dir,'status','--porcelain').stdout,before);
  }finally{
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('a verified integration candidate rejects moved source and target refs', t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'openbot-merge-freshness-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const repo=path.join(root,'repo'), worktree=path.join(root,'source');
  const env={...process.env,PATH:path.dirname(process.execPath)+path.delimiter+process.env.PATH};
  fs.mkdirSync(repo);
  const g=(cwd,...args)=>{
    const r=git(cwd,...args);
    assert.equal(r.status,0,r.stderr);
    return r.stdout.trim();
  };
  g(repo,'init','-b','main');
  g(repo,'config','user.name','Merge Test');
  g(repo,'config','user.email','merge-test@example.invalid');
  fs.writeFileSync(path.join(repo,'package.json'),JSON.stringify({scripts:{'check:ui-baseline':'node fixture-check.cjs'}}));
  fs.writeFileSync(path.join(repo,'fixture-check.cjs'),`
if (process.env.MERGE_FIXTURE_STAGE_DURING_CHECK === '1') {
  require('node:fs').writeFileSync('candidate.txt', 'changed during verification');
  require('node:child_process').execFileSync('git', ['add', 'candidate.txt']);
}
`);
  fs.writeFileSync(path.join(repo,'.gitignore'),'node_modules/\n');
  fs.mkdirSync(path.join(repo,'test'));
  for(const f of ['desktop-companion','hardware-display','hardware-avatar-compat','skin-market-contract','openbot-merge-cli','ui-baseline']){
    fs.writeFileSync(path.join(repo,'test',f+'.test.js'),"require('node:test')('fixture',()=>{});\n");
  }
  g(repo,'add','.'); g(repo,'commit','-m','base');
  const base=g(repo,'rev-parse','HEAD');
  g(repo,'switch','-c','worker');
  fs.writeFileSync(path.join(repo,'candidate.txt'),'candidate v1\n');
  g(repo,'add','.'); g(repo,'commit','-m','worker v1');
  const feature=g(repo,'rev-parse','HEAD');
  g(repo,'switch','main');
  g(repo,'worktree','add','-b','integration/test-review',worktree,base);
  g(worktree,'merge','--no-ff','--no-commit',feature);
  fs.mkdirSync(path.join(worktree,'node_modules/electron'),{recursive:true});
  fs.writeFileSync(path.join(worktree,'node_modules/electron/package.json'),'{}');
  const state=path.join(root,'merge-state.json');
  fs.writeFileSync(state,JSON.stringify({schema:1,repo,worktree,branch:'integration/test-review',
    ours:{ref:'main',commit:base},theirs:{ref:'worker',commit:feature,sourceRepo:null},mergeHead:feature}));
  const run=(command,...args)=>spawnSync(process.execPath,[cli,command,'--worktree',worktree,'--state',state,...args,'--json'],{encoding:'utf8',cwd:repo,env});
  const review=run('verify');
  assert.equal(review.status,0,review.stderr||review.stdout);
  const initialIndex=g(worktree,'write-tree');
  // Move just one ref at a time. A subsequent commit must not mutate any ref,
  // or alter the files/index in the integration worktree.
  for(const [ref,previous,next] of [['worker',feature,base],['main',base,feature]]){
    g(repo,'update-ref','refs/heads/'+ref,next,previous);
    const rejected=run('commit','-m','reviewed candidate');
    assert.notEqual(rejected.status,0,rejected.stdout);
    assert.match(rejected.stderr,/source or target changed/i);
    assert.equal(g(repo,'rev-parse',ref),next);
    assert.equal(g(worktree,'rev-parse','HEAD'),base);
    assert.equal(g(worktree,'rev-parse','MERGE_HEAD'),feature);
    assert.equal(g(worktree,'write-tree'),initialIndex);
    g(repo,'update-ref','refs/heads/'+ref,previous,next);
  }
  env.MERGE_FIXTURE_STAGE_DURING_CHECK='1';
  const changedDuringChecks=run('verify');
  delete env.MERGE_FIXTURE_STAGE_DURING_CHECK;
  assert.notEqual(changedDuringChecks.status,0);
  assert.equal(JSON.parse(changedDuringChecks.stdout).checks.find(c=>c.name==='candidate-unchanged').ok,false);
  assert.notEqual(run('commit','-m','reviewed candidate').status,0);
  assert.equal(g(worktree,'rev-parse','HEAD'),base);
  g(worktree,'restore','--source='+feature,'--staged','--worktree','--','candidate.txt');
  const reviewedAgain=run('verify');
  assert.equal(reviewedAgain.status,0,reviewedAgain.stderr||reviewedAgain.stdout);
  const committed=run('commit','-m','reviewed candidate');
  assert.equal(committed.status,0,committed.stderr);
  assert.equal(g(repo,'rev-parse','main'),base);
  assert.equal(g(repo,'rev-parse','worker'),feature);
  assert.deepEqual(g(worktree,'show','-s','--format=%P','HEAD').split(' '),[base,feature]);
});
