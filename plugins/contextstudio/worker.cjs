'use strict';
// The exact ContextStudio alpha.3 indexing engine runs in the optional worker.
// Every invocation uses a fresh in-memory index; no raw session or file data.
const {DatabaseSync}=require('node:sqlite');
const methods=new Set(['status','search','read','graph','pack','export']);
async function createPlugin(){
  const engine=await import('./vendor/context-store.mjs');
  const {botStudioBatch}=await import('./vendor/botstudio.mjs');
  return {async invoke(method,input,context){
    if(!methods.has(method))throw new Error('Unknown ContextStudio method');
    const selector=input.projectId?{projectId:input.projectId}:{};
    const receipt=await context.call('contextstudio.snapshot',selector);
    context.signal?.throwIfAborted();
    const batch=botStudioBatch(JSON.parse(receipt.snapshot));
    if(batch.nodes.some(n=>n.body!==null||n.visibility!=='metadata'))throw new Error('Content is not authorized');
    const db=new DatabaseSync(':memory:');
    try{
      db.exec('PRAGMA foreign_keys=ON; CREATE TABLE inputs(id TEXT PRIMARY KEY,text TEXT);');
      engine.initContext(db);
      engine.grant(db,{provider:'botstudio',scope:batch.scope,scopeRevision:batch.scopeRevision,content:false});
      engine.ingest(db,batch);
      const opts={provider:'botstudio',scope:batch.scope,scopeRevision:batch.scopeRevision,includeText:false,limit:Math.min(input.limit??20,40)};
      const source={provider:'botstudio',scope:batch.scope,scopeRevision:batch.scopeRevision,visibility:'metadata',engineVersion:'0.2.0-alpha.3',storage:'ephemeral'};
      let result;
      if(method==='status')result={...source,nodes:batch.nodes.length,edges:batch.edges.length,projects:batch.nodes.filter(n=>n.kind==='Project').map(n=>({id:n.id,title:n.title}))};
      else if(method==='search')result={...source,...await engine.search(db,input.query,opts)};
      else if(method==='read')result={...source,node:engine.read(db,input.id,opts)};
      else if(method==='graph')result={...source,...engine.graph(db,input.id,{...opts,depth:input.depth??1})};
      else if(method==='pack'){
        const found=await engine.search(db,input.query,opts),hits=[];
        for(const hit of found.hits){
          if(Buffer.byteLength(JSON.stringify([...hits,hit]))>12000)break;
          hits.push(hit);
        }
        result={...source,hits,truncated:hits.length<found.hits.length,coverage:found.coverage};
      }else result={...source,batch,importRequiresExplicitGrant:true,warning:'Metadata labels can contain personal information. Review before importing; this is not a persistent authorization.'};
      await context.call('contextstudio.verify',{...selector,revision:receipt.revision,digest:receipt.digest});
      context.signal?.throwIfAborted();
      return result;
    }finally{db.close();}
  }};
}
module.exports={createPlugin};
