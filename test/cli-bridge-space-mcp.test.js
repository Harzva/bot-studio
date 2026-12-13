'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { CliBridge } = require('../src/cli-bridge');
const { createOpenBotMcpServer } = require('../src/cli-bridge-mcp');
const { ExternalExecutor } = require('../src/external-executor');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { createBotKnowledge } = require('../src/bot-knowledge');
const { Config } = require('../src/config');

const opts = { timeout: 25000 };

async function createSpaceFixture(t, { withOrg = true, withKnowledge = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-space-mcp-'));
  fs.chmodSync(home, 0o700);
  let org = null;
  let kb = null;
  let mcpClient = null;
  let mcpServer = null;
  let bridge = null;
  t.after(async () => {
    try { if (mcpClient) await mcpClient.close(); } catch (_) {}
    try { if (mcpServer) await mcpServer.close(); } catch (_) {}
    try { if (bridge) await bridge.close(); } catch (_) {}
    try { if (org) await org.close(); } catch (_) {}
    try { if (kb) kb.close(); } catch (_) {}
    fs.rmSync(home, { recursive: true, force: true });
  });
  const state = {
    version: 6,
    primaryBotId: 'b1',
    activeId: 'b1',
    botMode: 'space',
    activeSpaceId: 'space-other-ui',
    bots: [
      {
        id: 'b1',
        name: 'Lily',
        providerId: 'p1',
        model: 'deepseek-flash',
        harness: 'dsh',
        avatar: 'orbit',
        color: '#4169d8',
        executionLocation: 'local',
        messages: [],
        memory: { profile: '', journal: [] },
        files: [],
        skills: [],
      },
      {
        id: 'b2',
        name: 'CodeBot',
        providerId: 'p1',
        model: 'deepseek-flash',
        harness: 'dsh',
        avatar: 'peek',
        color: '#15713a',
        executionLocation: 'local',
        messages: [],
        memory: { profile: '', journal: [] },
        files: [],
        skills: [],
      },
      {
        id: 'b3',
        name: 'OutsiderBot',
        providerId: 'p1',
        model: 'deepseek-flash',
        harness: 'dsh',
        avatar: 'spark',
        color: '#b4232d',
        executionLocation: 'local',
        messages: [],
        memory: { profile: '', journal: [] },
        files: [],
        skills: [],
      },
    ],
  };

  let alphaSpaceId = null;
  if (withOrg) {
    const orgHome = path.join(home, 'org-workspaces');
    fs.mkdirSync(orgHome, { recursive: true, mode: 0o700 });
    org = await openOrgWorkspaceService({
      home: orgHome,
      getBots: () => state.bots,
      getPrimaryBotId: () => state.primaryBotId,
      runText: async ({ bot, messages }) => {
        const lastUser = [...messages].reverse().find(m => m.role === 'user');
        return {
          text: `ORG_REPLY(${bot.id}): ${lastUser?.content || ''}`,
          usage: { input_tokens: 4, output_tokens: 6, total_tokens: 10 },
        };
      },
    });
    const orgState = org.createSpace({
      name: 'Alpha 研发空间',
      leaderBotId: 'b1',
      memberBotIds: ['b1', 'b2'],
    });
    alphaSpaceId = orgState.spaces[0].id;
  }

  const wikiIds = {};
  if (withKnowledge) {
    kb = createBotKnowledge({ file: path.join(home, 'knowledge.sqlite') });
    const pShared = kb.command({ spaceId: 'personal', botId: 'b1' }, {
      action: 'save',
      library: 'shared',
      kind: 'knowledge',
      title: 'Personal Runbook',
      body: 'Personal shared guide body.',
      source: 'local:personal.md',
      status: 'published',
    });
    wikiIds.personalShared = pShared.entry.id;

    kb.command({ spaceId: 'personal', botId: 'b1' }, {
      action: 'save',
      library: 'bot',
      kind: 'knowledge',
      title: 'Personal Bot Private Secret Note',
      body: 'Private bot note must never appear in space knowledge.',
      status: 'published',
    });

    if (alphaSpaceId) {
      const orgShared = kb.command({ spaceId: alphaSpaceId, botId: 'b1' }, {
        action: 'save',
        library: 'shared',
        kind: 'knowledge',
        title: 'Alpha Architecture Spec',
        body: 'Alpha space shared architecture specification details.',
        source: 'docs/alpha-arch.md',
        status: 'published',
      });
      wikiIds.alphaShared = orgShared.entry.id;

      kb.command({ spaceId: alphaSpaceId, botId: 'b1' }, {
        action: 'save',
        library: 'shared',
        kind: 'knowledge',
        title: 'Alpha Draft Note',
        body: 'Unpublished draft must stay hidden.',
        status: 'draft',
      });
    }
  }

  class ScriptedExecutor extends ExternalExecutor {
    constructor(execOpts) {
      super({
        ...execOpts,
        runAgentTools: async runOpts => {
          const userMsg = [...(runOpts.messages || [])].reverse().find(m => m.role === 'user');
          const content = typeof userMsg?.content === 'string' ? userMsg.content : (userMsg?.text || '');
          return {
            text: `EXEC_RESULT(${runOpts.botId || runOpts.bot?.id || 'bot'}): ${content}`,
            stop: 'done',
            usage: { total_tokens: 11 },
            steps: 1,
          };
        },
      });
    }
  }

  const spacesHost = {
    getOrgService: async () => org,
    knowledge: async ({ spaceId, query, id }) => {
      if (!kb) return id !== undefined ? { page: null } : { pages: [] };
      if (spaceId !== 'personal' && !org?.state()?.spaces?.some(s => s.id === spaceId)) {
        throw Object.assign(new Error(`空间 ${spaceId} 不存在`), { code: 'SPACE_NOT_FOUND', httpStatus: 404 });
      }
      const scope = { spaceId, botId: 'b1' };
      if (id !== undefined) return kb.wikiRead(scope, { id, sharedOnly: true });
      const q = typeof query === 'string' ? query.trim() : '';
      if (q) {
        const res = kb.wikiRead(scope, { query: q, sharedOnly: true });
        const listed = kb.command(scope, { action: 'list', library: 'shared', query: q });
        const byId = new Map((listed?.entries || []).map(e => [e.id, e]));
        return {
          pages: (res.pages || []).map(p => {
            const full = byId.get(p.id);
            return {
              id: p.id,
              title: p.title,
              revision: p.revision,
              updatedAt: null,
              excerpt: full?.body ? full.body.slice(0, 120) : '',
              ...(full?.source ? { source: full.source } : {}),
            };
          }),
        };
      }
      const listed = kb.command(scope, { action: 'list', library: 'shared', query: '' });
      return {
        pages: (listed?.entries || [])
          .filter(e => e.status === 'published' && !e.wikiBlocked)
          .map(e => ({
            id: e.id,
            title: e.title,
            revision: e.revision,
            updatedAt: null,
            excerpt: e.body.slice(0, 120),
            ...(e.source ? { source: e.source } : {}),
          })),
      };
    },
  };

  const grants = [];
  const cfg = new Config(home);
  cfg.upsertProfile({ id: 'p1', baseUrl: 'http://127.0.0.1:1/v1', model: 'deepseek-flash', apiKey: 'fixture-only-key' });
  bridge = new CliBridge({
    home,
    getState: () => state,
    config: cfg,
    availabilityForBot: () => '',
    loadExecutor: () => ScriptedExecutor,
    grantAuthorizations: () => grants,
    spaces: spacesHost,
  });
  const status = await bridge.start();
  const token = fs.readFileSync(path.join(home, 'cli-bridge', 'token'), 'utf8').trim();
  const clientFacade = {
    call: async (method, route, body, callOpts = {}) => {
      const response = await fetch(`http://127.0.0.1:${status.port}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(callOpts.headers || {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(callOpts.timeoutMs || 10000),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw Object.assign(new Error(payload?.message || 'request failed'), { code: payload?.code, httpStatus: response.status });
      }
      return payload;
    },
  };
  mcpServer = createOpenBotMcpServer({ client: clientFacade });
  mcpClient = new Client({ name: 'space-mcp-test', version: '0.1.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcpServer.connect(st), mcpClient.connect(ct)]);

  return { home, state, cfg, org, alphaSpaceId, kb, wikiIds, grants, bridge, status, token, mcpClient, spacesHost, ScriptedExecutor };
}

test('spaces HTTP routes enforce owner-only access and 404 on unknown explicit spaceId', opts, async t => {
  const f = await createSpaceFixture(t);
  const grantSecret = 'obsvc_' + 'g'.repeat(40);
  f.grants.push({
    grantId: 'grant-1',
    botId: 'b1',
    scopes: ['bot:read', 'bot:invoke', 'bot:cancel'],
    tokenHash: createHash('sha256').update(grantSecret).digest('hex'),
  });

  const endpoints = [
    ['GET', '/v1/spaces'],
    ['GET', '/v1/spaces/personal'],
    ['GET', '/v1/spaces/personal/messages'],
    ['POST', '/v1/spaces/personal/messages', { text: 'hi', requestId: randomUUID() }],
    ['POST', '/v1/spaces/personal/dispatch', { bot: 'b1', text: 'hi' }],
    ['GET', '/v1/spaces/personal/knowledge/search?q=test'],
    ['GET', `/v1/spaces/personal/knowledge/pages/${f.wikiIds.personalShared}`],
  ];

  // Unauthenticated -> 401
  const unauth = await fetch(`http://127.0.0.1:${f.status.port}/v1/spaces`);
  assert.equal(unauth.status, 401);

  // Grant token -> 403 CLI_SCOPE_DENIED on every /v1/spaces* route
  for (const [method, route, body] of endpoints) {
    const res = await fetch(`http://127.0.0.1:${f.status.port}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${grantSecret}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(res.status, 403, `grant must be denied on ${method} ${route}`);
    const payload = await res.json();
    assert.equal(payload.code, 'CLI_SCOPE_DENIED');
  }

  // Mika callback token -> 403 CLI_SCOPE_DENIED
  const mikaToken = f.bridge.mikaCallbackToken;
  const mikaRes = await fetch(`http://127.0.0.1:${f.status.port}/v1/spaces`, {
    headers: { Authorization: `Bearer ${mikaToken}` },
  });
  assert.equal(mikaRes.status, 403);
  assert.equal((await mikaRes.json()).code, 'CLI_SCOPE_DENIED');

  // Unknown explicit spaceId -> 404 SPACE_NOT_FOUND (never inferred from activeSpaceId)
  for (const [method, route, body] of [
    ['GET', '/v1/spaces/nonexistent-space'],
    ['GET', '/v1/spaces/nonexistent-space/messages'],
    ['POST', '/v1/spaces/nonexistent-space/messages', { text: 'hello', requestId: randomUUID() }],
    ['POST', '/v1/spaces/nonexistent-space/dispatch', { bot: 'b1', text: 'hello' }],
    ['GET', '/v1/spaces/nonexistent-space/knowledge/search?q=test'],
    ['GET', `/v1/spaces/nonexistent-space/knowledge/pages/${f.wikiIds.personalShared}`],
  ]) {
    const res = await fetch(`http://127.0.0.1:${f.status.port}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${f.token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(res.status, 404, `expected 404 for ${method} ${route}`);
    assert.equal((await res.json()).code, 'SPACE_NOT_FOUND');
  }
});

test('personal space persists messages with 0600 mode, 500 cap, secret guard, requestId idempotency, mentions & relabeling', opts, async t => {
  const f = await createSpaceFixture(t, { withOrg: false, withKnowledge: false });
  const client = f.mcpClient;

  // 1. Secret rejection
  for (const secretText of [
    'here is sk-supersecretkey1234567890',
    'x-api-key: my_secret_value_12345',
    '-----BEGIN RSA ' + 'PRIVATE KEY-----\nABC\n-----END RSA PRIVATE KEY-----',
  ]) {
    const errRes = await client.callTool({
      name: 'openbot_space_post',
      arguments: { spaceId: 'personal', text: secretText, requestId: randomUUID() },
    });
    assert.equal(errRes.isError, true);
  }

  // 2. Post with structured mentions & fenced/inline code ignore + callerName
  const req1 = randomUUID();
  const bodyText = 'Hi [@Lily](#member:b1) and [@here](#here)\n```\n[@Fake](#member:b2)\n```\nand inline `[@Inline](#member:b3)`';
  const postRes = await client.callTool({
    name: 'openbot_space_post',
    arguments: { spaceId: 'personal', text: bodyText, requestId: req1, callerName: 'Antigravity' },
  });
  assert.equal(postRes.isError, undefined);
  const postedPayload = postRes.structuredContent;
  assert.equal(postedPayload.view, 'messages');
  assert.equal(postedPayload.posted.seq, 1);
  assert.equal(postedPayload.posted.authorType, 'mcp');
  assert.equal(postedPayload.posted.callerName, 'Antigravity');
  assert.deepEqual(postedPayload.posted.mentions, [
    { kind: 'member', id: 'b1', label: 'Lily' },
    { kind: 'here', id: 'here', label: 'here' },
  ]);
  assert.equal(postedPayload.idempotentReplay, undefined);

  // Verify 0600 file permissions
  const msgFile = path.join(f.home, 'cli-bridge', 'personal-space-messages.json');
  assert.equal(fs.statSync(msgFile).mode & 0o777, 0o600);

  // 3. Idempotent replay vs conflict
  const replayRes = await client.callTool({
    name: 'openbot_space_post',
    arguments: { spaceId: 'personal', text: bodyText, requestId: req1, callerName: 'Antigravity' },
  });
  assert.equal(replayRes.isError, undefined);
  assert.equal(replayRes.structuredContent.idempotentReplay, true);
  assert.equal(replayRes.structuredContent.posted.id, postedPayload.posted.id);

  const conflictRes = await client.callTool({
    name: 'openbot_space_post',
    arguments: { spaceId: 'personal', text: 'different text', requestId: req1, callerName: 'Antigravity' },
  });
  assert.equal(conflictRes.isError, true);
  assert.match(conflictRes.content[0].text, /已用于另一条空间消息/);
  const httpConflict = await fetch(`http://127.0.0.1:${f.status.port}/v1/spaces/personal/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${f.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'different text', requestId: req1, callerName: 'Antigravity' }),
  });
  assert.equal(httpConflict.status, 409);
  assert.equal((await httpConflict.json()).code, 'TASK_REQUEST_CONFLICT');

  // 4. Live-roster relabeling on reads (code blocks remain untouched)
  f.state.bots[0].name = 'Lily-Renamed';
  const readRelabeled = await client.callTool({
    name: 'openbot_space_messages',
    arguments: { spaceId: 'personal', sinceSeq: 0 },
  });
  const msg = readRelabeled.structuredContent.messages[0];
  assert.deepEqual(msg.mentions, [
    { kind: 'member', id: 'b1', label: 'Lily-Renamed' },
    { kind: 'here', id: 'here', label: 'here' },
  ]);
  assert.match(msg.text, /\[@Lily-Renamed\]\(#member:b1\)/);
  assert.match(msg.text, /\[@Fake\]\(#member:b2\)/);
  assert.match(msg.text, /\[@Inline\]\(#member:b3\)/);

  // 5. 500-message cap with monotonic seq
  const storePath = msgFile;
  const existing = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  const bulk = [];
  for (let i = 2; i <= 504; i += 1) {
    bulk.push({
      seq: i,
      id: `bulk_${i}`,
      authorType: 'owner',
      authorId: 'owner',
      authorName: 'Owner',
      text: `msg ${i}`,
      createdAt: 1000 + i,
    });
  }
  existing.messages.push(...bulk);
  existing.nextSeq = 505;
  fs.writeFileSync(storePath, JSON.stringify(existing), { mode: 0o600 });

  const capPost = await client.callTool({
    name: 'openbot_space_post',
    arguments: { spaceId: 'personal', text: 'msg 505', requestId: randomUUID() },
  });
  assert.equal(capPost.structuredContent.posted.seq, 505);
  assert.equal(capPost.structuredContent.posted.authorType, 'owner');
  const afterFile = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  assert.equal(afterFile.messages.length, 500);
  assert.equal(afterFile.messages[0].seq, 6);
  assert.equal(afterFile.messages.at(-1).seq, 505);
});

test('long-polling openbot_space_messages wakes immediately on new message', opts, async t => {
  const f = await createSpaceFixture(t, { withOrg: false, withKnowledge: false });
  const client = f.mcpClient;

  const startedAt = Date.now();
  const waitPromise = client.callTool({
    name: 'openbot_space_messages',
    arguments: { spaceId: 'personal', sinceSeq: 0, waitSeconds: 10 },
  });

  setTimeout(async () => {
    await client.callTool({
      name: 'openbot_space_post',
      arguments: { spaceId: 'personal', text: 'wake up now', requestId: randomUUID() },
    });
  }, 80);

  const waitRes = await waitPromise;
  const elapsed = Date.now() - startedAt;
  assert.equal(waitRes.isError, undefined);
  assert.ok(elapsed < 4000, `long-poll should wake immediately, took ${elapsed}ms`);
  assert.equal(waitRes.structuredContent.messages.length, 1);
  assert.equal(waitRes.structuredContent.messages[0].text, 'wake up now');
  assert.equal(waitRes.structuredContent.nextSeq, 1);
});

test('org space integrates openbot_spaces, overview, post/send, dispatch isolation, and shared wiki', opts, async t => {
  const f = await createSpaceFixture(t);
  const client = f.mcpClient;
  const alphaId = f.alphaSpaceId;

  // Skin switch propagates uiSkin to space responses
  await client.callTool({ name: 'openbot_ui_skin', arguments: { skin: 'terminal' } });

  // 1. openbot_spaces
  const listed = await client.callTool({ name: 'openbot_spaces', arguments: {} });
  assert.equal(listed.isError, undefined);
  const spacesData = listed.structuredContent;
  assert.equal(spacesData.uiSkin, 'terminal');
  assert.equal(spacesData.total, 2);
  assert.deepEqual(spacesData.spaces.map(s => s.id), ['personal', alphaId]);
  const alphaSummary = spacesData.spaces.find(s => s.id === alphaId);
  assert.equal(alphaSummary.kind, 'org');
  assert.equal(alphaSummary.leaderBotId, 'b1');
  assert.equal(alphaSummary.memberCount, 2);
  assert.equal(alphaSummary.wikiCount, 1);

  const filtered = await client.callTool({
    name: 'openbot_spaces',
    arguments: { query: 'Alpha', includePersonal: false },
  });
  assert.equal(filtered.structuredContent.spaces.length, 1);
  assert.equal(filtered.structuredContent.spaces[0].id, alphaId);

  // 2. openbot_space_overview
  const overview = await client.callTool({
    name: 'openbot_space_overview',
    arguments: { spaceId: alphaId },
  });
  assert.equal(overview.isError, undefined);
  const ov = overview.structuredContent;
  assert.equal(ov.view, 'overview');
  assert.equal(ov.uiSkin, 'terminal');
  assert.equal(ov.space.id, alphaId);
  assert.equal(ov.members.length, 2);
  assert.equal(ov.members.find(m => m.id === 'b1').role, 'leader');
  assert.equal(ov.members.find(m => m.id === 'b2').role, 'member');
  assert.equal(ov.wiki.length, 1);
  assert.equal(ov.wiki[0].id, f.wikiIds.alphaShared);

  // 3. openbot_space_post without targetBot (org.postMessage) + idempotent replay
  const msgReq1 = randomUUID();
  const postOrg1 = await client.callTool({
    name: 'openbot_space_post',
    arguments: { spaceId: alphaId, text: 'Standup update for [@CodeBot](#member:b2)', requestId: msgReq1, callerName: 'Codex' },
  });
  assert.equal(postOrg1.isError, undefined);
  assert.equal(postOrg1.structuredContent.posted.authorType, 'mcp');
  assert.equal(postOrg1.structuredContent.posted.callerName, 'Codex');
  assert.deepEqual(postOrg1.structuredContent.posted.mentions, [{ kind: 'member', id: 'b2', label: 'CodeBot' }]);

  const replayOrg1 = await client.callTool({
    name: 'openbot_space_post',
    arguments: { spaceId: alphaId, text: 'Standup update for [@CodeBot](#member:b2)', requestId: msgReq1, callerName: 'Codex' },
  });
  assert.equal(replayOrg1.structuredContent.idempotentReplay, true);

  // Non-member targetBot rejected
  const nonMemberPost = await client.callTool({
    name: 'openbot_space_post',
    arguments: { spaceId: alphaId, text: 'ping outsider', requestId: randomUUID(), targetBot: 'b3' },
  });
  assert.equal(nonMemberPost.isError, true);

  // 4. openbot_space_post WITH valid member targetBot (org.send -> async bot reply)
  const msgReq2 = randomUUID();
  const beforeSeq = postOrg1.structuredContent.nextSeq;
  const postOrg2 = await client.callTool({
    name: 'openbot_space_post',
    arguments: { spaceId: alphaId, text: '请帮我核查构建状态', requestId: msgReq2, targetBot: 'CodeBot', callerName: 'Codex' },
  });
  assert.equal(postOrg2.isError, undefined);

  // Wait until Bot reply appears via openbot_space_messages
  let allNew = [];
  for (let i = 0; i < 15; i += 1) {
    const polled = await client.callTool({
      name: 'openbot_space_messages',
      arguments: { spaceId: alphaId, sinceSeq: beforeSeq, waitSeconds: 2 },
    });
    allNew = polled.structuredContent.messages;
    if (allNew.some(m => m.authorType === 'bot' && m.authorId === 'b2')) break;
  }
  const botReply = allNew.find(m => m.authorType === 'bot' && m.authorId === 'b2');
  assert.ok(botReply, 'org.send must produce bot reply in space group chat');
  assert.match(botReply.text, /ORG_REPLY\(b2\):/);

  // 5. openbot_space_dispatch membership guard + spaceId isolation across overview/tasks
  const badDispatch = await client.callTool({
    name: 'openbot_space_dispatch',
    arguments: { spaceId: alphaId, bot: 'OutsiderBot', text: 'should fail' },
  });
  assert.equal(badDispatch.isError, true);

  const syncDispatch = await client.callTool({
    name: 'openbot_space_dispatch',
    arguments: { spaceId: alphaId, bot: 'Lily', text: 'alpha sync task' },
  });
  assert.equal(syncDispatch.isError, undefined);
  assert.equal(syncDispatch.structuredContent.view, 'tasks');
  assert.equal(syncDispatch.structuredContent.task.spaceId, alphaId);
  assert.equal(syncDispatch.structuredContent.task.status, 'completed');
  assert.match(syncDispatch.structuredContent.task.result.text, /EXEC_RESULT.*alpha sync task/);

  const asyncReq = randomUUID();
  const asyncDispatch = await client.callTool({
    name: 'openbot_space_dispatch',
    arguments: { spaceId: alphaId, bot: 'CodeBot', text: 'alpha async task', requestId: asyncReq },
  });
  assert.equal(asyncDispatch.isError, undefined);
  assert.equal(asyncDispatch.structuredContent.task.spaceId, alphaId);

  // Personal overview must NOT contain alpha tasks
  const personalOverview = await client.callTool({
    name: 'openbot_space_overview',
    arguments: { spaceId: 'personal' },
  });
  assert.equal(personalOverview.structuredContent.tasks.some(x => x.spaceId === alphaId), false);

  // 6. Space Knowledge isolation (personal vs org space; shared+published only)
  const alphaSearch = await client.callTool({
    name: 'openbot_space_knowledge_search',
    arguments: { spaceId: alphaId, query: '' },
  });
  assert.equal(alphaSearch.structuredContent.view, 'wiki');
  assert.deepEqual(alphaSearch.structuredContent.pages.map(p => p.id), [f.wikiIds.alphaShared]);

  const alphaRead = await client.callTool({
    name: 'openbot_space_knowledge_read',
    arguments: { spaceId: alphaId, id: f.wikiIds.alphaShared },
  });
  assert.equal(alphaRead.structuredContent.view, 'wiki');
  assert.equal(alphaRead.structuredContent.page.title, 'Alpha Architecture Spec');

  // Reading personal page inside org space must return page: null (strict space isolation)
  const crossRead = await client.callTool({
    name: 'openbot_space_knowledge_read',
    arguments: { spaceId: alphaId, id: f.wikiIds.personalShared },
  });
  assert.equal(crossRead.structuredContent.page, null);

  // 7. Verify persisted spaceId survives CliBridge restart
  await f.bridge.close();
  const restarted = new CliBridge({
    home: f.home,
    getState: () => f.state,
    config: f.cfg,
    availabilityForBot: () => '',
    loadExecutor: () => f.ScriptedExecutor,
    spaces: f.spacesHost,
  });
  await restarted.start();
  t.after(() => restarted.close());
  assert.equal(restarted.task(syncDispatch.structuredContent.task.id).spaceId, alphaId);
  assert.equal(restarted.task(asyncDispatch.structuredContent.task.id).spaceId, alphaId);
  assert.equal(restarted.tasks({ spaceId: alphaId }).length, 2);
  assert.equal(restarted.tasks({ spaceId: 'personal' }).length, 0);
});

test('MCP space tools validate schemas and expose exact annotations and _meta.ui', opts, async t => {
  let calls = 0;
  const server = createOpenBotMcpServer({
    client: {
      call: async () => {
        calls += 1;
        return {};
      },
    },
  });
  const client = new Client({ name: 'space-schema-test', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  t.after(async () => { await client.close(); await server.close(); });

  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));

  assert.equal(byName.openbot_spaces._meta, undefined);
  for (const uiTool of [
    'openbot_space_overview',
    'openbot_space_messages',
    'openbot_space_post',
    'openbot_space_dispatch',
    'openbot_space_knowledge_search',
    'openbot_space_knowledge_read',
  ]) {
    assert.deepEqual(byName[uiTool]._meta, { ui: { resourceUri: 'ui://openbot/space-workspace' } });
  }

  for (const roTool of [
    'openbot_spaces',
    'openbot_space_overview',
    'openbot_space_messages',
    'openbot_space_knowledge_search',
    'openbot_space_knowledge_read',
  ]) {
    assert.equal(byName[roTool].annotations?.readOnlyHint, true);
    assert.equal(byName[roTool].annotations?.destructiveHint, false);
  }
  assert.equal(byName.openbot_space_post.annotations?.readOnlyHint, false);
  assert.equal(byName.openbot_space_post.annotations?.idempotentHint, true);
  assert.equal(byName.openbot_space_dispatch.annotations?.readOnlyHint, false);
  assert.equal(byName.openbot_space_dispatch.annotations?.destructiveHint, true);

  // Strict schema checks reject bad args before hitting bridge
  for (const [name, args] of [
    ['openbot_spaces', { limit: 51 }],
    ['openbot_spaces', { extra: 1 }],
    ['openbot_space_overview', { spaceId: '../escape' }],
    ['openbot_space_messages', { spaceId: 'personal', waitSeconds: 31 }],
    ['openbot_space_post', { spaceId: 'personal', text: 'hi', requestId: 'not-uuid' }],
    ['openbot_space_dispatch', { spaceId: 'personal', bot: 'Lily', text: 'x', accessMode: 'read-only' }],
    ['openbot_space_dispatch', { spaceId: 'personal', bot: 'Lily', text: 'x', requestId: randomUUID(), waitSeconds: 5 }],
    ['openbot_space_knowledge_read', { spaceId: 'personal', id: '../secret' }],
  ]) {
    const res = await client.callTool({ name, arguments: args });
    assert.equal(res.isError, true, `${name} should reject ${JSON.stringify(args)}`);
  }
  assert.equal(calls, 0);
});
