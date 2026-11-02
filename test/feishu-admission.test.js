'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validateAdmission, evaluateAdmission, snapshotFromFeishuEvent } = require('../src/channel-admission');
const { FeishuManager } = require('../src/feishu-manager');

const rules = [
  { id: 'mute-lunch', action: 'ignore', match: { chatType: 'group', textContains: '食堂' } },
  { id: 'only-alice', action: 'ignore', match: { senderId: 'ou_bob' } },
  { id: 'ignore-room', action: 'ignore', match: { chatId: 'oc_noisy' } },
];

test('validateAdmission: 默认关闭、规则归一化并拒绝非法输入', () => {
  assert.deepEqual(validateAdmission(undefined), { enabled: false, rules: [] });
  const normalized = validateAdmission({ enabled: true, rules });
  assert.equal(normalized.enabled, true);
  assert.deepEqual(normalized.rules.map(r => r.id), ['mute-lunch', 'only-alice', 'ignore-room']);
  assert.deepEqual(normalized.rules[0].match, { chatType: 'group', textContains: '食堂' });
  assert.throws(() => validateAdmission({ enabled: true, rules: [{ id: 'x', action: 'drop', match: { chatId: 'c' } }] }), /准入动作/);
  assert.throws(() => validateAdmission({ enabled: true, rules: [{ id: '', action: 'pass', match: { chatId: 'c' } }] }));
  assert.throws(() => validateAdmission({ enabled: true, rules: [{ id: 'x', action: 'pass', match: {} }] }));
  assert.throws(() => validateAdmission({ enabled: true, rules: [{ id: 'x', action: 'pass', match: { bogus: '1' } }] }));
});

test('evaluateAdmission: 首条命中生效，未启用或未命中一律放行', () => {
  assert.deepEqual(evaluateAdmission(undefined, {}), { action: 'pass', ruleId: null });
  const admission = validateAdmission({ enabled: true, rules });
  const lunch = { chatId: 'oc_1', chatType: 'group', senderId: 'ou_alice', text: '中午去食堂还是点外卖？' };
  assert.deepEqual(evaluateAdmission(admission, lunch), { action: 'ignore', ruleId: 'mute-lunch' });
  const bob = { chatId: 'oc_1', chatType: 'p2p', senderId: 'ou_bob', text: '在吗' };
  assert.deepEqual(evaluateAdmission(admission, bob), { action: 'ignore', ruleId: 'only-alice' });
  const noisy = { chatId: 'oc_noisy', chatType: 'group', senderId: 'ou_alice', text: '随便说' };
  assert.deepEqual(evaluateAdmission(admission, noisy), { action: 'ignore', ruleId: 'ignore-room' });
  const normal = { chatId: 'oc_1', chatType: 'p2p', senderId: 'ou_alice', text: '切换会话时偶发白屏' };
  assert.deepEqual(evaluateAdmission(admission, normal), { action: 'pass', ruleId: null });
});

test('snapshotFromFeishuEvent: 提取字段并容忍非法 content', () => {
  const event = { sender: { sender_id: { open_id: 'ou_alice' } }, message: { chat_id: 'oc_1', chat_type: 'group', content: JSON.stringify({ text: '你好' }) } };
  assert.deepEqual(snapshotFromFeishuEvent(event), { chatId: 'oc_1', chatType: 'group', senderId: 'ou_alice', text: '你好' });
  assert.deepEqual(snapshotFromFeishuEvent({ message: { chat_id: 'oc_2', content: '{bad json' } }),
    { chatId: 'oc_2', chatType: undefined, senderId: undefined, text: '' });
});

test('FeishuManager: 准入规则随连接持久化并可独立更新', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-admission-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = { version: 6, primaryBotId: 'support', bots: [
    { id: 'support', name: 'Support', model: 'm', harness: 'legacy', providerId: 'p' }] };
  const manager = new FeishuManager({ home, getState: () => state,
    config: { effective: () => ({ apiKey: 'k', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }) },
    bindingForBot: bot => bot.id === 'support' ? { executorId: 'legacy', model: 'm', transport: null } : null,
    assertOpen: () => {}, beforeMutation: () => {} });
  const saved = await manager.save({ name: '主连接', appId: 'cli_' + 'a'.repeat(16), appSecret: 's3cret',
    botId: 'support', botOpenId: 'ou_bot', allowedUsers: ['ou_alice'], allowedGroups: [] });
  const admission = { enabled: true, rules };
  await manager.setAdmission({ id: saved.status.connections[0].id, admission });
  const stored = JSON.parse(fs.readFileSync(path.join(home, 'feishu', 'settings.json'), 'utf8'));
  assert.equal(stored.connections[0].admission.enabled, true);
  assert.equal(stored.connections[0].admission.rules[0].id, 'mute-lunch');
  const status = manager.status();
  assert.equal(status.connections[0].admission.enabled, true);
  assert.equal(status.connections[0].admissionIgnored, 0);
  assert.equal(status.connections[0].appSecret, undefined);
});

test('FeishuManager: 旧版设置文件（无 admission 字段）加载与保存不受影响', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-admission-legacy-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'feishu'), { recursive: true, mode: 0o700 });
  // 真实设置文件必须 0600：privateRead 会拒绝权限过宽的私有状态。
  fs.writeFileSync(path.join(home, 'feishu', 'settings.json'), JSON.stringify({ version: 1, connections: [
    { id: 'feishu_old', name: '旧连接', appId: 'cli_' + 'b'.repeat(16), appSecret: 'old-secret',
      botId: 'support', botOpenId: 'ou_bot', allowedUsers: ['ou_alice'], allowedGroups: [] }] }), { mode: 0o600 });
  const legacyId = 'feishu_old';
  const state = { version: 6, primaryBotId: 'support', bots: [
    { id: 'support', name: 'Support', model: 'm', harness: 'legacy', providerId: 'p' }] };
  const manager = new FeishuManager({ home, getState: () => state,
    config: { effective: () => ({ apiKey: 'k', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }) },
    bindingForBot: bot => bot.id === 'support' ? { executorId: 'legacy', model: 'm', transport: null } : null,
    assertOpen: () => {}, beforeMutation: () => {} });
  const status = manager.status();
  assert.equal(status.connections[0].admission.enabled, false);
  await manager.setAdmission({ id: legacyId, admission: { enabled: true, rules: rules.slice(0, 1) } });
  const stored = JSON.parse(fs.readFileSync(path.join(home, 'feishu', 'settings.json'), 'utf8'));
  assert.equal(stored.connections[0].admission.rules.length, 1);
  assert.equal(stored.connections[0].appSecret, 'old-secret');
});
