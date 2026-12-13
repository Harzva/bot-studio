const $ = id => document.getElementById(id);
const token = location.hash.slice(1) || sessionStorage.getItem('openbot-voice-admin');
if (token) sessionStorage.setItem('openbot-voice-admin', token);
history.replaceState(null, '', location.pathname);
let invitation, busy = false, canRevoke = false;
const errors = { UNAUTHORIZED:'管理入口已过期，请打开服务启动时显示的新地址。', WEBHOOK_REQUIRED:'请先保存飞书 Webhook。', END_CALLS_BEFORE_CONFIGURING:'请先结束通话并撤销链接，再修改设置。', INVALID_WEBHOOK:'请填写飞书群机器人的完整 Webhook 地址。', HTTPS_ORIGIN_REQUIRED:'请输入不含路径的 HTTPS 域名。', ALREADY_ATTEMPTED:'这个链接已经尝试发送，不会重复发送。', SEND_COOLDOWN:'请等待60秒后再发送。', SEND_UNKNOWN:'发送结果未知，请先检查飞书群，不会自动重发。', FEISHU_REJECTED:'飞书拒绝了消息，请检查 Webhook、签名或机器人关键词设置。', INVITE_EXPIRED:'链接已使用或过期，请重新生成。' };
function status(text, error=false) { $('status').textContent = text; $('status').classList.toggle('error',error); }
async function api(route, body) { const res = await fetch('/admin/api/' + route,{method:body === undefined ? 'GET':'POST',headers:{Authorization:'Bearer ' + token,...(body === undefined?{}:{'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)}); const data=await res.json(); if(!res.ok) throw Error(errors[data.error] || '操作失败，请检查服务和输入。'); return data; }
async function run(fn) { if(busy)return; busy=true; for(const el of document.querySelectorAll('button'))el.disabled=true; try{await fn();}catch(e){status(e.message,true);}finally{busy=false;for(const el of document.querySelectorAll('button'))el.disabled=false;$('revoke').disabled=!canRevoke;} }
async function load() { const data=await api('status'); canRevoke=Boolean(data.calls||data.invites); const before=$('bot').value; $('bot').replaceChildren(); for(const bot of data.bots){const o=document.createElement('option');o.value=bot.id;o.textContent=bot.name+(bot.available?'':'（暂不支持）');o.disabled=!bot.available;$('bot').append(o);} $('bot').value=before || data.primaryId; if(!$('bot').selectedOptions[0] || $('bot').selectedOptions[0].disabled){const first=[...$('bot').options].find(o=>!o.disabled);if(first)$('bot').value=first.value;}
 $('origin').value=data.publicOrigin; $('saved').textContent=`Webhook：${data.hasWebhook?'已保存':'未配置'}；签名：${data.hasSecret?'已保存':'未配置'}。密钥不会回显。`; if(!data.hasWebhook)$('settings').open=true; return data; }
$('create').onclick=()=>run(async()=>{invitation=await api('invite',{botId:$('bot').value});canRevoke=true;$('output').hidden=false;$('link').href=invitation.link;$('scope').textContent=invitation.localOnly?'仅这台 Mac 可打开。链接10分钟内有效、仅可接通一次。':'跨设备链接。请先确认该 HTTPS 地址已部署；链接10分钟内有效、仅可接通一次。';status('通话链接已生成');});
$('copy').onclick=()=>run(async()=>{if(!invitation)return;await navigator.clipboard.writeText(invitation.link);status('链接已复制');});
$('send').onclick=()=>run(async()=>{if(!invitation)return;await api('send',{id:invitation.id});status('飞书已接受消息，请在群里打开链接。');});
$('revoke').onclick=()=>run(async()=>{await api('revoke',{});invitation=null;canRevoke=false;$('output').hidden=true;status('通话已结束，旧链接已撤销');});
$('save').onclick=()=>run(async()=>{await api('configure',{webhook:$('webhook').value,secret:$('secret').value,publicOrigin:$('origin').value,clearWebhook:$('clear').checked,clearSecret:$('clear').checked});$('webhook').value=$('secret').value='';$('clear').checked=false;await load();status('设置已保存');});
run(async()=>{await load();status('选择伙伴，生成通话链接');});
