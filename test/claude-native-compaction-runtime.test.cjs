'use strict';
const assert=require('node:assert/strict'), fs=require('node:fs'), os=require('node:os'), path=require('node:path'), http=require('node:http');
const {test}=require('node:test');
const {execFile}=require('node:child_process');
const {sourceIdentity,locateClaudeNativeSource,assertClaudeNativeSource}=require('../src/claude-native-session');
const {parseNativeText}=require('../src/native-codex-fork-adapter');

test('Claude native runtime preserves a CLI-created session ID and original authorized directory', {
  skip: process.env.BOTSTUDIO_CLAUDE_NATIVE_COMPACT_SMOKE!=='1', timeout:45000,
},async t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'bs-claude-native-compact-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const mk=name=>{const p=path.join(root,name);fs.mkdirSync(p,{mode:0o700});return p;};
  const home=mk('home'), config=mk('claude'), cwd=mk('project'), other=mk('other');
  const calls=[];
  const oldPrompt='SYNTHETIC-NATIVE-ORIGINAL-DETAIL';
  const firstAnswer='SYNTHETIC-LOOPBACK-ANSWER';
  const secondAnswer='SYNTHETIC-FOLLOW-LOOPBACK-ANSWER';
  const digestAnswer='SYNTHETIC-COMPACTED-HANDOFF-SUMMARY';
  let mode='normal';
  const server=http.createServer(async(req,res)=>{
    try{
      const url=new URL(req.url,'http://localhost');
      if(req.method!=='POST'||url.pathname!=='/v1/messages'){
        res.writeHead(404,{'content-type':'application/json'}).end(JSON.stringify({error:{type:'not_found_error',message:'fixture only'}}));return;
      }
      const body=[];let bytes=0;for await(const x of req){bytes+=x.length;if(bytes>1024*1024){req.destroy();return;}body.push(x);}
      const parsed=JSON.parse(Buffer.concat(body));
      const m=JSON.stringify(parsed.messages);
      calls.push({step:mode,original:m.includes(oldPrompt),originalAssistant:m.includes(firstAnswer),
        followUp:m.includes('SYNTHETIC-NATIVE-FOLLOW-UP'),afterCompact:m.includes('SYNTHETIC-NATIVE-AFTER-COMPACT'),
        summary:m.includes(digestAnswer),followAnswer:m.includes(secondAnswer),containsCompactCommand:m.includes('"/compact"')});
      const msg={id:'msg_fixture_'+calls.length,type:'message',role:'assistant',model:'claude-sonnet-4-6',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:60,output_tokens:1}};
      const answer=mode==='compact'?digestAnswer:mode==='follow'?secondAnswer:firstAnswer;
      if(!parsed.stream){
        res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({...msg,stop_reason:'end_turn',content:[{type:'text',text:answer}]}));return;
      }
      res.writeHead(200,{'content-type':'text/event-stream'});
      for(const [event,obj] of [
        ['message_start',{message:msg}],['content_block_start',{index:0,content_block:{type:'text',text:''}}],
        ['content_block_delta',{index:0,delta:{type:'text_delta',text:answer}}],['content_block_stop',{index:0}],
        ['message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:8}}],['message_stop',{}],
      ])res.write('event: '+event+'\ndata: '+JSON.stringify({type:event,...obj})+'\n\n');
      res.end();
    }catch{if(!res.headersSent)res.writeHead(500);res.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const deny='http://127.0.0.1:1';
    const env={PATH:process.env.PATH,HOME:home,CLAUDE_CONFIG_DIR:config,CI:'true',HTTP_PROXY:deny,HTTPS_PROXY:deny,
      ALL_PROXY:deny,NO_PROXY:'127.0.0.1,localhost',ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,
      ANTHROPIC_API_KEY:'sk-ant-synthetic-loopback-only',DISABLE_TELEMETRY:'1',DISABLE_AUTOUPDATER:'1',
      DISABLE_ERROR_REPORTING:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',CLAUDE_CODE_MAX_RETRIES:'0'};
    const ordinary=['--print','--output-format','json','--setting-sources','','--tools','','--model','claude-sonnet-4-6'];
    function run(args) {
      return new Promise(resolve=>execFile('claude',[...ordinary,...args],{cwd,env,timeout:9000},(error,stdout)=>{
        let result;try{result=JSON.parse(stdout);}catch{}
        resolve({exit:error?.code??0,sessionId:result?.session_id??null,
          kind:result?.subtype??null,error:result?.is_error===true,
          compactText:typeof result?.result==='string'&&result.result.includes(digestAnswer)});
      }));
    }
    const first=await run([oldPrompt]);
    assert.equal(first.exit,0);
    assert.match(first.sessionId,/^[a-f0-9-]{36}$/i);
    const sid=sourceIdentity(config);
    const previousConfig=process.env.CLAUDE_CONFIG_DIR;
    let origin;
    try {
      process.env.CLAUDE_CONFIG_DIR=config;
      origin=locateClaudeNativeSource({home:config,sourceId:sid,threadId:sid+':thread:'+first.sessionId});
    } finally {
      if(previousConfig===undefined)delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR=previousConfig;
    }
    assert.equal(origin.cwd,cwd);
    assert.equal(assertClaudeNativeSource(origin,{env,cwd}).nativeThreadId,first.sessionId);
    const before=calls.length;
    assert.throws(()=>assertClaudeNativeSource(origin,{env,cwd:other}),{code:'CLAUDE_NATIVE_SOURCE_MISMATCH'});
    assert.equal(calls.length,before);
    mode='follow';
    const second=await run(['--resume',first.sessionId,'SYNTHETIC-NATIVE-FOLLOW-UP']);
    assert.equal(second.exit,0);
    assert.equal(second.sessionId,first.sessionId);
    assert.ok(calls.some(x=>x.step==='follow'&&x.followUp&&x.original&&x.originalAssistant));
    console.log('CLAUDE_SAME_ENGINE_RECEIPT',JSON.stringify({sameId:true,sameDirectory:true,wrongDirectoryDeniedBeforeApi:true,priorContextObserved:true}));
    if (process.env.BOTSTUDIO_CLAUDE_EMPTY_RESUME_PROBE==='1') {
      const ownedFile=path.join(config,'projects',origin.projectDirKey,first.sessionId+'.jsonl');
      const bytesBefore=fs.readFileSync(ownedFile);
      const modelRequests=calls.length;
      const coldProbe=id=>new Promise(resolve=>{
        const child=execFile('claude',['--print','--input-format','stream-json','--output-format','stream-json','--verbose',
          '--resume',id,'--no-session-persistence','--setting-sources','','--tools','','--model','claude-sonnet-4-6'],
          {cwd,env,timeout:6500},(err,stdout)=>{
            const entries=String(stdout).trim().split('\n').flatMap(row=>{try{return [JSON.parse(row)];}catch{return [];}});
            resolve({exit:err?.code??0,timedOut:err?.killed===true,
              initWithSameId:entries.some(e=>e.type==='system'&&e.subtype==='init'&&e.session_id===id),
              recognizedRequestedId:entries.some(e=>e.session_id===id||e.response?.response?.session_id===id||e.response?.response?.sessionId===id),
              visibleEventCount:entries.length,
              initializeAcknowledged:entries.some(e=>e.type==='control_response'&&e.response?.subtype==='success')});
          });
        child.stdin.end(JSON.stringify({type:'control_request',request_id:'fixture_init',request:{subtype:'initialize'}})+'\n');
      });
      const probe=await coldProbe(first.sessionId), missing=await coldProbe('88548345-8299-415e-a7be-34d67dc11cbe');
      assert.equal(calls.length,modelRequests);
      const sourceUntouched=fs.readFileSync(ownedFile).equals(bytesBefore);
      console.log('CLAUDE_EMPTY_RESUME_PROOF',JSON.stringify({valid:probe,missing,providerRequests:0,sourceUntouched}));
      assert.equal(sourceUntouched,true);
    }
    if(process.env.BOTSTUDIO_CLAUDE_COMPACTION_PROBE==='1'){
      mode='compact';
      const compact=await run(['--resume',first.sessionId,'/compact']);
      const file=path.join(config,'projects',origin.projectDirKey,first.sessionId+'.jsonl');
      const source=fs.readFileSync(file);
      const records=String(source).trim().split('\n').map(JSON.parse);
      const boundary=records.filter(x=>x.type==='system'&&x.subtype==='compact_boundary').at(-1);
      const summary=records.find(x=>x.isCompactSummary===true&&x.parentUuid===boundary?.uuid);
      const proof={exit:compact.exit,commandReturnedSameId:compact.sessionId===first.sessionId,compactResultFlag:compact.compactText,
        hasBoundary:!!boundary,boundaryParentNull:boundary?.parentUuid===null,hasLogicalParent:typeof boundary?.logicalParentUuid==='string',
        summaryMatchesBoundary:!!summary,summaryMeta:summary?.isMeta===true,summaryTranscriptOnly:summary?.isVisibleInTranscriptOnly===true,
        preservedSegment:!!boundary?.compactMetadata?.preservedSegment,compactCalls:calls.filter(x=>x.step==='compact').length};
      assert.ok(boundary&&summary,'opt-in probe must produce a real native compaction shape');
      assert.equal(compact.exit,0);
      assert.equal(compact.sessionId,first.sessionId);
      if(boundary&&summary){
        const index=new Map(records.map(row=>[row.uuid,row]));
        const typeOf=(id)=>{const row=index.get(id);return row?{type:row.type,summary:row.isCompactSummary===true,where:records.indexOf(row)<records.indexOf(boundary)?'before':'at-or-after'}:null;};
        proof.boundaryKeys=Object.keys(boundary.compactMetadata||{}).sort();
        proof.preservedEdges=Object.fromEntries(Object.entries(boundary.compactMetadata?.preservedSegment||{}).map(([key,value])=>[key,typeOf(value)]));
        proof.summaryContentType=Array.isArray(summary.message?.content)?'blocks':typeof summary.message?.content;
        proof.savedSummaryContainsFixture=JSON.stringify(summary.message?.content).includes(digestAnswer);
        mode='after';
        const res=await run(['--resume',first.sessionId,'SYNTHETIC-NATIVE-AFTER-COMPACT']);
        proof.afterSameId=res.sessionId===first.sessionId;
        assert.equal(proof.afterSameId,true);
        proof.afterModelSawSummary=calls.some(x=>x.step==='after'&&x.afterCompact&&x.summary);
        proof.afterModelSawOriginal=calls.some(x=>x.step==='after'&&x.afterCompact&&x.original);
        proof.afterModelSawPriorFollowup=calls.some(x=>x.step==='after'&&x.afterCompact&&x.followUp);
        proof.afterModelSawPriorFollowupAnswer=calls.some(x=>x.step==='after'&&x.afterCompact&&x.followAnswer);
        const latestSource=fs.readFileSync(file);
        const postRows=latestSource.toString('utf8').trim().split('\n').map(JSON.parse);
        const afterUser=postRows.find(row=>row.type==='user'&&JSON.stringify(row.message?.content).includes('SYNTHETIC-NATIVE-AFTER-COMPACT'));
        proof.afterParentTarget=afterUser?.parentUuid===boundary.uuid?'boundary':
          afterUser?.parentUuid===summary.uuid?'summary':
          afterUser?.parentUuid===boundary.compactMetadata?.preservedSegment?.tailUuid?'preserved-tail':
          afterUser?.parentUuid===null?'null':'other';
        proof.preservedMessagesValue=Number.isSafeInteger(boundary.compactMetadata?.preservedMessages)?boundary.compactMetadata.preservedMessages:null;
        proof.summaryBeforeOrAfterBoundary=records.indexOf(summary)>records.indexOf(boundary)?'after':'before';
        proof.afterTimelineCount=postRows.length-records.length;
        proof.sourceVersion=typeof summary.version==='string'?summary.version:null;
        const graphIndex=new Map(postRows.map((row,i)=>[row.uuid,i]).filter(([id])=>typeof id==='string'));
        proof.afterParentIndex=typeof afterUser?.parentUuid==='string'?(graphIndex.get(afterUser.parentUuid)??-1):null;
        proof.graph=postRows.flatMap((row,i)=>{
          if(typeof row.uuid!=='string')return [];
          const compactInfo=row.compactMetadata?.preservedSegment;
          const str=JSON.stringify(row.message?.content||null);
          return [{i,t:row.type,s:row.subtype||null,parent:graphIndex.get(row.parentUuid)??null,lp:graphIndex.get(row.logicalParentUuid)??null,
            summary:row.isCompactSummary===true,meta:row.isMeta===true,
            markers:[oldPrompt,firstAnswer,secondAnswer,digestAnswer,'SYNTHETIC-NATIVE-FOLLOW-UP','SYNTHETIC-NATIVE-AFTER-COMPACT'].map(x=>str.includes(x)),
            ...(compactInfo?{keep:Object.fromEntries(Object.entries(compactInfo).map(([key,value])=>[key,graphIndex.get(value)??null]))}:{})}];
        });
        const restoredBefore = parseNativeText('claude',source);
        const restoredAfter = parseNativeText('claude',latestSource);
        assert.deepEqual(fs.readFileSync(file),latestSource);
        for(const rows of [restoredBefore,restoredAfter]){
          const only=JSON.stringify(rows);
          assert.ok(only.includes(digestAnswer));
          assert.ok(only.includes(secondAnswer));
          assert.ok(!only.includes(oldPrompt));
          assert.ok(!only.includes('SYNTHETIC-NATIVE-FOLLOW-UP'));
          assert.equal(rows[0].role,'user');
          assert.ok(rows[0].text.includes(digestAnswer));
          assert.deepEqual(rows[1],{ role:'assistant', text:secondAnswer });
          assert.ok(!rows.some(row=>/^\s*<(?:command-|local-command-)/.test(row.text)));
        }
        assert.ok(JSON.stringify(restoredAfter).includes('SYNTHETIC-NATIVE-AFTER-COMPACT'));
        assert.equal(proof.afterModelSawSummary,true);
        assert.equal(proof.afterModelSawPriorFollowupAnswer,true);
        assert.equal(proof.afterModelSawOriginal,false);
        assert.equal(proof.afterModelSawPriorFollowup,false);
        console.log('CLAUDE_COMPACT_PARITY',JSON.stringify({matchingSummary:true,matchingRetainedReply:true,
          oldContextAbsent:true,postCompactTurnIncluded:true}));
      }
      console.log('CLAUDE_RUNTIME_COMPACTION_SHAPE',JSON.stringify(proof));
    }
  } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
