'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const {
  SKILL_VERSION,
  buildCliEnv,
  sanitizeToken,
  parseSseOrJson,
  parseCliAuthStatus,
  createTencentMeetingConnector
} = require('../src/tencent-meeting-connector');
const { TENCENT_MEETING_TOOL_NAMES } = require('../src/tencent-meeting-tools');
const { runToolLoop, RISK, getTool } = require('../src/tools');

function mkTmpDir(t, prefix = 'tm-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'keychain',
    encryptString: text => Buffer.from('ENC:' + Buffer.from(text, 'utf8').toString('base64'), 'utf8'),
    decryptString: buf => {
      const s = Buffer.from(buf).toString('utf8');
      assert(s.startsWith('ENC:'));
      return Buffer.from(s.slice(4), 'base64').toString('utf8');
    }
  };
}

test('open-copilot only reports success when the Tencent Meeting panel has a live companion window', async () => {
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = main.indexOf('async function handleTencentMeetingAction(');
  const end = main.indexOf('const companionOutcomes', start);
  assert.ok(start >= 0 && end > start);
  const context = vm.createContext({
    getTencentMeetingConnector: () => ({}),
    assertExecutionOpen() {},
    desktopCompanion: null
  });
  const handle = vm.runInContext(main.slice(start, end) + '\nhandleTencentMeetingAction;', context);
  const open = () => handle({ action: 'open-copilot' });
  assert.equal((await open()).code, 'TMEET_COPILOT_UNAVAILABLE');

  const calls = [];
  let bot = null;
  const companion = context.desktopCompanion = {
    enabled: false,
    window: null,
    view: () => ({ bot }),
    setEnabled(enabled) { this.enabled = enabled; calls.push('enable'); },
    setMeetingOpen(open, slot) {
      assert.equal(open, true);
      assert.equal(slot, 'primary');
      calls.push('panel');
      return { meeting: { panelOpen: true } };
    },
    refresh() { calls.push('refresh'); }
  };
  assert.equal((await open()).code, 'TMEET_COPILOT_UNAVAILABLE');
  assert.deepEqual(calls, []);

  bot = { id: 'presenter' };
  assert.equal((await open()).code, 'TMEET_COPILOT_UNAVAILABLE');
  assert.deepEqual(calls.splice(0), ['enable', 'panel', 'refresh']);

  companion.window = { isDestroyed: () => false };
  assert.equal((await open()).ok, true);
  assert.deepEqual(calls, ['panel', 'refresh']);
});

test('sanitizeToken strips quotes/whitespace and rejects CRLF or NUL injection', () => {
  assert.equal(sanitizeToken('  "tm_live_token_123456"  '), 'tm_live_token_123456');
  assert.throws(() => sanitizeToken('short'), /TMEET_TOKEN_INVALID|长度无效/);
  assert.throws(() => sanitizeToken('tm_valid_1234\r\nX-Injected: bad'), /控制字符|换行/);
  assert.throws(() => sanitizeToken('tm_valid_1234\0bad'), /控制字符|换行/);
});

test('buildCliEnv preserves LaunchServices PATH and prepends local node/tmeet dirs', () => {
  const env = buildCliEnv({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin' });
  const parts = env.PATH.split(path.delimiter);
  assert.equal(parts[0], path.join(os.homedir(), '.local', 'bin'));
  assert.equal(parts.filter(dir => dir === parts[0]).length, 1);
  assert(parts.includes('/opt/homebrew/bin'));
  assert(parts.includes('/usr/local/bin'));
  assert(parts.includes('/usr/bin'));
});

test('parseCliAuthStatus handles tmeet v1.1.0 logged-out exit-0 message vs logged-in JSON', () => {
  assert.deepEqual(parseCliAuthStatus("Not logged in. Please use 'tmeet auth login' to authenticate.\n", ''), { loggedIn: false, user: null });
  assert.deepEqual(parseCliAuthStatus('{"logged_in":true,"username":"alice"}', ''), { loggedIn: true, user: 'alice' });
});

test('safeStorage encrypts stored token on disk and refuses insecure fallback when disabled', async t => {
  const dir = mkTmpDir(t);
  const insecure = createTencentMeetingConnector({
    userDataDir: dir,
    safeStorage: { isEncryptionAvailable: () => false },
    cliBinary: '/nonexistent/tmeet'
  });
  await assert.rejects(() => insecure.saveToken({ token: 'tm_secret_token_9988' }), err => err.code === 'TMEET_STORAGE_UNAVAILABLE');

  const conn = createTencentMeetingConnector({
    userDataDir: dir,
    safeStorage: fakeSafeStorage(),
    cliBinary: '/nonexistent/tmeet'
  });
  const saved = await conn.saveToken({ token: 'tm_secret_token_9988' });
  assert.equal(saved.hasToken, true);
  assert.equal(saved.tokenHint, '****9988');
  assert.equal(saved.ready, true);
  assert(!JSON.stringify(saved).includes('tm_secret_token_9988'));

  const diskRaw = fs.readFileSync(path.join(dir, 'tencent-meeting-connector.json'), 'utf8');
  assert(!diskRaw.includes('tm_secret_token_9988'));

  const cleared = await conn.clearToken();
  assert.equal(cleared.hasToken, false);
  assert.equal(cleared.tokenHint, '');
  assert.equal(cleared.ready, false);
});

test('MCP Streamable HTTP handles JSON + SSE responses, session header, and CRUD calls', async t => {
  const dir = mkTmpDir(t);
  const seenRequests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenRequests.push({ headers: req.headers, body });
      assert.equal(req.headers['x-tencent-meeting-token'], 'tm_mcp_token_abcd1234');
      assert.equal(req.headers['x-skill-version'], SKILL_VERSION);

      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-xyz-1' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }));
        return;
      }
      if (body.method === 'notifications/initialized') {
        assert.equal(req.headers['mcp-session-id'], 'sess-xyz-1');
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        assert.equal(req.headers['mcp-session-id'], 'sess-xyz-1');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const ssePayload = {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              { name: 'list_meetings', description: 'List upcoming meetings', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
              { name: 'create_meeting', description: 'Create a meeting', inputSchema: { type: 'object', properties: { subject: { type: 'string' }, start_time: { type: 'string' }, end_time: { type: 'string' } } } },
              { name: 'cancel_meeting', description: 'Cancel a meeting', inputSchema: { type: 'object', properties: { meeting_id: { type: 'string' } } } },
              { name: 'get_smart_minutes', description: 'Get minutes', inputSchema: { type: 'object', properties: { meeting_id: { type: 'string' } } } }
            ]
          }
        };
        res.end(`event: message\ndata: ${JSON.stringify(ssePayload)}\n\n`);
        return;
      }
      if (body.method === 'tools/call') {
        const toolName = body.params?.name;
        let payload;
        if (toolName === 'list_meetings') {
          payload = { meetings: [{ meeting_id: 'm_101', meeting_code: '987654321', subject: '产品周会', start_time: '2026-11-18T16:00+08:00', end_time: '2026-11-18T17:00+08:00' }] };
        } else if (toolName === 'create_meeting') {
          payload = { meeting_id: 'm_202', meeting_code: '123456789', subject: body.params.arguments.subject, start_time: body.params.arguments.start_time, end_time: body.params.arguments.end_time, join_url: 'https://meeting.tencent.com/dm/123456789' };
        } else if (toolName === 'cancel_meeting') {
          payload = { canceled: true, meeting_id: body.params.arguments.meeting_id };
        } else if (toolName === 'get_smart_minutes') {
          payload = { meeting_id: body.params.arguments.meeting_id, summary: '完成架构升级讨论。' };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } }));
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const conn = createTencentMeetingConnector({
    userDataDir: dir,
    safeStorage: fakeSafeStorage(),
    endpointUrl: `http://127.0.0.1:${port}/mcp`,
    cliBinary: '/nonexistent/tmeet'
  });
  await conn.saveToken({ token: 'tm_mcp_token_abcd1234' });
  const probed = await conn.probe();
  assert.equal(probed.ready, true);
  assert.equal(probed.activeBackend, 'mcp');
  assert.equal(probed.discoveredTools.length, 4);

  const listed = await conn.listMeetings({ keyword: '周会' });
  assert.equal(listed.backend, 'mcp');
  assert.equal(listed.meetings.length, 1);
  assert.equal(listed.meetings[0].meetingCode, '987654321');
  assert.equal(listed.meetings[0].joinUrl, 'https://meeting.tencent.com/dm/987654321');

  const created = await conn.createMeeting({
    subject: '发布评审',
    startTime: '2026-11-18T16:00+08:00',
    endTime: '2026-11-18T16:30+08:00'
  });
  assert.equal(created.meetingCode, '123456789');
  assert.equal(created.joinUrl, 'https://meeting.tencent.com/dm/123456789');

  const mins = await conn.getSmartMinutes({ meetingId: 'm_101' });
  assert.equal(mins.data.summary, '完成架构升级讨论。');

  const canceled = await conn.cancelMeeting({ meetingId: 'm_202' });
  assert.equal(canceled.ok, true);
  assert(seenRequests.some(r => r.body.method === 'tools/call' && r.body.params.name === 'cancel_meeting'));
});

test('tmeet CLI fallback works cleanly when logged in and respects auth-out state', async t => {
  const dir = mkTmpDir(t);
  const fakeBin = path.join(dir, 'tmeet-fake');
  const loggedInFlag = path.join(dir, 'logged-in');
  fs.writeFileSync(fakeBin, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('tmeet version v1.1.0'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  if (fs.existsSync(${JSON.stringify(loggedInFlag)})) console.log('{"logged_in":true,"username":"bob"}');
  else console.log("Not logged in. Please use 'tmeet auth login' to authenticate.");
  process.exit(0);
}
if (args[0] === 'meeting' && args[1] === 'list') {
  console.log(JSON.stringify({ meetings: [{ meeting_id: 'cli_m1', meeting_code: '555666777', subject: 'CLI 例会' }] }));
  process.exit(0);
}
if (args[0] === 'meeting' && args[1] === 'create') {
  console.log(JSON.stringify({ meeting_id: 'cli_m2', meeting_code: '888999000', subject: args[args.indexOf('--subject') + 1], join_url: 'https://meeting.tencent.com/dm/888999000' }));
  process.exit(0);
}
if (args[0] === 'record' && args[1] === 'search') {
  console.log(JSON.stringify({ records: [{ record_file_id: 'rec_1', subject: 'CLI 例会' }] }));
  process.exit(0);
}
if (args[0] === 'minutes' && args[1] === 'get') {
  console.log(JSON.stringify({ overview: '已生成会议摘要' }));
  process.exit(0);
}
console.log('{}');
`, { mode: 0o755 });

  const conn = createTencentMeetingConnector({
    userDataDir: dir,
    safeStorage: fakeSafeStorage(),
    cliBinary: fakeBin
  });
  let st = await conn.status();
  assert.equal(st.cliInstalled, true);
  assert.equal(st.cliVersion, '1.1.0');
  assert.equal(st.cliLoggedIn, false);
  assert.equal(st.ready, false);

  fs.writeFileSync(loggedInFlag, '1');
  st = await conn.probe();
  assert.equal(st.cliLoggedIn, true);
  assert.equal(st.cliUser, 'bob');
  assert.equal(st.activeBackend, 'tmeet');

  const listed = await conn.listMeetings();
  assert.equal(listed.backend, 'tmeet');
  assert.equal(listed.meetings[0].meetingCode, '555666777');

  const created = await conn.createMeeting({
    subject: '技术对齐',
    startTime: '2026-11-18T18:00+08:00',
    endTime: '2026-11-18T18:30+08:00'
  });
  assert.equal(created.meetingCode, '888999000');

  const mins = await conn.getSmartMinutes({ meetingId: 'cli_m1' });
  assert.equal(mins.minutes.overview, '已生成会议摘要');
});

test('runToolLoop gates create/cancel behind approval while running status/list/minutes safely', async () => {
  for (const name of TENCENT_MEETING_TOOL_NAMES) assert(getTool(name), 'missing tool ' + name);
  assert.equal(getTool('tencent_meeting_status').risk, RISK.safe);
  assert.equal(getTool('tencent_meeting_list').risk, RISK.safe);
  assert.equal(getTool('tencent_meeting_minutes').risk, RISK.safe);
  assert.equal(getTool('tencent_meeting_create').risk, RISK.confirm);
  assert.equal(getTool('tencent_meeting_cancel').risk, RISK.danger);

  const calls = [];
  const fakeConnector = {
    status: async () => { calls.push('status'); return { ok: true, ready: true, activeBackend: 'mcp' }; },
    listMeetings: async args => { calls.push(['list', args]); return { ok: true, meetings: [] }; },
    getSmartMinutes: async args => { calls.push(['minutes', args]); return { ok: true, data: {} }; },
    createMeeting: async args => { calls.push(['create', args]); return { ok: true, meetingCode: '111222333' }; },
    cancelMeeting: async args => { calls.push(['cancel', args]); return { ok: true }; }
  };

  const approvalsSeen = [];
  let turn = 0;
  const res = await runToolLoop({
    messages: [{ role: 'user', content: '查会议并创建一个会' }],
    allowedTools: TENCENT_MEETING_TOOL_NAMES,
    context: { botId: 'b1', tencentMeeting: fakeConnector },
    approve: async req => {
      approvalsSeen.push(req.name);
      return req.name === 'tencent_meeting_create';
    },
    callModel: async () => {
      turn++;
      if (turn === 1) {
        return {
          tool_calls: [
            { id: 'c1', function: { name: 'tencent_meeting_status', arguments: '{}' } },
            { id: 'c2', function: { name: 'tencent_meeting_create', arguments: JSON.stringify({ subject: '同步', startTime: '2026-11-18T16:00+08:00', endTime: '2026-11-18T16:30+08:00' }) } },
            { id: 'c3', function: { name: 'tencent_meeting_cancel', arguments: JSON.stringify({ meetingId: 'm_99' }) } }
          ]
        };
      }
      return { content: '已查询状态并处理确认操作。' };
    }
  });

  assert.equal(res.text, '已查询状态并处理确认操作。');
  assert.deepEqual(approvalsSeen, ['tencent_meeting_create', 'tencent_meeting_cancel']);
  assert(calls.includes('status'));
  assert(calls.some(c => Array.isArray(c) && c[0] === 'create'));
  assert(!calls.some(c => Array.isArray(c) && c[0] === 'cancel'), 'rejected cancel must not execute');
});

test('parseSseOrJson parses SSE event-stream payloads accurately', () => {
  const res = parseSseOrJson('text/event-stream; charset=utf-8', 'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}\n\n');
  assert.deepEqual(res, { jsonrpc: '2.0', id: 2, result: { ok: true } });
});

test('production Tencent MCP envelope injects _client_info, unwraps data.body, rejects invalid tokens on probe, and surfaces nested errors', async t => {
  assert.equal(SKILL_VERSION, 'v1.1.0');
  const dir = mkTmpDir(t);
  let validToken = false;
  const seenCalls = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(req.headers['x-skill-version'], 'v1.1.0');
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }));
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              { name: 'get_user_meetings', inputSchema: { type: 'object', properties: { _client_info: { type: 'object' }, is_compact: { type: 'boolean' }, page_size: { type: 'number' } } } },
              { name: 'search_meetings', inputSchema: { type: 'object', properties: { _client_info: { type: 'object' }, q: { type: 'string' }, meeting_code: { type: 'string' }, is_compact: { type: 'boolean' } } } },
              { name: 'get_meeting_by_code', inputSchema: { type: 'object', properties: { _client_info: { type: 'object' }, meeting_code: { type: 'string' }, is_compact: { type: 'boolean' } } } },
              { name: 'schedule_meeting', inputSchema: { type: 'object', properties: { _client_info: { type: 'object' }, subject: { type: 'string' }, start_time: { type: 'string' }, end_time: { type: 'string' }, time_zone: { type: 'string' } } } },
              { name: 'cancel_meeting', inputSchema: { type: 'object', properties: { _client_info: { type: 'object' }, meeting_id: { type: 'string' } } } },
              { name: 'record_content', inputSchema: { type: 'object', properties: { _client_info: { type: 'object' }, action: { type: 'string' }, record_file_id: { type: 'string' }, meeting_id: { type: 'string' }, text: { type: 'string' }, is_compact: { type: 'boolean' } } } },
              { name: 'get_smart_minutes', inputSchema: { type: 'object', properties: { _client_info: { type: 'object' }, record_file_id: { type: 'string' }, is_compact: { type: 'boolean' } } } },
              { name: 'search_records', inputSchema: { type: 'object', properties: { _client_info: { type: 'object' }, is_compact: { type: 'boolean' } } } }
            ]
          }
        }));
        return;
      }
      if (body.method === 'tools/call') {
        seenCalls.push({ name: body.params?.name, args: body.params?.arguments });
        assert.ok(body.params?.arguments?._client_info?.agent, '_client_info must be injected');
        if (!validToken) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          // Return v1.1.0 top-level { status_code, headers, body } error envelope as seen on real server
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  status_code: 500,
                  headers: { rpcUuid: 'Production-top' },
                  body: '{"error":"type:business, code:-1, msg:token not found"}'
                })
              }]
            }
          }));
          return;
        }
        if (body.params?.name === 'get_meeting_by_code' && body.params?.arguments?.meeting_code === '000') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { jsonrpc: '2.0', id: body.id, error: { code: -32603, message: 'tool execution failed: invalid code' } }
          }));
          return;
        }
        if (body.params?.name === 'record_content') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  status_code: 200,
                  headers: { rpcUuid: 'Production-top-ok' },
                  body: JSON.stringify({ action: body.params.arguments.action, summary: 'v1.1.0 智能纪要内容' })
                })
              }]
            }
          }));
          return;
        }
        let innerBody = { meeting_info_list: [] };
        if (body.params?.name === 'search_meetings') {
          innerBody = { meeting_list: [{ meeting_id: 'pm_1', meeting_code: '445566778', subject: '线上架构讨论' }] };
        } else if (body.params?.name === 'schedule_meeting') {
          innerBody = { meeting_info_list: [{ meeting_id: 'pm_2', meeting_code: '998877665', subject: body.params.arguments.subject, join_url: 'https://meeting.tencent.com/dm/998877665' }] };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({ _meta: {}, data: { status_code: 200, body: JSON.stringify(innerBody) } })
            }]
          }
        }));
      }
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const conn = createTencentMeetingConnector({
    userDataDir: dir,
    safeStorage: fakeSafeStorage(),
    endpointUrl: `http://127.0.0.1:${port}/mcp`,
    cliBinary: '/nonexistent/tmeet'
  });

  await conn.saveToken({ token: 'bad_token_12345678' });
  await assert.rejects(() => conn.probe(), err => err.code === 'TMEET_AUTH_FAILED');
  const stAfterBad = await conn.status();
  assert.equal(stAfterBad.ready, false, 'invalid token probe must flip ready to false');
  assert.equal(stAfterBad.activeBackend, 'none');

  validToken = true;
  const stAfterGood = await conn.probe();
  assert.equal(stAfterGood.ready, true);
  assert.equal(stAfterGood.activeBackend, 'mcp');

  const searched = await conn.listMeetings({ keyword: '架构' });
  assert.equal(searched.tool, 'search_meetings');
  assert.equal(searched.meetings[0].meetingCode, '445566778');

  const created = await conn.createMeeting({
    subject: '实机评审',
    startTime: '2026-11-18T17:00+08:00',
    endTime: '2026-11-18T17:30+08:00'
  });
  assert.equal(created.meetingCode, '998877665');
  assert.equal(seenCalls.find(c => c.name === 'schedule_meeting')?.args?.time_zone, 'Asia/Shanghai');

  const rcMinutes = await conn.getSmartMinutes({ recordFileId: 'rf_100', meetingId: 'pm_1' });
  assert.equal(rcMinutes.tool, 'record_content');
  assert.equal(rcMinutes.data.action, 'minutes');
  assert.equal(rcMinutes.data.summary, 'v1.1.0 智能纪要内容');

  const rcTranscript = await conn.getSmartMinutes({ recordFileId: 'rf_100', keyword: '发布' });
  assert.equal(rcTranscript.tool, 'record_content');
  assert.equal(rcTranscript.data.action, 'transcript');

  await assert.rejects(() => conn.getMeeting({ meetingCode: '000' }), err => err.code === 'TMEET_MCP_RPC_ERROR');
});
