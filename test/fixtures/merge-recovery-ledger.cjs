'use strict';
// Standalone isolation fixture, not loaded by the actual Web/CLI launchers.
const {DatabaseSync}=require('node:sqlite');
const mergeFields=['operation','planDigest','scope','taskId','runId','leaseId','expectedRevision'];
const invalid=()=>({state:'denied'});
const conflict=()=>({state:'stale_review'});
function open(file){
 const db=new DatabaseSync(file);
 db.exec(`PRAGMA busy_timeout=1000;
  CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, scope TEXT NOT NULL, run TEXT NOT NULL, lease TEXT NOT NULL,
    revision INTEGER NOT NULL, review_state TEXT NOT NULL, merge_result TEXT NULL);
  CREATE TABLE IF NOT EXISTS accepted(operation TEXT PRIMARY KEY, plan_digest TEXT NOT NULL, result TEXT NOT NULL,
    scope TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT NOT NULL, lease_id TEXT NOT NULL, task_revision INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('approved','confirmed')));`);
 const row=id=>db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
 function accept(plan,result){
  const q=row(plan.taskId);
  if(!q||q.scope!==plan.scope||q.run!==plan.runId||q.lease!==plan.leaseId||q.revision!==plan.expectedRevision||
     q.review_state!=='awaiting_review'||q.merge_result!==null)throw new Error('Review no longer current');
  db.prepare('INSERT INTO accepted VALUES (?,?,?,?,?,?,?,?,?)').run(plan.operation,plan.planDigest,result,
   q.scope,q.id,q.run,q.lease,q.revision,'approved');
 }
 const same=(claim,stored)=>claim.operation===stored.operation&&claim.planDigest===stored.plan_digest&&claim.scope===stored.scope&&
   claim.taskId===stored.task_id&&claim.runId===stored.run_id&&claim.leaseId===stored.lease_id&&claim.expectedRevision===stored.task_revision;
 function recover(claim,readGitReceipt){
  if(!claim||Object.keys(claim).length!==mergeFields.length||mergeFields.some(k=>!Object.hasOwn(claim,k)))return invalid();
  const op=()=>db.prepare('SELECT * FROM accepted WHERE operation=?').get(claim.operation);
  const accepted=op();
  if(!accepted||!same(claim,accepted))return invalid();
  const receipt=readGitReceipt();
  if(receipt?.state!=='confirmed')return {state:'unknown'};
  if(receipt.operation!==accepted.operation||receipt.result!==accepted.result)return invalid();
  db.exec('BEGIN IMMEDIATE');
  try{
   const live=op(), q=row(accepted.task_id);
   const matching=q&&q.scope===live.scope&&q.run===live.run_id&&q.lease===live.lease_id&&q.review_state==='awaiting_review';
   let answer=conflict();
   if(same(claim,live)&&matching){
    if(live.state==='confirmed'&&q.merge_result===receipt.result)answer={state:'confirmed',result:receipt.result,duplicate:true};
    else if(live.state==='approved'&&q.revision===live.task_revision&&q.merge_result===null){
     db.prepare('UPDATE tasks SET merge_result=?,revision=revision+1 WHERE id=?').run(receipt.result,q.id);
     db.prepare("UPDATE accepted SET state='confirmed' WHERE operation=?").run(receipt.operation);
     answer={state:'confirmed',result:receipt.result,duplicate:false};
    }
   }
   db.exec('COMMIT');return answer;
  }catch(e){db.exec('ROLLBACK');throw e;}
 }
 return {db,row,accept,recover,close:()=>db.close()};
}
module.exports={open};
