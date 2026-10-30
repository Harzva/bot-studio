(function(root,factory){
  if(typeof module==='object'&&module.exports)module.exports=factory();
  else root.OpenBotAgentAvatars=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // Pinned Agent HUD artwork. These identities never imply an installed executor.
  var names={openai:'Codex',claude:'Claude',antigravity:'Antigravity',deepseek:'DeepSeek',grok:'Grok','grok-bot':'Grok Bot',cursor:'Cursor',opencode:'OpenCode',kimi:'Kimi',glm:'GLM',pi:'Pi',hermes:'Hermes',zcode:'ZCode',qwen:'Qwen',devin:'Devin',openclaw:'OpenClaw',codebuddy:'CodeBuddy',workbuddy:'WorkBuddy',qoder:'Qoder',copilot:'Copilot'};
  var executors={dsh:'deepseek',pi:'pi','agent:codex':'openai','agent:claude':'claude','agent:agy':'antigravity','agent:grok':'grok','agent:cursor-agent':'cursor','agent:opencode':'opencode','agent:kimi':'kimi','agent:pi':'pi','agent:qwen':'qwen','agent:codebuddy':'codebuddy','agent:workbuddy':'workbuddy','agent:copilot':'copilot'};
  var characters=Object.keys(names).map(function(key){return Object.freeze({id:'agent-'+key,key:key,name:names[key]});});
  function forExecutor(id){return Object.prototype.hasOwnProperty.call(executors,id)?'agent-'+executors[id]:null;}
  return Object.freeze({characters:Object.freeze(characters),ids:Object.freeze(characters.map(function(c){return c.id;})),forExecutor:forExecutor});
});
