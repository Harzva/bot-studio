'use strict';
// Test-only child. The namespace is never a branch the user has checked out.
const {createHash}=require('node:crypto');
const fs=require('node:fs');
const {spawnSync}=require('node:child_process');
const path=require('node:path');
const root=process.cwd(), dir=path.dirname(root);
const plan=JSON.parse(fs.readFileSync(path.join(dir,'approved-intent.json'),'utf8'));
const hash=/^[0-9a-f]{40}$/;
const clean=p=>Object.keys(p).sort().join(',')==='base,result,source,tree'&&Object.values(p).every(x=>hash.test(x));
if(!clean(plan)||!fs.existsSync(path.join(dir,'test-fixture-only')))process.exit(91);
const operation=createHash('sha256').update(JSON.stringify([plan.base,plan.source,plan.result,plan.tree])).digest('hex');
const target='refs/botstudio-test/integration';
const source='refs/botstudio-test/source';
const ref='refs/botstudio-test/receipt/'+operation;
const git=(args,input)=>spawnSync('git',args,{input,encoding:'utf8',cwd:root});
const getRef=r=>{const g=git(['rev-parse','--verify',r]);return g.status===0?g.stdout.trim():null;};
const exact=(commit,expectedParents,tree)=> {
 const g=git(['show','-s','--format=%P%n%T',commit]);
 return g.status===0&&g.stdout.trim()===[expectedParents.join(' '),tree].join('\n');
};
const mode=process.argv[2];
if(mode==='reconcile'){
 const sha=getRef(ref), tip=getRef(target);
 const valid=sha===plan.result&&exact(sha,[plan.base,plan.source],plan.tree);
 const reachable=valid&&tip&&git(['merge-base','--is-ancestor',sha,tip]).status===0;
 const state=reachable?'confirmed':'unknown';
 process.stdout.write(JSON.stringify({state,operation,result:reachable?sha:null}));
} else if(mode==='publish'){
 const point=process.argv[3];
 if(!exact(plan.result,[plan.base,plan.source],plan.tree))process.exit(92);
 const wait=()=>setInterval(()=>{},1000);
 if(point==='before'){
  process.stdout.write('BEFORE_GIT\n');wait();
 }else{
  const txn=['start','verify '+source+' '+plan.source,'update '+target+' '+plan.result+' '+plan.base,
   'create '+ref+' '+plan.result,'prepare','commit',''].join('\n');
  const res=git(['update-ref','--stdin'],txn);
  if(res.status!==0){process.stderr.write(res.stderr);process.exit(3);}
  if(point==='after'){
   process.stdout.write('AFTER_GIT_BEFORE_APP_RECEIPT\n');wait();
  }else{
   // Simulated app receipt, intentionally absent at the post-Git kill barrier.
   fs.writeFileSync(path.join(dir,'app-receipt.json'),JSON.stringify({operation,result:plan.result}),{flag:'wx',flush:true});
  }
 }
}else process.exit(90);
