'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {writeJson,validBotId}=require('./persistence');
const engine=require('./game-plugin/engine.cjs');
const social=require('./game-social');
const {registry}=require('./game-registry');
const {benchmark:readBenchmark}=require('./game-benchmark');
const clone=value=>structuredClone(value);
const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const SCHEMA='openbot.game-space/1';
const LIMITS={halls:40,rounds:20,turns:1200};

function openGameSpaceService({home,organization,decide,onChanged=()=>{},delayMs=250}) {
  fs.mkdirSync(home,{recursive:true,mode:0o700});
  if(fs.lstatSync(home).isSymbolicLink())fail('GAME_UNSAFE_STORE','游戏资料目录不能是链接');
  const file=path.join(home,'games.json'),active=new Map(),matches=new Map();
  let closed=false,sealed=false,closePromise=null;
  let doc={schema:SCHEMA,revision:0,spaceIds:[],halls:[]};
  if(fs.existsSync(file)){
    const st=fs.lstatSync(file);
    if(!st.isFile()||st.isSymbolicLink()||st.size>24*1024*1024||(st.mode&0o077))fail('GAME_RECOVERY_REQUIRED','游戏记录格式或权限异常');
    try{
      doc=JSON.parse(fs.readFileSync(file,'utf8'));
      if(doc.schema!==SCHEMA||!Number.isSafeInteger(doc.revision)||!Array.isArray(doc.halls)||doc.halls.length>LIMITS.halls||!Array.isArray(doc.spaceIds))throw new Error();
      social.validate(doc.chat);
      const ids=new Set();
      for(const hall of doc.halls){
        if(!validBotId(hall.id)||ids.has(hall.id)||!validBotId(hall.spaceId)||!registry.get(hall.game)||!['rules','model'].includes(hall.controller)||!['waiting','running','paused','finished'].includes(hall.status)||!Array.isArray(hall.rounds)||hall.rounds.length<1||hall.rounds.length>LIMITS.rounds)throw new Error();
        if(hall.communication!==undefined&&!['table-talk','silent'].includes(hall.communication))throw new Error('Invalid communication mode');
        ids.add(hall.id);
        for(const round of hall.rounds)rebuild(hall,round);
        matches.set(hall.id,rebuild(hall,hall.rounds.at(-1)));
      }
    }catch{fail('GAME_RECOVERY_REQUIRED','游戏记录无法验证，已保留原文件');}
  }
  function rebuild(hall,round,through=round.actions.length){
    if(!validBotId(round.id)||!Number.isInteger(round.seed)||!Array.isArray(round.actions)||round.actions.length>LIMITS.turns||round.events.length!==round.actions.length)throw new Error('Invalid round');
    let match=engine.start(hall.game,hall.botIds,round.seed,round.dealer);
    for(const [i,action] of round.actions.slice(0,through).entries()){
      const applied=engine.apply(match,action),event=round.events[i];
      if(!event||['turn','botId','type','label','actionId'].some(key=>event[key]!==applied.event[key]))throw new Error('Event mismatch');
      match=applied.state;
    }
    if(through===round.actions.length&&JSON.stringify(match.result)!==JSON.stringify(round.result))throw new Error('Result mismatch');
    return match;
  }
  function current(hall){return matches.get(hall.id);}
  function ready(){if(closed||sealed)fail('GAME_UNAVAILABLE','游戏服务已关闭或需要检查存储');}
  function commit(next){
    next.revision=doc.revision+1;
    try{writeJson(file,next);}catch(error){sealed=true;for(const run of active.values())run.controller.abort();throw error;}
    doc=next;queueMicrotask(()=>onChanged({revision:doc.revision}));
  }
  const interrupted=doc.halls.filter(h=>h.status==='running');
  if(interrupted.length){const next=clone(doc);for(const h of next.halls)if(h.status==='running'){h.status='paused';h.error='上次运行已中断，需主动继续';}commit(next);}
  function org(){return organization.state();}
  function scope(hall){
    const source=org(),space=source.spaces.find(s=>s.id===hall.spaceId);
    if(!space||hall.botIds.some(id=>!space.memberBotIds.includes(id)||!source.bots.some(b=>b.id===id)))fail('GAME_MEMBERSHIP_CHANGED','空间成员已变化，牌局已暂停');
    return space;
  }
  function authority(hall){
    const source=org();
    return JSON.stringify([source.spaces.find(s=>s.id===hall.spaceId),
      source.instances?.filter(i=>i.spaceId===hall.spaceId&&hall.botIds.includes(i.botId)),
      source.bots.filter(b=>hall.botIds.includes(b.id))]);
  }
  function find(id){const hall=doc.halls.find(h=>h.id===id);if(!hall)fail('GAME_HALL_MISSING','游戏大厅不存在');return hall;}
  function viewBot(hall,input){
    if(input?.perspective!=='player'||!registry.playerPerspective(hall.game))return null;
    const id=input.viewBotIds?.[hall.id]||hall.botIds[0];
    if(!hall.botIds.includes(id))fail('GAME_BAD_VIEW','观战视角须为本桌 BOT');
    return id;
  }
  function publicHall(hall,orgState,input){
    const viewBotId=viewBot(hall,input),match=current(hall), table=engine.observe(match,viewBotId,{reveal:!!match.result});
    table.players.forEach(p=>{p.name=orgState.bots.find(b=>b.id===p.botId)?.name||p.botId;});
    const round=hall.rounds.at(-1);
    return {id:hall.id,spaceId:hall.spaceId,name:hall.name,game:hall.game,rulesVersion:registry.get(hall.game).rulesVersion,botIds:[...hall.botIds],controller:hall.controller,communication:social.policy(hall),status:hall.status,viewBotId,
      matchId:round.id,turn:match.turn,table,messages:round.events.map(e=>({seq:e.turn,botId:e.botId,text:e.label,kind:e.type})),result:clone(match.result),error:hall.error||'',
      rounds:hall.rounds.map(r=>({id:r.id,game:hall.game,result:clone(r.result),turns:r.actions.length})),
      totals:Object.fromEntries(hall.botIds.map(id=>[id,hall.rounds.reduce((sum,r)=>sum+(r.result?.scores[id]||0),0)]))};
  }
  function state(input){ready();const source=org();return {schema:SCHEMA,revision:doc.revision,chat:social.project(doc,source),bots:source.bots,spaces:source.spaces,games:registry.list().map(game=>({id:game.id,name:game.name,nameEn:game.nameEn,summary:game.summary,summaryEn:game.summaryEn,icon:game.icon,rulesVersion:game.rulesVersion,minSeats:game.minSeats,maxSeats:game.maxSeats,teams:game.teams,autoSeats:game.autoSeats,playerPerspective:game.observation.playerPerspective,entry:game.entry})),halls:doc.halls.map(h=>publicHall(h,source,input))};}
  function benchmark(input){ready();return readBenchmark(doc.halls,input);}
  function name(value){if(typeof value!=='string'||!value.trim()||value.length>80)fail('GAME_BAD_INPUT','名称须为 1–80 个字符');return value.trim();}
  function members(value,min,max,message){if(!Array.isArray(value)||value.length<min||value.length>max||new Set(value).size!==value.length||value.some(id=>!validBotId(id)))fail('GAME_BAD_SEATS',message);return [...value];}
  // The seat rule comes from the registered game, never from the host's idea
  // of "three players means Doudizhu".
  function seatGame(input){
    const botIds=members(input.botIds,2,8,'请选择 2–8 个不同的 BOT');
    const requested=typeof input.gameId==='string'&&input.gameId?input.gameId:'';
    const game=requested?registry.get(requested):registry.bySeats(botIds.length);
    if(!game)fail(requested?'GAME_BAD_GAME':'GAME_BAD_SEATS',requested?'未注册的游戏':'这个人数没有默认游戏，请选择游戏');
    const problem=registry.seatsError(game.id,botIds.length);
    if(problem)fail('GAME_BAD_SEATS',problem);
    return {botIds,game};
  }
  function newRound(hall){
    if(hall.rounds.length>=LIMITS.rounds)fail('GAME_LIMIT','此大厅已达到 20 局上限，请创建新大厅');
    const round={id:'round_'+crypto.randomUUID(),seed:crypto.randomBytes(4).readUInt32LE(),dealer:hall.rounds.length%hall.botIds.length,actions:[],events:[],result:null};
    hall.rounds.push(round);hall.status='waiting';hall.error='';return engine.start(hall.game,hall.botIds,round.seed,round.dealer);
  }
  async function turn(hallId,run){
    const hall=find(hallId),match=current(hall),roundId=hall.rounds.at(-1).id;
    scope(hall);const membership=authority(hall);
    const guard=()=>{
      ready();if(run.controller.signal.aborted||active.get(hallId)!==run||current(find(hallId)).turn!==match.turn||find(hallId).rounds.at(-1).id!==roundId)fail('GAME_STOPPED','牌局已暂停');
      scope(hall);if(authority(hall)!==membership)fail('GAME_MEMBERSHIP_CHANGED','空间成员或 BOT 配置已变化');
    };
    guard();if(match.turn>=LIMITS.turns)fail('GAME_TURN_LIMIT','牌局达到回合上限，请检查后再处理');
    const decision=await decide({hall:clone(hall),match:clone(match),chat:social.recent(doc,hall),signal:run.controller.signal,guard});guard();
    const applied=engine.apply(match,decision.actionId),next=clone(doc),updated=next.halls.find(h=>h.id===hallId),round=updated.rounds.at(-1);
    round.actions.push(decision.actionId);round.events.push({...applied.event,evidence:decision.evidence});round.result=applied.state.result;
    if(applied.state.result)updated.status='finished';else if(!run.auto)updated.status='paused';
    updated.error='';social.bot(next,updated,applied.event,decision,org().bots.find(b=>b.id===applied.event.botId));commit(next);matches.set(hallId,applied.state);
    // Publish only after both durable log and in-memory table agree.
    onChanged({revision:doc.revision});
  }
  function launch(hallId,auto){
    const run={controller:new AbortController(),auto,promise:null};active.set(hallId,run);
    run.promise=(async()=>{
      try{
        do{
          await turn(hallId,run);
          if(!auto||current(find(hallId)).result||run.controller.signal.aborted)break;
          await new Promise(resolve=>{const t=setTimeout(done,delayMs);function done(){clearTimeout(t);run.controller.signal.removeEventListener('abort',done);resolve();}run.controller.signal.addEventListener('abort',done,{once:true});if(run.controller.signal.aborted)done();});
        }while(true);
      }catch(error){
        if(!closed&&!sealed&&!run.controller.signal.aborted){const next=clone(doc),h=next.halls.find(h=>h.id===hallId);h.status='paused';h.error=error.code==='GAME_MEMBERSHIP_CHANGED'?error.message:'本轮决策失败，未出牌；请检查 BOT 连接后继续';commit(next);}
      }finally{if(active.get(hallId)===run)active.delete(hallId);onChanged({revision:doc.revision});}
    })();return run;
  }
  async function command(input){
    ready();
    if(input?.type==='send-chat'){
      for(const existing of doc.halls)viewBot(existing,input);
      if(!['table','lobby'].includes(input.channel))fail('GAME_BAD_CHAT','未知聊天频道');
      // This desktop profile is the local human authority, never the renderer's sender field.
      const space=org().spaces.find(s=>s.id===input.spaceId);
      if(!space)fail('GAME_MEMBERSHIP_CHANGED','游戏空间不存在');
      let hall;
      if(input.channel==='table'){
        hall=find(input.hallId);scope(hall);
        if(hall.spaceId!==space.id)fail('GAME_BAD_CHAT','牌桌不属于当前空间');
        if(social.policy(hall)!=='table-talk')fail('GAME_CHAT_DISABLED','本桌为安静对局，未开放聊天');
      }
      const next=clone(doc);
      const changed=social.human(next,{channel:input.channel,spaceId:space.id,hallId:hall?.id,roundId:hall?.rounds.at(-1).id,turn:hall?current(hall).turn:undefined,text:input.text,clientMessageId:input.clientMessageId});
      if(changed)commit(next);return state(input);
    }
    if(!input||input.expectedRevision!==doc.revision)fail('GAME_STALE_REVISION','大厅已更新，请刷新后重试');
    for(const hall of doc.halls)viewBot(hall,input);
    const type=input.type;
    if(type==='create-space'){
      const ids=members(input.memberBotIds,2,100,'请至少选择 2 个不同的 BOT'),title=name(input.name),before=new Set(org().spaces.map(s=>s.id));
      const source=organization.createSpace({name:title,leaderBotId:ids[0],memberBotIds:ids});
      const space=source.spaces.find(s=>!before.has(s.id));
      const next=clone(doc);next.spaceIds.push(space.id);commit(next);return state(input);
    }
    if(type==='create-hall'){
      if(doc.halls.length>=LIMITS.halls)fail('GAME_LIMIT','游戏大厅已达 40 个上限');
      const {botIds,game}=seatGame(input),hall={id:'hall_'+crypto.randomUUID(),spaceId:input.spaceId,name:name(input.name),botIds,game:game.id,controller:input.controller||'rules',communication:input.communication||'table-talk',rounds:[]};
      if(!['table-talk','silent'].includes(hall.communication))fail('GAME_BAD_INPUT','未知聊天模式');
      if(!['rules','model'].includes(hall.controller))fail('GAME_BAD_INPUT','未知 BOT 控制方式');scope(hall);
      const match=newRound(hall),next=clone(doc);next.halls.push(hall);commit(next);matches.set(hall.id,match);return state(input);
    }
    const hall=find(input.hallId);
    if(type==='pause'){
      const run=active.get(hall.id);run?.controller.abort();
      // Keep the visible stop affordance until the real decision has drained;
      // publishing paused earlier would offer a resume that is still busy.
      if(run)await run.promise;
      ready();
      if(find(hall.id).status==='running'){const next=clone(doc);next.halls.find(h=>h.id===hall.id).status='paused';commit(next);}
      return state(input);
    }
    scope(hall);
    if(active.has(hall.id))fail('GAME_BUSY','这个大厅正在决策，请先暂停');
    if(type==='new-round'){
      if(!current(hall).result)fail('GAME_BUSY','请先完成当前牌局');
      const next=clone(doc),updated=next.halls.find(h=>h.id===hall.id),match=newRound(updated);commit(next);matches.set(hall.id,match);return state(input);
    }
    if(!['step','start'].includes(type))fail('GAME_BAD_INPUT','未知游戏操作');
    if(current(hall).result)fail('GAME_FINISHED','本局已结束，请开始新一局');
    const next=clone(doc);next.halls.find(h=>h.id===hall.id).status='running';commit(next);
    const run=launch(hall.id,type==='start');if(type==='step')await run.promise;return state(input);
  }
  function replay({hallId,roundId,turn,viewBotId=null}){
    ready();const hall=find(hallId),round=hall.rounds.find(r=>r.id===roundId);
    if(!round||!Number.isInteger(turn)||turn<0||turn>round.actions.length)fail('GAME_BAD_REPLAY','回放位置不存在');
    if(viewBotId!==null&&(!registry.playerPerspective(hall.game)||!hall.botIds.includes(viewBotId)))fail('GAME_BAD_VIEW','观战视角须为本桌 BOT');
    const match=rebuild(hall,round,turn);
    return {turn,total:round.actions.length,viewBotId,table:engine.observe(match,viewBotId,{reveal:!!match.result}),messages:round.events.slice(0,turn).map(e=>({seq:e.turn,botId:e.botId,text:e.label,kind:e.type})),result:match.result};
  }
  function isBusy(){return active.size>0;}
  function close(){
    if(closePromise)return closePromise;
    // Fence commands before aborting; callbacks cannot admit work during drain.
    closed=true;
    const runs=[...active.values()];
    for(const run of runs)run.controller.abort();
    closePromise=(async()=>{
      await Promise.allSettled(runs.map(r=>r.promise));
      if(doc.halls.some(h=>h.status==='running')){const next=clone(doc);for(const h of next.halls)if(h.status==='running')h.status='paused';commit(next);}
    })();return closePromise;
  }
  return {state,command,replay,benchmark,isBusy,close};
}
module.exports={openGameSpaceService,LIMITS};
