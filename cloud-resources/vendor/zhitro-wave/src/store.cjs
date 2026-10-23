'use strict';
const fs=require('node:fs'),path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {fail,fields,id,integer,clean,text,hash,uid,normalizeRecord,normalizeCandidate,validatePlugin,isWorkKind}=require('./protocol.cjs');
const {suggestProfile}=require('./skill-evidence.cjs');
const {normalizeHeartbeat,tally,companyOverview}=require('./overview.cjs');
const {normalizeConsole,consoleView,consoleId}=require('./team-console.cjs');
const {openMachineAccess}=require('./machine-access.cjs');
const decode=row=>row?{...row,value:JSON.parse(row.body)}:null;

async function openAssetStore({dir,authorize,acquireLock,clock=()=>new Date().toISOString()}){
  if(typeof authorize!=='function'||typeof acquireLock!=='function'||!path.isAbsolute(dir||''))fail('ZW_HOST_REQUIRED');
  const lock=await acquireLock(dir);dir=lock.home;
  const file=path.join(dir,'company-assets.sqlite');let db,closed=false;
  try{
    for(const entry of [file,file+'-wal',file+'-shm',file+'-journal'])if(fs.existsSync(entry)){const st=fs.lstatSync(entry);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.mode&0o077||(process.getuid&&st.uid!==process.getuid()))fail('ZW_UNSAFE_STORE');}
    db=new DatabaseSync(file,{enableExtensions:false});fs.chmodSync(file,0o600);
    const version=db.prepare('PRAGMA user_version').get().user_version;
    if(![0,1,2,3].includes(version))fail('ZW_UNSUPPORTED_STORE');
    if(version===0&&db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get().n)fail('ZW_UNSUPPORTED_STORE');
    db.exec('PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF;PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA busy_timeout=3000;PRAGMA max_page_count=32768;');
    if(!version)db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE devices(id TEXT PRIMARY KEY,team TEXT NOT NULL,owner TEXT NOT NULL,member TEXT NOT NULL,active INTEGER NOT NULL,body TEXT NOT NULL);
      CREATE TABLE sources(id TEXT PRIMARY KEY,team TEXT NOT NULL,owner TEXT NOT NULL,member TEXT NOT NULL,device TEXT NOT NULL,department TEXT,revision INTEGER NOT NULL,digest TEXT NOT NULL,deleted INTEGER NOT NULL,body TEXT NOT NULL);
      CREATE INDEX source_team ON sources(team);
      CREATE TABLE assets(id TEXT PRIMARY KEY,team TEXT NOT NULL,owner TEXT NOT NULL,member TEXT NOT NULL,department TEXT,version INTEGER NOT NULL,status TEXT NOT NULL,body TEXT NOT NULL);
      CREATE INDEX asset_team ON assets(team);
      CREATE TABLE operations(id TEXT PRIMARY KEY,digest TEXT NOT NULL,result TEXT NOT NULL);
      CREATE TABLE audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,team TEXT NOT NULL,actor TEXT NOT NULL,action TEXT NOT NULL,object TEXT NOT NULL,at TEXT NOT NULL);
      CREATE TABLE adoptions(id TEXT PRIMARY KEY,team TEXT NOT NULL,owner TEXT NOT NULL,body TEXT NOT NULL);
      CREATE TABLE plugins(id TEXT PRIMARY KEY,team TEXT NOT NULL,department TEXT,body TEXT NOT NULL);
      PRAGMA user_version=1;COMMIT;`);
    if(version<2)db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE team_consoles(team TEXT PRIMARY KEY,id TEXT NOT NULL UNIQUE,version INTEGER NOT NULL,body TEXT NOT NULL);
      PRAGMA user_version=2;COMMIT;`);
    if(version<3)db.exec(`BEGIN IMMEDIATE;CREATE TABLE machine_policies(team TEXT PRIMARY KEY,version INTEGER NOT NULL,body TEXT NOT NULL);PRAGMA user_version=3;COMMIT;`);
  }catch(error){db?.close();await lock.release();throw error;}
  function context(principal,team,department=null){if(closed)fail('ZW_CLOSED',503);const c=authorize(principal,id(team),department);if(!c||!c.accountId||!c.memberId)fail('ZW_FORBIDDEN',403);return c;}
  function source(key){return decode(db.prepare('SELECT * FROM sources WHERE id=?').get(id(key)));}
  function device(key){return decode(db.prepare('SELECT * FROM devices WHERE id=?').get(key));}
  function fresh(row,c){
    if(!row||row.team!==c.teamId||row.deleted)return false;
    const owner=c.members.find(m=>m.id===row.member&&m.accountId===row.owner),d=device(row.device);
    return !!owner&&!!d?.active&&d.member===row.member&&(!row.department||owner.departmentIds.includes(row.department));
  }
  function readable(row,c){return fresh(row,c)&&(row.value.visibility==='team'||row.value.visibility==='private'&&row.owner===c.accountId||row.value.visibility==='department'&&c.departmentIds.includes(row.department));}
  function provenance(row){return {sourceCategory:isWorkKind(row.value.kind)?'work-records':'agent-records',evidenceType:isWorkKind(row.value.kind)?'employee-reported':'imported-visible-text',submittedBy:{accountId:row.owner,memberId:row.member},executionVerified:false};}
  function sourceView(row){return {id:row.id,owner:row.owner,revision:row.revision,digest:row.digest,...row.value,provenance:provenance(row)};}
  function requireDevice(c,key){const d=device(key);if(!d||d.team!==c.teamId||d.owner!==c.accountId||d.member!==c.memberId||!d.active)fail('ZW_DEVICE_UNAVAILABLE',403);return d;}
  function receiptFor(d,operationId){
    const operation=hash([d.team,d.owner,d.member,'putSource',operationId]),row=db.prepare('SELECT result FROM operations WHERE id=?').get(operation);
    if(!row)return null;const receipt=JSON.parse(row.result);
    const sourceRow=receipt.deviceId?null:source(receipt.recordId);
    return (receipt.deviceId||sourceRow?.device)===d.id?receipt:null;
  }
  function mutate(c,action,input,object,work){
    id(input.operationId);const operation=hash([c.teamId,c.accountId,c.memberId,action,input.operationId]),digest=hash(input);
    const prior=db.prepare('SELECT * FROM operations WHERE id=?').get(operation);
    if(prior){if(prior.digest!==digest)fail('ZW_OPERATION_CONFLICT',409);return {...JSON.parse(prior.result),duplicate:true};}
    if(db.prepare('SELECT count(*) n FROM operations').get().n>=10000)fail('ZW_ARCHIVE_REQUIRED',507);
    db.exec('BEGIN IMMEDIATE');
    try{
      const result=work();
      db.prepare('INSERT INTO operations VALUES(?,?,?)').run(operation,digest,JSON.stringify(result));
      db.prepare('INSERT INTO audit(team,actor,action,object,at) VALUES(?,?,?,?,?)').run(c.teamId,c.accountId,action,object,clock());
      db.exec('COMMIT');return result;
    }catch(error){try{db.exec('ROLLBACK');}catch{}throw error;}
  }
  function asset(key){return decode(db.prepare('SELECT * FROM assets WHERE id=?').get(id(key)));}
  function assetFresh(row,c){return row&&row.team===c.teamId&&c.members.some(member=>member.id===row.member&&member.accountId===row.owner)&&(!row.department||c.departmentIds.includes(row.department))&&row.value.sources.every(ref=>{const r=source(ref.id);return fresh(r,c)&&r.revision===ref.revision&&r.digest===ref.digest;});}
  function assetReadable(row,c){return assetFresh(row,c)&&(row.status==='published'||row.owner===c.accountId&&row.member===c.memberId||row.status==='submitted'&&c.reviewer);}
  function assetView(row){return {id:row.id,version:row.version,status:row.status,...row.value};}
  function saveAsset(row,value,status){const version=row.version+1;db.prepare('UPDATE assets SET version=?,status=?,body=? WHERE id=?').run(version,status,JSON.stringify(value),row.id);return {ok:true,id:row.id,version,status};}
  const machine=openMachineAccess({db,context,device,requireDevice,mutate,clock});
  const allowed={...machine.actions,
    registerDevice:['teamId','deviceId','label','platform','operationId'],revokeDevice:['teamId','deviceId','operationId'],
    heartbeat:['teamId','deviceId','sequence','sync'],overview:['teamId','scope'],
    getConsole:['teamId'],configureConsole:['teamId','expectedVersion','config','operationId'],
    putSource:['teamId','record','operationId'],getSource:['teamId','recordId'],search:['teamId','query','limit'],suggestProfile:['teamId','recordIds'],
    createCandidate:['teamId','departmentId','kind','payload','evidence','operationId'],
    submitCandidate:['teamId','assetId','expectedVersion','grantPublication','operationId'],
    publishAsset:['teamId','assetId','expectedVersion','operationId'],retireAsset:['teamId','assetId','expectedVersion','operationId'],
    listAssets:['teamId'],getAsset:['teamId','assetId'],adoptAsset:['teamId','assetId','expectedVersion','note','operationId'],
    admitPlugin:['teamId','departmentId','manifest','grants','operationId'],listPlugins:['teamId'],audit:['teamId']
  };
  function dispatch(principal,action,input={}){
    if(!allowed[action])fail('ZW_INVALID_ACTION',404);fields(input,allowed[action],['teamId']);
    const c=context(principal,input.teamId,input.departmentId||null);
    if(Object.hasOwn(machine.actions,action))return machine.dispatch(principal,action,input);
    if(action==='getConsole')return consoleView(c.teamId,db.prepare('SELECT * FROM team_consoles WHERE team=?').get(c.teamId),c.reviewer);
    if(action==='configureConsole'){
      if(!c.reviewer)fail('ZW_REVIEWER_REQUIRED',403);
      const expectedVersion=integer(input.expectedVersion,0),config=normalizeConsole(input.config),key=consoleId(c.teamId);
      return mutate(c,action,{...input,config},key,()=>{
        const old=db.prepare('SELECT * FROM team_consoles WHERE team=?').get(c.teamId);
        if((old?.version||0)!==expectedVersion)fail('ZW_VERSION_CONFLICT',409);
        const version=expectedVersion+1,body={...config,updatedAt:clock(),updatedBy:c.accountId};
        db.prepare('INSERT INTO team_consoles VALUES(?,?,?,?) ON CONFLICT(team) DO UPDATE SET version=excluded.version,body=excluded.body').run(c.teamId,key,version,JSON.stringify(body));
        return {ok:true,consoleId:key,version,status:'configured-not-mounted'};
      });
    }
    if(action==='registerDevice'){
      const key='device_'+hash([c.teamId,c.accountId,id(input.deviceId)]).slice(0,40),old=device(key);
      if(old&&!old.active&&old.member===c.memberId)fail('ZW_DEVICE_REVOKED',403);
      if(input.platform!==undefined&&!['macOS','unknown'].includes(input.platform))fail('ZW_INVALID_PLATFORM');
      const label=input.label===undefined?null:clean(input.label,100);
      return mutate(c,action,input,key,()=>{const body={...(old?.member===c.memberId?old.value:{}),clientDeviceId:input.deviceId};if(label!==null)body.label=label;if(input.platform!==undefined)body.platform=input.platform;db.prepare('INSERT INTO devices VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET member=excluded.member,active=1,body=excluded.body').run(key,c.teamId,c.accountId,c.memberId,1,JSON.stringify(body));return {ok:true,deviceId:key};});
    }
    if(action==='heartbeat'){
      const d=requireDevice(c,id(input.deviceId)),status=normalizeHeartbeat(input),prior=d.value.presence;
      if(prior&&status.sequence<=prior.sequence)return {ok:true,ignored:true,sequence:prior.sequence,receivedAt:prior.receivedAt};
      tally(status.sync.entries,op=>receiptFor(d,op),true,status.sync.activeOperationId,true);
      const receivedAt=clock();if(!Number.isFinite(Date.parse(receivedAt)))fail('ZW_CLOCK_INVALID',503);
      const body={...d.value,presence:{...status,receivedAt}};
      db.prepare('UPDATE devices SET body=? WHERE id=?').run(JSON.stringify(body),d.id);
      return {ok:true,sequence:status.sequence,receivedAt,onlineWindowSeconds:90};
    }
    if(action==='overview'){
      const scope=input.scope===undefined?'self':input.scope;
      if(!['self','company'].includes(scope))fail('ZW_INVALID_SCOPE');if(scope==='company'&&!c.reviewer)fail('ZW_REVIEWER_REQUIRED',403);
      const sources=db.prepare('SELECT * FROM sources WHERE team=?').all(c.teamId).map(decode).filter(row=>fresh(row,c));
      return companyOverview({context:c,devices:db.prepare('SELECT * FROM devices WHERE team=?').all(c.teamId),sources,receiptFor,scope,now:Date.parse(clock())});
    }
    if(action==='revokeDevice'){
      const d=device(id(input.deviceId));if(!d||d.team!==c.teamId||d.owner!==c.accountId&&!c.reviewer)fail('ZW_FORBIDDEN',403);
      return mutate(c,action,input,d.id,()=>{db.prepare('UPDATE devices SET active=0 WHERE id=?').run(d.id);return {ok:true,deviceId:d.id,active:false};});
    }
    if(action==='putSource'){
      const record=normalizeRecord(input.record);context(principal,c.teamId,record.departmentId);requireDevice(c,record.deviceId);
      if(record.departmentId&&!c.members.find(member=>member.id===c.memberId)?.departmentIds.includes(record.departmentId))fail('ZW_SCOPE_MEMBERSHIP_REQUIRED',403);
      const key='source_'+hash([c.teamId,c.accountId,c.memberId,record.deviceId,record.sourceId,record.nativeId]).slice(0,40),digest=hash(record),old=source(key);
      return mutate(c,action,{teamId:c.teamId,record,operationId:input.operationId},key,()=>{
        if(old&&(record.revision<old.revision||record.revision===old.revision&&digest!==old.digest))fail('ZW_SOURCE_CONFLICT',409);
        if(!old&&db.prepare('SELECT count(*) n FROM sources').get().n>=10000)fail('ZW_ARCHIVE_REQUIRED',507);
        db.prepare('INSERT INTO sources VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET department=excluded.department,revision=excluded.revision,digest=excluded.digest,deleted=excluded.deleted,body=excluded.body').run(key,c.teamId,c.accountId,c.memberId,record.deviceId,record.departmentId,record.revision,digest,record.deleted?1:0,JSON.stringify(record));
        return {ok:true,recordId:key,deviceId:record.deviceId,kind:record.kind,bytes:Buffer.byteLength(JSON.stringify(record)),revision:record.revision,digest,committed:true};
      });
    }
    if(action==='getSource'){const row=source(input.recordId);if(!readable(row,c))fail('ZW_NOT_FOUND',404);return {ok:true,record:sourceView(row)};}
    if(action==='suggestProfile'){
      if(!Array.isArray(input.recordIds)||!input.recordIds.length||input.recordIds.length>30||new Set(input.recordIds).size!==input.recordIds.length)fail('ZW_INVALID_SOURCES');
      const records=input.recordIds.map(key=>{const row=source(key);if(!readable(row,c)||row.owner!==c.accountId)fail('ZW_EVIDENCE_UNAVAILABLE',403);return sourceView(row);});
      return {ok:true,...suggestProfile(records)};
    }
    if(action==='search'){
      const query=clean(input.query===undefined?'':input.query,200,true).toLowerCase(),limit=input.limit===undefined?30:integer(input.limit);
      if(limit>100)fail('ZW_LIMIT');
      const matches=[];for(const raw of db.prepare('SELECT * FROM sources WHERE team=? ORDER BY id').all(c.teamId)){
        const row=decode(raw);if(readable(row,c)&&JSON.stringify([row.value.title,row.value.messages]).toLowerCase().includes(query))matches.push(sourceView(row));if(matches.length===limit)break;
      }return {ok:true,records:matches,limit,search:'bounded-literal-text'};
    }
    if(action==='createCandidate'){
      if(!['knowledge','skill','work-profile'].includes(input.kind))fail('ZW_INVALID_CANDIDATE');
      const payload=normalizeCandidate(input.payload);
      if(!Array.isArray(input.evidence)||!input.evidence.length||input.evidence.length>20)fail('ZW_EVIDENCE_REQUIRED');
      const sources=[],evidence=[];
      for(const ref of input.evidence){
        fields(ref,['recordId','messageId','quote'],['recordId','messageId','quote']);
        const r=source(ref.recordId),quote=clean(ref.quote,1000);if(!readable(r,c))fail('ZW_EVIDENCE_UNAVAILABLE',403);
        const message=r.value.messages.find(m=>m.id===id(ref.messageId));if(!message||!message.text.includes(quote))fail('ZW_EVIDENCE_MISMATCH');
        if(!sources.some(s=>s.id===r.id))sources.push({id:r.id,revision:r.revision,digest:r.digest,kind:r.value.kind,coverage:r.value.coverage,provenance:provenance(r)});
        evidence.push({recordId:r.id,messageId:ref.messageId,quote});
      }
      return mutate(c,action,input,'candidate',()=>{
        if(db.prepare('SELECT count(*) n FROM assets').get().n>=1000)fail('ZW_ARCHIVE_REQUIRED',507);
        const key=uid('asset_'),body={kind:input.kind,payload,evidence,sources,publicationConsent:false,createdAt:clock(),createdBy:c.accountId};
        db.prepare('INSERT INTO assets VALUES(?,?,?,?,?,?,?,?)').run(key,c.teamId,c.accountId,c.memberId,c.departmentId,1,'candidate',JSON.stringify(body));return {ok:true,id:key,version:1,status:'candidate'};
      });
    }
    if(['submitCandidate','publishAsset','retireAsset'].includes(action)){
      const row=asset(input.assetId);if(!assetFresh(row,c))fail('ZW_ASSET_STALE',409);
      if(action==='submitCandidate'&&(row.owner!==c.accountId||row.member!==c.memberId||input.grantPublication!==true))fail('ZW_PUBLICATION_CONSENT_REQUIRED',403);
      if(action!=='submitCandidate'&&!c.reviewer)fail('ZW_REVIEWER_REQUIRED',403);
      return mutate(c,action,input,row.id,()=>{
        if(row.version!==integer(input.expectedVersion))fail('ZW_VERSION_CONFLICT',409);
        if(action==='submitCandidate'&&row.status!=='candidate'||action==='publishAsset'&&(row.status!=='submitted'||!row.value.publicationConsent)||action==='retireAsset'&&row.status!=='published')fail('ZW_ASSET_STATE',409);
        const next={...row.value};if(action==='submitCandidate')next.publicationConsent=true;
        if(action==='publishAsset')next.review={accountId:c.accountId,at:clock(),evidenceType:'human-review',executionVerified:false};
        return saveAsset(row,next,action==='submitCandidate'?'submitted':action==='publishAsset'?'published':'retired');
      });
    }
    if(action==='listAssets')return {ok:true,assets:db.prepare('SELECT * FROM assets WHERE team=? ORDER BY id').all(c.teamId).map(decode).filter(row=>row.status!=='retired'&&assetReadable(row,c)).map(assetView)};
    if(action==='getAsset'){const row=asset(input.assetId);if(!assetReadable(row,c)||row.status==='retired')fail('ZW_NOT_FOUND',404);return {ok:true,asset:assetView(row)};}
    if(action==='adoptAsset'){
      const row=asset(input.assetId);if(!assetReadable(row,c)||row.status!=='published')fail('ZW_NOT_FOUND',404);
      return mutate(c,action,input,row.id,()=>{if(row.version!==integer(input.expectedVersion))fail('ZW_VERSION_CONFLICT',409);const key=uid('adoption_');db.prepare('INSERT INTO adoptions VALUES(?,?,?,?)').run(key,c.teamId,c.accountId,JSON.stringify({assetId:row.id,version:row.version,note:clean(input.note,1000),evidenceType:'user-reported-adoption',at:clock()}));return {ok:true,id:key,assetId:row.id,version:row.version,evidenceType:'user-reported-adoption'};});
    }
    if(action==='admitPlugin'){
      if(!c.reviewer)fail('ZW_REVIEWER_REQUIRED',403);const manifest=validatePlugin(input.manifest);
      if(!Array.isArray(input.grants)||new Set(input.grants).size!==input.grants.length||input.grants.some(name=>!manifest.capabilities.some(cap=>cap.name===name)))fail('ZW_PLUGIN_GRANT');
      const key='plugin_'+hash([c.teamId,c.departmentId,manifest.id,manifest.version]).slice(0,40),body={manifest,grants:input.grants,manifestSha256:hash(manifest),status:'validated-manifest-only',runtimeEnabled:false};
      return mutate(c,action,input,key,()=>{const prior=db.prepare('SELECT * FROM plugins WHERE id=?').get(key);if(prior&&prior.body!==JSON.stringify(body))fail('ZW_PLUGIN_VERSION_CONFLICT',409);db.prepare('INSERT OR IGNORE INTO plugins VALUES(?,?,?,?)').run(key,c.teamId,c.departmentId,JSON.stringify(body));return {ok:true,id:key,...body};});
    }
    if(action==='listPlugins')return {ok:true,plugins:db.prepare('SELECT * FROM plugins WHERE team=?').all(c.teamId).filter(r=>!r.department||c.departmentIds.includes(r.department)).map(r=>({id:r.id,...JSON.parse(r.body)}))};
    if(action==='audit'){if(!c.reviewer)fail('ZW_REVIEWER_REQUIRED',403);return {ok:true,events:db.prepare('SELECT seq,actor,action,object,at FROM audit WHERE team=? ORDER BY seq DESC LIMIT 100').all(c.teamId)};}
    fail('ZW_INVALID_ACTION',404);
  }
  return {dispatch,file,checkMachineAccess:machine.check,verifyNode:machine.verifyNode,authorizeBot:machine.authorizeBot,auditMachineAccess:machine.audit,revokeRemovedMemberNodes:machine.revokeRemovedMemberNodes,
    backupTo(destination){
      if(closed||!path.isAbsolute(destination||'')||fs.existsSync(destination))fail('ZW_BACKUP_DESTINATION');
      const parent=fs.realpathSync(path.dirname(destination)),st=fs.statSync(parent);if(st.mode&0o077)fail('ZW_BACKUP_DESTINATION');
      db.prepare('VACUUM INTO ?').run(destination);fs.chmodSync(destination,0o600);return {file:destination,sha256:require('node:crypto').createHash('sha256').update(fs.readFileSync(destination)).digest('hex')};
    },
    async close(){if(closed)return;closed=true;try{db.close();}finally{await lock.release();}}
  };
}
module.exports={openAssetStore};
