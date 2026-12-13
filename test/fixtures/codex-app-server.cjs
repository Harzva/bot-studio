'use strict';
const readline = require('node:readline');
const fs = require('node:fs');
const log = value => { if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(value) + '\n'); };

if (process.env.FAKE_PROXY_SOCKET) {
  // A separate proxy PID/connection models stdio forwarded to a shared host.
  const socket = require('node:net').connect(process.env.FAKE_PROXY_SOCKET);
  process.stdin.pipe(socket); socket.pipe(process.stdout);
  socket.on('error', () => { process.exitCode = 2; process.stdin.destroy(); });
} else if (process.env.FAKE_SHARED_SOCKET) {
  const clients = new Map(); let sequence = 0;
  const server = require('node:net').createServer(socket => {
    const connectionId = ++sequence, state = { subscriptions: new Set() }; clients.set(connectionId, state);
    const emit = value => socket.write(JSON.stringify(value) + '\n');
    const lines = readline.createInterface({ input: socket });
    lines.on('line', line => {
      const message = JSON.parse(line), p = message.params || {};
      log({ connectionId, method: message.method, params: p });
      const reply = result => emit({ id: message.id, result });
      if (message.method === 'initialize') return reply({ userAgent: 'Codex Desktop/0.163.0-fixture' });
      if (message.method === 'initialized') return;
      if (message.method === 'thread/resume') {
        state.subscriptions.add(p.threadId);
        return reply({ thread: { id: p.threadId, cwd: p.cwd }, cwd: p.cwd, model: 'fixture', approvalPolicy: 'on-request',
          approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite', networkAccess: false } });
      }
      if (message.method === 'thread/unsubscribe') {
        return reply({ status: state.subscriptions.delete(p.threadId) ? 'unsubscribed' : 'notSubscribed' });
      }
      if (message.method === 'thread/read') return reply({ thread: { id: p.threadId },
        subscriberCount: [...clients.values()].filter(client => client.subscriptions.has(p.threadId)).length });
      if (message.method === 'turn/start') {
        if (!state.subscriptions.has(p.threadId)) return emit({ id: message.id, error: { code: -32000, message: 'not attached' } });
        const turnId = 'shared-turn-' + connectionId;
        reply({ turn: { id: turnId } });
        emit({ method: 'turn/completed', params: { threadId: p.threadId,
          turn: { id: turnId, status: 'completed', items: [{ id: 'shared-message', type: 'agentMessage', text: 'other subscriber still works' }] } } });
      }
    });
    socket.on('close', () => clients.delete(connectionId));
  });
  server.listen(process.env.FAKE_SHARED_SOCKET, () => process.stdout.write('READY\n'));
} else {
const mode = process.env.FAKE_MODE || 'normal';
const currentMode = () => {
  if (!process.env.FAKE_MODE_FILE) return mode;
  try { return fs.readFileSync(process.env.FAKE_MODE_FILE, 'utf8').trim() || mode; } catch (_) { return mode; }
};
let threadMultiAgentOverride;
let tid = 'native-thread', turnId = 'turn-1', turnSequence = 0;
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const notify = (method, params) => emit({method,params});
const final = (status,error) => notify('turn/completed',{threadId:tid,turn:{id:turnId,status,items:[],...(error?{error}:{})}});
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let approved = 0;
let configReads = 0;
readline.createInterface({input:process.stdin}).on('line',async line=>{
 const m=JSON.parse(line); log({method:m.method,params:m.params});
 if(m.result && m.id===900){ if(m.result.decision==='accept') approved++; if(['approval','file-approval','decline','session-accept','stale-approval','pending-approval'].includes(mode)) { notify('item/agentMessage/delta',{threadId:tid,turnId,itemId:'a',delta:String(m.result.decision)});final('completed'); } return; }
 if(m.error && m.id===901){notify('item/agentMessage/delta',{threadId:tid,turnId,itemId:'a',delta:'refused'});final('completed');return;}
 const result=value=>emit({id:m.id,result:value});
 if(m.method==='initialize') {
  if(Number(process.env.FAKE_INITIALIZE_DELAY_MS)>0) await delay(Number(process.env.FAKE_INITIALIZE_DELAY_MS));
  return result({userAgent:process.env.FAKE_USER_AGENT || (mode==='old'?'codex-cli/0.149.0':process.argv.includes('model_provider="openai_chatgpt_plan"')?'OpenBot/0.163.0-alpha.11.2 (Mac OS)':'Codex Desktop/0.163.0-alpha.11')});
 }
 if(m.method==='config/read') {
  if(process.env.FAKE_CONFIG_MODE==='hang')return;
  return result(require('./codex-plan-config-response.cjs')(++configReads, { multiAgentOverride: threadMultiAgentOverride }));
 }
 if(m.method==='thread/resume' && mode==='unsupported-method')return emit({id:m.id,error:{code:-32601,message:'private'}});
 if(m.method==='thread/resume' && mode==='bad-param')return emit({id:m.id,error:{code:-32602,message:'private'}});
 if(m.method==='thread/resume' && mode==='busy')return emit({id:m.id,error:{code:-32000,message:'thread already has an active writer'}});
 if(m.method==='thread/resume' && mode==='resume-fail')return emit({id:m.id,error:{code:-32000,message:'private-token-not-retained'}});
 if(/^thread\/(start|resume|fork)$/.test(m.method)){
 if(Number(process.env.FAKE_ATTACH_DELAY_MS)>0) await delay(Number(process.env.FAKE_ATTACH_DELAY_MS));
 if(typeof m.params.config?.['features.multi_agent']==='boolean')threadMultiAgentOverride=m.params.config['features.multi_agent'];
 if(mode==='old' && Object.hasOwn(m.params,'excludeTurns'))process.exit(42);
 if(mode!=='old' && m.method!=='thread/start' && m.params.excludeTurns!==true)process.exit(43);
 tid=m.method==='thread/resume'?m.params.threadId:'native-thread';
 if(mode==='wrong-thread') tid='imposter';
 const cwd=mode==='wrong-cwd'?'/tmp':m.params.cwd;
 return result({thread:{id:tid,cwd,forkedFromId:m.method==='thread/fork'?m.params.threadId:null},cwd,
 model:mode==='missing-model'?undefined:mode==='wrong-model'?'other':m.params.model||'verified-model',
 modelProvider:mode==='wrong-provider'?'openai':process.argv.includes('model_provider="openai_chatgpt_plan"')?'openai_chatgpt_plan':'openai',
 approvalPolicy:'on-request',approvalsReviewer:'user',sandbox:{type:mode==='bad-policy'?'dangerFullAccess':'workspaceWrite',networkAccess:false}});
 }
 if(m.method==='turn/start'){
 const turnMode=currentMode();
 if(Number(process.env.FAKE_TURN_DELAY_MS)>0) await delay(Number(process.env.FAKE_TURN_DELAY_MS));
 if(m.params.approvalPolicy!=='on-request'||m.params.sandboxPolicy.type!=='workspaceWrite'||m.params.sandboxPolicy.networkAccess!==false)process.exit(41);
 if(turnMode==='turn-busy') return emit({id:m.id,error:{code:-32000,message:'thread already has an active writer'}});
 turnId='turn-'+(++turnSequence);
 if(turnMode==='early-reroute'||turnMode==='stale-reroute'){
   notify('model/rerouted',{threadId:tid,turnId:turnMode==='stale-reroute'?'stale-turn':turnId,fromModel:'verified-model',toModel:'replacement'});
   notify('model/rerouted',{threadId:'other-thread',turnId,fromModel:'verified-model',toModel:'replacement'});
   if(turnMode==='early-reroute')notify('item/agentMessage/delta',{threadId:tid,turnId,itemId:'a',delta:'wrong model'});
 }
 if(turnMode==='before-response'){notify('item/agentMessage/delta',{threadId:tid,turnId,itemId:'a',delta:'early'});final('completed');return result({turn:{id:turnId,status:'inProgress'}});}
 if(turnMode==='stale-before-response'){notify('turn/completed',{threadId:tid,turn:{id:'stale-turn',status:'completed',items:[]}});return result({turn:{id:turnId,status:'inProgress'}});}
 result({turn:{id:turnId,status:'inProgress'}});
 if(turnMode==='reroute')notify('model/rerouted',{threadId:tid,turnId,fromModel:'verified-model',toModel:'replacement'});
 if(turnMode==='disconnect-after-start') return process.exit(0);
 if(turnMode==='tree')require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});
 if(turnMode==='hang')return;
 if(turnMode==='exit')return process.exit(0);
 if(turnMode==='invalid')return process.stdout.write('{bad\n');
 setTimeout(()=>{
  if(['approval','file-approval','decline','session-accept','stale-approval','pending-approval'].includes(turnMode)) return emit({id:900,method:turnMode==='file-approval'?'item/fileChange/requestApproval':'item/commandExecution/requestApproval',params:{threadId:turnMode==='stale-approval'?'other':tid,turnId,itemId:'cmd',command:'test only'}});
  if(turnMode==='unsupported')return emit({id:901,method:'account/login',params:{}});
  if(turnMode==='failed')return final('failed');
  if(turnMode==='context-window')return final('failed',{codexErrorInfo:'contextWindowExceeded'});
  if(['usage-limit','http-limit','unknown-error','retry-success','error-without-terminal'].includes(turnMode)) {
    const error = { message:'SYNTHETIC-SECRET-MESSAGE', additionalDetails:'SYNTHETIC-SECRET-DETAILS',
      codexErrorInfo: turnMode==='http-limit' ? {httpConnectionFailed:{httpStatusCode:429,secret:'SYNTHETIC-SECRET'}}
        : turnMode==='unknown-error' ? 'SYNTHETIC-SECRET-ENUM' : 'usageLimitExceeded' };
    notify('error',{threadId:tid,turnId,error,willRetry:turnMode==='retry-success'});
    if(turnMode==='error-without-terminal')return;
    if(turnMode!=='retry-success')return final('failed');
  }
  if(turnMode==='interrupted')return final('interrupted');
  if(turnMode==='final-items')return notify('turn/completed',{threadId:tid,turn:{id:turnId,status:'completed',items:[{id:'a',type:'agentMessage',text:'final text'}]}});
  notify('turn/completed',{threadId:'other-thread',turn:{id:turnId,status:'completed',items:[]}});
  notify('turn/completed',{threadId:tid,turn:{id:'stale-turn',status:'completed',items:[]}});
  notify('item/agentMessage/delta',{threadId:tid,turnId,itemId:'a',delta:'hello'});
  notify('item/completed',{threadId:tid,turnId,item:{id:'a',type:'agentMessage',text:'hello'}});
  if (turnMode === 'receipt-metrics') {
    notify('model/rerouted', { threadId: tid, turnId, toModel: 'resolved-model' });
    notify('model/rerouted', { threadId: tid, turnId: 'stale-turn', toModel: 'wrong-model' });
    notify('thread/tokenUsage/updated', { threadId: tid, turnId, tokenUsage: {
      total: { inputTokens: 27, cachedInputTokens: 12, outputTokens: 9, totalTokens: 36 },
      last: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
    } });
    return notify('turn/completed', { threadId: tid, turn: { id: turnId, status: 'completed', items: [], durationMs: 88_570 } });
  }
  notify('thread/tokenUsage/updated',{threadId:tid,turnId,tokenUsage:{last:{inputTokens:5,outputTokens:1}}});
  final('completed');
 },10);return;
 }
 if(m.method==='thread/delete'){
  if(Number(process.env.FAKE_DELETE_DELAY_MS)>0) await delay(Number(process.env.FAKE_DELETE_DELAY_MS));
  if(mode==='delete-fail') return emit({id:m.id,error:{code:-32000,message:'private'}});
  return result({status:'deleted'});
 }
 if(m.method==='thread/unsubscribe'){if(mode==='unsubscribe-hang')return;if(mode==='unsubscribe-missing')return emit({id:m.id,error:{code:-32601,message:'unsupported'}});return result({status:mode==='unsubscribe-invalid'?'invalid':mode==='unsubscribe-not-loaded'?'notLoaded':mode==='unsubscribe-not-subscribed'?'notSubscribed':'unsubscribed'});}
 if(m.method==='turn/interrupt'){
  const terminalDelay = Number(process.env.FAKE_TERMINAL_DELAY_MS) || 0;
  const terminal = () => terminalDelay ? setTimeout(()=>final('interrupted'), terminalDelay) : final('interrupted');
  if(process.env.FAKE_INTERRUPT_NO_ACK) return terminal();
  const ackDelay = Number(process.env.FAKE_INTERRUPT_DELAY_MS) || 0;
  if(ackDelay) setTimeout(()=>result({}), ackDelay); else result({});
  return terminal();
 }
 if(m.method==='model/list')return result({data:[]});
});

}
