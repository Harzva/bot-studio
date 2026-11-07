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
