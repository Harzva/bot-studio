'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { AgentRuntime } = require('../src/agent-runtime');
const { claudeNativeResumeUnverified, getSpec, runAgent, takeClaudeTaskProof } = require('../src/agents');
const { ExecutorCatalog } = require('../src/executor-catalog');
const { ProjectConversationService } = require('../src/project-conversation-service');
const { ThreadExecutionProfiles } = require('../src/thread-execution-profiles');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');

const claudeUuid = '91d6a1a4-b2c3-4d5e-8f7a-1234567890ab';
const secondUuid = 'a2b3c4d5-e6f7-4a8b-9c0d-112233445566';
const scope = { spaceId: 'personal', scopeRevision: 1 };

function fakeSpawnFactory(eventsForRun) {
  const calls = [];
  const spawn = (bin, args, spawnOpts) => {
    const child = new EventEmitter();
    child.pid = 42420 + calls.length;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      if (!child._closed) {
        child._closed = true;
        process.nextTick(() => child.emit('close', 0));
      }
      return true;
    };
    let stdinData = '';
    child.stdin.on('data', chunk => { stdinData += String(chunk); });
    child.stdin.on('end', () => {
      calls.push({ bin, args: args.slice(), cwd: spawnOpts.cwd, stdinData });
      process.nextTick(() => {
        const spec = typeof eventsForRun === 'function' ? eventsForRun(args, spawnOpts) : eventsForRun;
        for (const line of (spec.stdout || [])) {
          child.stdout.write((typeof line === 'string' ? line : JSON.stringify(line)) + '\n');
        }
        if (spec.stderr) child.stderr.write(spec.stderr);
        child._closed = true;
        child.emit('close', spec.code ?? 0);
      });
    });
    return child;
  };
  return { spawn, calls };
}

test('Claude completion proof requires one native success event, init identity and matching output',async()=>{
 const spec=getSpec('claude'),cwd=fs.realpathSync(os.tmpdir());
 const init={type:'system',subtype:'init',session_id:claudeUuid,cwd};
 const message={type:'assistant',message:{role:'assistant',content:[{type:'text',text:'tested reply'}]}};
 const event={type:'result',subtype:'success',is_error:false,session_id:claudeUuid,uuid:secondUuid,result:'tested reply'};
 const botId='owner-claude',runId='isolated-claude-turn';
 const run=(stdout,captureClaudeTerminal=true,binding={botId,claudeTaskRunId:runId})=>
   runAgent({spec,cwd,prompt:'isolated test',captureClaudeTerminal,...binding,
     spawn:fakeSpawnFactory({stdout}).spawn});
 const terminal=(await run([init,message,event])).claudeTerminal;
 assert.deepEqual(terminal,{kind:'claude-cli-result',sessionId:claudeUuid,cwd,resultId:secondUuid});
 assert.equal(takeClaudeTaskProof({...terminal}),undefined);
 assert.deepEqual(takeClaudeTaskProof(terminal),{botId,runId,textOnly:false,text:'tested reply'});
 assert.equal(takeClaudeTaskProof(terminal),undefined);
 for(const binding of [{botId},{botId,claudeTaskRunId:''}])
  assert.equal((await run([init,message,event],true,binding)).claudeTerminal,undefined);
 for(const events of [[init,message],[init,message,event,event],[init,message,{...event,result:'wrong'}],
   [init,message,{...event,uuid:'not-a-native-id'}],[init,message,{...event,is_error:undefined}],
   [message,event],[{...init,cwd:process.cwd()},message,event]]) {
  assert.equal((await run(events)).claudeTerminal,undefined);
 }
 assert.equal((await run([init,message,event],false)).claudeTerminal,undefined);
});

test('runAgent Claude CLI handles --resume args, system/init & result session_id/cwd/usage, and rejects unverified resume', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-claude-cli-')));
  const otherDir = path.join(dir, 'other');
  fs.mkdirSync(otherDir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const spec = getSpec('claude');

  // Invalid nativeResume fails before spawning
  const unused = fakeSpawnFactory({ stdout: [] });
  await assert.rejects(
    runAgent({ spec, cwd: dir, prompt: 'hi', spawn: unused.spawn, nativeResume: { sessionId: 'not-a-uuid', cwd: dir } }),
    { code: 'CLAUDE_NATIVE_RESUME_UNVERIFIED' }
  );
  await assert.rejects(
    runAgent({ spec, cwd: dir, prompt: 'hi', spawn: unused.spawn, nativeResume: { sessionId: claudeUuid, cwd: otherDir } }),
    { code: 'CLAUDE_NATIVE_RESUME_UNVERIFIED' }
  );
  assert.equal(unused.calls.length, 0);

  // Ordinary Claude CLI turn records claude-cli-init
  const initMock = fakeSpawnFactory({
    stdout: [
      { type: 'system', subtype: 'init', session_id: claudeUuid, cwd: dir },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'New session answer' }] } },
      { type: 'result', subtype: 'success', session_id: claudeUuid, usage: { input_tokens: 12, output_tokens: 5 }, result: 'New session answer' }
    ]
  });
  const initRes = await runAgent({ spec, cwd: dir, prompt: 'start', spawn: initMock.spawn });
  assert.equal(initMock.calls[0].args.includes('--resume'), false);
  assert.equal(initRes.sessionId, claudeUuid);
  assert.equal(initRes.cwd, dir);
  assert.equal(initRes.resumed, false);
  assert.equal(initRes.sessionMode, 'new');
  assert.equal(initRes.sessionEvidence, 'claude-cli-init');
  assert.deepEqual(initRes.usage, { input_tokens: 12, output_tokens: 5, evidence: 'claude-result' });

  // Verified Claude CLI resume passes --resume <uuid> and confirms claude-cli-resume
  const resumeMock = fakeSpawnFactory({
    stdout: [
      { type: 'system', subtype: 'init', session_id: claudeUuid, cwd: dir },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Resumed answer' }] } },
      { type: 'result', subtype: 'success', session_id: claudeUuid, usage: { input_tokens: 20, output_tokens: 9 }, result: 'Resumed answer' }
    ]
  });
  const resumeRes = await runAgent({ spec, cwd: dir, prompt: 'follow up', spawn: resumeMock.spawn, nativeResume: { sessionId: claudeUuid, cwd: dir } });
  const idx = resumeMock.calls[0].args.indexOf('--resume');
  assert.ok(idx >= 0 && resumeMock.calls[0].args[idx + 1] === claudeUuid);
  assert.equal(resumeRes.sessionId, claudeUuid);
  assert.equal(resumeRes.cwd, dir);
  assert.equal(resumeRes.resumed, true);
  assert.equal(resumeRes.sessionMode, 'loaded');
  assert.equal(resumeRes.sessionEvidence, 'claude-cli-resume');
  assert.deepEqual(resumeRes.usage, { input_tokens: 20, output_tokens: 9, evidence: 'claude-result' });

  // Conflicting session_id or mismatched system/init cwd fails closed with CLAUDE_NATIVE_RESUME_UNVERIFIED
  for (const badStdout of [
    [
      { type: 'system', subtype: 'init', session_id: secondUuid, cwd: dir },
      { type: 'result', subtype: 'success', session_id: secondUuid, result: 'wrong' }
    ],
    [
      { type: 'system', subtype: 'init', session_id: claudeUuid, cwd: otherDir },
      { type: 'result', subtype: 'success', session_id: claudeUuid, result: 'wrong cwd' }
    ],
    [
      { type: 'system', subtype: 'init', session_id: claudeUuid, cwd: dir },
      { type: 'result', subtype: 'success', session_id: secondUuid, result: 'conflict' }
    ]
  ]) {
    const badMock = fakeSpawnFactory({ stdout: badStdout });
    await assert.rejects(
      runAgent({ spec, cwd: dir, prompt: 'bad', spawn: badMock.spawn, nativeResume: { sessionId: claudeUuid, cwd: dir } }),
      err => {
        assert.equal(err.code, 'CLAUDE_NATIVE_RESUME_UNVERIFIED');
        assert.notEqual(err.nativeEvidence?.sessionEvidence, 'claude-cli-resume');
        assert.notEqual(err.nativeEvidence?.resumed, true);
        return true;
      }
    );
  }
});

test('AgentRuntime permits Claude CLI nativeResume without emitting dummy oneshot onSession', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-claude-rt-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sessions = [];
  const runtime = new AgentRuntime({
    dir,
    runAgent: async opts => {
      assert.deepEqual(opts.nativeResume, { sessionId: claudeUuid, cwd: dir });
      return {
        text: 'Confirmed Claude runtime output',
        model: 'Claude Code · CLI',
        transport: 'cli',
        sessionId: claudeUuid,
        cwd: dir,
        resumed: true,
        sessionMode: 'loaded',
        sessionEvidence: 'claude-cli-resume'
      };
    }
  });
  t.after(() => runtime.closeAll());

  await assert.rejects(
    runtime.run({
      cwd: dir, spec: getSpec('claude'), bin: process.execPath, transport: 'cli',
      sessionKey: 'claude:bad', prompt: 'hi',
      nativeResume: { sessionId: claudeUuid, cwd: dir }
    }),
    { code: 'CLAUDE_NATIVE_RESUME_UNVERIFIED' }
  );

  const out = await runtime.run({
    cwd: dir, spec: getSpec('claude'), bin: process.execPath, transport: 'cli',
    sessionKey: 'claude:ok', prompt: 'continue',
    nativeResume: { sessionId: claudeUuid, cwd: dir },
    verifyNativeResume: () => true,
    onSession: proof => sessions.push(proof),
    onDispatch: () => sessions.push({ dispatch: true })
  });
  assert.equal(out.sessionEvidence, 'claude-cli-resume');
  assert.equal(sessions.length, 2);
  assert.deepEqual(sessions[0], { dispatch: true });
  assert.equal(sessions[1].sessionId, claudeUuid);
  assert.equal(sessions[1].sessionMode, 'loaded');
  assert.equal(sessions[1].sessionEvidence, 'claude-cli-resume');
});

async function workspaceFixture(t, options = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'studio-claude-resume-')));
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd);
  const source = {
    adapterId: 'claude',
    sourceId: 'claude-source-fixture',
    sourceThreadId: 'claude-source-fixture:thread:' + claudeUuid,
    nativeThreadId: claudeUuid,
    cwd,
    homeIdentity: '20:21',
    projectDirKey: '-tmp-repo',
    projectDirIdentity: '20:22'
  };
  const bot = { id: 'fixture-owner', name: 'Claude Owner', harness: 'dsh' };
  const profiles = new ThreadExecutionProfiles({ config: {}, executorCatalog: new ExecutorCatalog() });
  const calls = [];
  const host = {
    dir: path.join(dir, 'profile'),
    getSnapshot: () => ({ bots: [bot] }),
    getBot: () => bot,
    getLegacyMessages: () => [],
    fileOptions: { watch: false },
    bindThreadExecution: input => profiles.bind(input),
    resolveThreadExecution: input => profiles.resolve(input),
    describeExecution: ({ bot: b, thread }) => ({
      adapterId: b.agent?.id,
      transport: thread.executionBinding.transport,
      configIdentity: 'exact-claude-profile',
      hostId: 'local'
    }),
    execute: async input => {
      calls.push(input);
      if (typeof options.execute === 'function') return options.execute(input, calls.length);
      input.onDispatch();
      const resumed = Boolean(input.thread.nativeContinuation || input.previousNativeLink);
      const native = {
        sessionId: claudeUuid,
        cwd,
        resumed,
        sessionMode: resumed ? 'loaded' : 'new',
        transport: 'cli',
        sessionEvidence: resumed ? 'claude-cli-resume' : 'claude-cli-init',
        ...options.receipt
      };
      if (!options.skipSession) await input.onSession(native);
      return { ...native, text: 'Claude turn ' + calls.length };
    }
  };
  const service = new UnifiedWorkspaceService(host);
  await service.files.ready();
  service.state(scope);
  service.claudeHistoryExecutionSource = async () => source;
  t.after(async () => { await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const command = (action, operationId, input) => service.command({ ...scope, action, operationId, ...input });
  const project = command('createProject', 'proj', { name: 'Claude Project' }).entity;
  const root = service.bindRoot({ ...scope, projectId: project.id, operationId: 'root' }, cwd).entity;
  const conv = new ProjectConversationService({
    workspace: service,
    authorizeScope: () => true,
    getConversationBot: () => service.botReference(scope.spaceId, bot.id)
  });
  const settle = async (operationId, threadId, text) => {
    const { runId } = command('sendThread', operationId, { threadId, text });
    await service.active.get(runId)?.promise;
    return service.read(scope.spaceId, 'Run', runId);
  };
  return { dir, cwd, source, root, project, conv, command, settle, service, calls };
}

test('UnifiedWorkspace + ProjectConversationService resume external Claude sessions and auto-resume Studio turn 2', async t => {
  const f = await workspaceFixture(t);
  await assert.rejects(
    f.conv.continueNative({
      ...scope, projectId: f.project.id, operationId: 'bad-fork', explicitSelection: true,
      mode: 'fork', sourceId: f.source.sourceId, sourceThreadId: f.source.sourceThreadId
    }),
    { code: 'PC_NATIVE_MODE_UNSUPPORTED' }
  );

  // External native Claude selection -> claude-cli-resume + NativeSessionLink
  const selected = await f.conv.continueNative({
    ...scope, projectId: f.project.id, operationId: 'claude-resume-1', explicitSelection: true,
    mode: 'resume', sourceId: f.source.sourceId, sourceThreadId: f.source.sourceThreadId, title: 'Fix bug'
  });
  assert.equal(selected.mode, 'native-resume-pending');
  assert.equal(selected.entity.executionBinding.choiceId, 'agent:claude');
  const extRun = await f.settle('ext-turn-1', selected.threadId, 'Continue Claude bug fix');
  assert.equal(extRun.status, 'done');
  assert.equal(extRun.nativeSessionId, claudeUuid);
  const extLink = f.service.read(scope.spaceId, 'NativeSessionLink', extRun.nativeSessionLinkId);
  assert.equal(extLink.canResume, true);
  assert.equal(extLink.sourceNativeThreadId, claudeUuid);
  assert.equal(extLink.continuationMode, 'native-resume');
  assert.equal(extLink.evidence.kind, 'claude-cli-resume');

  // Studio-created agent:claude thread: turn 1 init -> turn 2 auto-resume with previousNativeLink and filtered history
  const studio = await f.conv.openProjectThread({
    ...scope, projectId: f.project.id, executionChoice: 'agent:claude', preferFresh: true, operationId: 'open-studio-claude'
  });
  const turn1 = await f.settle('studio-turn-1', studio.threadId, 'First Studio Claude message');
  assert.equal(turn1.status, 'done');
  const link1 = f.service.read(scope.spaceId, 'NativeSessionLink', turn1.nativeSessionLinkId);
  assert.equal(link1.canResume, true);
  assert.equal(link1.continuationMode, 'new');
  assert.equal(link1.evidence.kind, 'claude-cli-init');

  const turn2 = await f.settle('studio-turn-2', studio.threadId, 'Second Studio Claude message');
  assert.equal(turn2.status, 'done');
  assert.equal(turn2.nativeSessionId, claudeUuid);
  assert.equal(turn2.nativeSessionMode, 'loaded');
  assert.equal(turn2.nativeSessionLinkId, turn1.nativeSessionLinkId);
  assert.equal(f.calls.at(-1).previousNativeLink?.nativeSessionId, claudeUuid);
  const sentTurn2 = JSON.stringify(f.calls.at(-1).messages);
  assert.match(sentTurn2, /Second Studio Claude message/);
  assert.doesNotMatch(sentTurn2, /First Studio Claude message/);
});

test('external Claude continuation rejects wrong pre-dispatch receipt cleanly and fails post-execute if receipt omitted', async t => {
  const fPre = await workspaceFixture(t, {
    execute: async input => {
      await input.onSession({
        sessionId: claudeUuid, cwd: input.cwd, resumed: false, sessionMode: 'new',
        transport: 'cli', sessionEvidence: 'claude-cli-init'
      });
      input.onDispatch();
      return { text: 'should never happen' };
    }
  });
  const preSelected = await fPre.conv.continueNative({
    ...scope, projectId: fPre.project.id, operationId: 'claude-forged-receipt', explicitSelection: true,
    mode: 'resume', sourceId: fPre.source.sourceId, sourceThreadId: fPre.source.sourceThreadId
  });
  const preFailed = await fPre.settle('forged-receipt-run', preSelected.threadId, 'Must reject wrong evidence');
  assert.equal(preFailed.status, 'failed');
  assert.equal(preFailed.error?.code, 'UW_RECEIPT_IDENTITY_MISMATCH');

  const fPost = await workspaceFixture(t, { skipSession: true });
  const selected = await fPost.conv.continueNative({
    ...scope, projectId: fPost.project.id, operationId: 'claude-missing-receipt', explicitSelection: true,
    mode: 'resume', sourceId: fPost.source.sourceId, sourceThreadId: fPost.source.sourceThreadId
  });
  const postFailed = await fPost.settle('missing-receipt-run', selected.threadId, 'Must reject without proof');
  assert.notEqual(postFailed.status, 'done');
  assert.equal(postFailed.status, 'needs_review');
  assert.equal(postFailed.error?.code, 'UW_RECEIPT_IDENTITY_MISMATCH');
  assert.ok(claudeNativeResumeUnverified().code === 'CLAUDE_NATIVE_RESUME_UNVERIFIED');
});
