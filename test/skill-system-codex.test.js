'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { CodexAppServerClient } = require('../src/codex-app-server');
const {
  runCodexWorkspaceTurn,
  resolveCodexWorkspaceContext,
  prewarmCodexWorkspaceThread
} = require('../src/codex-workspace-executor');
const { CodexHomeRuntime } = require('../src/codex-home-runtime');
const { CodexThreadSessionPool } = require('../src/codex-session-pool');
const { sha } = require('../src/unified-provenance');

const directHost = {
  probe: async () => ({ backend: 'direct', reason: 'daemon-unavailable', daemon: null, probeError: null }),
  ensureDaemon: async () => null
};

function makeFakeServerSource() {
  return `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const mode = process.env.FAKE_SKILL_MODE || 'ok';
const logFile = process.env.FAKE_LOG || '';
const startFile = process.env.START_LOG || '';

if (startFile) {
  fs.appendFileSync(startFile, JSON.stringify({ pid: process.pid, args: process.argv.slice(2), home: process.env.CODEX_HOME || null }) + '\\n');
}

const log = entry => {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n');
};

let extraRoots = [];
let tid = 'native-skill-thread';
let turnSeq = 0;

const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
const reply = (id, result) => emit({ id, result });
const replyErr = (id, code, message) => emit({ id, error: { code, message } });
const notify = (method, params) => emit({ method, params });

function scanSkills(cwds) {
  const roots = [...extraRoots];
  const entries = [];
  const targetCwds = Array.isArray(cwds) && cwds.length > 0 ? cwds : [process.cwd()];
  for (const cwd of targetCwds) {
    const skills = [];
    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const skillMd = path.join(root, entry.name, 'SKILL.md');
        if (!fs.existsSync(skillMd)) continue;
        const raw = fs.readFileSync(skillMd, 'utf8');
        const nameMatch = raw.match(/^name:\\s*(.+)$/m);
        const descMatch = raw.match(/^description:\\s*(.+)$/m);
        skills.push({
          name: nameMatch ? nameMatch[1].trim() : entry.name,
          description: descMatch ? descMatch[1].trim() : '',
          path: skillMd,
          scope: 'user',
          enabled: true,
          pluginId: null
        });
      }
    }
    entries.push({ cwd, skills, errors: [] });
  }
  return { data: entries };
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ method: msg.method, params: msg.params });
  if (msg.method === 'initialize') {
    return reply(msg.id, {
      userAgent: 'Codex Desktop/0.165.0-skill-fixture',
      codexHome: process.env.CODEX_HOME || process.cwd(),
      platformFamily: 'unix',
      platformOs: process.platform === 'darwin' ? 'macos' : 'linux'
    });
  }
  if (msg.method === 'initialized') return;
  if (msg.method === 'skills/extraRoots/set') {
    if (mode === 'legacy-strict') process.exit(99);
    if (mode === 'unsupported-32601') return replyErr(msg.id, -32601, 'Method not found');
    if (mode === 'unsupported-32602') return replyErr(msg.id, -32602, 'Invalid params');
    extraRoots = Array.isArray(msg.params?.extraRoots) ? [...msg.params.extraRoots] : [];
    notify('skills/changed', {});
    return reply(msg.id, {});
  }
  if (msg.method === 'skills/list') {
    if (mode === 'legacy-strict') process.exit(97);
    if (mode === 'unsupported-32601') return replyErr(msg.id, -32601, 'Method not found');
    if (mode === 'unsupported-32602') return replyErr(msg.id, -32602, 'Invalid params');
    return reply(msg.id, scanSkills(msg.params?.cwds));
  }
  if (/^thread\\/(start|resume|fork)$/.test(msg.method)) {
    tid = msg.method === 'thread/resume' ? msg.params.threadId : 'native-skill-thread';
    return reply(msg.id, {
      thread: { id: tid, cwd: msg.params.cwd, forkedFromId: msg.method === 'thread/fork' ? msg.params.threadId : null },
      cwd: msg.params.cwd,
      model: msg.params.model || 'verified-model',
      modelProvider: 'openai',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [msg.params.cwd] }
    });
  }
  if (msg.method === 'turn/start') {
    if (mode === 'legacy-strict') {
      const input = msg.params?.input;
      if (!Array.isArray(input) || input.length !== 1 || input[0].type !== 'text') process.exit(98);
    }
    const turnId = 'turn-' + (++turnSeq);
    reply(msg.id, { turn: { id: turnId, status: 'inProgress' } });
    setTimeout(() => {
      const skillNames = (msg.params?.input || []).filter(item => item.type === 'skill').map(item => item.name);
      const text = JSON.stringify({
        extraRootsCount: extraRoots.length,
        skillNames
      });
      notify('item/agentMessage/delta', { threadId: tid, turnId, itemId: 'm1', delta: text });
      notify('turn/completed', { threadId: tid, turn: { id: turnId, status: 'completed', items: [] } });
    }, 5);
    return;
  }
  if (msg.method === 'thread/unsubscribe') return reply(msg.id, { status: 'unsubscribed' });
  if (msg.method === 'thread/delete') return reply(msg.id, { status: 'deleted' });
  if (msg.method === 'turn/interrupt') return reply(msg.id, {});
});
`;
}

function makeFixture(t, mode = 'ok') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.OPENBOT_CODEX_TEST_ROOT || os.tmpdir(), 'skill-codex-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'work');
  const bin = path.join(root, 'codex');
  const serverFile = path.join(root, 'fake-server.cjs');
  const logFile = path.join(root, 'requests.jsonl');
  const startFile = path.join(root, 'starts.jsonl');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(serverFile, makeFakeServerSource(), 'utf8');
  fs.writeFileSync(bin, `#!${process.execPath}\nrequire(${JSON.stringify(serverFile)});\n`, { mode: 0o700 });
  const stat = fs.statSync(home);
  const codexHome = { id: 'aaaaaaaaaaaa', path: home, identity: `${stat.dev}:${stat.ino}`, credentialStore: 'file' };
  const env = {
    PATH: '/usr/bin:/bin',
    FAKE_SKILL_MODE: mode,
    FAKE_LOG: logFile,
    START_LOG: startFile
  };
  const readJsonl = file => fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : [];
  const createSkillRoot = (folderName, slug, description = 'Skill desc') => {
    const skillRoot = path.join(root, folderName);
    const skillDir = path.join(skillRoot, slug);
    fs.mkdirSync(skillDir, { recursive: true });
    const skillMd = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(skillMd, `---\nname: ${slug}\ndescription: ${description}\n---\n# ${slug}\n`, 'utf8');
    return { skillRoot, skillDir, skillMd };
  };
  const makeClient = (extra = {}) => new CodexAppServerClient({
    bin,
    cwd,
    env: { ...env, CODEX_HOME: home, CODEX_SQLITE_HOME: home, ...(extra.env || {}) },
    timeoutMs: 3000,
    requestTimeoutMs: 2000,
    ...extra
  });
  return {
    root,
    home,
    cwd,
    bin,
    codexHome,
    env,
    createSkillRoot,
    makeClient,
    requests: () => readJsonl(logFile),
    starts: () => readJsonl(startFile)
  };
}

test('omitting or passing empty skills keeps attach and turn/start byte-for-byte backward compatible', async t => {
  const fx = makeFixture(t, 'legacy-strict');
  const client = fx.makeClient();
  t.after(() => client.close().catch(() => {}));

  const attached = await client.attach({ mode: 'start', extraSkillRoots: [] });
  assert.equal(attached.extraSkillRoots, undefined);
  assert.deepEqual(client.appliedExtraSkillRoots, []);

  const r1 = await client.runTurn({ text: 'plain prompt' });
  assert.equal(r1.nativeTurnStatus, 'completed');
  assert.deepEqual(r1.nativeSkillDelivery, { extraRootsApplied: false, explicitSkillsSent: [] });

  const r2 = await client.runTurn({ text: 'empty skills', skills: [], extraSkillRoots: [] });
  assert.equal(r2.nativeTurnStatus, 'completed');
  assert.deepEqual(r2.nativeSkillDelivery, { extraRootsApplied: false, explicitSkillsSent: [] });

  const reqs = fx.requests();
  assert.equal(reqs.some(r => r.method === 'skills/extraRoots/set'), false);
  const turnStarts = reqs.filter(r => r.method === 'turn/start');
  assert.equal(turnStarts.length, 2);
  assert.deepEqual(turnStarts[0].params.input, [{ type: 'text', text: 'plain prompt', text_elements: [] }]);
  assert.deepEqual(turnStarts[1].params.input, [{ type: 'text', text: 'empty skills', text_elements: [] }]);
});

test('setExtraSkillRoots, listSkills, attach ordering, and turn/start SkillUserInput work end-to-end', async t => {
  const fx = makeFixture(t, 'ok');
  const s1 = fx.createSkillRoot('roots-a', 'omini', 'Omini skill');
  const s2 = fx.createSkillRoot('roots-b', 'planner', 'Planner skill');
  const client = fx.makeClient();
  t.after(() => client.close().catch(() => {}));

  const attached = await client.attach({ mode: 'start', extraSkillRoots: [s1.skillRoot] });
  assert.deepEqual(attached.extraSkillRoots, { ok: true, supported: true, extraRoots: [s1.skillRoot] });
  assert.deepEqual(client.appliedExtraSkillRoots, [s1.skillRoot]);

  const listed = await client.listSkills({ cwds: [fx.cwd], forceReload: true });
  assert.equal(listed.ok, true);
  assert.equal(listed.supported, true);
  assert.equal(listed.skills.length, 1);
  assert.equal(listed.skills[0].name, 'omini');
  assert.equal(listed.skills[0].path, s1.skillMd);

  // Also test read-only request() allowlist for skills/list
  const rawList = await client.request('skills/list', { cwds: [fx.cwd] });
  assert.equal(rawList.data[0].skills[0].name, 'omini');

  // Same extraSkillRoots on runTurn should NOT re-send skills/extraRoots/set
  const r1 = await client.runTurn({
    text: 'run with omini',
    extraSkillRoots: [s1.skillRoot],
    skills: [
      { name: 'omini', path: s1.skillMd },
      { name: 'omini', path: s1.skillMd }
    ]
  });
  assert.deepEqual(r1.nativeSkillDelivery, { extraRootsApplied: true, explicitSkillsSent: ['omini'] });
  assert.deepEqual(JSON.parse(r1.text), { extraRootsCount: 1, skillNames: ['omini'] });

  // Changing extraSkillRoots on runTurn triggers skills/extraRoots/set before turn/start
  const r2 = await client.runTurn({
    text: 'run with both',
    extraSkillRoots: [s1.skillRoot, s2.skillRoot],
    skills: [
      { name: 'omini', path: s1.skillMd },
      { name: 'planner', path: s2.skillMd }
    ]
  });
  assert.deepEqual(r2.nativeSkillDelivery, { extraRootsApplied: true, explicitSkillsSent: ['omini', 'planner'] });
  assert.deepEqual(JSON.parse(r2.text), { extraRootsCount: 2, skillNames: ['omini', 'planner'] });
  assert.deepEqual(client.appliedExtraSkillRoots, [s1.skillRoot, s2.skillRoot]);

  const methods = fx.requests().map(r => r.method);
  assert.ok(methods.indexOf('initialize') < methods.indexOf('skills/extraRoots/set'));
  assert.ok(methods.indexOf('skills/extraRoots/set') < methods.indexOf('thread/start'));
  assert.equal(methods.filter(m => m === 'skills/extraRoots/set').length, 2);

  const turnStarts = fx.requests().filter(r => r.method === 'turn/start');
  assert.deepEqual(turnStarts[0].params.input, [
    { type: 'text', text: 'run with omini', text_elements: [] },
    { type: 'skill', name: 'omini', path: s1.skillMd }
  ]);
  assert.deepEqual(turnStarts[1].params.input, [
    { type: 'text', text: 'run with both', text_elements: [] },
    { type: 'skill', name: 'omini', path: s1.skillMd },
    { type: 'skill', name: 'planner', path: s2.skillMd }
  ]);
});

test('invalid extraSkillRoots and SkillUserInput fail closed with CODEX_INPUT_INVALID', async t => {
  const fx = makeFixture(t, 'ok');
  const client = fx.makeClient();
  t.after(() => client.close().catch(() => {}));

  await assert.rejects(client.setExtraSkillRoots('not-an-array'), { code: 'CODEX_INPUT_INVALID' });
  await assert.rejects(client.setExtraSkillRoots(['relative/path']), { code: 'CODEX_INPUT_INVALID' });
  await assert.rejects(client.attach({ mode: 'start', extraSkillRoots: ['/bad\npath'] }), { code: 'CODEX_INPUT_INVALID' });
  assert.equal(fx.requests().length, 0);

  await client.attach({ mode: 'start' });
  await assert.rejects(client.runTurn({ text: 'bad', skills: 'invalid' }), { code: 'CODEX_INPUT_INVALID' });
  await assert.rejects(client.runTurn({ text: 'bad', skills: [{ name: '', path: '/abs/SKILL.md' }] }), { code: 'CODEX_INPUT_INVALID' });
  await assert.rejects(client.runTurn({ text: 'bad', skills: [{ name: 'ok', path: 'relative/SKILL.md' }] }), { code: 'CODEX_INPUT_INVALID' });
});

for (const [mode, expectedCode] of [
  ['unsupported-32601', 'CODEX_METHOD_UNSUPPORTED'],
  ['unsupported-32602', 'CODEX_PARAMS_UNSUPPORTED']
]) {
  test(`graceful ${mode} fallback on skills/extraRoots/set and skills/list without breaking attach or runTurn`, async t => {
    const fx = makeFixture(t, mode);
    const s1 = fx.createSkillRoot('roots', 'omini');
    const client = fx.makeClient();
    t.after(() => client.close().catch(() => {}));

    const attached = await client.attach({ mode: 'start', extraSkillRoots: [s1.skillRoot] });
    assert.deepEqual(attached.extraSkillRoots, { ok: false, supported: false, extraRoots: [], code: expectedCode });
    assert.deepEqual(client.appliedExtraSkillRoots, []);

    const listRes = await client.listSkills({ cwds: [fx.cwd] });
    assert.deepEqual(listRes, { ok: false, supported: false, skills: [], data: [], errors: [], code: expectedCode });

    const setRes = await client.setExtraSkillRoots([s1.skillRoot]);
    assert.deepEqual(setRes, { ok: false, supported: false, extraRoots: [], code: expectedCode });

    const turnRes = await client.runTurn({ text: 'fallback turn', extraSkillRoots: [s1.skillRoot] });
    assert.equal(turnRes.nativeTurnStatus, 'completed');
    assert.deepEqual(turnRes.nativeSkillDelivery, { extraRootsApplied: false, explicitSkillsSent: [] });
  });
}

test('warmKey keeps legacy identity when skillManifestHash omitted and invalidates warm pool when skillManifestHash changes', async t => {
  const fx = makeFixture(t, 'ok');
  const s1 = fx.createSkillRoot('roots-v1', 'omini', 'v1');
  const s2 = fx.createSkillRoot('roots-v2', 'omini', 'v2');
  const warmIdentity = {
    spaceId: 'personal',
    threadId: 'thread-skill-1',
    botRefId: 'bot-skill-1',
    sessionIdentitySha256: 'd'.repeat(64)
  };
  const base = {
    bin: fx.bin,
    cwd: fx.cwd,
    codexHome: fx.codexHome,
    env: fx.env,
    warmIdentity,
    appServerHost: directHost,
    beforeExecute: () => true,
    visible: true
  };

  const ctxBase = resolveCodexWorkspaceContext(base);
  const ctxEmpty = resolveCodexWorkspaceContext({ ...base, skillManifestHash: '' });
  const ctxHash1 = resolveCodexWorkspaceContext({ ...base, skillManifestHash: 'manifest-v1' });
  const ctxHash2 = resolveCodexWorkspaceContext({ ...base, skillManifestHash: 'manifest-v2' });

  // Omitting or passing empty skillManifestHash preserves identical warmKey & environmentIdentity
  assert.equal(ctxBase.warmKey, ctxEmpty.warmKey);
  assert.equal(ctxBase.environmentIdentity, ctxEmpty.environmentIdentity);

  // Changing skillManifestHash changes warmKey ONLY, keeping environmentIdentity intact (EX-2 invariant)
  assert.notEqual(ctxHash1.warmKey, ctxBase.warmKey);
  assert.notEqual(ctxHash2.warmKey, ctxHash1.warmKey);
  assert.equal(ctxHash1.environmentIdentity, ctxBase.environmentIdentity);
  assert.equal(ctxHash2.environmentIdentity, ctxBase.environmentIdentity);

  const pool = new CodexThreadSessionPool();
  t.after(() => pool.closeAll('test'));

  // Prewarm + first turn share one child process
  const prewarmed = await prewarmCodexWorkspaceThread({
    ...base,
    sessionPool: pool,
    extraSkillRoots: [s1.skillRoot],
    skillManifestHash: 'manifest-v1'
  });
  assert.equal(prewarmed.status, 'attached');
  assert.equal(fx.starts().length, 1);

  const first = await runCodexWorkspaceTurn({
    ...base,
    sessionPool: pool,
    prompt: 'first turn',
    extraSkillRoots: [s1.skillRoot],
    skillManifestHash: 'manifest-v1',
    explicitCodexSkills: [{ name: 'omini', path: s1.skillMd }]
  });
  assert.equal(fx.starts().length, 1);
  assert.equal(pool.snapshot().metrics.reusedAcquires, 1);
  assert.deepEqual(first.nativeSkillDelivery, { extraRootsApplied: true, explicitSkillsSent: ['omini'] });
  assert.equal(fx.requests().filter(r => r.method === 'skills/extraRoots/set').length, 1);

  // Second turn with identical skillManifestHash reuses warm pool
  const second = await runCodexWorkspaceTurn({
    ...base,
    sessionPool: pool,
    prompt: 'second turn',
    extraSkillRoots: [s1.skillRoot],
    skillManifestHash: 'manifest-v1',
    previousLink: { nativeSessionId: first.sessionId, nativeEnvironmentIdentity: first.environmentIdentity }
  });
  assert.equal(fx.starts().length, 1);
  assert.equal(pool.snapshot().metrics.reusedAcquires, 2);
  assert.deepEqual(second.nativeSkillDelivery, { extraRootsApplied: true, explicitSkillsSent: [] });

  // Changing skillManifestHash invalidates warm key and spawns a fresh session resuming the same native thread
  const third = await runCodexWorkspaceTurn({
    ...base,
    sessionPool: pool,
    prompt: 'third turn after skill change',
    extraSkillRoots: [s2.skillRoot],
    skillManifestHash: 'manifest-v2',
    explicitCodexSkills: [{ name: 'omini', path: s2.skillMd }],
    previousLink: { nativeSessionId: first.sessionId, nativeEnvironmentIdentity: first.environmentIdentity }
  });
  assert.equal(fx.starts().length, 2);
  assert.equal(third.resumed, true);
  assert.equal(third.sessionId, first.sessionId);
  assert.equal(third.environmentIdentity, first.environmentIdentity);
  assert.deepEqual(third.nativeSkillDelivery, { extraRootsApplied: true, explicitSkillsSent: ['omini'] });
  const turnStarts = fx.requests().filter(r => r.method === 'turn/start');
  assert.deepEqual(turnStarts[2].params.input[1], { type: 'skill', name: 'omini', path: s2.skillMd });
});

test('CodexHomeRuntime.run and runThread forward extraSkillRoots, skillManifestHash and explicitCodexSkills while keeping index schema v1 intact', async t => {
  const fx = makeFixture(t, 'ok');
  const s1 = fx.createSkillRoot('runtime-skills', 'omini', 'Omini');
  const pool = new CodexThreadSessionPool();
  t.after(() => pool.closeAll('test'));

  const runtime = new CodexHomeRuntime({
    dir: path.join(fx.root, 'runtime-index'),
    resolveHome: async () => fx.codexHome,
    sessionPool: pool
  });
  t.after(() => runtime.closeAll());

  // 1. Keyed normal run()
  const r1 = await runtime.run({
    botId: 'bot-skill-rt',
    homeId: fx.codexHome.id,
    bin: fx.bin,
    cwd: fx.cwd,
    env: fx.env,
    sessionKey: 'chat-skill-1',
    prompt: 'run skill via home runtime',
    extraSkillRoots: [s1.skillRoot],
    explicitCodexSkills: [{ name: 'omini', path: s1.skillMd }],
    beforeExecute: () => true
  });
  assert.deepEqual(r1.nativeSkillDelivery, { extraRootsApplied: true, explicitSkillsSent: ['omini'] });

  // Saved session index must keep exact schema v1 fields (no skill paths leaked into index)
  const index = JSON.parse(fs.readFileSync(runtime.file, 'utf8'));
  const savedRows = Object.values(index.sessions);
  assert.equal(savedRows.length, 1);
  assert.equal(savedRows[0].status, 'idle');
  assert.equal('extraSkillRoots' in savedRows[0], false);

  // 2. Project runThread() with warm pool + prewarmThread()
  const warmIdentity = {
    spaceId: 'personal',
    threadId: 'proj-thread-1',
    botRefId: 'bot-skill-rt',
    sessionIdentitySha256: 'e'.repeat(64)
  };
  const prewarm = await runtime.prewarmThread({
    botId: 'bot-skill-rt',
    homeId: fx.codexHome.id,
    bin: fx.bin,
    cwd: fx.cwd,
    env: fx.env,
    codexHome: fx.codexHome,
    codexHomeIdentity: fx.codexHome.identity,
    warmIdentity,
    visible: true,
    extraSkillRoots: [s1.skillRoot],
    skillManifestHash: sha('v1'),
    beforeExecute: () => true
  });
  assert.equal(prewarm.status, 'attached');

  const r2 = await runtime.runThread({
    botId: 'bot-skill-rt',
    homeId: fx.codexHome.id,
    bin: fx.bin,
    cwd: fx.cwd,
    env: fx.env,
    warmIdentity,
    appServerHost: directHost,
    prompt: 'project thread with skill',
    extraSkillRoots: [s1.skillRoot],
    skillManifestHash: sha('v1'),
    explicitCodexSkills: [{ name: 'omini', path: s1.skillMd }],
    beforeExecute: () => true
  });
  assert.deepEqual(r2.nativeSkillDelivery, { extraRootsApplied: true, explicitSkillsSent: ['omini'] });
});

test('real codex-cli 0.165.0 App Server temp-dir smoke probe recognizes materialized skill via skills/extraRoots/set and skills/list', async t => {
  const probeBin = spawnSync('codex', ['--version'], { encoding: 'utf8' });
  if (probeBin.error || probeBin.status !== 0) {
    t.skip('codex binary unavailable on PATH');
    return;
  }

  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-real-skill-probe-')));
  const cwd = path.join(tmpRoot, 'cwd');
  const codexHome = path.join(tmpRoot, 'codex-home');
  const extraRoot = path.join(tmpRoot, 'runtime-skills');
  const skillDir = path.join(extraRoot, 'probe-skill');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(skillDir, { recursive: true });
  const skillMd = path.join(skillDir, 'SKILL.md');
  fs.writeFileSync(skillMd, '---\nname: probe-skill\ndescription: Real App Server skill smoke probe\n---\n# Probe Skill\n', 'utf8');

  const client = new CodexAppServerClient({
    bin: 'codex',
    cwd,
    env: { ...process.env, CODEX_HOME: codexHome, CODEX_SQLITE_HOME: codexHome },
    timeoutMs: 15000,
    requestTimeoutMs: 10000
  });

  try {
    const attached = await client.attach({ mode: 'start', extraSkillRoots: [extraRoot] });
    if (attached?.extraSkillRoots?.supported === false) {
      t.skip('installed codex app-server does not support skills/extraRoots/set');
      return;
    }
    assert.deepEqual(attached.extraSkillRoots, { ok: true, supported: true, extraRoots: [extraRoot] });

    const listed = await client.listSkills({ cwds: [cwd], forceReload: true });
    assert.equal(listed.ok, true);
    assert.equal(listed.supported, true);
    const found = listed.skills.find(skill => skill.name === 'probe-skill');
    assert.ok(found, 'expected probe-skill in real codex skills/list response');
    assert.equal(found.path, skillMd);
    assert.equal(found.enabled, true);
  } catch (error) {
    if (/unauthorized|auth|login/i.test(String(error?.code || error?.message || ''))) {
      t.skip('codex app-server unauthorized in environment');
      return;
    }
    throw error;
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
