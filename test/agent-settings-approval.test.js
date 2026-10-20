'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { describeSettingsApproval } = require('../src/agent-settings-approval');
test('permission review names the exact instance and requested capability', () => {
  const result = describeSettingsApproval({ action: 'permissions.grant', target: 'instance', botId: 'analyst', spaceId: 'A', changes: ['toolsEnabled'] }, { botName: '分析师', spaceName: 'A研究' });
  assert.match(result.summary, /A研究.*分析师.*浏览器工具/);
});
test('connection review shows destination without copying secrets into collapsed approval copy', () => {
  const result = describeSettingsApproval({ action: 'connections.upsert', arguments: { name: '业务模型', baseUrl: 'https://example.test/v1', apiKey: 'PRIVATE', token: 'SECRET' } });
  assert.match(result.summary, /业务模型.*example.test/);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|SECRET/);
});
