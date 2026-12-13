'use strict';
// Local data only. The service, its files, IPC reply shapes, and SQLite
// projection are real. No model or external account is used.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { UnifiedWorkspaceService, fields } = require('../../src/unified-workspace-service');
const scope = { spaceId: 'personal', scopeRevision: 1 };
async function createFixture() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ob-recall-')));
  const jarvis = { id: 'jarvis', name: '贾维斯', messages: [], memory: { profile: '', journal: [] } };
  const other = { id: 'analyst', name: '分析师', messages: [] };
  const snapshot = { bots: [jarvis, other], hiddenBotIds: [], spaces: [] };
  let service,
    serial = 0;
  const forbidden = () => {
    throw Error('Local search must not run an executor or fetch external history');
  };
  async function open() {
    service = new UnifiedWorkspaceService({
      dir,
      getSnapshot: () => snapshot,
      getBot: ({ botId }) => snapshot.bots.find((b) => b.id === botId),
      bindThreadExecution: ({ executionChoice }) => ({
        schema: 1,
        kind: 'thread-execution',
        choiceId: executionChoice,
        adapterId: executionChoice.split(':').at(-1),
        executorId: executionChoice,
        hostId: 'local',
      }),
      getLegacyMessages: forbidden,
      describeExecution: forbidden,
      execute: forbidden,
      fileOptions: { watch: false },
    });
    await service.files.ready();
    service.state(scope);
  }
  await open();
  const cmd = (action, params) =>
    service.command({ ...scope, action, operationId: 'op-' + ++serial, ...params }).entity;
  const ref = (bot) => service.botReference(scope.spaceId, bot.id);
  function addThread(title, bot = jarvis, project, choice = 'agent:codex', root) {
    return cmd('createThread', {
      title,
      ...(project
        ? {
            primaryProjectId: project.id,
            executionChoice: choice,
            ...(root ? { rootId: root.id } : {}),
            participatingBotRef: bot && ref(bot),
          }
        : { botRef: ref(bot) }),
    });
  }
  function append(thread, ...messages) {
    const id = ++serial;
    service.transcripts.append({
      spaceId: scope.spaceId,
      threadId: thread.id,
      operationId: 'append-' + id,
      messages: messages.map((item, index) => ({
        id: 'm-' + id + '-' + index,
        ts: Date.UTC(2026, 11, 1, 12 + id, index),
        role: index % 2 ? 'bot' : 'user',
        ...(typeof item === 'string' ? { text: item } : item),
      })),
    });
  }
  function update(thread, patch) {
    return service.put(scope.spaceId, 'edit-' + ++serial, { ...fields(thread), ...patch }, thread);
  }
  function vault(thread, inputs, wrongSource = false) {
    const sourceId = 'source-' + thread.id;
    const row = update(thread, {
      importedSession: { schema: 'botstudio.local-vault-session/1', sourceConversationId: sourceId },
    });
    const file = path.join(dir, 'imported-history-v1.sqlite');
    const db = new DatabaseSync(file);
    try {
      db.exec(
        "PRAGMA user_version = 2; CREATE TABLE IF NOT EXISTS history_threads(thread_id TEXT PRIMARY KEY, source_conversation_id TEXT NOT NULL, snapshot TEXT NOT NULL, coverage TEXT NOT NULL, item_count INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS history_items(thread_id TEXT NOT NULL, position INTEGER NOT NULL, role TEXT NOT NULL, body TEXT NOT NULL, timestamp TEXT, truncated INTEGER NOT NULL, message_id TEXT NOT NULL UNIQUE, PRIMARY KEY(thread_id,position)); CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(body,content='history_items', tokenize='trigram case_sensitive 1');"
      );
      db.prepare('INSERT INTO history_threads VALUES (?,?,?,?,?)').run(
        row.id,
        wrongSource ? 'other' : sourceId,
        'snapshot',
        'projected',
        inputs.length
      );
      inputs.forEach((text, index) =>
        db.prepare('INSERT INTO history_items VALUES (?,?,?,?,?,?,?)').run(
          row.id,
          index,
          index % 2 ? 'assistant' : 'user',
          text,
          '2026-12-08T11:00:00.000Z',
          0,
          'vault-history-' +
            createHash('sha256')
              .update(row.id + ':' + index)
              .digest('hex')
              .slice(0, 40)
        )
      );
      db.exec("INSERT INTO history_fts(history_fts) VALUES ('rebuild')");
    } finally {
      db.close();
      fs.chmodSync(file, 0o600);
    }
    return row;
  }
  return {
    dir,
    jarvis,
    other,
    snapshot,
    get service() {
      return service;
    },
    cmd,
    addThread,
    append,
    update,
    vault,
    project: (name) => cmd('createProject', { name }),
    ref,
    scope,
    query: (query, thread, extra = {}) =>
      service.recallConversations({
        ...scope,
        ...(thread ? { threadId: thread.id } : { botId: jarvis.id }),
        query,
        ...extra,
      }),
    async restart() {
      await service.close();
      await open();
    },
    async close() {
      await service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
module.exports = { createFixture };
