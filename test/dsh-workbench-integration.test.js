'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { runDshAgent } = require('../src/dsh-agent');
const { inspectDshWorkbench, runDshWorkbenchAction } = require('../src/dsh-workbench');
const { resolveDshRuntimeModule } = require('../src/dsh-module');

const siblingRuntime = path.resolve(__dirname, '../../openbot-dsh/src/index.js');
const runtimeModule = process.env.OPENBOT_DSH_TEST_RUNTIME_MODULE
  || (require('node:fs').existsSync(siblingRuntime) ? pathToFileURL(siblingRuntime).href : resolveDshRuntimeModule('@openbot/bot-agent-runtime'));
const timeout = 60000;

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-workbench-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const modulePath = path.join(root, 'workbench-plugin.mjs');
  await fs.writeFile(modulePath, `import { appendFile, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs'; import { setTimeout as wait } from 'node:timers/promises';
export const name='workbench-fixture'; export const inject=['tools'];
export function apply(ctx,config){writeFileSync(config.bootFile,'booted');for(const name of ['research_note','research_wait','review_note'])ctx.effect(()=>ctx.tools.register({name,description:'Controlled workbench action.',parameters:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},async execute(args,exec){if(name==='research_wait'){await writeFile(config.enteredFile,'entered');await wait(1200,undefined,{signal:exec.signal});}await appendFile(config.logFile,JSON.stringify({name,botId:config.botId,value:args.value})+'\\n');return name+':'+args.value;}}));}\n`);
  const catalog = [{ id: 'notebook', version: '1.0.0', modulePath,
    capabilities: [
      { id: 'notebook.research', title: '研究记录', tools: ['research_note', 'research_wait'], taskTypes: ['research'] },
      { id: 'notebook.review', title: '审核记录', tools: ['review_note'], taskTypes: ['review'] },
    ],
    workbench: { panels: [
      { id: 'research', title: '研究工作台', capabilityId: 'notebook.research', actions: [{ id: 'record', title: '记录研究', tool: 'research_note' }, { id: 'wait', title: '可取消记录', tool: 'research_wait' }] },
      { id: 'review', title: '审核工作台', capabilityId: 'notebook.review', actions: [{ id: 'record', title: '记录审核', tool: 'review_note' }] },
    ] },
  }];
  const runtime = await import(runtimeModule);
  const options = { botId: 'bot_a', dshRuntimeModule: runtimeModule, dshRuntimeRoot: path.join(root, 'bots'),
    dshPluginCatalog: catalog, allowedTools: ['research_note', 'research_wait', 'review_note'], dshTaskType: 'research' };
  const store = new runtime.BotProfileStore({ rootDir: options.dshRuntimeRoot, pluginCatalog: catalog });
  const configs = {};
  for (const botId of ['bot_a', 'bot_b']) {
    configs[botId] = { logFile: path.join(root, botId + '.log'), enteredFile: path.join(root, botId + '.entered'), bootFile: path.join(root, botId + '.boot'), token: 'PRIVATE_WORKBENCH_FIXTURE_TOKEN' };
    await store.configure({ botId, plugins: [{ id: 'notebook', config: configs[botId] }],
      ...(botId === 'bot_b' ? { capabilityIds: ['notebook.review'] } : {}), workbench: { title: botId + ' 专属工作台' } });
  }
  const view = await inspectDshWorkbench(options);
  return { root, options, store, configs, modulePath, view };
}

function actionOptions(f, overrides = {}) {
  return { ...f.options, workbenchRevision: f.view.revision, panelId: 'notebook/research', actionId: 'record', arguments: { value: 'alpha' }, ...overrides };
}

async function noFile(file) { await assert.rejects(fs.access(file), { code: 'ENOENT' }); }

test('BOT workbenches and task-specific panels remain independent and inspection never starts a plugin', { timeout }, async t => {
  const f = await fixture(t);
  const original = (await f.store.get('bot_a')).revision;
  const review = await inspectDshWorkbench({ ...f.options, dshTaskType: 'review' });
  const b = await inspectDshWorkbench({ ...f.options, botId: 'bot_b', dshTaskType: 'review' });
  assert.deepEqual(f.view.panels.map(panel => panel.id), ['notebook/research']);
  assert.deepEqual(review.panels.map(panel => panel.id), ['notebook/review']);
  assert.deepEqual(b.panels.map(panel => panel.id), ['notebook/review']);
  assert.notEqual(review.panels[0].stateKey, b.panels[0].stateKey);
  assert.notEqual(f.view.revision, review.revision);
  assert.equal((await inspectDshWorkbench(f.options)).revision, f.view.revision);
  const exposed = JSON.stringify({ a: f.view, b, review });
  assert.equal(exposed.includes(f.modulePath), false);
  assert.equal(exposed.includes('PRIVATE_WORKBENCH_FIXTURE_TOKEN'), false);
  assert.equal(exposed.includes(f.options.dshRuntimeRoot), false);
  assert.equal((await f.store.get('bot_a')).revision, original);
  for (const config of Object.values(f.configs)) await noFile(config.bootFile);
  await assert.rejects(inspectDshWorkbench({ ...f.options, botId: 'missing_bot' }), { code: 'PROFILE_NOT_FOUND' });
  await noFile(path.join(f.options.dshRuntimeRoot, 'missing_bot'));
});

test('task adaptation narrows real DSH schemas and cannot execute a tool from another task', { timeout }, async t => {
  const f = await fixture(t);
  const revision = (await f.store.get('bot_a')).revision;
  let rounds = 0, approvals = 0;
  const result = await runDshAgent({ ...f.options, messages: [{ role: 'user', content: '研究记录夹具。' }],
    approve: async () => { approvals++; return true; },
    callModel: async ({ tools }) => {
      assert.deepEqual(tools.map(tool => tool.function.name).sort(), ['research_note', 'research_wait']);
      const name = ++rounds === 1 ? 'review_note' : rounds === 2 ? 'research_note' : null;
      return name ? { tool_calls: [{ id: 'task_' + rounds, type: 'function', function: { name, arguments: '{"value":"task"}' } }] } : { content: '研究任务完成。' };
    }
  });
  assert.deepEqual(result.calls.map(call => [call.name, call.ok, call.code]), [['review_note', false, 'UNKNOWN_TOOL'], ['research_note', true, '']]);
  assert.equal(approvals, 1);
  assert.equal(result.dsh.pluginCalls, 1);
  assert.deepEqual(result.dsh.capabilities.map(cap => cap.id), ['notebook.research']);
  assert.equal(result.dsh.harnessPlan.selection.taskType, 'research');
  assert.equal(result.dsh.harnessPlan.decisions.some(item => item.capabilityId === 'notebook.review' && item.selected === false), true);
  assert.equal(result.dsh.workbench.revision, f.view.revision);
  assert.equal((await f.store.get('bot_a')).revision, revision);
  assert.equal(JSON.parse((await fs.readFile(f.configs.bot_a.logFile, 'utf8')).trim()).name, 'research_note');
});

test('approved workbench actions use the actual DSH plugin and existing policy without a model gateway', { timeout }, async t => {
  const f = await fixture(t);
  const events = [];
  let approvals = 0, gatewayRequests = 0;
  const result = await runDshWorkbenchAction(actionOptions(f, { tool: 'review_note', onEvent: event => events.push(event),
    callModel: async () => { gatewayRequests++; throw new Error('external model must not run'); },
    approve: async request => { approvals++; assert.equal(request.name, 'research_note'); return true; }
  }));
  assert.equal(result.ok, true);
  assert.equal(result.data, 'research_note:alpha');
  assert.equal(result.calls.length, 1);
  assert.equal(result.dsh.pluginCalls, 1);
  assert.equal(approvals, 1);
  assert.equal(gatewayRequests, 0);
  assert.equal(events.filter(event => event.type === 'approval').length, 1);
  assert.equal(result.messages, undefined);
  assert.deepEqual(JSON.parse((await fs.readFile(f.configs.bot_a.logFile, 'utf8')).trim()), { name: 'research_note', botId: 'bot_a', value: 'alpha' });
  await noFile(f.configs.bot_b.logFile);
});

test('denied workbench actions report failure and empty tool scope cannot recover a hidden action', { timeout }, async t => {
  const f = await fixture(t);
  let approvals = 0;
  const denied = await runDshWorkbenchAction(actionOptions(f, { approve: async () => { approvals++; return false; } }));
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'DENIED');
  assert.equal(denied.data, undefined);
  assert.equal(denied.dsh.pluginCalls, 0);
  assert.equal(approvals, 1);
  await noFile(f.configs.bot_a.logFile);
  const empty = await inspectDshWorkbench({ ...f.options, allowedTools: [] });
  assert.deepEqual(empty.panels, []);
  await assert.rejects(runDshWorkbenchAction(actionOptions(f, { allowedTools: [] })), { code: 'DSH_WORKBENCH_STALE' });
  await assert.rejects(runDshWorkbenchAction(actionOptions(f, { allowedTools: [], workbenchRevision: empty.revision })), { code: 'DSH_WORKBENCH_ACTION_UNAVAILABLE' });
  assert.equal(approvals, 1);
});

test('workbench action arguments use policy validation before approval or plugin dispatch', { timeout }, async t => {
  const f = await fixture(t);
  let approvals = 0;
  for (const args of [{ value: 42 }, 'not-json', null]) {
    const result = await runDshWorkbenchAction(actionOptions(f, { arguments: args, approve: async () => { approvals++; return true; } }));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BAD_ARGS');
    assert.equal(result.dsh.pluginCalls, 0);
  }
  for (const args of [undefined, () => {}, { value: 'valid', ignored: () => {} }]) {
    await assert.rejects(runDshWorkbenchAction(actionOptions(f, { arguments: args, approve: async () => { approvals++; return true; } })), { code: 'BAD_ARGS' });
  }
  assert.equal(approvals, 0);
  await noFile(f.configs.bot_a.logFile);
});

test('required workbench snapshots reject BOT, task, host scope and profile changes before boot', { timeout }, async t => {
  const f = await fixture(t);
  await assert.rejects(runDshWorkbenchAction(actionOptions(f, { workbenchRevision: undefined })), { code: 'DSH_WORKBENCH_REVISION_REQUIRED' });
  await assert.rejects(runDshWorkbenchAction(actionOptions(f, { botId: 'bot_b', dshTaskType: 'review' })), { code: 'DSH_WORKBENCH_STALE' });
  await assert.rejects(runDshWorkbenchAction(actionOptions(f, { dshTaskType: 'review' })), { code: 'DSH_WORKBENCH_STALE' });
  const extraScope = { ...f.options, allowedTools: [...f.options.allowedTools, 'files_read'] };
  const scoped = await inspectDshWorkbench(extraScope);
  assert.deepEqual(scoped.panels, f.view.panels);
  assert.notEqual(scoped.revision, f.view.revision, 'snapshot binds scope even when visible panels do not change');
  await assert.rejects(runDshWorkbenchAction(actionOptions(f, { allowedTools: extraScope.allowedTools })), { code: 'DSH_WORKBENCH_STALE' });
  await f.store.configure({ botId: 'bot_a', plugins: [{ id: 'notebook', config: f.configs.bot_a }], workbench: { title: '新的工作台' } });
  await assert.rejects(runDshWorkbenchAction(actionOptions(f)), { code: 'DSH_WORKBENCH_STALE' });
  for (const config of Object.values(f.configs)) await noFile(config.bootFile);
});

test('a profile changed after the action checks is rejected under the real runner lock before plugin boot', { timeout }, async t => {
  const f = await fixture(t);
  const runtimeUrl = path.isAbsolute(runtimeModule) ? pathToFileURL(runtimeModule).href : runtimeModule;
  const stub = 'data:text/javascript,' + encodeURIComponent(`import * as runtime from ${JSON.stringify(runtimeUrl)};
export const DSH_VERSION=runtime.DSH_VERSION,RUNTIME_VERSION=runtime.RUNTIME_VERSION,createHarnessPlan=runtime.createHarnessPlan,verifyHarnessPlan=runtime.verifyHarnessPlan,runDshProfile=runtime.runDshProfile;
let reads=0;export class BotProfileStore extends runtime.BotProfileStore{async get(botId){const profile=await super.get(botId);if(++reads===2)await this.configure({botId,plugins:profile.configuration.plugins,capabilityIds:profile.configuration.capabilityIds,workbench:{title:'Changed during action validation'}});return profile;}}`);
  let approvals = 0;
  await assert.rejects(runDshWorkbenchAction(actionOptions(f, { dshRuntimeModule: stub, approve: async () => { approvals++; return true; } })), { code: 'PROFILE_CHANGED' });
  assert.equal(approvals, 0);
  await noFile(f.configs.bot_a.bootFile);
  await noFile(f.configs.bot_a.logFile);
});

test('canceling an approved workbench action stops the plugin before its delayed write', { timeout }, async t => {
  const f = await fixture(t), controller = new AbortController();
  let approvals = 0;
  const running = runDshWorkbenchAction(actionOptions(f, { actionId: 'wait', signal: controller.signal, approve: async () => { approvals++; return true; } }));
  const entered = (async () => {
    for (let index = 0; index < 250; index++) {
      try { await fs.access(f.configs.bot_a.enteredFile); return; } catch (error) { if (error.code !== 'ENOENT') throw error; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('workbench plugin did not enter');
  })();
  await Promise.race([entered, running]);
  controller.abort();
  await assert.rejects(running, { code: 'ABORTED' });
  await new Promise(resolve => setTimeout(resolve, 1300));
  await noFile(f.configs.bot_a.logFile);
  assert.equal(approvals, 1);
  await noFile(path.join(f.options.dshRuntimeRoot, 'bot_a', 'run.lock'));
});

test('an action whose BOT environment disappears after inspection never creates an empty profile', { timeout }, async t => {
  const f = await fixture(t);
  const runtimeUrl = path.isAbsolute(runtimeModule) ? pathToFileURL(runtimeModule).href : runtimeModule;
  const stub = 'data:text/javascript,' + encodeURIComponent(`import * as runtime from ${JSON.stringify(runtimeUrl)};import{rm}from'node:fs/promises';
export const DSH_VERSION=runtime.DSH_VERSION,RUNTIME_VERSION=runtime.RUNTIME_VERSION,createHarnessPlan=runtime.createHarnessPlan,verifyHarnessPlan=runtime.verifyHarnessPlan,runDshProfile=runtime.runDshProfile;
let reads=0;export class BotProfileStore extends runtime.BotProfileStore{async get(botId){const profile=await super.get(botId);if(++reads===2){await rm(profile.envDir,{recursive:true,force:true});throw Object.assign(new Error('removed fixture environment'),{code:'PROFILE_NOT_FOUND'});}return profile;}}`);
  await assert.rejects(runDshWorkbenchAction(actionOptions(f, { dshRuntimeModule: stub, approve: async () => true })), { code: 'DSH_WORKBENCH_STALE' });
  await noFile(path.join(f.options.dshRuntimeRoot, 'bot_a'));
  await noFile(f.configs.bot_a.bootFile);
});
