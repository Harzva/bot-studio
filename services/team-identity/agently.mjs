import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
const fail = () => Object.assign(new Error('AgentMail OTP delivery unavailable or unconfirmed'), { code: 'HT_MAIL_UNAVAILABLE' });
const emailOK = value => typeof value === 'string' && value.length <= 254 && /^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}$/.test(value);

/** Explicitly opted-in, fixed OTP delivery only. No login, LLM, mailbox reads or retries. */
export function createAgentlyDelivery(env = process.env, { timeoutMs = 10_000, temporaryRoot = tmpdir() } = {}) {
  if (env.MAIL_PROVIDER !== 'agently' || env.AGENTLY_ALLOW_AUTOMATED_OTP !== 'true' || !emailOK(env.AGENTLY_EXPECTED_EMAIL)) throw fail();
  const cli = env.AGENTLY_CLI_PATH || 'agently-cli';
  if (env.AGENTLY_CLI_PATH && !isAbsolute(cli) || !['darwin','linux'].includes(process.platform) || !Number.isInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 10_000 || !isAbsolute(temporaryRoot)) throw fail();
  const childEnv=Object.fromEntries(['PATH','HOME','USER','LOGNAME','TMPDIR','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME','AGENTLY_WORKSPACE','CODEX_CI','SSL_CERT_FILE','SSL_CERT_DIR','HTTPS_PROXY','HTTP_PROXY','NO_PROXY'].filter(key=>typeof env[key]==='string').map(key=>[key,env[key]]));
  const expected = env.AGENTLY_EXPECTED_EMAIL.toLowerCase();
  let closed = false, active = null, attempts = [], pending = Promise.resolve();
  function run(args, cwd, controller) {
    return new Promise((resolve,reject) => {
      if(controller.signal.aborted) {reject(fail());return;}
      const nativeAbort=new AbortController();let child,stopping=null,ended=false,result;
      const stopTree=()=>{
        if(stopping)return stopping;
        stopping=(async()=>{
          if(!child?.pid)return;
          // execFile does not implement detached. Freeze the CLI wrapper before
          // enumerating its children, then kill descendants before the wrapper.
          try{process.kill(child.pid,'SIGSTOP');}catch{}
          await new Promise(done=>execFile('/bin/ps',['-axo','pid=,ppid='],{timeout:1000,killSignal:'SIGKILL',maxBuffer:2*1024*1024,encoding:'utf8'},(error,stdout)=>{
            if(!error){const rows=stdout.trim().split('\n').map(row=>row.trim().split(/\s+/).map(Number));const ids=new Set([child.pid]);for(let i=0;i<32;i++){const previous=ids.size;for(const [pid,ppid]of rows)if(ids.has(ppid)&&pid>1)ids.add(pid);if(previous===ids.size)break;}for(const pid of [...ids].reverse()){try{process.kill(pid,'SIGKILL');}catch{}}}
            try{child.kill('SIGKILL');}catch{}nativeAbort.abort();done();
          }));
        })();return stopping;
      };
      const abort=()=>{void stopTree();};controller.signal.addEventListener('abort',abort,{once:true});
      try {
        child=execFile(cli,args,{cwd,env:childEnv,signal:nativeAbort.signal,killSignal:'SIGKILL',maxBuffer:65536,encoding:'utf8'},(error,stdout)=>{result={error,stdout};});
        child.stdin?.end();
        child.once('close',async()=>{
          if(ended)return;ended=true;controller.signal.removeEventListener('abort',abort);
          if(stopping)await stopping;
          if(!result||result.error||controller.signal.aborted)reject(fail());else resolve(result.stdout);
        });
      } catch {controller.signal.removeEventListener('abort',abort);void stopTree().finally(()=>reject(fail()));}
    });
  }
  async function deliver({email,otp,type}) {
    if(closed || active || !emailOK(email) || typeof otp!=='string' || !/^\d{6}$/.test(otp) || !['sign-in','email-verification','forget-password'].includes(type)) throw fail();
    attempts=attempts.filter(at=>at>Date.now()-60000);if(attempts.length>=10)throw fail();attempts.push(Date.now());
    const controller=new AbortController();active=controller;
    const timer=setTimeout(()=>controller.abort(),timeoutMs);let directory;
    try {
      directory=await mkdtemp(join(temporaryRoot,'openbot-agentmail-'));
      const help=await run(['message','+send','--help'],directory,controller);
      if(!/--confirmed(?:\s|$)/m.test(help)||!/--body-file\s/m.test(help)||!/--body-format\s/m.test(help))throw fail();
      const profile=JSON.parse(await run(['+me'],directory,controller));
      const primary=profile?.data?.aliases?.filter?.(alias=>alias.is_primary===true);
      if(profile?.ok!==true||!Array.isArray(primary)||primary.length!==1||typeof primary[0].email!=='string'||primary[0].email.toLowerCase()!==expected)throw fail();
      // OTP is written only after verified sender/capability checks and never in argv.
      await writeFile(join(directory,'body.txt'),`您的 OpenBot 验证码是 ${otp}，5 分钟内有效。请勿向他人透露。若非本人操作，请忽略此邮件。\n`,{flag:'wx',mode:0o600});
      const response=JSON.parse(await run(['message','+send','--to',email,'--subject','OpenBot 邮箱验证码','--body-file','./body.txt','--body-format','plain','--confirmed'],directory,controller));
      if(response?.ok!==true || response?.data?.confirmation_required || response?.confirmation_required || response?.data?.confirmation_token || response?.confirmation_token || !(response.queued===true||response?.data?.queued===true))throw fail();
      // Queue acceptance is not proof of mailbox delivery. No provider payload is exposed.
      return {accepted:true,deliveryConfirmed:false};
    } catch {throw fail();}
    finally {clearTimeout(timer);try{if(directory)await rm(directory,{recursive:true,force:true});}catch{throw fail();}finally{active=null;}}
  }
  return {
    sendOTP(input) {if(closed||active)return Promise.reject(fail());const result=deliver(input);pending=result.catch(()=>{});return result;},
    close() {closed=true;active?.abort();return pending;},
  };
}
