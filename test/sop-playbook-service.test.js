'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  SCHEMA,
  FILE_NAME,
  createSopPlaybookService,
  formatSopRunPrompt
} = require('../src/sop-playbook-service');

function mkHome(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-sop-')));
  const home = path.join(dir, 'sop-playbooks');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, home };
}

const sampleRef = {
  botId: 'bot_writer',
  taskId: 'task_123',
  runId: 'bsvc_run_123',
  messageId: 'msg_123',
  file: 'weekly-summary.md',
  fileSha256: 'a'.repeat(64)
};

test('persists inert SOP playbooks atomically with 0600 permissions and idempotent delivery upsert', t => {
  const { home } = mkHome(t);
  const service = createSopPlaybookService({ home });

  const created = service.saveFromDelivery({
    title: '周报汇总标准流程',
    rolePrompt: '保持结构清晰，先给结论再给数据依据。',
    steps: ['收集本周各团队进展', '核对关键指标变化', '生成 Markdown 周报'],
    sourceDeliveryRef: sampleRef
  });
  assert.equal(created.ok, true);
  assert.equal(created.reused, false);
  assert.equal(created.revision, 1);

  const filePath = path.join(home, FILE_NAME);
  assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(raw.schema, SCHEMA);
  assert.equal(raw.playbooks.length, 1);

  // Saving the same botId + runId updates idempotently without duplicating
  const updated = service.saveFromDelivery({
    title: '周报汇总标准流程 v2',
    rolePrompt: '保持精简。',
    steps: ['收集进展', '生成周报'],
    sourceDeliveryRef: sampleRef
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.reused, true);
  assert.equal(updated.revision, 2);
  assert.equal(service.list().playbooks.length, 1);
  assert.equal(service.list({ botId: 'bot_other' }).playbooks.length, 0);

  const prompt = formatSopRunPrompt(updated.playbook);
  assert.match(prompt, /周报汇总标准流程 v2/);
  assert.match(prompt, /1\. 收集进展/);
  assert.match(prompt, /weekly-summary\.md/);

  const removed = service.remove({ id: updated.playbook.id, expectedRevision: 2 });
  assert.equal(removed.ok, true);
  assert.equal(service.list().playbooks.length, 0);
});

test('strictly rejects checkCommand, shell, command, script, and unknown fields', t => {
  const { home } = mkHome(t);
  const service = createSopPlaybookService({ home });

  for (const forbidden of ['checkCommand', 'command', 'shell', 'script', 'exec', 'unknownField']) {
    assert.throws(() => service.saveFromDelivery({
      title: '禁止命令执行',
      rolePrompt: '',
      steps: ['第一步'],
      sourceDeliveryRef: sampleRef,
      [forbidden]: 'rm -rf /'
    }), { code: 'SOP_PLAYBOOK_INVALID' });
  }
});

test('refuses symlinked storage or overly permissive 0644 file permissions', t => {
  const { dir, home } = mkHome(t);
  const service = createSopPlaybookService({ home });
  service.saveFromDelivery({
    title: '权限校验流程',
    rolePrompt: '',
    steps: ['检查输出'],
    sourceDeliveryRef: sampleRef
  });

  // Broaden file permissions -> fail closed
  const filePath = path.join(home, FILE_NAME);
  fs.chmodSync(filePath, 0o644);
  assert.throws(() => service.list(), { code: 'SOP_PLAYBOOK_STORAGE_INVALID' });

  // Replace file with symlink -> fail closed
  fs.unlinkSync(filePath);
  const decoy = path.join(dir, 'decoy.json');
  fs.writeFileSync(decoy, '{}', { mode: 0o600 });
  fs.symlinkSync(decoy, filePath);
  assert.throws(() => service.list(), { code: 'SOP_PLAYBOOK_SYMLINK_REFUSED' });
});
