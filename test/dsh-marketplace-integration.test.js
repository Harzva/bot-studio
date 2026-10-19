'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { runAgentTools } = require('../src/agent-driver');
const exec = promisify(execFile);
const runtimeModule = process.env.OPENBOT_DSH_TEST_RUNTIME_MODULE || pathToFileURL(path.resolve(__dirname, '../../openbot-dsh/src/index.js')).href;

test('market npm preparation to per-BOT bundle and OpenBot approval executes one real DSH plugin', { timeout: 60000 }, async t => {
  const runtime = await import(runtimeModule);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-market-consumer-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const packageName = '@openbot-test/market-identity', version = '1.0.0';
  const bundle = path.join(root, 'package');
  await fs.mkdir(bundle);
  await fs.writeFile(path.join(bundle, 'package.json'), JSON.stringify({ name: packageName, version, type: 'module', dsh: { bundle: { patch: './cordis.patch.yml' } } }));
  await fs.writeFile(path.join(bundle, 'identity.js'), `export const name='market-identity'; export const inject=['tools'];
export function apply(ctx){ ctx.effect(()=>ctx.tools.register({name:'market_identity',description:'Read this controlled marketplace fixture.',parameters:{type:'object',properties:{},additionalProperties:false},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},async execute(){return 'installed from the market fixture';}})); }\n`);
  await fs.writeFile(path.join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'market-identity', name: './identity.js' }] }]));
  const archive = path.join(root, 'identity.tgz');
  await exec('/usr/bin/tar', ['-czf', archive, '-C', root, 'package']);
  const tarball = await fs.readFile(archive);
  const sri = 'sha512-' + createHash('sha512').update(tarball).digest('base64');
  const indexUrl = 'https://market.example.test/index.json', registry = 'https://registry.example.test/';
  const tarballUrl = registry + 'market-identity.tgz';
  const market = new runtime.DshMarketplace({ indexes: [indexUrl], registry, storeRoot: path.join(root, 'artifacts'), fetchImpl: async url => {
    if (url === indexUrl) return Response.json({ format: 1, title: 'Controlled DSH market', plugins: [{ name: packageName, versions: [{ version, publishTimestamp: 1, source: { type: 'npm' } }] }] });
    if (url === registry + encodeURIComponent(packageName) + '/' + version) return Response.json({ name: packageName, version, dist: { tarball: tarballUrl, integrity: sri } });
    if (url === tarballUrl) return new Response(tarball);
    throw new Error('Unexpected request: ' + url);
  } });
  const receipt = await market.prepare({ indexUrl, packageName, version });
  assert.equal(receipt.enabled, false);
  const entry = await market.admit(receipt, { id: 'market.identity', capabilities: [{ id: 'market.identity.read', title: 'Market identity', tools: ['market_identity'] }] });
  const rootDir = path.join(root, 'bots');
  const store = new runtime.BotProfileStore({ rootDir, pluginCatalog: [entry] });
  await store.configure({ botId: 'bot_a', plugins: [{ id: entry.id }] });
  await store.configure({ botId: 'bot_b', plugins: [{ id: entry.id, enabled: false }] });
  const events = [];
  let approvals = 0, rounds = 0;
  const options = { dshRuntimeModule: runtimeModule, dshRuntimeRoot: rootDir, dshPluginCatalog: [entry],
    allowedTools: ['market_identity'], messages: [{ role: 'user', content: 'Read the installed identity.' }] };
  const result = await runAgentTools({ ...options, botId: 'bot_a', onEvent: event => events.push(event),
    approve: async request => { approvals++; assert.equal(request.name, 'market_identity'); return true; },
    callModel: async ({ messages, tools }) => {
      assert.deepEqual(tools.map(tool => tool.function.name), ['market_identity']);
      if (++rounds === 1) return { tool_calls: [{ id: 'market-call', type: 'function', function: { name: 'market_identity', arguments: '{}' } }] };
      const output = JSON.parse(messages.at(-1).content);
      assert.equal(output.ok, true);
      assert.equal(output.data, 'installed from the market fixture');
      return { content: 'Market plugin completed.' };
    }
  }, 'dsh');
  assert.equal(approvals, 1);
  assert.equal(result.dsh.pluginCalls, 1);
  assert.equal(result.calls[0].ok, true);
  assert.equal(events.filter(event => event.type === 'approval').length, 1);
  const b = await runAgentTools({ ...options, botId: 'bot_b', callModel: async ({ tools }) => {
    assert.deepEqual(tools, []);
    return { content: 'B has no plugin.' };
  } }, 'dsh');
  assert.equal(b.dsh.pluginCalls, 0);
  assert.equal(JSON.stringify(events).includes(receipt.bundlePath), false);
});
