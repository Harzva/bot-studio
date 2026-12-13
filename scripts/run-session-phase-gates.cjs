'use strict';
// Explicit test allowlist. A passed process triggers the next check immediately.
// No real account, provider traffic, checkout restart, or deployment.
const fs=require('node:fs'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const repo=path.resolve(__dirname,'..'), evidence=path.resolve(repo,'../evidence');
const lock=path.join(evidence,'phase-gates.lock');
const ledger=path.join(evidence,'phase-gates.json');
const steps=[
  ['phase1-scale',['test/agent-history-phase1-scale.test.js','test/codex-history-adapter.test.js']],
  ['phase1-authority',['test/codex-history-service.test.js','test/vault-history-library.test.js','test/import-vault-history-projection.test.js']],
  ['phase2-baseline',['test/agent-history.test.js','test/claude-native-session.test.js','test/native-universal-fork-adapter.test.js']],
];
const sha=x=>createHash('sha256').update(x).digest('hex');
const runId=new Date().toISOString().replace(/[:.]/g,'-');
const pidAlive=pid=>{try {process.kill(pid,0);return true;} catch(e){return e.code!=='ESRCH';}};
const digestInputs=()=>sha(JSON.stringify(['HEAD',...steps.flatMap(([,spec])=>spec),
  'src/agent-history-adapter.js','src/codex-history/index.cjs','src/codex-history-service.js',
  'src/native-codex-fork-adapter.js','src/vault-history-library.js','src/claude-native-session.js']
  .map(rel=>rel==='HEAD'?spawnSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8'}).stdout.trim():sha(fs.readFileSync(path.join(repo,rel))))));
function save(value) {
  const tmp=ledger+'.'+process.pid;
  fs.writeFileSync(tmp,JSON.stringify(value,null,2)+'\n',{mode:0o600});
  fs.renameSync(tmp,ledger);
}
function acquire() {
  try { fs.mkdirSync(lock,{mode:0o700}); }
  catch(e) {
    if(e.code!=='EEXIST')throw e;
    const ownerFile=path.join(lock,'pid');
    const pid=fs.existsSync(ownerFile)?Number(fs.readFileSync(ownerFile,'utf8')):0;
    if(pid>0&&!pidAlive(pid)){
      fs.renameSync(lock,lock+'.abandoned-'+runId);
      fs.mkdirSync(lock,{mode:0o700});
    } else throw Error('PHASE_GATES_ALREADY_RUNNING');
  }
  fs.writeFileSync(path.join(lock,'pid'),String(process.pid),{mode:0o600});
}
acquire();
try {
 const baseline=digestInputs();
 let receipt={baseline,entries:{}};
 if(fs.existsSync(ledger)){
   const prior=JSON.parse(fs.readFileSync(ledger,'utf8'));
   if(prior.baseline===baseline)receipt=prior;
 }
 receipt.lastRunId=runId;
 for(const [name,files] of steps){
   if(digestInputs()!==baseline)throw Error('INPUTS_CHANGED_DURING_RUN');
   if(receipt.entries[name]?.status==='pass' && fs.existsSync(path.join(evidence,receipt.entries[name].log)))continue;
   const startedAt=new Date().toISOString();
   const log=runId+'-'+name+'.tap';
   const fd=fs.openSync(path.join(evidence,log),'wx',0o600);
   let exit;
   try{
     const env={PATH:process.env.PATH,HOME:process.env.HOME,CI:'true'};
     const r=spawnSync(process.execPath,['--test-reporter=tap','--test-concurrency=1','--test',...files],{
       cwd:repo,env,stdio:['ignore',fd,fd],timeout:120000});
     exit=r.status;
   } finally {fs.closeSync(fd);}
   const endedAt=new Date().toISOString();
   receipt.entries[name]={status:exit===0?'pass':'fail',startedAt,endedAt,log};
   save(receipt);
   console.log(JSON.stringify({step:name,...receipt.entries[name]}));
   if(exit!==0){process.exitCode=1;break;}
 }
} finally {fs.rmSync(lock,{recursive:true,force:true});}
