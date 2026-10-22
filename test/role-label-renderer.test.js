'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeRoleLabels } = require('../src/bot-role-labels');
const { protectRendererBotSettings } = require('../src/bot-settings-state');

const renderer = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
function segment(source, from, until) {
  const start = source.indexOf(from), end = source.indexOf(until, start);
  assert(start >= 0 && end > start, 'production source boundaries must exist: ' + from);
  return source.slice(start, end);
}

test('a delayed cosmetic-label readback preserves live chat and authority updates', async () => {
  const current = { id: 'brain', name: 'Old human name', model: 'old-model', settingsRevision: 8,
    roleLabelOverrides: {}, messages: [{ id: 'before', text: 'existing' }],
    permissionRevision: 4, toolsEnabled: false, supervisionEnabled: false,
    permissions: { computer: false, filesystem: false } };
  const context = vm.createContext({ state: { bots: [current] },
    botById: id => context.state.bots.find(bot => bot.id === id), normalizeRoleLabelMap: normalizeRoleLabels });
  vm.runInContext(segment(renderer,
    'function applyBotRoleLabelAuthority(source,botId){', '\nfunction commitBotRoleLabelOverrides('), context);

  let releaseReadback;
  const delayedReadback = new Promise(resolve => { releaseReadback = resolve; });
  const saveFlow = delayedReadback.then(source => context.applyBotRoleLabelAuthority(source, 'brain'));
  await Promise.resolve();

  // A newer host profile lands while loadState is pending, but its event has
  // not reached this renderer yet. Keep a local message that the stale
  // renderer snapshot must not lose.
  current.messages.push({ id: 'arrived-during-readback', text: 'keep this chat' });
  const hostBot = { ...current, name:'Concurrent human rename', model:'new-model', settingsRevision:9,
    roleLabelOverrides:{ primary:{zh:'主脑',en:'Memory Core'} } };
  releaseReadback({ bots: [{ id: 'brain', settingsRevision: 9,
    name:'Concurrent human rename', model:'new-model',
    roleLabelOverrides: { primary: { zh: '主脑', en: 'Memory Core' } }, messages:[],
    permissionRevision: 4, toolsEnabled:false, supervisionEnabled:false,
    permissions:{ computer:false, filesystem:false } }] });

  assert.equal(await saveFlow, current);
  assert.deepEqual(current.messages.map(message => message.id), ['before', 'arrived-during-readback']);
  assert.equal(current.name, 'Old human name');
  assert.equal(current.model, 'old-model');
  assert.equal(current.toolsEnabled, false);
  assert.equal(current.supervisionEnabled, false);
  assert.equal(current.settingsRevision, 8, 'label readback must not advance the profile CAS revision');
  assert.deepEqual(current.roleLabelOverrides, { primary: { zh: '主脑', en: 'Memory Core' } });

  const protectedSave = protectRendererBotSettings({ bots:[current] }, { bots:[hostBot] });
  assert.equal(protectedSave.stale, true, 'the next old-revision renderer save must trip the host CAS guard');
  assert.equal(protectedSave.state.bots[0].name, 'Concurrent human rename');
  assert.equal(protectedSave.state.bots[0].model, 'new-model');
  assert.equal(protectedSave.state.bots[0].settingsRevision, 9);
  assert.deepEqual(protectedSave.state.bots[0].messages.map(message => message.id), ['before', 'arrived-during-readback']);

  context.state.bots = [];
  assert.equal(context.applyBotRoleLabelAuthority({ bots: [{ id: 'brain', settingsRevision: 99 }] }, 'brain'), null,
    'a deleted Bot is never resurrected from the readback');
});
