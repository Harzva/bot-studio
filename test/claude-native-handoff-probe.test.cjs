'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createClaudeNativeHandoffPreparer}=require('../src/claude-native-handoff-probe');
test('Claude target has exact SDK content and directory plus a real no-turn resume acceptance', {
  skip:!process.env.BOTSTUDIO_CLAUDE_PROBE_SDK || !process.env.BOTSTUDIO_CLAUDE_PROBE_BIN,timeout:24000,
},async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'bs-claude-target-probe-')));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const mk=n=>{const p=path.join(root,n);fs.mkdirSync(p,{mode:0o700});return p;};
 const cwd=mk('project'), claudeHome=mk('claude'), isolatedHome=mk('home');
 const bin=process.env.BOTSTUDIO_CLAUDE_PROBE_BIN, sdkFile=process.env.BOTSTUDIO_CLAUDE_PROBE_SDK;
 let approved=true;
 const prepare=createClaudeNativeHandoffPreparer({resolvePinnedOptions:()=>({bin,sdkFile,claudeHome,isolatedHome,
   beforeExecute:()=>assert.equal(approved,true)})});
 const input={spaceId:'fixture',transaction:{id:'op1',preparedAt:'2026-12-09T13:56:00.000Z'},
   sourceThread:{botRef:{id:'original-bot'}},targetThread:{id:'target-claude'},execution:{cwd},
   messages:[{type:'botstudio.visible-message/1',role:'user',text:'合成验收请求'},
     {type:'botstudio.visible-message/1',role:'assistant',text:'合成验收回执'}],
   assertStillCurrent:()=>assert.equal(approved,true)};
 const first=await prepare(input);
 assert.equal(first.proof,'claude-sdk-id-directory-readback-and-cli-resume-accept');
 assert.equal(first.verified,true);
 assert.equal(first.cwd,cwd);
 assert.deepEqual(await prepare(input),first);
 const projects=fs.readdirSync(path.join(claudeHome,'projects'));
 assert.equal(projects.length,1);
 assert.deepEqual(fs.readdirSync(path.join(claudeHome,'projects',projects[0])),[first.nativeSessionId+'.jsonl']);
 approved=false;
 await assert.rejects(prepare({...input,transaction:{...input.transaction,id:'revoked'}}));
 console.log('CLAUDE_TARGET_HOST_PROBE',JSON.stringify({readbackMatched:true,nativeAccept:true,repeatSameId:true,noAutoTurn:true,revokedDenied:true}));
});
