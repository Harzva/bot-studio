'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { extractMeetingCode, classifyTencentMeeting } = require('../src/app-rpa-builtin-packs');
const { createAppRpaEngine, validatePlaybookAction, interpolateTemplate } = require('../src/app-rpa-engine');
const { createAppRpaDependency, APP_RPA_TOOL_NAMES, extractJsonObject } = require('../src/app-rpa-tools');
const { classifyToolRequest } = require('../src/bot-permission-policy');
const toolLib = require('../src/tools');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-app-rpa-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeHelper(t, dir) {
  const helper = path.join(dir, 'fake-helper.sh');
  fs.writeFileSync(helper, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
  t.after(() => { try { fs.unlinkSync(helper); } catch (_) {} });
  return helper;
}

test('extractMeetingCode parses spaced numbers, hyphenated codes, and URLs', () => {
  assert.equal(extractMeetingCode('腾讯会议 会议号：779 432 9581'), '7794329581');
  assert.equal(extractMeetingCode('779-432-9581'), '7794329581');
  assert.equal(extractMeetingCode('https://meeting.tencent.com/dm/abcDEF123'), 'abcDEF123');
  assert.throws(() => extractMeetingCode('no code here'), err => err.code === 'INVALID_MEETING_CODE');
});

test('classifyTencentMeeting distinguishes login_required, in_meeting, lobby, and not_running', () => {
  assert.equal(classifyTencentMeeting({ running: false }).state, 'not_running');
  assert.equal(classifyTencentMeeting({
    running: true,
    ocrLines: [{ text: '微信登录' }, { text: '其他登录方式' }],
    axElements: []
  }).state, 'login_required');
  assert.equal(classifyTencentMeeting({
    running: true,
    ocrLines: [{ text: '解除静音' }, { text: '离开会议' }],
    axElements: []
  }).state, 'in_meeting');
  assert.equal(classifyTencentMeeting({
    running: true,
    ocrLines: [{ text: '加入会议' }, { text: '快速会议' }],
    axElements: []
  }).state, 'lobby');
});

test('per-Bot binding isolation prevents unbound access and allows zero-binding Bots', async t => {
  const dir = makeTempDir(t);
  const helper = makeFakeHelper(t, dir);
  const execCalls = [];
  const engine = createAppRpaEngine({
    userDataDir: dir,
    helperPath: helper,
    execFileImpl(_cmd, args, _opts, cb) {
      const payload = JSON.parse(args[0]);
      execCalls.push(payload);
      cb(null, JSON.stringify({ ok: true, bundleId: payload.bundleId, running: true, windows: [], axElements: [], ocrLines: [] }), '');
    }
  });

  // Bot without any bindings still works cleanly
  const emptySummary = engine.getBotSummary('bot-clean');
  assert.equal(emptySummary.bindings.length, 0);
  assert.equal(engine.buildBotAppRpaPromptBlock('bot-clean'), '');

  // Bind only for bot-a
  engine.bindApp('bot-a', { bundleId: 'com.tencent.meeting', appName: '腾讯会议' });
  assert.equal(engine.isAppBoundToBot('bot-a', 'com.tencent.meeting'), true);
  assert.equal(engine.isAppBoundToBot('bot-b', 'com.tencent.meeting'), false);

  await assert.rejects(
    engine.inspectBoundApp('bot-b', 'com.tencent.meeting'),
    err => err.code === 'APP_RPA_NOT_BOUND'
  );
  await assert.rejects(
    engine.runAction('bot-b', 'com.tencent.meeting', 'check_state'),
    err => err.code === 'APP_RPA_NOT_BOUND'
  );
  assert.equal(execCalls.length, 0);
});

test('legacy app-use-binding records merge read-only into engine bindings', t => {
  const dir = makeTempDir(t);
  const helper = makeFakeHelper(t, dir);
  const engine = createAppRpaEngine({
    userDataDir: dir,
    helperPath: helper,
    legacyBindingsReader: botId => botId === 'bot-legacy'
      ? [{ status: 'active', label: '微信', createdAt: 100, application: { bundleId: 'com.tencent.xinWeChat' } }]
      : []
  });

  const sum = engine.getBotSummary('bot-legacy');
  assert.equal(sum.bindings.length, 1);
  assert.equal(sum.bindings[0].bundleId, 'com.tencent.xinWeChat');
  assert.equal(sum.bindings[0].source, 'app-use-binding');
  assert.equal(sum.bindings[0].hasBuiltinPack, false);
});

test('Tencent Meeting pack protects live active call and handles login/lobby/copilot flows', async t => {
  const dir = makeTempDir(t);
  const helper = makeFakeHelper(t, dir);
  let scenario = 'in_meeting';
  const stepsSeen = [];
  const startedCopilot = [];

  const engine = createAppRpaEngine({
    userDataDir: dir,
    helperPath: helper,
    externalMeetingManager: {
      async listTargets() {
        return {
          apps: [{ bundleId: 'com.tencent.meeting', name: '腾讯会议' }],
          outputDevices: [{ uid: 'OrayVirtualAudioDevice_UID', name: 'OrayVirtualAudioDevice', isVirtual: true }]
        };
      },
      async start(cfg) {
        startedCopilot.push(cfg);
        return { id: 'sess-1', mode: cfg.mode, outputDeviceUid: cfg.outputDeviceUid };
      }
    },
    execFileImpl(_cmd, args, _opts, cb) {
      const payload = JSON.parse(args[0]);
      if (payload.mode === 'inspect') {
        const lines = scenario === 'in_meeting'
          ? [{ text: '离开会议' }]
          : scenario === 'login_required'
            ? [{ text: '微信登录' }]
            : [{ text: '加入会议' }];
        return cb(null, JSON.stringify({ ok: true, bundleId: payload.bundleId, running: true, pid: 999, windows: [{ title: 'W' }], axElements: [], ocrLines: lines }), '');
      }
      if (payload.mode === 'exec_step') {
        stepsSeen.push(payload.step);
        return cb(null, JSON.stringify({ ok: true }), '');
      }
      cb(null, JSON.stringify({ ok: true }), '');
    }
  });

  engine.bindApp('bot-tm', { bundleId: 'com.tencent.meeting', appName: '腾讯会议' });

  // Active meeting must NOT be interrupted without forceSwitch
  const blockedActive = await engine.runAction('bot-tm', 'com.tencent.meeting', 'join_meeting', { meetingCode: '779 432 9581' });
  assert.equal(blockedActive.ok, false);
  assert.equal(blockedActive.code, 'TENCENT_MEETING_ALREADY_IN_MEETING');
  assert.equal(stepsSeen.length, 0);

  // Login barrier detection
  scenario = 'login_required';
  const blockedLogin = await engine.runAction('bot-tm', 'com.tencent.meeting', 'join_meeting', { meetingCode: '779 432 9581' });
  assert.equal(blockedLogin.ok, false);
  assert.equal(blockedLogin.code, 'TENCENT_MEETING_LOGIN_REQUIRED');
  assert.equal(blockedLogin.deepLink, 'wemeet://page/inmeeting?meeting_code=7794329581');
  assert.equal(stepsSeen.some(s => s.op === 'open_url' && s.url === 'wemeet://page/inmeeting?meeting_code=7794329581'), true);

  // Lobby + copilot attachment
  scenario = 'lobby';
  const joined = await engine.runAction('bot-tm', 'com.tencent.meeting', 'join_meeting', {
    meetingCode: '779 432 9581',
    attachCopilot: true,
    mode: 'participant'
  });
  assert.equal(joined.ok, true);
  assert.equal(joined.copilotAttached, true);
  assert.equal(startedCopilot[0].outputDeviceUid, 'OrayVirtualAudioDevice_UID');
});

test('generalizable playbook synthesis via local agent, fallback LLM, interpolation & execution', async t => {
  const dir = makeTempDir(t);
  const helper = makeFakeHelper(t, dir);
  const executed = [];

  const engine = createAppRpaEngine({
    userDataDir: dir,
    helperPath: helper,
    execFileImpl(_cmd, args, _opts, cb) {
      const payload = JSON.parse(args[0]);
      if (payload.mode === 'inspect') {
        return cb(null, JSON.stringify({
          ok: true,
          bundleId: payload.bundleId,
          name: 'Notes',
          running: true,
          pid: 222,
          urlSchemes: ['notes'],
          windows: [{ title: 'Notes' }],
          axElements: [{ role: 'AXTextArea', title: '', x: 100, y: 100, w: 300, h: 300 }],
          ocrLines: [{ text: 'All iCloud', cx: 50, cy: 50, w: 80, h: 20 }]
        }), '');
      }
      if (payload.mode === 'exec_step') {
        executed.push(payload.step);
        return cb(null, JSON.stringify({ ok: true }), '');
      }
      cb(null, JSON.stringify({ ok: true }), '');
    }
  });

  engine.bindApp('bot-gen', { bundleId: 'com.apple.Notes', appName: '备忘录' });

  // Synthesize via mocked localAgentInvoke returning fenced JSON
  const dep = createAppRpaDependency({
    engine,
    botId: 'bot-gen',
    localAgentInvoke: async () => ({
      agentId: 'codex',
      text: '```json\n' + JSON.stringify({
        actionId: 'create_note',
        title: '新建备忘录',
        description: '打开备忘录新建文档并键入正文',
        params: [{ name: 'body', type: 'string', required: true, description: '内容' }],
        steps: [
          { op: 'activate' },
          { op: 'key_shortcut', key: 'n', modifiers: ['cmd'] },
          { op: 'type_text', text: '{{body}}' },
          { op: 'wait_text', textContains: 'All iCloud', timeoutMs: 1200 }
        ]
      }) + '\n```'
    })
  });

  const synth = await dep.synthesize({ bundleId: 'com.apple.Notes', goal: '新建备忘录并输入内容' });
  assert.equal(synth.ok, true);
  assert.equal(synth.synthesizedVia, 'local-agent:codex');
  assert.equal(synth.action.actionId, 'create_note');

  const runRes = await dep.run({ bundleId: 'com.apple.Notes', actionId: 'create_note', params: { body: '会议纪要' } });
  assert.equal(runRes.ok, true);
  assert.equal(runRes.source, 'custom');
  assert.equal(executed.some(s => s.op === 'type_text' && s.text === '会议纪要'), true);

  // Verify stats incremented cleanly
  const summary = engine.getBotSummary('bot-gen');
  const savedAction = summary.bindings[0].actions.find(a => a.actionId === 'create_note');
  assert.equal(savedAction.stats.runs, 1);
  assert.equal(savedAction.stats.successes, 1);

  // Fallback LLM when localAgentInvoke throws
  const depFallback = createAppRpaDependency({
    engine,
    botId: 'bot-gen',
    localAgentInvoke: async () => { throw new Error('cli offline'); },
    fallbackLlm: async () => JSON.stringify({
      actionId: 'focus_notes',
      title: '置顶备忘录',
      steps: [{ op: 'activate' }]
    })
  });
  const fb = await depFallback.synthesize({ bundleId: 'com.apple.Notes', goal: '置顶' });
  assert.equal(fb.synthesizedVia, 'host-llm');
  assert.equal(fb.action.actionId, 'focus_notes');
});

test('validatePlaybookAction & interpolateTemplate sanitize and enforce constraints', () => {
  assert.equal(interpolateTemplate('hello {{name}}', { name: 'world\x00\x07' }), 'hello world');
  assert.throws(() => validatePlaybookAction({ actionId: 'BadId', steps: [{ op: 'activate' }] }), err => err.code === 'APP_RPA_PLAYBOOK_INVALID');
  assert.throws(() => validatePlaybookAction({ actionId: 'bad_op', steps: [{ op: 'rm_rf' }] }), err => err.code === 'APP_RPA_PLAYBOOK_INVALID');
  assert.throws(() => extractJsonObject('plain non-json text'), err => err.code === 'APP_RPA_SYNTHESIS_INVALID_OUTPUT');
});

test('permission policy, tools registry, approval gate, and publicArgs redaction enforce safety contracts', async () => {
  assert.equal(classifyToolRequest({ name: 'app_rpa_status', args: {} }).tier, 'safe');
  assert.equal(classifyToolRequest({ name: 'app_rpa_inspect', args: { bundleId: 'com.tencent.meeting' } }).tier, 'safe');
  assert.equal(classifyToolRequest({ name: 'app_rpa_upsert_playbook', args: {} }).tier, 'safe');
  assert.equal(classifyToolRequest({ name: 'local_agent_list', args: {} }).tier, 'safe');

  assert.equal(classifyToolRequest({ name: 'app_rpa_bind', args: { bundleId: 'com.tencent.meeting' } }).tier, 'review');
  assert.equal(classifyToolRequest({ name: 'app_rpa_run', args: { bundleId: 'com.tencent.meeting', actionId: 'join_meeting' } }).tier, 'review');
  assert.equal(classifyToolRequest({ name: 'app_rpa_synthesize', args: { bundleId: 'com.apple.calculator', goal: 'x' } }).tier, 'review');
  assert.equal(classifyToolRequest({ name: 'local_agent_run', args: { prompt: 'hello' } }).tier, 'review');

  const registeredNames = new Set(toolLib.TOOLS.map(tool => tool.name));
  for (const name of APP_RPA_TOOL_NAMES) {
    assert.equal(registeredNames.has(name), true, `Missing tool ${name}`);
  }
  const confirmTools = toolLib.TOOLS.filter(t => ['app_rpa_bind', 'app_rpa_synthesize', 'app_rpa_run', 'local_agent_run'].includes(t.name));
  for (const tool of confirmTools) {
    assert.notEqual(tool.delegatedSettings, true, `${tool.name} must go through tools.js approve()`);
  }

  // Exercise full runToolLoop -> approve() + publicArgs redaction
  const approvedCalls = [];
  const emittedEvents = [];
  let turn = 0;
  const result = await toolLib.runToolLoop({
    messages: [{ role: 'user', content: 'run it' }],
    allowedTools: APP_RPA_TOOL_NAMES,
    deps: {
      appRpa: {
        status: async () => ({ ok: true }),
        bind: async () => ({ ok: true }),
        inspect: async () => ({ ok: true }),
        upsertPlaybook: async () => ({ ok: true }),
        synthesize: async () => ({ ok: true }),
        run: async args => ({ ok: true, echoed: args })
      }
    },
    approve: async req => {
      approvedCalls.push(req.name);
      return true;
    },
    onEvent: ev => emittedEvents.push(ev),
    callModel: async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          tool_calls: [{
            id: 'call_rpa_1',
            type: 'function',
            function: {
              name: 'app_rpa_run',
              arguments: JSON.stringify({
                bundleId: 'com.apple.TextEdit',
                actionId: 'type_note',
                params: { text: 'secret token', recipient: 'Alice' }
              })
            }
          }]
        };
      }
      return { text: 'done', tool_calls: [] };
    }
  });
  assert.equal(result.text, 'done');
  assert.deepEqual(approvedCalls, ['app_rpa_run']);
  const callEvent = emittedEvents.find(ev => ev.type === 'call' && ev.name === 'app_rpa_run');
  assert.equal(callEvent.args.params.text, '[已隐藏输入内容]');
  assert.equal(callEvent.args.params.recipient, 'Alice');
});
