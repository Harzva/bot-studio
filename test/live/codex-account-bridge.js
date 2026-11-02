'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawn } = require('child_process');

// Opt-in experiment adapter. Every completion is a real official CLI invocation;
// this adapter translates envelopes only, never synthesizes supervisor decisions.
function createCodexAccountBridge({ binary, cwd, evidence, env = process.env, beforeReview }) {
  fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
  const calls = [], children = new Set();
  const cleanEnv = { ...env };
  for (const key of Object.keys(cleanEnv)) if (/(?:API_KEY|API_BASE|BASE_URL)$|^ELECTRON_RUN_AS_NODE$/.test(key)) delete cleanEnv[key];
  async function completion(body) {
    const id = String(calls.length + 1).padStart(2, '0');
    const review = body.messages.some(m => typeof m.content === 'string' && m.content.includes('只返回一个 JSON 对象'));
    const material = review && beforeReview ? await beforeReview(id) : { report: null, images: [] };
    const schema = review ? { type: 'object', additionalProperties: false, required: ['action','reason','instruction'], properties: {
      action: { type: 'string', enum: ['continue','complete','needs_user'] }, reason: { type: 'string' }, instruction: { type: 'string' }
    } } : { type: 'object', additionalProperties: false, required: ['content','toolName','argumentsJson'], properties: {
      content: { type: 'string' }, toolName: { type: 'string', enum: ['supervision_start','supervision_status','none'] }, argumentsJson: { type: 'string' }
    } };
    const schemaFile = path.join(evidence, id+'-schema.json'), final = path.join(evidence, id+'-final.json');
    fs.writeFileSync(schemaFile, JSON.stringify(schema));
    const prompt = (review ?
      '你是实际任务监督者。不要执行命令或修改文件。根据原目标、浏览器实测、附图和执行回执独立判断；不是按脚本填写答案。只按schema返回决策。浏览器检查失败不能complete；视觉形态或骑行关系有明显问题也要返工。继续时给完整可实施任务书，保留此前文件。' :
      '你是OpenBot真实监督模型。不要在你自己的CLI里执行命令或修改文件。以下messages和tools是宿主的会话及可用工具。决定下一次工具调用，返回toolName及严格JSON字符串argumentsJson；不需调用则toolName=none，content给用户说明。用户已经明确授权本轮真实账号试验；要用supervision_start实际启动任务，不要只说计划。supervision_start成功后，用toolName=none回复任务已开始并结束当前回合；后台事件负责再次唤醒，不要轮询supervision_status。不得声称工具尚未执行的结果。') +
      '\n宿主会话：'+JSON.stringify(body.messages)+'\n可用工具：'+JSON.stringify((body.tools||[]).filter(t=>t.function.name.startsWith('supervision_')))+
      '\n独立浏览器证据：'+JSON.stringify(material.report);
    const promptFile = path.join(evidence,id+'-prompt.txt'); fs.writeFileSync(promptFile,prompt,{mode:0o600});
    const args = ['exec','--ignore-user-config','--json','--skip-git-repo-check','--sandbox','read-only','--color','never','-c','model_reasoning_effort="medium"','--output-schema',schemaFile,'-o',final];
    if(process.env.OPENBOT_LIVE_MODEL)args.push('--model',process.env.OPENBOT_LIVE_MODEL);
    for (const file of material.images || []) args.push('--image',file);
    args.push('-');
    const call = { id, kind: review ? 'review' : 'coordinator', binary, args, startedAt: new Date().toISOString(), promptSha256: crypto.createHash('sha256').update(prompt).digest('hex') };
    calls.push(call);fs.writeFileSync(path.join(evidence,'calls.json'),JSON.stringify(calls,null,2));
    const output = fs.createWriteStream(path.join(evidence,id+'-events.jsonl'),{mode:0o600});
    const errorOutput = fs.createWriteStream(path.join(evidence,id+'-stderr.txt'),{mode:0o600});
    const child = spawn(binary,args,{cwd,env:cleanEnv,stdio:['pipe','pipe','pipe']});children.add(child);call.pid=child.pid;
    child.stdout.pipe(output);child.stderr.pipe(errorOutput);child.stdin.end(prompt);
    const timer=setTimeout(()=>child.kill('SIGTERM'),110000);
    let exitCode;
    try { exitCode=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);}); }
    finally { clearTimeout(timer);children.delete(child); }
    call.exitCode=exitCode;call.endedAt=new Date().toISOString();fs.writeFileSync(path.join(evidence,'calls.json'),JSON.stringify(calls,null,2));
    if(exitCode!==0||!fs.existsSync(final))throw Error('真实Codex监督调用失败，见私有回执 '+id+'；exit='+exitCode);
    const result=JSON.parse(fs.readFileSync(final,'utf8'));
    let message;
    if(review)message={role:'assistant',content:JSON.stringify(result)};
    else if(result.toolName==='none')message={role:'assistant',content:result.content};
    else {
      const fn=(body.tools||[]).find(t=>t.function.name===result.toolName);if(!fn)throw Error('监督者选择未开放工具');
      JSON.parse(result.argumentsJson);
      message={role:'assistant',content:result.content||null,tool_calls:[{id:'real_codex_'+id,type:'function',function:{name:result.toolName,arguments:result.argumentsJson}}]};
    }
    return {model:'real-codex-account',choices:[{message,finish_reason:message.tool_calls?'tool_calls':'stop'}]};
  }
  return { calls, completion, close(){for(const child of children)child.kill('SIGTERM');} };
}
module.exports={createCodexAccountBridge};
