'use strict';

// Local business authority. Email/session authentication is injected by the host.
// New group messages use the existing Unified Thread sole writer, never a second transcript.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWrite, openUnifiedThreadStore } = require('./unified-thread-store');
const { acquireNodeInstanceLock } = require('./node-instance-lock');
const { checkedPrincipal, normalizeEmployeeNumber } = require('./human-team-principal');
const {TASK_ACTIONS, TASK_FIELDS, validateTasks, createHumanTeamCollaboration} = require('./human-team-collaboration');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uid = prefix => prefix + crypto.randomBytes(12).toString('hex');
const clone = value => structuredClone(value);
const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value);
function text(value, max = 120) { if (typeof value !== 'string' || !value.trim() || value.length > max) fail('HT_INVALID_INPUT', '文本为空或过长'); return value.trim(); }
function ids(value, max = 100) { if (!Array.isArray(value) || value.length > max || value.some(id => !validId(id)) || new Set(value).size !== value.length) fail('HT_INVALID_INPUT', '成员或关联标识无效'); return value; }
function input(value, keys) { if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).some(key => !keys.includes(key))) fail('HT_INVALID_INPUT', '参数不受支持'); }
function refs(value) { if (!Array.isArray(value) || value.length > 50) fail('HT_INVALID_INPUT', '项目或BOT过多'); return value.map(row => { input(row, ['id','name']); if (!validId(row.id)) fail('HT_INVALID_INPUT','关联标识无效'); return {id:row.id,name:text(row.name)}; }); }
function privateRead(file, max) {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.nlink!==1||(stat.mode&0o077)||(process.getuid&&stat.uid!==process.getuid())||stat.size>max)fail('HT_UNSAFE_STORE','团队资料必须是当前用户的私有文件');
    const bytes=fs.readFileSync(fd),after=fs.lstatSync(file);
    if(stat.ino!==after.ino||stat.dev!==after.dev)fail('HT_UNSAFE_STORE','团队资料在读取期间发生变化');
    return bytes;
  } finally {fs.closeSync(fd);}
}

async function openHumanTeamCore({ dir, clock = Date.now, executorAvailable = () => false, onAuthorityChanged = () => {}, writeMetadata = atomicWrite, writeTranscript }) {
  if (!path.isAbsolute(dir || '')) fail('HT_INVALID_INPUT','资料目录必须是绝对路径');
  const lock = await acquireNodeInstanceLock(dir);
  try {
  dir = lock.home;
  const homeStat=fs.lstatSync(dir);if(!homeStat.isDirectory()||homeStat.mode&0o077||homeStat.uid!==process.getuid())fail('HT_UNSAFE_STORE','团队目录必须为当前用户私有');
  const file = path.join(dir,'teams.json'), seedFile = path.join(dir,'invite-key');
  let seed;
  try {
    seed = privateRead(seedFile,32); if (seed.length !== 32) fail('HT_RECOVERY_REQUIRED','邀请码密钥无效');
  } catch(error) { if (error.code !== 'ENOENT') { await lock.release(); throw error; } seed=crypto.randomBytes(32);fs.writeFileSync(seedFile,seed,{flag:'wx',mode:0o600}); }
  let data;
  try {
    data=JSON.parse(privateRead(file,16*1024*1024).toString('utf8'));
  } catch(error) { if(error.code!=='ENOENT'){await lock.release();throw error;}data={schema:'openbot.human-team/1',botIdentityVersion:2,revision:0,sequence:0,accounts:[],teams:[],departments:[],members:[],spaceMembers:[],rooms:[],invites:[],transfers:[],modes:[],runs:[],operations:{},outbox:[]}; }
  if(data.schema!=='openbot.human-team/1'||!Number.isSafeInteger(data.revision)||!['accounts','teams','departments','members','spaceMembers','rooms','invites','transfers','modes','runs','outbox'].every(k=>Array.isArray(data[k]))||!data.operations){await lock.release();fail('HT_RECOVERY_REQUIRED','团队资料结构无效，请保留原件核查');}
  if(data.botIdentityVersion!==undefined&&data.botIdentityVersion!==2)fail('HT_RECOVERY_REQUIRED','团队BOT身份版本不受支持');
  validateTasks(data);
  let sealed=false, closed=false;
  const presence=new Map();
  let authorityEvents=[];
  const transcripts=openUnifiedThreadStore({dir:path.join(dir,'threads'),authorize:()=>!closed&&!sealed,...(writeTranscript?{write:writeTranscript}:{})});
  function save(next) {
    if(closed||sealed)fail('HT_RECOVERY_REQUIRED','团队服务已关闭或写入未确认');
    if(Buffer.byteLength(JSON.stringify(next))>16*1024*1024||Object.keys(next.operations).length>10000)fail('HT_LIMIT','团队资料已达归档上限');
    next.revision++;
    try{writeMetadata(file,next);}catch(error){sealed=true;throw Object.assign(new Error('团队资料写入未确认，已停止后续操作'),{code:'HT_COMMIT_UNCERTAIN',cause:error});}
    data=next;
    const events=authorityEvents;authorityEvents=[];
    for(const event of events){try{onAuthorityChanged(event);}catch(_){/* Epoch checks remain authoritative even if cancellation delivery fails. */}}
  }
  function accountRecord(principal) {
    const id='account_'+hash([principal.issuer,principal.id]).slice(0,32);
    return {id,issuer:principal.issuer,subject:principal.id,email:principal.email,name:text(principal.name||principal.employeeNumber||principal.email,120),accountType:principal.accountType,employeeNumber:principal.employeeNumber};
  }
  function account(principal) {
    if(closed||sealed)fail('HT_RECOVERY_REQUIRED','团队服务不可用');
    principal=checkedPrincipal(principal);
    const record=accountRecord(principal),id=record.id;
    const old=data.accounts.find(row=>row.id===id);
    if(!old||old.name!==record.name||old.email!==record.email||old.accountType!==record.accountType||old.employeeNumber!==record.employeeNumber){const next=clone(data);if(old)Object.assign(next.accounts.find(row=>row.id===id),record);else next.accounts.push(record);save(next);}
    presence.set(id,{at:clock(),sessionId:principal.sessionId});return record;
  }
  const getTeam=(state,id)=>state.teams.find(t=>t.id===id)||fail('HT_NOT_FOUND','团队不存在');
  const member=(state,teamId,accountId)=>state.members.find(m=>m.teamId===teamId&&m.accountId===accountId&&m.active)||fail('HT_FORBIDDEN','你不是该团队的有效成员');
  function admin(state,teamId,accountId) { const me=member(state,teamId,accountId);if(getTeam(state,teamId).adminId!==accountId)fail('HT_FORBIDDEN','需要团队管理员权限');return me; }
  function roomScope(state,roomId,accountId) {
    const room=state.rooms.find(r=>r.id===roomId)||fail('HT_NOT_FOUND','群聊不存在');
    const me=member(state,room.teamId,accountId);
    const participation=room.departmentId?state.spaceMembers.find(m=>m.departmentId===room.departmentId&&m.memberId===me.id&&m.active):me;
    if(!participation)fail('HT_FORBIDDEN','你没有加入此部门');
    const team=getTeam(state,room.teamId);
    const audience=room.departmentId?state.spaceMembers.filter(m=>m.departmentId===room.departmentId&&m.active).map(sm=>({slot:sm,member:state.members.find(m=>m.id===sm.memberId&&m.active)})).filter(m=>m.member):state.members.filter(m=>m.teamId===room.teamId&&m.active).map(m=>({slot:m,member:m}));
    return {room,team,me,participation,audience};
  }
  function allMessages(room) {return transcripts.read({spaceId:room.teamId,threadId:room.id}).messages;}
  function canRead(message,slot){return message.seq>=slot.joinedSeq&&message.audience.includes(slot.id);}
  const modeFor=(state,roomId,accountId)=>state.modes.find(m=>m.roomId===roomId&&m.accountId===accountId)||{roomId,accountId,enabled:false,epoch:0};
  function operation(accountId,action,value,fn) {
    const operationId=value.operationId;if(!validId(operationId))fail('HT_INVALID_INPUT','需要稳定的操作标识');
    const key=hash([accountId,operationId]),fingerprint=hash([action,value]);
    const prior=data.operations[key];
    if(prior){if(prior.fingerprint!==fingerprint)fail('HT_OPERATION_CONFLICT','该操作标识已用于其他内容');flushOutbox();return {...clone(prior.result),duplicate:true};}
    const next=clone(data);let result;
    try{result=fn(next);next.operations[key]={fingerprint,result:clone(result)};save(next);}catch(error){authorityEvents=[];throw error;}
    flushOutbox();return result;
  }
  function flushOutbox(){
    for(const pending of [...data.outbox]){
      const room=data.rooms.find(r=>r.id===pending.roomId);if(!room)fail('HT_RECOVERY_REQUIRED','会话提交记录不完整');
      // Authority was committed before this publication; restart only reconciles this exact receipt.
      try{transcripts.append({spaceId:room.teamId,threadId:room.id,operationId:pending.id,messages:[pending.message]});}
      catch(error){sealed=true;throw Object.assign(new Error('群消息提交未确认，已停止后续操作；重启后按原回执核对'),{code:'HT_COMMIT_UNCERTAIN',cause:error});}
      const next=clone(data);next.outbox=next.outbox.filter(x=>x.id!==pending.id);save(next);
    }
  }
  function enqueue(next,scope,actor,content,operationId,actorType='human',extra={}){
    const seq=++next.sequence,id='message_'+hash([actor.id,operationId]).slice(0,32);
    const message={id,role:actorType==='human'?'user':'bot',text:text(content,32000),ts:clock(),seq,actorType,actorName:actor.name,accountId:actor.id,membershipId:scope.me.id,audience:scope.audience.map(m=>m.slot.id),...extra};
    next.outbox.push({id:'publish_'+hash([scope.room.id,operationId,actorType]).slice(0,32),roomId:scope.room.id,message});return {messageId:id,seq};
  }
  function changed(next,teamId){
    const team=getTeam(next,teamId);team.revision++;team.aclRevision++;
    // Consent covers the room's existing participation slots. Joining a team or
    // department must never silently expand another member's Bot audience.
    for(const mode of next.modes.filter(m=>m.enabled)){
      const room=next.rooms.find(r=>r.id===mode.roomId)||data.rooms.find(r=>r.id===mode.roomId);
      if(room?.teamId!==teamId)continue;
      let sameAudience=false;
      try{
        const audience=state=>roomScope(state,mode.roomId,mode.accountId).audience.map(a=>a.slot.id).sort();
        sameAudience=JSON.stringify(audience(data))===JSON.stringify(audience(next));
      }catch{/* Lost room participation also invalidates its old consent. */}
      if(!sameAudience)disable(next,mode.roomId,mode.accountId);
    }
    authorityEvents.push({teamId});
  }
  function disable(next,roomId,accountId){let mode=next.modes.find(m=>m.roomId===roomId&&m.accountId===accountId);if(!mode){mode={roomId,accountId,enabled:false,epoch:0};next.modes.push(mode);}mode.enabled=false;mode.sessionId=null;mode.epoch++;for(const run of next.runs.filter(r=>r.roomId===roomId&&r.accountId===accountId&&r.status==='running'))run.status='cancelled';authorityEvents.push({roomId,accountId});return mode;}
  function addMember(next,teamId,who,departmentIds=[]){
    let m=next.members.find(m=>m.teamId===teamId&&m.accountId===who.id&&m.active);
    if(!m){m={id:uid('member_'),teamId,accountId:who.id,joinedSeq:++next.sequence,active:true,botId:uid('teambot_')};next.members.push(m);}
    for(const departmentId of departmentIds){const d=next.departments.find(d=>d.id===departmentId&&d.teamId===teamId);if(!d)fail('HT_FORBIDDEN','部门不属于该团队');if(!next.spaceMembers.some(sm=>sm.departmentId===d.id&&sm.memberId===m.id&&sm.active))next.spaceMembers.push({id:uid('participant_'),departmentId:d.id,memberId:m.id,joinedSeq:++next.sequence,active:true});}
    return m;
  }
  function authorizeEmployeeAssignment(principal,teamId){
    principal=checkedPrincipal(principal);
    if(principal.isAccountAdmin!==true)fail('HT_FORBIDDEN','需要账号管理员权限');
    const me=account(principal);admin(data,teamId,me.id);return me;
  }
  // Trusted host-only entry point. dispatch never accepts a target identity.
  function assignEmployee(principal,value,trustedEmployee){
    input(value,['teamId','departmentIds','operationId']);
    const me=authorizeEmployeeAssignment(principal,value.teamId),departmentIds=ids(value.departmentIds===undefined?[]:value.departmentIds);
    if(!trustedEmployee||trustedEmployee.issuer!==principal.issuer||trustedEmployee.accountType!=='employee'||trustedEmployee.isAccountAdmin!==false)fail('HT_FORBIDDEN','仅能分配本身份服务的普通员工');
    const target=checkedPrincipal({...trustedEmployee,sessionId:'membership-assignment'},{allowPasswordChange:true});
    const who=accountRecord(target);
    // Bind a durable receipt to the resolved identity, not merely a mutable name.
    const result=operation(me.id,'assignEmployee',{...value,departmentIds,employeeId:target.id,employeeNumber:normalizeEmployeeNumber(target.employeeNumber)},next=>{
      admin(next,value.teamId,me.id);
      const old=next.accounts.find(row=>row.id===who.id);
      if(old)Object.assign(old,who);else next.accounts.push(who);
      const membership=addMember(next,value.teamId,who,departmentIds);changed(next,value.teamId);
      return {teamId:value.teamId,memberId:membership.id};
    });
    return {ok:true,result};
  }
  function department(next,me,value){
    admin(next,value.teamId,me.id);const team=getTeam(next,value.teamId);
    const memberIds=ids(value.memberIds||[member(next,team.id,me.id).id]);
    if(memberIds.some(id=>!next.members.some(m=>m.id===id&&m.teamId===team.id&&m.active)))fail('HT_FORBIDDEN','部门成员必须来自当前团队');
    const d={id:uid('department_'),teamId:team.id,name:text(value.name),projectRefs:refs(value.projectRefs||[]),botRefs:refs(value.botRefs||[]),roomId:null};
    next.departments.push(d);
    for(const mid of memberIds)next.spaceMembers.push({id:uid('participant_'),departmentId:d.id,memberId:mid,joinedSeq:++next.sequence,active:true});
    if(value.createGroup){const room={id:uid('room_'),teamId:team.id,departmentId:d.id,name:d.name+' · 群聊'};next.rooms.push(room);d.roomId=room.id;}
    changed(next,team.id);return {departmentId:d.id,roomId:d.roomId};
  }
  function inviteCode(me,value){return crypto.createHmac('sha256',seed).update(JSON.stringify([me.id,value.teamId,value.operationId])).digest('base64url');}
  function preview(me,code){
    const found=data.invites.find(i=>i.digest===hash(code));if(!found||found.revoked||found.expiresAt<=clock())fail('HT_INVITE_INVALID','邀请码已失效');
    if(found.usedBy)fail('HT_INVITE_USED','邀请码已经使用，请向管理员申请新的邀请');
    const team=getTeam(data,found.teamId);admin(data,team.id,found.createdBy);
    if(found.departmentIds.some(id=>!data.departments.some(d=>d.id===id&&d.teamId===team.id)))fail('HT_INVITE_INVALID','邀请中的部门已不可用');
    return {found,team,result:{teamName:team.name,inviterName:data.accounts.find(a=>a.id===found.createdBy)?.name||'团队管理员',departments:data.departments.filter(d=>found.departmentIds.includes(d.id)).map(d=>({id:d.id,name:d.name})),expiresAt:found.expiresAt}};
  }
  function teamAuthority(principal,value){
    input(value,['teamId','write']);
    if(!validId(value.teamId)||(value.write!==undefined&&typeof value.write!=='boolean'))fail('HT_INVALID_INPUT','需要有效团队标识');
    const who=account(principal),team=getTeam(data,value.teamId),me=member(data,team.id,who.id);
    if(value.write&&team.adminId!==who.id)fail('HT_FORBIDDEN','需要团队管理员权限');
    const metadata=m=>({memberId:m.id,accountId:m.accountId,botId:m.botId,role:team.adminId===m.accountId?'admin':'member',name:data.accounts.find(a=>a.id===m.accountId)?.name||'成员'});
    return {accountId:who.id,teamId:team.id,memberId:me.id,botId:me.botId,role:metadata(me).role,aclRevision:team.aclRevision,teamName:team.name,members:data.members.filter(m=>m.teamId===team.id&&m.active).map(metadata)};
  }
  function publicState(me){
    const memberships=data.members.filter(m=>m.accountId===me.id&&m.active),teamIds=new Set(memberships.map(m=>m.teamId));
    const teams=data.teams.filter(t=>teamIds.has(t.id));
    const departmentIds=new Set(data.spaceMembers.filter(sm=>sm.active&&memberships.some(m=>m.id===sm.memberId)).map(sm=>sm.departmentId));
    const departments=data.departments.filter(d=>teamIds.has(d.teamId)&&(departmentIds.has(d.id)||getTeam(data,d.teamId).adminId===me.id));
    return {ok:true,account:{id:me.id,name:me.name,email:me.email,accountType:me.accountType,employeeNumber:me.employeeNumber},teams:clone(teams),departments:clone(departments),members:data.members.filter(m=>m.active&&teamIds.has(m.teamId)).map(m=>({id:m.id,teamId:m.teamId,accountId:m.accountId,name:data.accounts.find(a=>a.id===m.accountId)?.name||'成员',employeeNumber:data.accounts.find(a=>a.id===m.accountId)?.employeeNumber||null,role:getTeam(data,m.teamId).adminId===m.accountId?'admin':'member',botId:m.botId,departmentIds:data.spaceMembers.filter(sm=>sm.memberId===m.id&&sm.active).map(sm=>sm.departmentId)})),rooms:clone(data.rooms.filter(r=>teamIds.has(r.teamId)&&(!r.departmentId||departmentIds.has(r.departmentId)))),transfers:clone(data.transfers.filter(t=>teamIds.has(t.teamId)&&(t.createdBy===me.id||t.targetAccountId===me.id)))};
  }
  function messages(me,value){
    const scope=roomScope(data,value.roomId,me.id);
    const members=scope.audience.map(({slot,member:m})=>{const a=data.accounts.find(a=>a.id===m.accountId),mode=modeFor(data,value.roomId,m.accountId);return {id:m.id,accountId:m.accountId,name:a?.name||'成员',botId:m.botId,instanceId:'instance_'+hash([value.roomId,slot.id,m.botId]).slice(0,24),presence:clock()-(presence.get(m.accountId)?.at||0)<45000?'online':'offline',mode:{enabled:mode.enabled,epoch:mode.epoch,available:executorAvailable(m.accountId,m.botId,scope.team.id)}};});
    const mine=members.find(m=>m.accountId===me.id);
    const runs=clone(data.runs.filter(r=>r.roomId===value.roomId&&r.audience.includes(scope.participation.id)).map(({context,sessionId,requesterSessionId,audience,...r})=>r));
    // Stop nonces are intentionally short-lived. Public receipts remain honest
    // about elapsed leases even after their in-memory ACK tombstone is gone.
    for(const run of runs)if(run.executionReceipt?.state==='stop-requested-unconfirmed'&&run.executionReceipt.leaseExpiresAt<=clock())run.executionReceipt.state='lease-expired-unconfirmed';
    return {ok:true,messages:allMessages(scope.room).filter(m=>canRead(m,scope.participation)).map(clone),members,mode:mine.mode,runs};
  }
  const collaboration = createHumanTeamCollaboration({getData:()=>data, roomScope, canRead, publicState, messages, uid, clock});
  function dispatch(principal,action,value={}){
    if(closed||sealed)fail('HT_RECOVERY_REQUIRED','团队服务不可用');
    const me=account(principal);
    const fields={...TASK_FIELDS,collaborationTask:['taskId'],collaboration:[],state:[],messages:['roomId'],createTeam:['name','operationId'],createDepartment:['teamId','name','memberIds','projectRefs','botRefs','createGroup','operationId'],createInvite:['teamId','departmentIds','operationId'],previewInvite:['code'],acceptInvite:['code','operationId'],revokeInvite:['teamId','inviteId','operationId'],removeMember:['teamId','memberId','operationId'],setDepartmentMembers:['teamId','departmentId','memberIds','operationId'],transferAdmin:['teamId','targetMemberId','expectedRevision','operationId'],acceptTransfer:['transferId','expectedRevision','operationId'],cancelTransfer:['transferId','operationId'],sendMessage:['roomId','text','takeBack','operationId'],setTakeover:['roomId','enabled','targetMemberId','operationId']};
    if(!fields[action])fail('HT_INVALID_ACTION','不支持的团队操作');input(value,fields[action]);
    if(action==='state')return publicState(me);
    if(action==='collaboration')return collaboration.inbox(me);
    if(action==='collaborationTask')return collaboration.detail(me,value.taskId);
    if(action==='messages')return messages(me,value);
    if(action==='previewInvite')return {ok:true,result:preview(me,text(value.code,200)).result};
    // Recheck current authority before even returning a durable duplicate receipt.
    if(value.teamId){if(['createDepartment','createInvite','revokeInvite','removeMember','setDepartmentMembers','transferAdmin'].includes(action))admin(data,value.teamId,me.id);else member(data,value.teamId,me.id);}
    if(value.roomId)roomScope(data,value.roomId,me.id);
    if(value.transferId){const tr=data.transfers.find(t=>t.id===value.transferId)||fail('HT_NOT_FOUND','转让不存在');member(data,tr.teamId,me.id);if(me.id!==tr.targetAccountId&&me.id!==tr.createdBy)fail('HT_FORBIDDEN','不能访问此转让');}
    if(value.taskId)collaboration.authorized(me.id,value.taskId);
    const result=operation(me.id,action,value,next=>{
      if(TASK_ACTIONS.includes(action))return collaboration.mutate(next,me,action,value);
      if(action==='createTeam'){
        if(next.teams.length>=100)fail('HT_LIMIT','团队数量已达上限');
        const team={id:uid('team_'),name:text(value.name),adminId:me.id,revision:1,aclRevision:1,createdAt:clock()};next.teams.push(team);addMember(next,team.id,me);
        const room={id:uid('room_'),teamId:team.id,departmentId:null,name:team.name+' · 总群'};next.rooms.push(room);team.roomId=room.id;return {teamId:team.id,roomId:room.id};
      }
      if(action==='createDepartment')return department(next,me,value);
      if(action==='createInvite'){
        const departmentIds=ids(value.departmentIds||[]);if(departmentIds.some(id=>!next.departments.some(d=>d.id===id&&d.teamId===value.teamId)))fail('HT_FORBIDDEN','不能邀请至其他团队部门');
        const code=inviteCode(me,value),i={id:uid('invite_'),teamId:value.teamId,departmentIds,createdBy:me.id,digest:hash(code),expiresAt:clock()+7*86400000,revoked:false,usedBy:null};next.invites.push(i);return {id:i.id,expiresAt:i.expiresAt};
      }
      if(action==='acceptInvite'){
        const {found,team}=preview(me,text(value.code,200));
        const m=addMember(next,team.id,me,found.departmentIds);const invite=next.invites.find(i=>i.id===found.id);invite.usedBy=me.id;changed(next,team.id);return {teamId:team.id,memberId:m.id};
      }
      if(action==='revokeInvite'){const i=next.invites.find(i=>i.id===value.inviteId&&i.teamId===value.teamId)||fail('HT_NOT_FOUND','邀请不存在');i.revoked=true;return {id:i.id};}
      if(action==='removeMember'){
        const m=next.members.find(m=>m.id===value.memberId&&m.teamId===value.teamId&&m.active)||fail('HT_NOT_FOUND','成员不存在');
        if(getTeam(next,value.teamId).adminId===m.accountId)fail('HT_LAST_ADMIN','请先转让管理员再退出');m.active=false;
        for(const sm of next.spaceMembers.filter(sm=>sm.memberId===m.id))sm.active=false;
        for(const room of next.rooms.filter(r=>r.teamId===value.teamId))disable(next,room.id,m.accountId);
        for(const invite of next.invites.filter(i=>i.teamId===value.teamId&&i.createdBy===m.accountId))invite.revoked=true;
        for(const tr of next.transfers.filter(t=>t.teamId===value.teamId&&t.targetAccountId===m.accountId&&t.status==='pending'))tr.status='cancelled';
        changed(next,value.teamId);return {memberId:m.id};
      }
      if(action==='setDepartmentMembers'){
        const d=next.departments.find(d=>d.id===value.departmentId&&d.teamId===value.teamId)||fail('HT_NOT_FOUND','部门不存在');const chosen=ids(value.memberIds);
        if(chosen.some(id=>!next.members.some(m=>m.id===id&&m.teamId===value.teamId&&m.active)))fail('HT_FORBIDDEN','部门成员必须来自当前团队');
        for(const sm of next.spaceMembers.filter(sm=>sm.departmentId===d.id&&sm.active&&!chosen.includes(sm.memberId))){sm.active=false;const m=next.members.find(m=>m.id===sm.memberId);if(d.roomId)disable(next,d.roomId,m.accountId);}
        for(const mid of chosen)if(!next.spaceMembers.some(sm=>sm.departmentId===d.id&&sm.memberId===mid&&sm.active))next.spaceMembers.push({id:uid('participant_'),departmentId:d.id,memberId:mid,joinedSeq:++next.sequence,active:true});
        changed(next,value.teamId);return {departmentId:d.id};
      }
      if(action==='transferAdmin'){
        const team=getTeam(next,value.teamId);if(team.revision!==value.expectedRevision)fail('HT_STALE_REVISION','团队已变化，请刷新后重试');
        const target=next.members.find(m=>m.id===value.targetMemberId&&m.teamId===team.id&&m.active)||fail('HT_NOT_FOUND','目标成员不存在');if(target.accountId===me.id)fail('HT_INVALID_INPUT','目标已是管理员');
        for(const tr of next.transfers.filter(t=>t.teamId===team.id&&t.status==='pending'))tr.status='cancelled';
        const tr={id:uid('transfer_'),teamId:team.id,createdBy:me.id,targetAccountId:target.accountId,targetMemberId:target.id,status:'pending',expiresAt:clock()+86400000};next.transfers.push(tr);team.revision++;return {transferId:tr.id};
      }
      if(action==='acceptTransfer'||action==='cancelTransfer'){
        const tr=next.transfers.find(t=>t.id===value.transferId)||fail('HT_NOT_FOUND','转让不存在'),team=getTeam(next,tr.teamId);
        if(tr.status!=='pending'||tr.expiresAt<=clock())fail('HT_TRANSFER_INVALID','转让已取消或过期');
        if(action==='cancelTransfer'){if(me.id!==tr.createdBy&&me.id!==tr.targetAccountId)fail('HT_FORBIDDEN','不能取消此转让');tr.status='cancelled';return {transferId:tr.id};}
        if(me.id!==tr.targetAccountId||team.adminId!==tr.createdBy||team.revision!==value.expectedRevision||!next.members.some(m=>m.id===tr.targetMemberId&&m.accountId===me.id&&m.active))fail('HT_STALE_REVISION','转让对象或权限已变化');
        team.adminId=me.id;tr.status='accepted';for(const i of next.invites.filter(i=>i.teamId===team.id&&i.createdBy===tr.createdBy))i.revoked=true;changed(next,team.id);return {teamId:team.id,adminId:me.id};
      }
      if(action==='setTakeover'){
        if(typeof value.enabled!=='boolean')fail('HT_INVALID_INPUT','接管状态必须为开或关');
        const scope=roomScope(next,value.roomId,me.id);let target=scope.me;
        if(value.targetMemberId&&value.targetMemberId!==scope.me.id){admin(next,scope.team.id,me.id);if(value.enabled)fail('HT_FORBIDDEN','管理员不能替他人开启AI');target=scope.audience.find(a=>a.member.id===value.targetMemberId)?.member||fail('HT_FORBIDDEN','成员不在此会话');}
        const mode=disable(next,value.roomId,target.accountId);mode.enabled=value.enabled;mode.sessionId=value.enabled?principal.sessionId:null;return {enabled:mode.enabled,epoch:mode.epoch};
      }
      if(action==='sendMessage'){
        const scope=roomScope(next,value.roomId,me.id),mode=modeFor(next,value.roomId,me.id);
        if(mode.enabled&&!value.takeBack)fail('HT_TAKEBACK_REQUIRED','请使用接回并发送');
        if(value.takeBack)disable(next,value.roomId,me.id);
        return enqueue(next,scope,me,value.text,value.operationId);
      }
      fail('HT_INVALID_ACTION','未知操作');
    });
    if(action==='createInvite')return {ok:true,result:{...result,code:inviteCode(me,value)}};
    return {ok:true,result};
  }
  function beginAI(principal,value){
    const me=account(principal);input(value,['roomId','targetMemberId','triggerMessageId','operationId']);
    const scope=roomScope(data,value.roomId,me.id),target=scope.audience.find(a=>a.member.id===value.targetMemberId)||fail('HT_FORBIDDEN','BOT不在当前群');
    const trigger=allMessages(scope.room).find(m=>m.id===value.triggerMessageId&&m.actorType==='human'&&canRead(m,scope.participation));if(!trigger)fail('HT_INVALID_TRIGGER','请选择可见的真人消息');
    const mode=modeFor(data,value.roomId,target.member.accountId);if(!mode.enabled)fail('HT_AI_DISABLED','该成员尚未授权AI代班');if(!executorAvailable(target.member.accountId,target.member.botId,scope.team.id))fail('HT_EXECUTOR_UNAVAILABLE','该成员执行器未绑定或设备不可用');
    const id='run_'+hash([value.roomId,target.member.id,trigger.id]).slice(0,32),prior=data.runs.find(r=>r.id===id);if(prior)return {duplicate:true,run:clone(prior)};
    if(data.runs.filter(r=>r.roomId===value.roomId&&r.triggerMessageId===trigger.id).length>=2)fail('HT_AI_BUDGET','每条真人消息最多唤醒两个BOT');
    const allowed=allMessages(scope.room).filter(m=>scope.audience.every(a=>canRead(m,a.slot)));
    if(!allowed.some(m=>m.id===trigger.id))fail('HT_CONTEXT_FORBIDDEN','此消息不可向当前全部成员转述');
    const next=clone(data),run={id,teamId:scope.team.id,roomId:scope.room.id,accountId:target.member.accountId,memberId:target.member.id,botId:target.member.botId,instanceId:'instance_'+hash([value.roomId,target.slot.id,target.member.botId]).slice(0,24),epoch:mode.epoch,aclRevision:scope.team.aclRevision,sessionId:mode.sessionId,requesterAccountId:me.id,requesterMemberId:scope.me.id,requesterSessionId:principal.sessionId,triggerMessageId:trigger.id,status:'running',startedAt:clock(),audience:scope.audience.map(a=>a.slot.id)};
    next.runs.push(run);save(next);
    return {run:clone(run),context:allowed.slice(-40).map(m=>({role:m.role==='bot'?'assistant':'user',content:m.actorName+': '+m.text}))};
  }
  function finishAI(runId,content,error){
    const run=data.runs.find(r=>r.id===runId)||fail('HT_NOT_FOUND','执行记录不存在');if(run.status!=='running')return {ok:false,stale:true};
    let scope,requester;try{scope=roomScope(data,run.roomId,run.accountId);requester=roomScope(data,run.roomId,run.requesterAccountId);}catch(_){return rejectRun(runId,'revoked');}
    const mode=modeFor(data,run.roomId,run.accountId);
    if(requester.me.id!==run.requesterMemberId||scope.me.id!==run.memberId||scope.me.botId!==run.botId||!mode.enabled||mode.epoch!==run.epoch||mode.sessionId!==run.sessionId||scope.team.aclRevision!==run.aclRevision||JSON.stringify(scope.audience.map(a=>a.slot.id))!==JSON.stringify(run.audience))return rejectRun(runId,'authority_changed');
    if(error)return rejectRun(runId,'failed',String(error.message||error).slice(0,500));
    const actor=data.accounts.find(a=>a.id===run.accountId),next=clone(data);next.runs.find(r=>r.id===runId).status='done';
    const receipt=enqueue(next,scope,actor,content,runId,'ai_delegate',{botInstanceId:run.instanceId,delegationId:run.id,epoch:run.epoch});save(next);flushOutbox();return {ok:true,...receipt};
  }
  function rejectRun(id,status,error){const next=clone(data),run=next.runs.find(r=>r.id===id)||fail('HT_NOT_FOUND','执行记录不存在');if(run.status!=='running')return {ok:false,stale:true};run.status=status;if(error)run.error=error;save(next);return {ok:false,status};}
  // Host-only execution checks: the remote protocol must recheck the same room
  // ACL before starting, renewing and completing, rather than reconstructing a
  // second grant from device registration or team membership.
  function validateAIRun(runId){
    const run=data.runs.find(r=>r.id===runId)||fail('HT_NOT_FOUND','执行记录不存在');
    if(run.status!=='running')fail('HT_AI_RUN_STALE','执行已结束');
    const scope=roomScope(data,run.roomId,run.accountId),requester=roomScope(data,run.roomId,run.requesterAccountId),mode=modeFor(data,run.roomId,run.accountId);
    if(requester.me.id!==run.requesterMemberId||typeof run.requesterSessionId!=='string'||scope.me.id!==run.memberId||scope.me.botId!==run.botId||!mode.enabled||mode.epoch!==run.epoch||mode.sessionId!==run.sessionId||scope.team.aclRevision!==run.aclRevision||JSON.stringify(scope.audience.map(a=>a.slot.id))!==JSON.stringify(run.audience))fail('HT_AI_GRANT_REVOKED','执行授权已变化');
    return clone(run);
  }
  function recordAIExecutionReceipt(runId,receipt){
    input(receipt,['protocol','state','reason','leaseExpiresAt','requestedAt','acknowledgedAt','providerStopConfirmed']);
    if(receipt.protocol!==2||!['not-started','stop-requested-unconfirmed','lease-expired-unconfirmed','stopped-acknowledged'].includes(receipt.state)||receipt.providerStopConfirmed!==false||typeof receipt.reason!=='string'||receipt.reason.length>120||['leaseExpiresAt','requestedAt','acknowledgedAt'].some(k=>receipt[k]!==undefined&&(!Number.isFinite(receipt[k])||receipt[k]<0)))fail('HT_INVALID_INPUT','执行停止回执无效');
    const next=clone(data),run=next.runs.find(r=>r.id===runId)||fail('HT_NOT_FOUND','执行记录不存在');
    if(run.status==='done')fail('HT_AI_RUN_STALE','执行已完成');
    if(run.executionReceipt?.state==='stopped-acknowledged')return clone(run.executionReceipt);
    run.executionReceipt=clone(receipt);save(next);return clone(receipt);
  }
  // Version 2 replaces shared account Bots, retaining old transcripts/runs verbatim.
  // No legacy bot grant, executor setting or running execution survives migration.
  if(data.botIdentityVersion!==2){
    const next=clone(data);
    for(const a of next.accounts)delete a.botId;
    for(const m of next.members){m.legacyBotId=m.botId;m.botId=uid('teambot_');}
    for(const t of next.teams)t.aclRevision++;
    for(const m of next.modes){m.enabled=false;m.epoch++;m.sessionId=null;}
    for(const r of next.runs)if(r.status==='running')r.status='unknown';
    next.botIdentityVersion=2;save(next);
  }
  if(data.runs.some(r=>r.status==='running')||data.modes.some(m=>m.enabled)){
    const next=clone(data);
    for(const r of next.runs.filter(r=>r.status==='running'))r.status='unknown';
    // A persisted UI choice is not a live authenticated grant after restart.
    for(const m of next.modes.filter(m=>m.enabled)){m.enabled=false;m.epoch++;m.sessionId=null;}
    save(next);
  }
  flushOutbox();
  return {dispatch,beginAI,finishAI,rejectRun,validateAIRun,recordAIExecutionReceipt,account,teamAuthority,authorizeEmployeeAssignment,assignEmployee,close:async()=>{closed=true;await lock.release();},get revision(){return data.revision;}};
  } catch(error) {await lock.release();throw error;}
}
module.exports={openHumanTeamCore};
