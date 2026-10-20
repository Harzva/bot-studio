'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const { describeAgentDriver } = require('../src/agent-driver');

const PROVIDER_TOKEN = 'ghp_owned_full_stack_fixture_0123456789';
const MODEL_KEY = 'owned-full-stack-loopback-model-key';
const ACTION = 'github.profile.read';
const TERMINAL = new Set(['done', 'failed', 'canceled', 'interrupted']);
const tool = (name, args = {}) => ({ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } });
function resultsFor(messages, name) {
  const names = new Map(messages.filter(message => message.role === 'assistant').flatMap(message => message.tool_calls || [])
    .map(call => [call.id, call.function.name]));
  return messages.filter(message => message.role === 'tool' && names.get(message.tool_call_id) === name)
    .map(message => JSON.parse(message.content));
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

test('owner grants → real authenticated ingress → default DSH → loopback model → application result, revocation and restart', { timeout: 45000 }, async t => {
  assert.equal(describeAgentDriver().id, 'dsh', 'this acceptance must exercise the actual default DSH harness');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-app-auth-full-stack-'));
  const modelCalls = [], modelErrors = [], businessCalls = [], publicResults = [];
  const heldModel = deferred(), heldClosed = deferred();
  let runtime, node, base, ownerToken = '', ingressToken = '', connectionId = '', heldResponse;
  const privateValues = () => [PROVIDER_TOKEN, ownerToken, ingressToken, MODEL_KEY].filter(Boolean);
  function noSecrets(value, label) {
    const text = JSON.stringify(value);
    assert(privateValues().every(secret => !text.includes(secret)), label + ' must not contain credentials');
  }
  const provider = {
    oauthConfigured: false,
    async identify({ accessToken }) {
      assert(accessToken === PROVIDER_TOKEN, 'only the provider adapter receives the imported credential');
      return { id: '71', login: 'owned-full-stack' };
    },
    async execute({ accessToken, action, params, signal }) {
      assert(accessToken === PROVIDER_TOKEN, 'business adapter must receive the stored provider credential');
      assert.equal(action, ACTION); assert.deepEqual(params, {}); assert(signal instanceof AbortSignal);
      businessCalls.push({ action, signalPresent: true });
      return { id: '71', login: 'owned-full-stack', displayName: 'BUSINESS_RESULT_71',
        htmlUrl: 'https://github.com/owned-full-stack', accidentalEcho: accessToken };
    }
  };
  const models = http.createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
      assert(req.headers.authorization === 'Bearer ' + MODEL_KEY, 'only the owned model credential may reach the loopback model');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      noSecrets(body, 'model messages and schema'); modelCalls.push(body);
      assert.equal(body.model, 'owned-app-auth-model'); assert(!body.stream, 'the original tools bridge uses non-streaming model HTTP');
      const names = (body.tools || []).map(item => item.function.name);
      assert(names.includes('app_connections_list') && names.includes('app_connection_call'));
      assert(!names.some(name => name.startsWith('screen_')), 'the ingress must not gain screen tools');
      const latest = [...body.messages].reverse().find(message => message.role === 'user');
      const scenario = latest && latest.content;
      if (scenario === 'APP_AUTH_INTERRUPTED') {
        heldResponse = res;
        res.once('close', () => heldClosed.resolve());
        heldModel.resolve();
        return; // The real Node shutdown must abort this actual pending model HTTP request.
      }
      assert(['APP_AUTH_HAPPY', 'APP_AUTH_REVOKED'].includes(scenario));
      const listed = resultsFor(body.messages, 'app_connections_list');
      const called = resultsFor(body.messages, 'app_connection_call');
      let message;
      if (!listed.length) message = { role: 'assistant', content: null, tool_calls: [tool('app_connections_list')] };
      else if (!called.length) {
        assert.equal(listed.length, 1); assert.equal(listed[0].ok, true);
        if (scenario === 'APP_AUTH_HAPPY') {
          const actual = listed[0].data.connections;
          assert.equal(actual.length, 1); assert.equal(actual[0].id, connectionId); assert(actual[0].actions.includes(ACTION));
        } else assert.deepEqual(listed[0].data.connections, [], 'revocation must remove visible Bot grants');
        message = { role: 'assistant', content: null, tool_calls: [tool('app_connection_call', { connectionId, action: ACTION, params: {} })] };
      } else {
        assert.equal(called.length, 1);
        if (scenario === 'APP_AUTH_HAPPY') {
          assert.equal(called[0].ok, true); const actual = called[0].data.result;
          assert.equal(actual.id, '71'); assert.equal(actual.login, 'owned-full-stack'); assert.equal(actual.displayName, 'BUSINESS_RESULT_71');
          assert.equal(actual.htmlUrl, 'https://github.com/owned-full-stack');
          message = { role: 'assistant', content: 'APP_AUTH_CONFIRMED:' + actual.login + ':' + actual.displayName };
        } else {
          assert.equal(called[0].ok, false); assert.match(called[0].error, /未获准/);
          message = { role: 'assistant', content: 'APP_AUTH_DENIED:' + called[0].error };
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'owned-app-model-' + modelCalls.length, object: 'chat.completion', model: body.model,
        choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 7, completion_tokens: 11, total_tokens: 18 } }));
    } catch (error) {
      // Even a failed test must not print a credential copied into a bad model request.
      modelErrors.push({ code: error.code || 'OWNED_MODEL_FIXTURE_FAILED',
        location: String(error.stack || '').match(/app-authorizations-e2e\.test\.js:\d+:\d+/)?.[0] || '' });
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"error":{"message":"Owned application model fixture rejected a request"}}');
    }
  });
  await new Promise(resolve => models.listen(0, '127.0.0.1', resolve));
  async function open(cold = false) {
    runtime = new NodeRuntime({ home, startChannels: false, device: 'owned-app-auth-full-stack',
      keysPassphrase: 'owned-full-stack-vault-passphrase', appAuthorizationProviders: { github: provider } });
    if (!cold) {
      assert.equal(runtime.replaceState({ bots: [{ id: 'brain', name: 'Owned application Bot', providerId: 'owned',
        model: 'owned-app-auth-model', harness: '', toolsEnabled: true, containerEnabled: false, permissionRevision: 0,
        messages: [{ role: 'user', text: 'PRIVATE_DESKTOP_HISTORY_NOT_FOR_INGRESS' }], files: [], skills: [] }],
        primaryBotId: 'brain', activeId: 'brain', shared: { files: [], skills: [] } }).ok, true);
      assert.equal(runtime.config.upsertProfile({ id: 'owned', model: 'owned-app-auth-model', apiKey: MODEL_KEY,
        baseUrl: 'http://127.0.0.1:' + models.address().port + '/v1' }).ok, true);
    }
    assert.equal(runtime.state.bots[0].harness, '');
    runtime.enableIntegrations();
    node = createNodeServer({ runtime, rateLimit: 0 });
    const bound = await node.listen(0, '127.0.0.1'); base = 'http://127.0.0.1:' + bound.port;
    if (cold) assert(runtime.token === ownerToken, 'restart must preserve the owner identity');
    else ownerToken = runtime.token;
  }
  async function call(route, body, token = ownerToken) {
    const response = await fetch(base + '/api/v1/' + route, { method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, redirect: 'error',
      signal: AbortSignal.timeout(10000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  }
  async function result(id) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const response = await call('integrations/requests/' + id, undefined, ingressToken);
      assert.equal(response.status, 200); publicResults.push(response.body);
      if (TERMINAL.has(response.body.request.status)) return response.body.request;
      await delay(20);
    }
    throw new Error('Owned application ingress did not reach a terminal state');
  }
  const input = (requestId, text) => ({ requestId, conversationId: requestId, userId: 'owned-ingress-user', text });
  const happyInput = input('owned-app-happy', 'APP_AUTH_HAPPY');
  const revokedInput = input('owned-app-revoked', 'APP_AUTH_REVOKED');
  const unfinishedInput = input('owned-app-interrupted', 'APP_AUTH_INTERRUPTED');
  try {
    await open();
    const imported = await call('app-connections/token', { providerId: 'github', accessToken: PROVIDER_TOKEN, label: 'Owned e2e account' });
    assert.equal(imported.status, 200); connectionId = imported.body.connection.id; publicResults.push(imported.body);
    const granted = await call('app-connections/grant', { connectionId, botId: 'brain', actions: [ACTION] });
    assert.equal(granted.status, 200); publicResults.push(granted.body);
    const created = await call('integrations/bindings', { id: 'owned-app-ingress', channel: 'mcp', allowedUsers: ['owned-ingress-user'],
      allowTextDelegation: true });
    assert.equal(created.status, 201); ingressToken = created.body.token; assert(ingressToken.startsWith('obi_'));
    assert.equal(created.body.integration.allowTextDelegation, true);
    assert.equal((await call('app-connections', undefined, ingressToken)).status, 401);
    const accepted = await call('integrations/requests', happyInput, ingressToken);
    assert.equal(accepted.status, 200); assert.equal(accepted.body.request.botId, 'brain');
    const happy = await result(accepted.body.request.id);
    assert.deepEqual(modelErrors, []);
    assert.equal(happy.status, 'done'); assert.equal(happy.text, 'APP_AUTH_CONFIRMED:owned-full-stack:BUSINESS_RESULT_71');
    assert.equal(businessCalls.length, 1); assert.equal(modelCalls.length, 3); assert.deepEqual(modelErrors, []);
    const duplicate = await call('integrations/requests', happyInput, ingressToken);
    assert.equal(duplicate.body.duplicate, true); assert.equal(duplicate.body.request.id, happy.id);
    assert.equal(modelCalls.length, 3); assert.equal(businessCalls.length, 1);

    const revoked = await call('app-connections/revoke', { connectionId, botId: 'brain' });
    assert.equal(revoked.status, 200);
    const deniedAccepted = await call('integrations/requests', revokedInput, ingressToken);
    assert.equal(deniedAccepted.status, 200);
    const denied = await result(deniedAccepted.body.request.id);
    assert.deepEqual(modelErrors, []);
    assert.equal(denied.status, 'done'); assert.match(denied.text, /^APP_AUTH_DENIED:.*未获准/);
    assert.equal(modelCalls.length, 6); assert.equal(businessCalls.length, 1);
    const duplicateDenied = await call('integrations/requests', revokedInput, ingressToken);
    assert.equal(duplicateDenied.body.duplicate, true); assert.equal(modelCalls.length, 6);
    const history = runtime.integrations.executor.history.data;
    assert(history.runs.every(run => run.engine === 'dsh' && run.status === 'done'));
    assert(history.events.some(event => event.name === 'app_connection_call' && event.type === 'result' && event.code === 'APP_ACTION_DENIED'));
    const applicationAudit = runtime.connections.audit();
    const businessAudit = applicationAudit.events.find(event => event.kind === 'call' && event.status === 'completed');
    assert.equal(businessAudit.actor, 'bot'); assert.equal(businessAudit.botId, 'brain');
    assert.equal(businessAudit.grantRevision, 1); assert.equal(businessAudit.connectionRevision, 1);
    assert.equal(businessAudit.runRef, createHash('sha256').update(happy.id).digest('hex'));
    assert(applicationAudit.events.some(event => event.kind === 'call.denied' && event.actor === 'bot'));
    const { BotProfileStore } = await import('@openbot/bot-agent-runtime');
    const profile = await new BotProfileStore({ rootDir: path.join(home, 'dsh'), pluginCatalog: [] }).get('brain');
    assert.equal(profile.botId, 'brain'); assert.match(profile.revision, /^[a-f0-9]{64}$/);
    assert.equal(runtime.execution, null); assert.equal(runtime.state.bots[0].containerEnabled, false);
    assert.equal(runtime.state.bots[0].permissionRevision, 0);
    noSecrets({ publicResults, history, audit: runtime.connections.audit() }, 'results and audits');
    assert(!JSON.stringify(modelCalls).includes('PRIVATE_DESKTOP_HISTORY_NOT_FOR_INGRESS'));

    const unfinished = await call('integrations/requests', unfinishedInput, ingressToken);
    assert.equal(unfinished.status, 200); await heldModel.promise; assert.equal(modelCalls.length, 7);
    await node.close(); await heldClosed.promise;
    assert.equal(runtime.integrations.active.size, 0); assert.equal(runtime.integrations.executor.active.size, 0);
    assert.equal(runtime.integrations.executor.board.live.size, 0);
    assert.equal(runtime.integrations.data.jobs.find(job => job.id === unfinished.body.request.id).status, 'interrupted');
    assert.equal(heldResponse.destroyed, true);

    await open(true);
    const cold = await call('app-connections'); assert.equal(cold.status, 200); publicResults.push(cold.body);
    assert.equal(cold.body.connections[0].id, connectionId); assert.equal(cold.body.connections[0].status, 'connected');
    assert.deepEqual(cold.body.grants, []); assert.deepEqual(runtime.connections.listForBot({ botId: 'brain' }).connections, []);
    const recovered = await result(unfinished.body.request.id); assert.equal(recovered.status, 'interrupted');
    const prior = await call('integrations/requests', unfinishedInput, ingressToken);
    assert.equal(prior.body.duplicate, true); assert.equal(prior.body.request.status, 'interrupted');
    const oldHappy = await call('integrations/requests', happyInput, ingressToken);
    assert.equal(oldHappy.body.duplicate, true); assert.equal(oldHappy.body.request.text, happy.text);
    await delay(40); assert.equal(modelCalls.length, 7); assert.equal(businessCalls.length, 1);
    noSecrets({ publicResults, prior, oldHappy, audit: runtime.connections.audit(), history: runtime.integrations.executor.history.data,
      gateway: runtime.integrations.data }, 'cold-start receipt, state and audit projections');
    for (const entry of walk(path.join(home, 'dsh'))) {
      const bytes = fs.readFileSync(entry);
      assert(privateValues().every(secret => !bytes.includes(Buffer.from(secret))), 'DSH persisted state must not contain credentials');
    }
    assert.deepEqual(modelErrors, []);
    t.diagnostic('7 actual loopback model HTTP requests; default DSH; 1 business execution; revoked and duplicate requests execute no provider action; pending model HTTP canceled by normal Node close.');
  } finally {
    if (node) await node.close();
    models.closeIdleConnections();
    await new Promise(resolve => models.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
    assert.equal(fs.existsSync(home), false);
  }
});

function walk(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(file));
    else if (entry.isFile()) files.push(file); // Do not follow any links outside the owned fixture.
  }
  return files;
}
