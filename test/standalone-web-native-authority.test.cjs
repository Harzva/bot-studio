'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {captureStandaloneNativeGrant,createStandaloneNativeWebAuthority}=require('../src/standalone-web-native-authority');
test('standalone web owner grant is limited to one native choice, logical conversation, Bot and unchanged directory',async()=>{
 let source={id:'logical-one',revision:2,primaryProjectId:'project-one',rootId:'root-one',botRef:{id:'bot-one'}};
 let root={id:'root-one',hostId:'local',locatorRevision:2,filesystemIdentity:'fixture-dev-ino',status:'online'};
 let nativeReads=0,target='claude';
 const service={thread(_space,threadId){return {...source,id:threadId};},root(){return root;},
  handoffs:{nativeCarryPreview(){nativeReads++;return {digest:'fixture-digest',report:{retainedMessages:1}};}}};
 const grant=captureStandaloneNativeGrant(service,{spaceId:'personal',logicalThreadId:'logical-one',targetChoices:{claude:'claude-cli'}});
 const call=createStandaloneNativeWebAuthority({service,resolveApproval:()=>({grant,target})});
 const preview={spaceId:'personal',sourceThreadId:'logical-one',operationId:'preview-1',action:'preview'};
 assert.equal((await call(preview)).preview.target,'claude');
 const reject=args=>assert.rejects(call({...preview,...args}),{code:'UW_NATIVE_HANDOFF_NOT_AUTHORIZED'});
 await reject({sourceThreadId:'other-thread'});
 await reject({spaceId:'other-space'});
 target='codex';await reject({});target='claude';
 root={...root,locatorRevision:3};await reject({});root={...root,locatorRevision:2};
 root={...root,filesystemIdentity:'changed'};await reject({});root={...root,filesystemIdentity:'fixture-dev-ino'};
 source={...source,botRef:{id:'other-bot'}};await reject({});
 assert.equal(nativeReads,1);
});
