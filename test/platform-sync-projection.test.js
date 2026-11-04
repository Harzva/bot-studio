'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createPlatformSyncProjection } = require('../src/platform-sync-projection');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');

const PERSONAL = { spaceId: 'personal', scopeRevision: 0 };
const TEAM = { spaceId: 'team', scopeRevision: 0 };
const FIXTURE_SECRETS = [
  'KEY_SENTINEL', 'FILE_SENTINEL', 'WORKDIR_SENTINEL', 'TEAM_SENTINEL', 'RESULT_POINTER_SENTINEL',
  'TASK_PROMPT_SENTINEL', 'TASK_OUTPUT_SENTINEL', 'TRACE_SENTINEL', 'FILE_CARD_SENTINEL', 'DRAFT_SENTINEL',
  'COMPACTION_SENTINEL', 'BOT_RELAY_SENTINEL', 'MEMORY_SENTINEL', 'REMOTE_SENTINEL', 'PARTIAL_SENTINEL',
];

test('projects personal transcript data through the real workspace, preserving distinct legacy anchors across append and restart', { timeout: 6000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-platform-projection-'));
  const state = { bots: [
    { id: 'local-bot', name: 'Local Bot', description: 'Description', persona: 'Persona', avatar: 'orbit',
      apiKey: 'KEY_SENTINEL', files: [{ content: 'FILE_SENTINEL' }], memory: { profile: 'MEMORY_SENTINEL' },
      workspaceBinding: { cwd: '/WORKDIR_SENTINEL' }, messages: [
        { role: 'user', text: 'Repeated phrase', ts: 1, appObservation: { captureId: 'FILE_SENTINEL' } },
        { role: 'user', text: 'Repeated phrase', ts: 1, appObservation: { captureId: 'FILE_SENTINEL' } },
        { id: 'legacy-native-message', role: 'bot', text: 'Legacy reply', ts: 2, trace: 'TRACE_SENTINEL' },
        { id: 'file-card', role: 'bot', kind: 'file-card', text: 'FILE_CARD_SENTINEL', ts: 3, fileView: { name: 'FILE_SENTINEL' } },
        { id: 'partial', role: 'bot', stopped: true, text: 'PARTIAL_SENTINEL', ts: 3 },
      ] },
    { id: 'remote-bot', name: 'REMOTE_SENTINEL', executionLocation: 'remote', messages: [] },
  ] };
  const tasks = [
    { id: 'legacy-task', botId: 'local-bot', title: 'Local task', status: 'done', createdAt: 2, startedAt: 3, endedAt: 5,
      summary: 'Safe summary', instruction: 'TASK_PROMPT_SENTINEL', output: 'TASK_OUTPUT_SENTINEL',
      cwd: '/WORKDIR_SENTINEL', attach: ['FILE_SENTINEL'] },
    { id: 'scoped-task', botId: 'local-bot', title: 'TEAM_SENTINEL', spaceId: 'team', status: 'done', createdAt: 2 },
    { id: 'remote-task', botId: 'remote-bot', title: 'REMOTE_SENTINEL', status: 'done', createdAt: 2 },
  ];
  const snapshot = { ...state, legacyTasks: tasks, spaces: [{ id: 'team', name: 'Team', memberBotIds: ['local-bot'] }],
    instances: [{ id: 'team-instance', instanceId: 'team-instance', spaceId: 'team', botId: 'local-bot' }] };
  let workspace;
  const opts = { dir, startupSpaceIds: [], fileOptions: { watch: false }, getSnapshot: () => snapshot,
    getBot: ({ botId }) => state.bots.find(bot => bot.id === botId),
    getLegacyMessages: ({ spaceId, thread }) => spaceId === 'personal' ? state.bots.find(bot => bot.id === thread.navigation.botId)?.messages || [] : [],
    describeExecution: () => { assert.fail('Projection invoked execution discovery'); },
    execute: () => { assert.fail('Projection invoked execution'); } };
  function startWorkspace() { workspace = new UnifiedWorkspaceService(opts); }
  startWorkspace();
  t.after(async () => { await workspace.close(); fs.rmSync(dir, { recursive: true }); });
  workspace.state(PERSONAL);
  workspace.state(TEAM);
  const scopeBot = scope => workspace.botReference(scope.spaceId, 'local-bot');
  const thread = workspace.command({ ...PERSONAL, action: 'createThread', operationId: 'personal-thread',
    title: 'Unified chat', botRef: scopeBot(PERSONAL) }).entity;
  workspace.command({ ...PERSONAL, action: 'createTask', operationId: 'unified-task',
    goal: 'Unified task', ownerBotRef: scopeBot(PERSONAL) });
  const other = workspace.command({ ...TEAM, action: 'createThread', operationId: 'team-thread',
    title: 'TEAM_SENTINEL', botRef: scopeBot(TEAM) }).entity;
  workspace.transcripts.append({ ...PERSONAL, threadId: thread.id, operationId: 'personal-message-fixture', messages: [
    { id: 'unified-user', role: 'user', text: 'Unified question', ts: 4, attachment: { content: 'FILE_SENTINEL' } },
    { id: 'unified-bot', role: 'bot', text: 'Unified answer', ts: 5 },
    { id: 'unified-pointer', role: 'bot', text: 'RESULT_POINTER_SENTINEL', ts: 6,
      resultRef: { threadId: other.id, messageId: 'team-message', runId: 'team-run' } },
    { id: 'unified-compaction', role: 'user', text: 'COMPACTION_SENTINEL', ts: 7, kind: 'compaction' },
    { id: 'unified-relay', role: 'user', text: 'BOT_RELAY_SENTINEL', ts: 8, kind: 'bot-message' },
  ] });
  workspace.transcripts.saveDraft({ ...PERSONAL, threadId: thread.id, operationId: 'draft-fixture', draft: { text: 'DRAFT_SENTINEL' } });
  workspace.transcripts.append({ ...TEAM, threadId: other.id, operationId: 'team-message-fixture',
    messages: [{ id: 'team-message', role: 'user', text: 'TEAM_SENTINEL', ts: 4 }] });
  const namespace = randomUUID();
  const project = createPlatformSyncProjection({ getState: () => state, getTasks: () => tasks, getUnifiedService: () => workspace,
    getAppearance: () => ({ theme: 'dark', language: 'system', chatFontSize: 16, apiKey: 'KEY_SENTINEL', cwd: '/WORKDIR_SENTINEL' }) });
  const first = await project({ namespace });
  const repeated = first.filter(row => row.kind === 'message' && row.payload.text === 'Repeated phrase');
  assert.equal(repeated.length, 2);
  assert.notEqual(repeated[0].id, repeated[1].id);
  assert.deepEqual(first.filter(row => row.kind === 'setting').map(row => row.payload),
    [{ key: 'theme', value: 'dark' }, { key: 'language', value: 'system' }, { key: 'chatFontSize', value: 16 }]);
  const bot = first.find(row => row.kind === 'bot');
  assert.deepEqual(bot.payload, { name: 'Local Bot', description: 'Description', persona: 'Persona', avatarId: 'orbit' });
  const chats = first.filter(row => row.kind === 'chat');
  assert.deepEqual(chats.map(row => row.payload.title), ['Local Bot', 'Unified chat']);
  assert.ok(chats.every(row => row.payload.botId === bot.id));
  assert.deepEqual(first.filter(row => row.kind === 'message').map(row => row.payload.text),
    ['Repeated phrase', 'Repeated phrase', 'Legacy reply', 'Unified question', 'Unified answer']);
  assert.deepEqual(first.filter(row => row.kind === 'task').map(row => [row.payload.title, row.payload.status]),
    [['Local task', 'completed'], ['Unified task', 'queued']]);
  assert.deepEqual(first.find(row => row.payload.title === 'Local task').payload, {
    title: 'Local task', status: 'completed', createdAt: 2, updatedAt: 5, botId: bot.id, summary: 'Safe summary',
  });
  assert.ok(first.every(record => record.id.length <= 160));
  const serialized = JSON.stringify(first);
  for (const sentinel of FIXTURE_SECRETS) assert.ok(!serialized.includes(sentinel), sentinel);

  state.bots[0].messages.push({ role: 'user', text: 'New legacy message', ts: 6 });
  await workspace.close();
  startWorkspace();
  const second = await project({ namespace });
  assert.deepEqual(second.filter(row => row.payload.text === 'Repeated phrase'), repeated);
  assert.equal(second.filter(row => row.payload.text === 'New legacy message').length, 1);
  const changedNamespace = await project({ namespace: randomUUID() });
  assert.notEqual(changedNamespace.find(row => row.kind === 'bot').id, bot.id);
  assert.deepEqual(changedNamespace.filter(row => row.kind === 'setting'), first.filter(row => row.kind === 'setting'));
});

test('does not read other categories; fallback requires preserved IDs and rejects oversize instead of truncating', async () => {
  const namespace = randomUUID();
  const settings = createPlatformSyncProjection({ namespace, getAppearance: () => ({ theme: 'system' }),
    getState: () => assert.fail('Read Bot state for settings-only sync'),
    getUnifiedService: () => assert.fail('Read workspace for settings-only sync'),
    getTasks: () => assert.fail('Read tasks for settings-only sync') });
  assert.deepEqual(await settings({ kinds: ['setting'] }), [{ kind: 'setting', id: 'theme', payload: { key: 'theme', value: 'system' } }]);

  const bot = { id: 'bot', name: 'Fallback', avatar: '/FILE_SENTINEL', messages: [{ id: 'native', role: 'user', text: 'Plain', ts: 1 }] };
  const fallback = createPlatformSyncProjection({ namespace, getState: () => ({ bots: [bot] }) });
  const records = await fallback({ kinds: ['chat', 'message', 'bot'] });
  assert.deepEqual(records.map(row => row.kind), ['bot', 'chat', 'message']);
  assert.deepEqual(records[0].payload, { name: 'Fallback' });
  assert.deepEqual(await fallback({ kinds: ['chat', 'message', 'bot'] }), records);
  bot.messages[0].text = 'x'.repeat(48_001);
  await assert.rejects(fallback({ kinds: ['message'] }), { code: 'SYNC_PROJECTION_INVALID_RECORD' });
  delete bot.messages[0].id;
  await assert.rejects(fallback({ kinds: ['message'] }), { code: 'SYNC_PROJECTION_UNANCHORED' });
});
