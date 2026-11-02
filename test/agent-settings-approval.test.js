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
