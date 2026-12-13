'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const { Config } = require('../src/config');
const { BotServiceManager } = require('../src/bot-service-manager');
const { BotCreationService } = require('../src/bot-creation-service');
const builtinAgents = require('../src/agents');
const {
  normalizeAgentPolicy,
  detectSandboxBackends,
  resolveSandboxBackend,
  buildSeatbeltProfile,
  buildCodexExecArgs,
  buildDockerArgs,
  buildAppleContainerArgs,
  buildSanitizedEnv,
  composeConstrainedPrompt,
  ConstrainedCodexRunner,
} = require('../src/constrained-codex-runner');

const options = { timeout: 30000 };

async function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

async function closeServer(server) {
  return new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
}

async function freePort() {
  const s = http.createServer();
  const port = await listen(s);
  await closeServer(s);
  return port;
}

async function until(check, label, timeout = 5000) {
  const deadline = Date.now() + timeout;
  do {
    const val = await check();
    if (val) return val;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail('Timed out: ' + label);
}

test('real macOS Seatbelt profile isolates reads and distinguishes read-only vs workspace-write', options, t => {
  if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec')) {
    t.skip('macOS Seatbelt unavailable on this runner');
    return;
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-sbpl-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeHome = path.join(root, 'fake-home');
  const sshDir = path.join(fakeHome, '.ssh');
  const codexPersonalDir = path.join(fakeHome, '.codex');
  const docsDir = path.join(fakeHome, 'Documents');
  const runRoot = path.join(root, 'run-1');
  const workspaceDir = path.join(runRoot, 'workspace');
  const codexHome = path.join(runRoot, 'codex-home');
  const tmpDir = path.join(runRoot, 'tmp');
  const outsideFile = path.join(root, 'outside-forbidden.txt');
  const roProfilePath = path.join(root, 'ro.sb');
  const rwProfilePath = path.join(root, 'rw.sb');

  fs.mkdirSync(sshDir, { recursive: true });
  fs.mkdirSync(codexPersonalDir, { recursive: true });
  fs.mkdirSync(docsDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(path.join(sshDir, 'id_rsa'), 'PRIVATE_SSH_KEY_SECRET');
  fs.writeFileSync(path.join(codexPersonalDir, 'auth.json'), 'PRIVATE_CODEX_AUTH_SECRET');
  fs.writeFileSync(path.join(docsDir, 'notes.txt'), 'PRIVATE_DOCS_SECRET');
  fs.writeFileSync(outsideFile, 'OUTSIDE_INITIAL');

  const execRoots = [path.dirname(process.execPath)];
  const roProfile = buildSeatbeltProfile({
    workspaceDir,
    codexHome,
    tmpDir,
    runRoot,
    sandboxMode: 'read-only',
    homeDir: fakeHome,
    extraReadPaths: execRoots,
  });
  const rwProfile = buildSeatbeltProfile({
    workspaceDir,
    codexHome,
    tmpDir,
    runRoot,
    sandboxMode: 'workspace-write',
    homeDir: fakeHome,
    extraReadPaths: execRoots,
  });
  fs.writeFileSync(roProfilePath, roProfile);
  fs.writeFileSync(rwProfilePath, rwProfile);

  const probeScript = `
    const fs = require('node:fs');
    const path = require('node:path');
    const out = {};
    const tryOp = (fn) => { try { return { ok: true, value: fn() }; } catch (e) { return { ok: false, code: e.code || e.message }; } };
    out.writeWs = tryOp(() => fs.writeFileSync(${JSON.stringify(path.join(workspaceDir, 'probe.txt'))}, 'x'));
    out.writeTmp = tryOp(() => fs.writeFileSync(${JSON.stringify(path.join(tmpDir, 'probe.txt'))}, 'x'));
    out.writeHome = tryOp(() => fs.writeFileSync(${JSON.stringify(path.join(codexHome, 'probe.txt'))}, 'x'));
    out.writeOutside = tryOp(() => fs.writeFileSync(${JSON.stringify(outsideFile)}, 'MUTATED'));
    out.readSsh = tryOp(() => fs.readFileSync(${JSON.stringify(path.join(sshDir, 'id_rsa'))}, 'utf8'));
    out.readCodex = tryOp(() => fs.readFileSync(${JSON.stringify(path.join(codexPersonalDir, 'auth.json'))}, 'utf8'));
    out.readDocs = tryOp(() => fs.readFileSync(${JSON.stringify(path.join(docsDir, 'notes.txt'))}, 'utf8'));
    console.log(JSON.stringify(out));
  `;

  const roRes = spawnSync('/usr/bin/sandbox-exec', ['-f', roProfilePath, process.execPath, '-e', probeScript], { encoding: 'utf8' });
  assert.equal(roRes.status, 0, roRes.stderr);
  const roOut = JSON.parse(roRes.stdout.trim());
  assert.equal(roOut.writeWs.ok, false);
  assert.equal(roOut.writeTmp.ok, true);
  assert.equal(roOut.writeHome.ok, true);
  assert.equal(roOut.writeOutside.ok, false);
  assert.equal(roOut.readSsh.ok, false);
  assert.equal(roOut.readCodex.ok, false);
  assert.equal(roOut.readDocs.ok, false);

  const rwRes = spawnSync('/usr/bin/sandbox-exec', ['-f', rwProfilePath, process.execPath, '-e', probeScript], { encoding: 'utf8' });
  assert.equal(rwRes.status, 0, rwRes.stderr);
  const rwOut = JSON.parse(rwRes.stdout.trim());
  assert.equal(rwOut.writeWs.ok, true);
  assert.equal(rwOut.writeOutside.ok, false);
  assert.equal(rwOut.readSsh.ok, false);
  assert.equal(rwOut.readCodex.ok, false);
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'OUTSIDE_INITIAL');
});

test('pluggable container backends build strict args, whitelist env, and fail closed when unavailable', () => {
  assert.throws(() => normalizeAgentPolicy({ mode: 'unrestricted', billingProfileId: 'p1' }), { code: 'INVALID_AGENT_POLICY' });
  assert.throws(() => normalizeAgentPolicy({ mode: 'constrained' }), { code: 'CONSTRAINED_BILLING_KEY_REQUIRED' });
  assert.throws(() => normalizeAgentPolicy({ mode: 'constrained', billingProfileId: 'p1', maxTurnTimeoutSec: 5 }), { code: 'INVALID_AGENT_POLICY' });
  assert.throws(() => normalizeAgentPolicy({ mode: 'constrained', billingProfileId: 'p1', maxConcurrent: 99 }), { code: 'INVALID_AGENT_POLICY' });

  const env = buildSanitizedEnv({
    codexHome: '/tmp/ephemeral-home',
    tmpDir: '/tmp/ephemeral-tmp',
    apiKey: 'sk-billing-secret-only',
    hostEnv: {
      OPENAI_API_KEY: 'PERSONAL_OPENAI_SHOULD_NOT_LEAK',
      ANTHROPIC_API_KEY: 'PERSONAL_ANTHROPIC_SHOULD_NOT_LEAK',
      GITHUB_TOKEN: 'PERSONAL_GH_TOKEN',
      AWS_SECRET_ACCESS_KEY: 'PERSONAL_AWS_SECRET',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
    },
  });
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.OPENBOT_SHARED_BILLING_API_KEY, 'sk-billing-secret-only');
  assert.equal(env.CODEX_HOME, '/tmp/ephemeral-home');
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');

  const codexArgs = buildCodexExecArgs({
    workspaceDir: '/workspace',
    model: 'gpt-5.4',
    billingBaseUrl: 'https://api.example.com/v1',
  });
  assert.ok(codexArgs.includes('--ephemeral'));
  assert.ok(codexArgs.includes('--ignore-user-config'));
  assert.ok(codexArgs.includes('--ignore-rules'));
  assert.ok(codexArgs.includes('--skip-git-repo-check'));
  assert.ok(codexArgs.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(codexArgs.includes('mcp_servers={}'));

  const dockerArgs = buildDockerArgs({ workspaceDir: '/tmp/ws1', sandboxMode: 'read-only', codexArgs });
  assert.ok(dockerArgs.includes('--read-only'));
  assert.ok(dockerArgs.includes('--cap-drop=ALL'));
  assert.ok(dockerArgs.includes('--security-opt=no-new-privileges'));
  assert.ok(dockerArgs.includes('/tmp/ws1:/workspace:ro'));
  assert.ok(dockerArgs.includes('OPENBOT_SHARED_BILLING_API_KEY'));
  assert.equal(dockerArgs.some(a => a.includes('sk-billing-secret-only')), false);

  const dockerRwArgs = buildDockerArgs({ workspaceDir: '/tmp/ws1', sandboxMode: 'workspace-write', codexArgs });
  assert.ok(dockerRwArgs.includes('/tmp/ws1:/workspace:rw'));

  const appleArgs = buildAppleContainerArgs({ workspaceDir: '/tmp/ws1', sandboxMode: 'read-only', codexArgs });
  assert.ok(appleArgs.includes('--volume'));
  assert.ok(appleArgs.includes('/tmp/ws1:/workspace:ro'));
  assert.ok(appleArgs.includes('/workspace'));

  // Stopped daemon renders unavailable and never downgrades explicitly chosen container backend to seatbelt
  const stoppedBackends = detectSandboxBackends({
    platform: 'darwin',
    existsSync: p => p === '/usr/bin/sandbox-exec',
    findBin: name => (name === 'docker' ? '/usr/local/bin/docker' : ''),
    execFileSync: () => { throw new Error('Cannot connect to Docker daemon'); },
  });
  assert.equal(stoppedBackends.seatbelt.available, true);
  assert.equal(stoppedBackends.docker.installed, true);
  assert.equal(stoppedBackends.docker.available, false);
  assert.equal(stoppedBackends['apple-container'].available, false);

  assert.throws(
    () => resolveSandboxBackend('docker', { backends: stoppedBackends }),
    { code: 'CONSTRAINED_SANDBOX_UNAVAILABLE' }
  );
  assert.throws(
    () => resolveSandboxBackend('apple-container', { backends: stoppedBackends }),
    { code: 'CONSTRAINED_SANDBOX_UNAVAILABLE' }
  );
  assert.equal(resolveSandboxBackend('auto', { backends: stoppedBackends }).id, 'seatbelt');

  // If no sandbox at all exists (e.g. non-darwin with no docker), auto fails closed
  const noBackends = detectSandboxBackends({
    platform: 'linux',
    existsSync: () => false,
    findBin: () => '',
  });
  assert.throws(() => resolveSandboxBackend('auto', { backends: noBackends }), { code: 'CONSTRAINED_SANDBOX_UNAVAILABLE' });
});

test('ConstrainedCodexRunner executes live Codex CLI inside Seatbelt and cleans up ephemeral temp dirs', options, async t => {
  if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec') || !fs.existsSync('/Users/mac/.local/bin/codex')) {
    t.skip('Seatbelt or Codex CLI unavailable');
    return;
  }

  let capturedAuth = '';
  let capturedBody = '';
  const server = http.createServer(async (req, res) => {
    capturedAuth = req.headers.authorization || '';
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    capturedBody = Buffer.concat(chunks).toString('utf8');
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    const ev = (type, payload) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
    const msg = {
      id: 'msg_1',
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'CONSTRAINED_LIVE_SANDBOX_REPLY', annotations: [] }],
    };
    ev('response.created', { response: { id: 'resp_1', status: 'in_progress', output: [] } });
    ev('response.output_item.added', { output_index: 0, item: { id: 'msg_1', type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
    ev('response.content_part.added', { item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
    ev('response.output_text.delta', { item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'CONSTRAINED_LIVE_SANDBOX_REPLY' });
    ev('response.output_text.done', { item_id: 'msg_1', output_index: 0, content_index: 0, text: 'CONSTRAINED_LIVE_SANDBOX_REPLY' });
    ev('response.output_item.done', { output_index: 0, item: msg });
    ev('response.completed', { response: { id: 'resp_1', status: 'completed', output: [msg], usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 } } });
    res.end();
  });
  const port = await listen(server);
  t.after(() => closeServer(server));

  const tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-runner-tmp-'));
  t.after(() => fs.rmSync(tmpBaseDir, { recursive: true, force: true }));

  const runner = new ConstrainedCodexRunner({
    tmpBaseDir,
    env: { ...process.env, PATH: '/Users/mac/.local/bin:/usr/bin:/bin' },
  });
  const result = await runner.execute({
    bot: {
      id: 'codex-1',
      model: 'gpt-5.4',
      persona: 'STRICT_PERSONA_ONLY',
      memory: { profile: 'SECRET_MEMORY_NEVER_SENT' },
      files: [{ name: 'secret.txt', content: 'SECRET_FILE_NEVER_SENT' }],
    },
    policy: {
      mode: 'constrained',
      billingProfileId: 'billing-test',
      sandboxBackend: 'seatbelt',
      sandboxMode: 'read-only',
      maxTurnTimeoutSec: 30,
      maxConcurrent: 2,
    },
    billingProfile: {
      profileId: 'billing-test',
      apiKey: 'sk-billing-test-live-12345',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'gpt-5.4',
    },
    messages: [{ role: 'user', text: 'Reply with token' }],
  });

  assert.equal(result.text, 'CONSTRAINED_LIVE_SANDBOX_REPLY');
  assert.equal(result.sandboxBackend, 'seatbelt');
  assert.equal(capturedAuth, 'Bearer sk-billing-test-live-12345');
  assert.equal(capturedBody.includes('SECRET_MEMORY_NEVER_SENT'), false);
  assert.equal(capturedBody.includes('SECRET_FILE_NEVER_SENT'), false);
  assert.ok(capturedBody.includes('STRICT_PERSONA_ONLY'));
  assert.deepEqual(fs.readdirSync(tmpBaseDir), []);
});

test('BotServiceManager constrained Codex lifecycle: REST, OpenAI compat, concurrency, quota, revocation, billing & autostart', options, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-constrained-mgr-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const config = new Config(home);
  assert.equal(config.upsertProfile({
    id: 'billing-pro',
    name: 'Shared Billing Key',
    baseUrl: 'https://billing.example.com/v1',
    model: 'gpt-5.4',
    apiKey: 'sk-explicit-billing-key-999999',
  }).ok, true);

  const state = {
    version: 6,
    primaryBotId: 'codex-share',
    activeId: 'codex-share',
    shared: { files: [{ name: 'SHARED_SECRET', content: 'SHARED_SECRET_DATA' }], skills: [{ name: 'SHARED_SKILL' }] },
    bots: [
      {
        id: 'codex-share',
        name: 'Codex 分享助手',
        agent: { id: 'codex', transport: 'cli', model: 'gpt-5.4' },
        workspaceBinding: { workspaceId: 'ws_private', rootPath: '/Users/mac/private-project' },
        codexHomeId: 'personal-home-123',
        model: 'gpt-5.4',
        persona: 'PUBLIC_CODEX_PERSONA',
        toolsEnabled: true,
        messages: [{ role: 'user', text: 'PRIVATE_CHAT_MSG' }],
        memory: { profile: 'PRIVATE_USER_MEMORY', journal: ['PRIVATE_JOURNAL'] },
        files: [{ name: 'private.md', content: 'PRIVATE_BOT_FILE' }],
        skills: [{ name: 'private-skill', content: 'PRIVATE_SKILL_CONTENT' }],
      },
      {
        id: 'api-only',
        name: 'API 助手',
        providerId: 'billing-pro',
        model: 'gpt-5.4',
        harness: 'legacy',
        toolsEnabled: false,
      },
      {
        id: 'claude-bot',
        name: 'Claude 助手',
        agent: { id: 'claude', transport: 'cli' },
        toolsEnabled: false,
      },
    ],
  };

  const runnerCalls = [];
  let holdResolve = null;
  let abortedCount = 0;
  const fakeBackends = {
    seatbelt: { id: 'seatbelt', label: 'macOS Seatbelt', installed: true, available: true, bin: '/usr/bin/sandbox-exec', reason: '' },
    docker: { id: 'docker', label: 'Docker Container', installed: false, available: false, bin: '', reason: '未安装 Docker CLI' },
    'apple-container': { id: 'apple-container', label: 'Apple Container', installed: false, available: false, bin: '', reason: '未安装 Apple container CLI' },
  };
  const fakeRunner = {
    detectBackends: () => fakeBackends,
    resolveCodexCommand: () => ({ command: '/usr/local/bin/codex', launch: null }),
    async execute({ bot, policy, billingProfile, messages, signal }) {
      const promptText = composeConstrainedPrompt({ bot, messages });
      runnerCalls.push({ bot, policy, billingProfile, promptText });
      assert.equal(bot.memory, undefined);
      assert.equal(bot.files, undefined);
      assert.equal(bot.skills, undefined);
      assert.equal(bot.workspaceBinding, undefined);
      assert.equal(bot.codexHomeId, undefined);
      assert.equal(billingProfile.apiKey, 'sk-explicit-billing-key-999999');
      assert.equal(promptText.includes('PRIVATE_USER_MEMORY'), false);
      assert.equal(promptText.includes('PRIVATE_CHAT_MSG'), false);
      assert.equal(promptText.includes('PRIVATE_BOT_FILE'), false);
      assert.equal(promptText.includes('PRIVATE_SKILL_CONTENT'), false);

      const lastMsg = messages[messages.length - 1]?.text || '';
      if (lastMsg.startsWith('SLOW_')) {
        await new Promise((resolve, reject) => {
          holdResolve = resolve;
          if (signal) {
            signal.addEventListener('abort', () => {
              abortedCount++;
              reject(Object.assign(new Error('Aborted'), { code: 'REQUEST_ABORTED' }));
            }, { once: true });
          }
        });
      }
      return {
        text: `SANDBOX_REPLY(${policy.sandboxMode}): ${lastMsg}`,
        model: 'gpt-5.4',
        stop: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    },
    async stopAll() {},
  };

  const port = await freePort();
  const manager = new BotServiceManager({
    home,
    getState: () => state,
    config,
    constrainedRunner: fakeRunner,
  });
  t.after(() => manager.close());

  await manager.configure({ port, openAIChatEnabled: true });

  // 1) Legacy plain publish on Codex Bot without agentPolicy must STILL reject with CLI_ACP_UNSUPPORTED
  await assert.rejects(() => manager.publish({ botId: 'codex-share' }), { code: 'CLI_ACP_UNSUPPORTED' });

  // 2) Reject non-Codex bots (API bot & Claude bot) under constrained mode
  await assert.rejects(() => manager.publish({
    botId: 'api-only',
    agentPolicy: { mode: 'constrained', billingProfileId: 'billing-pro' },
  }), { code: 'CONSTRAINED_CODEX_ONLY' });
  await assert.rejects(() => manager.publish({
    botId: 'claude-bot',
    agentPolicy: { mode: 'constrained', billingProfileId: 'billing-pro' },
  }), { code: 'CONSTRAINED_CODEX_ONLY' });

  // 3) Reject missing billing profile or unavailable container backend
  await assert.rejects(() => manager.publish({
    botId: 'codex-share',
    agentPolicy: { mode: 'constrained', billingProfileId: 'nonexistent' },
  }), { code: 'CONSTRAINED_BILLING_KEY_REQUIRED' });
  await assert.rejects(() => manager.publish({
    botId: 'codex-share',
    agentPolicy: { mode: 'constrained', billingProfileId: 'billing-pro', sandboxBackend: 'docker' },
  }), { code: 'CONSTRAINED_SANDBOX_UNAVAILABLE' });

  // 4) Publish Codex Bot in constrained mode
  const pubStatus = await manager.publish({
    botId: 'codex-share',
    agentPolicy: {
      mode: 'constrained',
      billingProfileId: 'billing-pro',
      sandboxBackend: 'auto',
      sandboxMode: 'read-only',
      maxTurnTimeoutSec: 60,
      maxConcurrent: 1,
    },
  });
  const pub = pubStatus.publications[0];
  assert.equal(pub.available, true);
  assert.equal(pub.shareMode, 'constrained');
  assert.equal(pub.resolvedSandboxBackend, 'seatbelt');
  assert.equal(pubStatus.bots.find(b => b.id === 'codex-share').available, false);
  assert.equal(pubStatus.bots.find(b => b.id === 'codex-share').constrainedShareSupported, true);
  assert.equal(JSON.stringify(pubStatus).includes('sk-explicit-billing-key-999999'), false);

  // Web tools forbidden on constrained publication
  await assert.rejects(() => manager.setWebPolicy({
    publicationId: pub.id,
    expectedRevision: pub.webPolicy.revision,
    modelTools: ['web_search'],
    directTools: [],
    profileId: 'billing-pro',
  }), { code: 'CONSTRAINED_WEB_TOOLS_FORBIDDEN' });

  // 5) Mint caller grants (1 normal, 1 quota=1)
  const g1 = await manager.grant({
    publicationId: pub.id,
    name: 'Friend Client',
    readOnly: false,
    requestsPerMinute: 60,
  });
  const gQuota = await manager.grant({
    publicationId: pub.id,
    name: 'Quota Client',
    readOnly: false,
    requestsPerMinute: 60,
    dailyRequestLimit: 1,
  });

  // 6) Start listener & verify service.json / settings.json strict separation
  await manager.start();
  const serviceJsonText = fs.readFileSync(path.join(home, 'bot-service', 'service.json'), 'utf8');
  assert.equal(serviceJsonText.includes('agentPolicy'), false);
  assert.equal(serviceJsonText.includes('sk-explicit-billing-key-999999'), false);
  const settingsJsonText = fs.readFileSync(path.join(home, 'bot-service', 'settings.json'), 'utf8');
  assert.ok(settingsJsonText.includes('billing-pro'));
  assert.equal(settingsJsonText.includes('sk-explicit-billing-key-999999'), false);

  // 7) REST submit & poll
  const submitRes = await fetch(`http://127.0.0.1:${port}/v1/bots/${pub.id}/requests`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${g1.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId: 'req-rest-1', conversationId: 'conv-1', text: 'HELLO_REST' }),
  });
  assert.ok([200, 202].includes(submitRes.status), 'Expected 200 or 202, got ' + submitRes.status);
  const submitted = await submitRes.json();
  const settled = await until(async () => {
    const r = await fetch(`http://127.0.0.1:${port}/v1/bots/${pub.id}/requests/${submitted.request.id}`, {
      headers: { Authorization: `Bearer ${g1.token}` },
    });
    const body = await r.json();
    return ['done', 'failed', 'canceled'].includes(body.request?.status) ? body.request : null;
  }, 'REST constrained Codex run');
  assert.equal(settled.status, 'done');
  assert.equal(settled.text, 'SANDBOX_REPLY(read-only): HELLO_REST');

  // 8) OpenAI Chat Compat (non-stream + stream)
  const oaiRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${g1.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: pub.id, messages: [{ role: 'user', content: 'HELLO_OAI' }] }),
  });
  assert.equal(oaiRes.status, 200);
  const oaiBody = await oaiRes.json();
  assert.equal(oaiBody.choices[0].message.content, 'SANDBOX_REPLY(read-only): HELLO_OAI');

  const sseRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${g1.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: `bot:${pub.botId}`, stream: true, messages: [{ role: 'user', content: 'HELLO_SSE' }] }),
  });
  assert.equal(sseRes.status, 200);
  const sseText = await sseRes.text();
  assert.ok(sseText.includes('SANDBOX_REPLY(read-only): HELLO_SSE'));
  assert.ok(sseText.includes('data: [DONE]'));

  // 9) dailyRequestLimit = 1 enforced (429 DAILY_QUOTA_EXCEEDED)
  const q1 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${gQuota.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: pub.id, messages: [{ role: 'user', content: 'Q1' }] }),
  });
  assert.equal(q1.status, 200);
  const q2 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${gQuota.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: pub.id, messages: [{ role: 'user', content: 'Q2' }] }),
  });
  assert.equal(q2.status, 429);
  const q2Err = await q2.json();
  assert.equal(q2Err.error.code, 'DAILY_QUOTA_EXCEEDED');

  // 10) maxConcurrent: 1 rejects 2nd concurrent call with 429, and revoking grant aborts 1st in-flight call
  const slowFetch = fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${g1.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: pub.id, messages: [{ role: 'user', content: 'SLOW_FIRST' }] }),
  });
  await until(() => runnerCalls.some(c => c.promptText.includes('SLOW_FIRST')), 'slow turn started');

  const secondConcurrent = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${g1.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: pub.id, messages: [{ role: 'user', content: 'SECOND_BLOCKED' }] }),
  });
  assert.equal(secondConcurrent.status, 429);

  await manager.revoke({ grantId: g1.grantId });
  await until(() => abortedCount >= 1, 'revoke aborted in-flight constrained turn');
  const slowSettled = await slowFetch;
  assert.equal(slowSettled.ok, false);
  assert.ok([401, 403, 500, 502, 503].includes(slowSettled.status), 'Expected failure HTTP status after grant revocation, got ' + slowSettled.status);
  if (holdResolve) holdResolve();

  // 11) setAgentPolicy updates workspace-write and maxConcurrent
  const updated = await manager.setAgentPolicy({
    publicationId: pub.id,
    agentPolicy: {
      mode: 'constrained',
      billingProfileId: 'billing-pro',
      sandboxBackend: 'seatbelt',
      sandboxMode: 'workspace-write',
      maxTurnTimeoutSec: 90,
      maxConcurrent: 3,
    },
  });
  assert.equal(updated.publications[0].agentPolicy.sandboxMode, 'workspace-write');
  assert.equal(updated.publications[0].agentPolicy.maxConcurrent, 3);

  // 12) Removing billing API key marks publication unavailable and blocks requests / autostart
  config.upsertProfile({ id: 'billing-pro', baseUrl: 'https://billing.example.com/v1', clearKey: true });
  assert.equal(manager.status().publications[0].available, false);
  assert.throws(() => manager.validateAutoStartPublication(manager.publication(pub.id)), { code: 'CONSTRAINED_BILLING_KEY_REQUIRED' });
  await assert.rejects(() => manager.grant({
    publicationId: pub.id,
    name: 'Blocked Grant',
    readOnly: true,
    requestsPerMinute: 30,
  }), { code: 'CONSTRAINED_BILLING_KEY_REQUIRED' });

  // Restore billing key & verify validateAutoStartPublication + autoStart restore cycle
  config.upsertProfile({ id: 'billing-pro', baseUrl: 'https://billing.example.com/v1', apiKey: 'sk-explicit-billing-key-999999', model: 'gpt-5.4' });
  manager.validateAutoStartPublication(manager.publication(pub.id));
  await manager.close();

  // Deterministic restoreAutoStart test isolated from any live host process bound to port 4818
  const autoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-constrained-auto-'));
  t.after(() => fs.rmSync(autoHome, { recursive: true, force: true }));
  let fakeServiceClosed = false;
  let fakeServerClosed = false;
  const stubLoadModule = async () => {
    const real = await import('@openbot/bot-service');
    return {
      ...real,
      createBotServer: async ({ service } = {}) => {
        const srv = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
        const actualPort = await listen(srv);
        const origClose = srv.close.bind(srv);
        return {
          server: srv,
          url: 'http://127.0.0.1:' + actualPort,
          close: async () => {
            fakeServerClosed = true;
            srv.closeAllConnections?.();
            await new Promise(resolve => origClose(() => resolve()));
            if (service?.close) await service.close();
          },
        };
      },
      createService: async (cfg, opts) => {
        const svc = await real.createService(cfg, opts);
        const origClose = svc.close.bind(svc);
        svc.close = async () => {
          fakeServiceClosed = true;
          return origClose();
        };
        return svc;
      },
    };
  };
  const autoMgr = new BotServiceManager({
    home: autoHome,
    getState: () => state,
    config,
    constrainedRunner: fakeRunner,
    loadModule: stubLoadModule,
  });
  t.after(() => autoMgr.close());
  const autoPubRes = await autoMgr.publish({
    botId: 'codex-share',
    agentPolicy: {
      mode: 'constrained',
      billingProfileId: 'billing-pro',
      sandboxBackend: 'seatbelt',
      sandboxMode: 'read-only',
      maxTurnTimeoutSec: 60,
      maxConcurrent: 2,
    },
  });
  const autoPubId = autoPubRes.publications[0].id;
  await autoMgr.start();
  const armed = await autoMgr.setAutoStart({ publicationId: autoPubId });
  assert.equal(armed.autoStart.publicationId, autoPubId);
  await autoMgr.close();
  assert.equal(fakeServerClosed || fakeServiceClosed, true);

  const restoredMgr = new BotServiceManager({
    home: autoHome,
    getState: () => state,
    config,
    constrainedRunner: fakeRunner,
    loadModule: stubLoadModule,
  });
  t.after(() => restoredMgr.close());
  const restored = await restoredMgr.restoreAutoStart();
  assert.equal(restored.running, true);
  assert.equal(restored.publications[0].shareMode, 'constrained');
});

test('availableBillingProfiles honors Config.view().hasKey without leaking apiKey', options, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-billing-cfg-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-billing-svc-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const cfg = new Config(dir);
  const rawSecret = 'sk-real-config-view-secret-abc987';
  assert.equal(cfg.upsertProfile({
    id: 'billing-keyed',
    name: 'Keyed Billing Profile',
    baseUrl: 'https://billing.example.com/v1',
    model: 'gpt-5.4',
    apiKey: rawSecret,
  }).ok, true);
  assert.equal(cfg.upsertProfile({
    id: 'billing-empty',
    name: 'Empty Billing Profile',
    baseUrl: 'https://billing.example.com/v1',
    clearKey: true,
  }).ok, true);

  const mgr = new BotServiceManager({
    home,
    getState: () => ({ bots: [] }),
    config: cfg,
  });
  t.after(() => mgr.close());

  const status = mgr.status();
  const keyed = status.billingProfiles.find(p => p.id === 'billing-keyed');
  const empty = status.billingProfiles.find(p => p.id === 'billing-empty');
  assert.deepEqual(keyed, {
    id: 'billing-keyed',
    name: 'Keyed Billing Profile',
    model: 'gpt-5.4',
    baseUrl: 'https://billing.example.com/v1',
    keyPresent: true,
    ready: true,
  });
  assert.deepEqual(empty, {
    id: 'billing-empty',
    name: 'Empty Billing Profile',
    model: '',
    baseUrl: 'https://billing.example.com/v1',
    keyPresent: false,
    ready: false,
  });
  assert.equal(JSON.stringify(status).includes(rawSecret), false);
});

test('one-click Codex creation without transport succeeds via BotCreationService and publishes as constrained', options, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-oneclick-cfg-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-oneclick-svc-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const cfg = new Config(dir);
  assert.equal(cfg.upsertProfile({
    id: 'billing-oneclick',
    name: 'One-click Billing',
    baseUrl: 'https://billing.example.com/v1',
    model: 'gpt-5.4',
    apiKey: 'sk-oneclick-billing-key-123456',
  }).ok, true);

  let state = { version: 6, primaryBotId: '', activeId: '', bots: [] };
  const fakeRuntime = {
    ...builtinAgents,
    detectAgents: async () => [{ id: 'codex', installed: true, path: '/bin/sh', version: '0.165.0' }],
  };
  const creation = new BotCreationService({
    runtime: fakeRuntime,
    env: { ...process.env, OPENBOT_CODEX_APP_SERVER_BIN: '/bin/sh' },
    getState: () => state,
    commitState: next => {
      state = next;
      return { ok: true };
    },
  });

  const created = await creation.create({
    name: '共享版 Codex 评审',
    executorId: 'agent:codex',
    model: 'gpt-5.4',
    persona: '只读静态审查',
  });
  assert.equal(created.ok, true);
  const createdBot = state.bots.find(b => b.id === created.botId);
  assert.equal(createdBot?.agent?.id, 'codex');

  const fakeRunner = {
    detectBackends: () => ({
      seatbelt: { id: 'seatbelt', label: 'macOS Seatbelt (sandbox-exec)', installed: true, available: true, bin: '/usr/bin/sandbox-exec', reason: '' },
      docker: { id: 'docker', label: 'Docker Container', installed: false, available: false, bin: '', reason: 'no docker' },
      'apple-container': { id: 'apple-container', label: 'Apple Container', installed: false, available: false, bin: '', reason: 'no container' },
    }),
    resolveCodexCommand: () => ({ path: '/bin/sh', runtimeBinary: '/bin/sh' }),
  };
  const mgr = new BotServiceManager({
    home,
    getState: () => state,
    config: cfg,
    constrainedRunner: fakeRunner,
  });
  t.after(() => mgr.close());

  const pubStatus = await mgr.publish({
    botId: created.botId,
    agentPolicy: {
      mode: 'constrained',
      billingProfileId: 'billing-oneclick',
      sandboxBackend: 'seatbelt',
      sandboxMode: 'read-only',
      maxTurnTimeoutSec: 180,
      maxConcurrent: 2,
    },
  });
  assert.equal(pubStatus.publications.length, 1);
  assert.equal(pubStatus.publications[0].shareMode, 'constrained');
  assert.equal(pubStatus.publications[0].botId, created.botId);
});
