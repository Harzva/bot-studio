'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Config } = require('../src/config');

function configHandlers(config, onChanged) {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.indexOf("  handle('config:set'");
  const end = source.indexOf("  handle('llm:test'", start);
  assert.ok(start >= 0 && end > start);
  const handlers = new Map();
  vm.runInNewContext(source.slice(start, end), {
    config, handle: (name, handler) => handlers.set(name, handler), sendWorkbench: onChanged
  });
  return (channel, input) => handlers.get(channel)(null, input);
}

test('successful API configuration writes publish only the persisted public view', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-config-notify-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = new Config(dir), events = [];
  const invoke = configHandlers(config, (channel, view) => {
    assert.equal(channel, 'config:changed');
    assert.deepEqual(view, new Config(dir).view(), 'event must follow the completed disk commit');
    events.push(view);
  });
  assert.equal(invoke('config:set', { baseUrl: 'http://127.0.0.1:9231/v1', apiKey: 'owned-default-SECRET-credential' }).ok, true);
  assert.equal(invoke('config:profile-upsert', { id: 'shared', baseUrl: 'http://127.0.0.1:9232/v1', model: 'first', apiKey: 'owned-profile-SECRET-credential' }).ok, true);
  assert.equal(invoke('config:set', { profileId: 'shared', model: 'second' }).ok, true);
  assert.equal(invoke('config:profile-select', 'shared').ok, true);
  assert.equal(events.length, 4);
  assert.equal(events.at(-1).model, 'second');
  assert.equal(events.at(-1).activeProfileId, 'shared');
  assert.equal(events.at(-1).profiles[0].model, 'second');
  assert.equal(JSON.stringify(events).includes('SECRET'), false);
  assert.equal(Object.hasOwn(events.at(-1), 'apiKey'), false);
  assert.equal(Object.hasOwn(events.at(-1).profiles[0], 'apiKey'), false);
});

test('invalid or failed API configuration writes never publish a changed event', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-config-failed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = new Config(dir), events = [];
  assert.equal(config.upsertProfile({ id: 'shared', baseUrl: 'http://127.0.0.1:9232/v1', model: 'original' }).ok, true);
  const invoke = configHandlers(config, (...event) => events.push(event));
  assert.equal(invoke('config:profile-upsert', { id: 'invalid id' }).ok, false);
  assert.equal(invoke('config:profile-select', 'missing').ok, false);
  config._write = () => false;
  for (const [channel, input] of [
    ['config:set', { baseUrl: 'http://127.0.0.1:9233/v1' }],
    ['config:set', { profileId: 'shared', model: 'unsaved' }],
    ['config:profile-upsert', { id: 'shared', model: 'unsaved' }],
    ['config:profile-select', 'shared']
  ]) assert.equal(invoke(channel, input).ok, false);
  assert.deepEqual(events, []);
  assert.equal(config.view().profiles[0].model, 'original');
  assert.equal(config.view().activeProfileId, '');
});

test('preload forwards the public config event through the existing subscription lifecycle', () => {
  const source = fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8');
  const entry = source.match(/^  onConfigChanged: (.+),$/m);
  assert.ok(entry);
  const calls = [], unsubscribe = () => {};
  const subscribe = (channel, callback) => { calls.push({ channel, callback }); return unsubscribe; };
  const onConfigChanged = vm.runInNewContext('(' + entry[1] + ')', { subscribe });
  const callback = () => {};
  assert.equal(onConfigChanged(callback), unsubscribe);
  assert.deepEqual(calls, [{ channel: 'config:changed', callback }]);
});
