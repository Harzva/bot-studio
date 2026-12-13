'use strict';
// Public game chat is part of games.json's atomic transaction. It never reads
// personal Bot chat/memory and cannot execute tools or change a legal action.
const crypto=require('node:crypto');
const SCHEMA='openbot.game-chat/1';
const LIMITS=Object.freeze({humanText:280,botText:80,retainedPerChannel:200,total:4000});
const SELF=Object.freeze({id:'local-human',name:'我',kind:'human',source:'human'});
const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const empty=()=>({schema:SCHEMA,revision:0,messages:[]});
const policy=hall=>hall.communication||'silent';
const channelKey=m=>m.channel==='table'?'table:'+m.hallId:'lobby:'+m.spaceId;
function text(value,max=LIMITS.humanText){
  if(typeof value!=='string')fail('GAME_BAD_CHAT','请填写聊天内容');
  const trimmed=value.trim();
  if(!trimmed||Array.from(trimmed).length>max||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed))
    fail('GAME_BAD_CHAT','聊天内容为空、过长或包含不支持的控制字符');
  return trimmed;
}
function validate(log){
  if(log===undefined)return;
  if(log?.schema!==SCHEMA||!Number.isSafeInteger(log.revision)||log.revision<0||!Array.isArray(log.messages)||log.messages.length>LIMITS.total)throw new Error('Invalid chat log');
  const ids=new Set(),counts=new Map();
  for(const m of log.messages){
    if(typeof m.id!=='string'||ids.has(m.id)||!['table','lobby'].includes(m.channel)||typeof m.spaceId!=='string'||(m.channel==='table'&&(typeof m.hallId!=='string'||typeof m.roundId!=='string'))||!Number.isSafeInteger(m.createdAt)||m.createdAt<0||!['human','bot'].includes(m.sender?.kind)||typeof m.sender.id!=='string'||typeof m.sender.name!=='string'||!['human','rules','model'].includes(m.sender.source))throw new Error('Invalid chat message');
    if(text(m.text,m.sender.kind==='human'?LIMITS.humanText:LIMITS.botText)!==m.text)throw new Error('Invalid chat text');
    const key=channelKey(m),n=(counts.get(key)||0)+1;if(n>LIMITS.retainedPerChannel)throw new Error('Chat retention exceeded');counts.set(key,n);ids.add(m.id);
  }
}
function append(doc,message){
  const log=doc.chat||(doc.chat=empty()),key=channelKey(message);
  const next={...message,id:'chat_'+crypto.randomUUID()};
  log.messages.push(next);
  let count=log.messages.filter(m=>channelKey(m)===key).length;
  log.messages=log.messages.filter(m=>channelKey(m)!==key||count--<=LIMITS.retainedPerChannel).slice(-LIMITS.total);
  log.revision++;return next;
}
function human(doc,{channel,spaceId,hallId,roundId,turn,text:raw,clientMessageId},now=Date.now()){
  const content=text(raw);
  if(typeof clientMessageId!=='string'||!/^[A-Za-z0-9_-]{8,100}$/.test(clientMessageId))fail('GAME_BAD_CHAT','聊天请求缺少有效标识');
  const message={channel,spaceId,...(channel==='table'?{hallId,roundId,turn}:{}),sender:{...SELF},text:content,clientMessageId,createdAt:now};
  const key=channelKey(message),messages=doc.chat?.messages||[];
  const prior=messages.find(m=>m.sender.id===SELF.id&&m.clientMessageId===clientMessageId);
  if(prior){if(channelKey(prior)!==key||prior.text!==content)fail('GAME_CHAT_CONFLICT','该消息标识已用于其他内容');return false;}
  const last=messages.findLast(m=>m.sender.id===SELF.id);
  if(last&&now-last.createdAt<1000)fail('GAME_CHAT_RATE_LIMIT','发得太快了，请稍后再试');
  append(doc,message);return true;
}
function recent(doc,hall){
  if(policy(hall)!=='table-talk')return [];
  return (doc.chat?.messages||[]).filter(m=>m.channel==='table'&&m.hallId===hall.id&&m.roundId===hall.rounds.at(-1).id).slice(-12)
    .map(m=>({sender:{id:m.sender.id,name:m.sender.name,kind:m.sender.kind,source:m.sender.source},text:m.text,turn:m.turn}));
}
function rulesLine(event,finished){
  if(finished)return '这局打得过瘾，下一局继续！';
  if(['pass','poker-pass'].includes(event.type))return '这手先让你们来，我等等机会。';
  if(/bid/.test(event.type))return '我来试试，看看这一局的运气。';
  if(/win|hu/.test(event.type))return '好牌！谢谢各位同桌。';
  return ['这一步想好了，轮到你啦。','别急，慢慢来，我盯着牌桌呢。','这局有意思，看看谁能笑到最后。'][event.turn%3];
}
function bot(doc,hall,event,decision,sender,now=Date.now()){
  if(policy(hall)!=='table-talk')return;
  const last=(doc.chat?.messages||[]).findLast(m=>m.hallId===hall.id&&m.sender.id===event.botId);
  // At most one utterance per Bot per four seconds. No extra inference call.
  if(last&&now-last.createdAt<4000)return;
  let content=hall.controller==='rules'?rulesLine(event,!!hall.rounds.at(-1).result):decision.speech;
  if(!content)return;
  try{content=text(content,LIMITS.botText);}catch{return;}
  append(doc,{channel:'table',spaceId:hall.spaceId,hallId:hall.id,roundId:hall.rounds.at(-1).id,turn:event.turn,
    sender:{id:event.botId,name:String(sender?.name||event.botId).slice(0,80),kind:'bot',source:hall.controller},text:content,createdAt:now});
}
function project(doc,source){
  const log=doc.chat||empty(),spaces=new Set(source.spaces.map(s=>s.id));
  const halls=new Set(doc.halls.filter(h=>spaces.has(h.spaceId)).map(h=>h.id));
  const lobbies=Object.create(null),tables=Object.create(null);
  for(const m of log.messages){
    if(!spaces.has(m.spaceId)||(m.channel==='table'&&!halls.has(m.hallId)))continue;
    const target=m.channel==='table'?tables:lobbies,key=m.channel==='table'?m.hallId:m.spaceId;
    (target[key]||(target[key]=[])).push(structuredClone(m));
  }
  return {schema:SCHEMA,revision:log.revision,self:{...SELF},lobbies,tables,limits:LIMITS};
}
module.exports={SCHEMA,LIMITS,policy,text,validate,human,bot,recent,project};
