'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { loadBotSettingsSource, sourceLocation, LIMIT } = require('../src/bot-settings-source');
const meta = require('../src/meta-profile');
const profile = () => ({ schema: 'openbot.bot-settings/1', profile: { name: 'Research', persona: 'Check evidence', avatar: 'pal-peek', color: '#112233', temperature: 0.4 } });

test('bounded JSON settings use shared validation and carry the exact source digest', async () => {
  const json = JSON.stringify(profile());
  const loaded = await loadBotSettingsSource({ json });
  assert.equal(loaded.kind, 'bot-settings'); assert.equal(loaded.profile.name, 'Research');
  assert.equal(loaded.source.sha256, createHash('sha256').update(json).digest('hex'));
  assert.deepEqual(loaded.ignoredFields, []);
  assert.equal((await loadBotSettingsSource({ json: profile() })).profile.persona, 'Check evidence');
});
test('explicit skill instructions are data, while local skill paths and unknown fields are refused', async () => {
  const skills = [{ id: 'evidence', name: 'Evidence review', desc: 'Compare sources and state uncertainty.' }];
  const loaded = await loadBotSettingsSource({ json: { schema: profile().schema, profile: { skills } } });
  assert.deepEqual(loaded.profile.skills, skills);
  for (const extra of [{ path: '/private/local/skill' }, { shared: true }, { login: 'private-session' }]) {
    await assert.rejects(loadBotSettingsSource({ json: { schema: profile().schema, profile: { skills: [{ ...skills[0], ...extra }] } } }));
  }
});
test('unknown, private, executable and authority fields are rejected, not silently imported', async () => {
  for (const patch of [{ memory: { profile: 'PRIVATE' } }, { modulePath: '/tmp/code.js' }, { apiKey: 'private-key' },
    { avatar: 'https://example.test/logo.png' }, { toolsEnabled: true }, { containerEnabled: true }, { role: 'primary', primaryBotId: 'attacker' }]) {
    await assert.rejects(loadBotSettingsSource({ json: { schema: profile().schema, profile: patch } }));
  }
  await assert.rejects(loadBotSettingsSource({ json: { schema: 'unknown/1', profile: {} } }), { code: 'BOT_SETTINGS_SOURCE_UNSUPPORTED' });
  await assert.rejects(loadBotSettingsSource({ json: { ...profile(), extra: true } }));
  await assert.rejects(loadBotSettingsSource({ json: null }));
});
test('source objects cannot invoke getters, toJSON or prototype data', async () => {
  let invoked = 0;
  const value = { schema: profile().schema };
  Object.defineProperty(value, 'profile', { enumerable: true, get() { invoked++; return {}; } });
  await assert.rejects(loadBotSettingsSource({ json: value }));
  await assert.rejects(loadBotSettingsSource({ json: { schema: profile().schema, profile: { toJSON() { invoked++; } } } }));
  await assert.rejects(loadBotSettingsSource({ json: '{"schema":"openbot.bot-settings/1","profile":{"__proto__":{}}}' }));
  assert.equal(invoked, 0);
});
test('unsafe URLs fail before any fetch and explicit blob files become bounded raw reads', async () => {
  let called = 0;
  const fetchImpl = async (url, options) => {
    called++; assert.equal(url, 'https://raw.githubusercontent.com/example/bots/main/bot-profile.json');
    assert.equal(options.redirect, 'error'); assert.equal(options.credentials, 'omit'); assert.equal(options.headers.authorization, undefined);
    return Response.json(profile());
  };
  for (const url of ['http://github.com/example/bots', 'https://localhost/profile.json', 'https://github.com.evil.test/a/b',
    'https://user:password@github.com/a/b', 'https://github.com/a/b?token=secret', 'https://raw.githubusercontent.com/a/b/main/%2e%2e/profile.json',
    'https://github.com/a/b/blob/main/../../profile.json', 'https://api.github.com/user/repos']) {
    await assert.rejects(loadBotSettingsSource({ url, fetchImpl }));
  }
  assert.equal(called, 0);
  const loaded = await loadBotSettingsSource({ url: 'https://github.com/example/bots/blob/main/bot-profile.json', fetchImpl });
  assert.equal(called, 1); assert.equal(loaded.profile.name, 'Research');
});
test('repository discovery chooses one known manifest and pins its Git blob hash', async () => {
  const bytes = Buffer.from(JSON.stringify(profile()));
  const sha = createHash('sha1').update(Buffer.concat([Buffer.from('blob ' + bytes.length + '\0'), bytes])).digest('hex');
  const url = 'https://raw.githubusercontent.com/example/bots/main/bot-profile.json';
  const calls = [];
  const loaded = await loadBotSettingsSource({ url: 'https://github.com/example/bots', fetchImpl: async target => {
    calls.push(target);
    if (target.startsWith('https://api.github.com/')) return Response.json([{ type: 'file', name: 'bot-profile.json', sha, download_url: url }]);
    return new Response(bytes);
  } });
  assert.equal(calls.length, 2); assert.equal(loaded.source.githubBlobSha, sha);
  await assert.rejects(loadBotSettingsSource({ url: 'https://github.com/example/bots', fetchImpl: async target =>
    target.startsWith('https://api.github.com/') ? Response.json([{ type: 'file', name: 'bot-profile.json', sha: 'a'.repeat(40), download_url: url }]) : new Response(bytes)
  }), { code: 'BOT_SETTINGS_SOURCE_CHANGED' });
});
test('ambiguous manifests, cross-repository downloads and redirects never become configuration', async () => {
  await assert.rejects(loadBotSettingsSource({ url: 'https://github.com/example/bots', fetchImpl: async () => Response.json([
    { type: 'file', name: 'bot-profile.json' }, { type: 'file', name: 'meta-profile.json' }
  ]) }), error => error.code === 'BOT_SETTINGS_SOURCE_SELECTION_REQUIRED' && error.candidates.length === 2);
  await assert.rejects(loadBotSettingsSource({ url: 'https://github.com/example/bots', fetchImpl: async () => Response.json([
    { type: 'file', name: 'bot-profile.json', sha: 'a'.repeat(40), download_url: 'https://raw.githubusercontent.com/other/repo/main/bot-profile.json' }
  ]) }), { code: 'BOT_SETTINGS_SOURCE_URL_DENIED' });
  await assert.rejects(loadBotSettingsSource({ url: 'https://raw.githubusercontent.com/a/b/main/profile.json', fetchImpl: async () => ({ ok: true, status: 200, redirected: true }) }), { code: 'BOT_SETTINGS_SOURCE_FETCH' });
});
test('size limit is enforced on inline JSON, response length and streamed bytes', async () => {
  await assert.rejects(loadBotSettingsSource({ json: ' '.repeat(LIMIT + 1) }), { code: 'BOT_SETTINGS_SOURCE_LIMIT' });
  for (const fetchImpl of [async () => new Response('{}', { headers: { 'content-length': String(LIMIT + 1) } }), async () => new Response('x'.repeat(LIMIT + 1))]) {
    await assert.rejects(loadBotSettingsSource({ url: 'https://raw.githubusercontent.com/a/b/main/profile.json', fetchImpl }), { code: 'BOT_SETTINGS_SOURCE_LIMIT' });
  }
});
test('cancellation bounds even a fetch seam that ignores the signal', async () => {
  const controller = new AbortController();
  const pending = loadBotSettingsSource({ url: 'https://raw.githubusercontent.com/a/b/main/profile.json', signal: controller.signal, fetchImpl: () => new Promise(() => {}) });
  controller.abort(Object.assign(new Error('owned cancellation'), { code: 'OWNED_ABORT' }));
  await assert.rejects(pending, { code: 'OWNED_ABORT' });
});
test('Meta Profile selects a Bot definition without importing primary, credentials, links or private state', async () => {
  const source = meta.exportProfile({ bots: [{ id: 'one', name: 'One', avatar: 'pal-peek', color: '#112233', persona: 'A', model: 'model-a', providerId: 'provider',
    harness: 'dsh', temperature: 0.5, agent: null, toolsEnabled: true, containerEnabled: true,
    skills: [{ id: 'evidence', name: 'Evidence review', desc: 'Check the sources.' }], channels: {},
    memory: { profile: 'PRIVATE_MEMORY' }, messages: [{ text: 'PRIVATE_CHAT' }] },
  { id: 'two', name: 'Two', color: '#223344', persona: 'B', model: 'model-b', providerId: 'provider', harness: 'dsh', temperature: 0.7,
    agent: null, toolsEnabled: false, containerEnabled: false, skills: [], channels: {} }], primaryBotId: 'one' },
  { profiles: [{ id: 'provider', name: 'Provider', baseUrl: 'https://api.example.test/v1', model: 'model-a', apiKey: 'PRIVATE_KEY' }], activeProfileId: 'provider' },
  { exportedAt: 1, appVersion: '0.10.9' });
  await assert.rejects(loadBotSettingsSource({ json: source }), { code: 'BOT_SETTINGS_SOURCE_SELECTION_REQUIRED' });
  const selected = await loadBotSettingsSource({ json: source, botId: 'one' });
  assert.equal(selected.profile.name, 'One'); assert.equal(selected.profile.providerId, undefined); assert.equal(selected.profile.toolsEnabled, undefined);
  assert.deepEqual(selected.profile.skills, [{ id: 'evidence', name: 'Evidence review', desc: 'Check the sources.' }]);
  assert(selected.ignoredFields.includes('bot.toolsEnabled')); assert(selected.ignoredFields.includes('profiles'));
  assert(!JSON.stringify(selected).includes('PRIVATE_')); assert(!JSON.stringify(selected.profile).includes('api.example'));
});
test('DSH index sources are inert and handed to the official marketplace validator', async () => {
  const loaded = await loadBotSettingsSource({ url: 'https://raw.githubusercontent.com/a/b/main/index.json', fetchImpl: async () => Response.json({ format: 1, title: 'Market', plugins: [] }) });
  assert.equal(loaded.kind, 'dsh-index'); assert.equal(loaded.indexUrl, 'https://raw.githubusercontent.com/a/b/main/index.json');
  assert.equal(sourceLocation('https://github.com/a/b.git').repo.repo, 'b');
});
