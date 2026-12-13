import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,writeFile,readFile,readdir,rm,chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {createAgentlyDelivery} from '../services/team-identity/agently.mjs';
async function fixture(t, mode='queued', timeoutMs=3000){
 const dir=await mkdtemp(join(tmpdir(),'openbot-agently-test-')),control=join(dir,'control'),log=join(dir,'events.jsonl'),cli=join(dir,'fake-cli');
 await writeFile(control,mode,{mode:0o600});
 // Executable child fixture only; it never loads CLI/OAuth libraries or contacts a mail service.
 await writeFile(cli,`#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');const root=${JSON.stringify(dir)},args=process.argv.slice(2),mode=fs.readFileSync(path.join(root,'control'),'utf8');
const row={args,cwd:process.cwd(),pid:process.pid,agentContext:process.env.CODEX_CI,hasSenderSecret:'SMTP_PASS' in process.env,hasIdentitySecret:'BETTER_AUTH_SECRET' in process.env};
if(args.includes('--body-file')){const file=args[args.indexOf('--body-file')+1];row.body=fs.readFileSync(file,'utf8');row.fileMode=fs.statSync(file).mode&511;row.dirMode=fs.statSync(process.cwd()).mode&511;}
fs.appendFileSync(path.join(root,'events.jsonl'),JSON.stringify(row)+'\\n');
if(args.includes('--help')){process.stdout.write(mode==='nohelp'?'unsupported':'--confirmed skip confirmation\\n--body-file string relative body\\n--body-format string plain');process.exit(0);}
if(args[0]==='+me'){if(mode==='unauthorized'){process.stderr.write('PRIVATE-OAUTH-SECRET');process.stdout.write(JSON.stringify({ok:false,error:{message:'PRIVATE-OAUTH-SECRET'}}));process.exit(3);}process.stdout.write(JSON.stringify({ok:true,data:{aliases:[{email:mode==='wrong'?'wrong@agent.qq.com':'sender@agent.qq.com',is_primary:true}]}}));process.exit(0);}
if(mode==='timeout'||mode==='descendant'){if(mode==='descendant'){require('node:child_process').spawn(process.execPath,['-e',"require('node:fs').appendFileSync("+JSON.stringify(path.join(root,'events.jsonl'))+",JSON.stringify({args:[],pid:process.pid})+String.fromCharCode(10));setInterval(()=>{},1000)"],{stdio:'inherit'});}process.on('SIGTERM',()=>{});setInterval(()=>{},1000);}else if(mode==='confirmation'){process.stdout.write(JSON.stringify({ok:true,data:{confirmation_required:true,confirmation_token:'PRIVATE-CTK'}}));}else if(mode==='failure'){process.stderr.write('PRIVATE-PROVIDER-SECRET');process.exit(1);}else {process.stdout.write(JSON.stringify({ok:true,data:{queued:true}}));process.exit(0);}
`,{mode:0o700});await chmod(cli,0o700);
 const env={PATH:process.env.PATH,CODEX_CI:'1',SMTP_PASS:'PRIVATE-SENDER-SECRET',BETTER_AUTH_SECRET:'PRIVATE-IDENTITY-SECRET',MAIL_PROVIDER:'agently',AGENTLY_ALLOW_AUTOMATED_OTP:'true',AGENTLY_EXPECTED_EMAIL:'sender@agent.qq.com',AGENTLY_CLI_PATH:cli};
 const delivery=createAgentlyDelivery(env,{temporaryRoot:dir,timeoutMs});
 t.after(async()=>{await delivery.close();await rm(dir,{recursive:true,force:true});});
 return {dir,env,delivery,async events(){try{return (await readFile(log,'utf8')).trim().split('\n').map(JSON.parse);}catch{return [];}},async mode(value){await writeFile(control,value);}};
}
const otp={email:'recipient@example.com',otp:'483920',type:'sign-in'};
async function clean(f){assert.equal((await readdir(f.dir)).some(name=>name.startsWith('openbot-agentmail-')),false);}

test('opt-in and absolute executable requirements fail before any process',()=>{
 const base={MAIL_PROVIDER:'agently',AGENTLY_EXPECTED_EMAIL:'sender@agent.qq.com'};
 assert.throws(()=>createAgentlyDelivery(base),/AgentMail OTP/);
 assert.throws(()=>createAgentlyDelivery({...base,AGENTLY_ALLOW_AUTOMATED_OTP:'true',AGENTLY_CLI_PATH:'./relative-cli'}),/AgentMail OTP/);
 assert.throws(()=>createAgentlyDelivery({...base,MAIL_PROVIDER:'smtp',AGENTLY_ALLOW_AUTOMATED_OTP:'true'}),/AgentMail OTP/);
});
test('capabilities and primary identity checked, private body removed, queued is not delivery proof',async t=>{
 const f=await fixture(t);const result=await f.delivery.sendOTP(otp);assert.deepEqual(result,{accepted:true,deliveryConfirmed:false});
 const rows=await f.events();assert.deepEqual(rows[0].args,['message','+send','--help']);assert.deepEqual(rows[1].args,['+me']);
 assert.ok(rows.every(row=>row.agentContext==='1'&&!row.hasSenderSecret&&!row.hasIdentitySecret));
 const sent=rows[2];assert.equal(sent.args.includes('--confirmed'),true);assert.equal(sent.args.includes('--confirmation-token'),false);assert.equal(sent.args.includes('--body'),false);assert.equal(sent.args.includes(otp.otp),false);assert.ok(sent.body.includes(otp.otp));assert.equal(sent.fileMode,0o600);assert.equal(sent.dirMode,0o700);assert.equal(sent.args[sent.args.indexOf('--body-file')+1],'./body.txt');await clean(f);
});
test('wrong sender, missing capability and unauthorized profile never send',async t=>{
 for(const mode of ['wrong','nohelp','unauthorized']){const f=await fixture(t,mode);await assert.rejects(f.delivery.sendOTP(otp),e=>e.code==='HT_MAIL_UNAVAILABLE'&&!e.message.includes('PRIVATE'));assert.equal((await f.events()).some(e=>e.args.includes('--body-file')),false);await clean(f);}
});
test('missing CLI, provider failure and confirmation challenge fail closed without retry',async t=>{
 const missing=createAgentlyDelivery({MAIL_PROVIDER:'agently',AGENTLY_ALLOW_AUTOMATED_OTP:'true',AGENTLY_EXPECTED_EMAIL:'sender@agent.qq.com',AGENTLY_CLI_PATH:'/nonexistent/agently-cli'});await assert.rejects(missing.sendOTP(otp),/AgentMail OTP/);await missing.close();
 for(const mode of ['failure','confirmation']){const f=await fixture(t,mode);await assert.rejects(f.delivery.sendOTP(otp),e=>e.code==='HT_MAIL_UNAVAILABLE'&&!e.message.includes('PRIVATE'));assert.equal((await f.events()).filter(e=>e.args.includes('--body-file')).length,1);await clean(f);}
});
test('deadline kills actual child and clears private temp; concurrent work is rejected',{timeout:20000},async t=>{
 // Leave startup room for the executable wrapper and its real descendant on a
 // busy build host. The configured deadline still expires and must kill both;
 // timing out before the descendant exists cannot verify that contract.
 const f=await fixture(t,'descendant',5000);const sending=f.delivery.sendOTP(otp);await assert.rejects(f.delivery.sendOTP(otp),/AgentMail OTP/);await assert.rejects(sending,/AgentMail OTP/);await clean(f);
 const events=await f.events();assert.ok(events.some(event=>event.args.length===0),'fixture created a real wrapper descendant');for(const event of events)assert.throws(()=>process.kill(event.pid,0));
});
test('close aborts active send, awaits cleanup and prevents later sends',async t=>{
 const f=await fixture(t,'timeout');const sending=f.delivery.sendOTP(otp);const rejected=assert.rejects(sending,/AgentMail OTP/);
 for(let i=0;i<100;i++){if((await f.events()).some(e=>e.args.includes('--body-file')))break;await new Promise(r=>setTimeout(r,10));}
 await f.delivery.close();await rejected;await clean(f);await assert.rejects(f.delivery.sendOTP(otp),/AgentMail OTP/);
});

test('attempt rate is bounded without a queue or extra child after the limit',async t=>{
 const f=await fixture(t,'nohelp');
 for(let i=0;i<10;i++)await assert.rejects(f.delivery.sendOTP(otp),/AgentMail OTP/);
 assert.equal((await f.events()).length,10);await assert.rejects(f.delivery.sendOTP(otp),/AgentMail OTP/);
 assert.equal((await f.events()).length,10);await clean(f);
});
