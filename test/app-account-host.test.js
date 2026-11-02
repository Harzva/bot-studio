'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { telegramAccounts, feishuAccounts } = require('../renderer/openbot-app-account-host');

test('account projection drops secrets, permissions and history', () => {
  const bots = [{ id: 'one', name: 'Alias', channels: { telegram: { connected: true, token: 'SECRET' } }, messages: ['PRIVATE'] }];
  const result = telegramAccounts(bots, { one: { running: true, username: 'owned_test', token: 'SECRET', chats: ['PRIVATE'] } });
  assert.deepEqual(result, [{ id: 'one', label: 'owned_test', address: '@owned_test', status: 'connected', canSendMail: false, isDefaultSender: false }]);
  assert(!JSON.stringify(result).includes('SECRET'));
  assert(!JSON.stringify(result).includes('PRIVATE'));
});
test('saved Telegram binding never implies a live connection or a mail sender', () => {
  const result = telegramAccounts([{ id: 'one', name: 'Alias', channels: { telegram: { connected: true } } }], {});
  assert.equal(result[0].status, 'saved');
  assert.equal(result[0].address, '');
  assert.equal(result[0].canSendMail, false);
  assert.deepEqual(telegramAccounts([{ id: 'one', channels: { telegram: { connected: false } } }], {}), []);
});
test('same Telegram identity across bot bindings produces one account bubble', () => {
  const bots = ['one', 'two'].map(id => ({ id, channels: { telegram: { connected: true } } }));
  assert.equal(telegramAccounts(bots, { one: { username: 'Shared' }, two: { username: 'shared' } }).length, 1);
  assert.equal(telegramAccounts(bots, {}).length, 2);
});
test('Feishu uses connection identity and explicit status, never mail capabilities', () => {
  const result = feishuAccounts({ connections: [{ id: 'first', name: '<name>', appId: 'cli_first', appSecret: 'SECRET', state: 'connected' },
    { id: 'second', name: 'Other', appId: 'cli_second', state: 'unknown' }, { id: 'third', state: 'failed' }] });
  assert.equal(result[0].status, 'connected');
  assert.equal(result[1].status, 'unknown');
  assert.equal(result[2].status, 'error');
  assert(result.every(item => item.canSendMail === false && item.isDefaultSender === false));
  assert(!JSON.stringify(result).includes('SECRET'));
});
