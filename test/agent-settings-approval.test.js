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
test('Magpie approval names gateway/model changes without exposing subscription secrets',()=>{
 const copy=describeSettingsApproval({action:'magpie.configure',arguments:{gatewayUrl:'http://127.0.0.1:3425',apiKey:'PRIVATE_KEY'}});
 assert.match(copy.summary,/Magpie.*127.0.0.1:3425/);assert.doesNotMatch(JSON.stringify(copy),/PRIVATE_KEY/);
 assert.doesNotMatch(JSON.stringify(describeSettingsApproval({action:'magpie.configure',arguments:{gatewayUrl:'http://user:URL_SECRET@localhost:3425/?key=QUERY_SECRET'}})),/URL_SECRET|QUERY_SECRET/);
 assert.match(describeSettingsApproval({action:'magpie.use-model',arguments:{modelId:'test/model'}}).summary,/test\/model/);
});

test('Magpie provider router approval names target and Magpie sync intent without leaking API keys', () => {
  const upsertCopy = describeSettingsApproval({
    action: 'magpie.provider-upsert',
    arguments: { id: 'qwen-vip', baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', apiKey: 'SECRET_API_KEY_999' }
  });
  assert.match(upsertCopy.title, /Magpie/);
  assert.match(upsertCopy.summary, /token-plan\.maas\.qianwenaiapi\.com/);
  assert.match(upsertCopy.summary, /qwen-vip/);
  assert.doesNotMatch(JSON.stringify(upsertCopy), /SECRET_API_KEY_999/);

  const connSyncCopy = describeSettingsApproval({
    action: 'connections.upsert',
    arguments: { name: 'Qwen VIP', baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', apiKey: 'SECRET_API_KEY_999', syncToMagpie: true }
  });
  assert.match(connSyncCopy.summary, /同步到 Magpie 路由池/);
  assert.doesNotMatch(JSON.stringify(connSyncCopy), /SECRET_API_KEY_999/);

  const syncAllCopy = describeSettingsApproval({ action: 'magpie.providers-sync', arguments: {} });
  assert.match(syncAllCopy.summary, /Magpie/);

  for (const action of ['magpie.provider-upsert', 'connections.upsert']) {
    const poisoned = describeSettingsApproval({
      action,
      arguments: {
        id: 'qwen-vip',
        baseUrl: 'https://user:URL_SECRET@example.test/v1?api_key=QUERY_SECRET',
        apiKey: 'SECRET_API_KEY_999',
        syncToMagpie: true
      }
    });
    assert.doesNotMatch(JSON.stringify(poisoned), /URL_SECRET|QUERY_SECRET|SECRET_API_KEY_999/);
    assert.match(poisoned.summary, /无效连接地址/);
  }
});
