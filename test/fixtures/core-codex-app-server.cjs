#!/usr/bin/env node
'use strict';

// Owned, deterministic Codex App Server protocol fixture. This is not Codex,
// does not contact a provider, and only writes one explicitly configured file.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const assert = require('node:assert/strict');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const configPath = process.env.CODEX_C1_CONFIG;
if (!configPath || !path.isAbsolute(configPath)) process.exit(70);
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const log = (event, fields = {}) => fs.appendFileSync(config.log, JSON.stringify({ event, pid: process.pid, at: Date.now(), ...fields }) + '\n', { mode: 0o600 });
const argv = process.argv.slice(2);
if (argv.length === 1 && argv[0] === '--version') { log('version', { argv }); console.log('codex-cli 0.163.0'); process.exit(0); }
const invocation = { firstArgument: argv[0] || null, argumentCount: argv.length, argumentsSha256: hash(JSON.stringify(argv)) };
log('spawn', { ...invocation, home: process.env.HOME, codexHome: process.env.CODEX_HOME,
  forbiddenCredentialEnvNames: Object.keys(process.env).filter(k => /AUTH|TOKEN|SECRET|API_?KEY|BASE_?URL|ENDPOINT|PASSWORD|CREDENTIAL|ACCESS_KEY|PRIVATE_KEY/i.test(k)) });
if (argv[0] !== 'app-server' || argv[1] === 'proxy') { log('forbidden-cli', invocation); process.exit(71); }
assert.equal(fs.realpathSync(process.env.CODEX_HOME), fs.realpathSync(path.dirname(configPath)));
assert.equal(process.env.CODEX_SQLITE_HOME, process.env.CODEX_HOME);
const stateFile = path.join(process.env.CODEX_HOME, '.core-codex-state.json');
const readState = () => fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { turns: [] };
const saveState = state => fs.writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const notify = (method, params) => emit({ method, params });
let active = null, approvalRequest = null;
let threadId = 'fixture-thread-' + config.nonce;
function terminal(turn, status, text) {
  if (text) notify('item/agentMessage/delta', { threadId, turnId: turn.id, itemId: 'answer-' + turn.kind, delta: text });
  notify('turn/completed', { threadId, turn: { id: turn.id, status, items: [] } });
  const state = readState();
  const saved = state.turns.find(row => row.id === turn.id);
  if (saved) { saved.status = status; saveState(state); }
  log('terminal', { threadId, turnId: turn.id, status, kind: turn.kind });
  active = null;
}
function requestKind(text) {
  const kinds = ['WRITE', 'FOLLOW', 'HOLD', 'NEXT', 'RECOVERY'];
  const found = kinds.map(kind => ({ kind, index: text.lastIndexOf('C1:' + config.nonce + ':' + kind) }))
    .filter(row => row.index >= 0).sort((a, b) => b.index - a.index);
  assert(found.length); return found[0].kind;
}
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', line => {
  try {
    const m = JSON.parse(line), p = m.params || {};
    if (m.id === 900 && Object.hasOwn(m, 'result')) {
      assert(approvalRequest && active?.kind === 'WRITE');
      log('approval-response', { threadId, turnId: active.id, requestId: 900, decision: m.result.decision });
      assert.equal(m.result.decision, 'accept');
      assert.equal(fs.realpathSync(process.cwd()), config.cwd);
      assert.equal(path.basename(config.filename), config.filename);
      const target = path.join(config.cwd, config.filename);
      fs.writeFileSync(target, config.content, { mode: 0o600, flag: 'wx' });
      assert.equal(hash(fs.readFileSync(target)), config.contentSha256);
      const state = readState(); state.written = true; saveState(state);
      log('file-written', { threadId, turnId: active.id, requestId: 900, target, sha256: config.contentSha256 });
      approvalRequest = null; return terminal(active, 'completed', config.answers.WRITE);
    }
    if (m.id == null) return;
    const reply = result => emit({ id: m.id, result });
    const reject = message => emit({ id: m.id, error: { code: -32000, message } });
    log('request', { method: m.method, requestId: m.id, threadId: p.threadId || null, turnId: p.turnId || null });
    if (m.method === 'initialize') return reply({ userAgent: 'codex/0.163.0' });
    if (m.method === 'thread/start' || m.method === 'thread/resume') {
      assert.equal(p.cwd, config.cwd); assert.equal(p.approvalPolicy, 'on-request');
      assert.equal(p.approvalsReviewer, 'user'); assert.equal(p.sandbox, 'workspace-write');
      const state = readState();
      if (m.method === 'thread/start') {
        if (config.independentTaskThreads === true) {
          assert(!state.turns.some(turn => turn.status === 'inProgress'));
          state.threadStarts = (state.threadStarts || 0) + 1;
          threadId = 'fixture-thread-' + config.nonce + '-task-' + state.threadStarts;
        } else assert.equal(state.threadId, undefined);
        state.threadId = threadId; saveState(state);
      }
      else {
        assert.equal(p.threadId, threadId); assert.equal(state.threadId, threadId); assert.equal(p.excludeTurns, true);
        if (fs.existsSync(path.join(process.env.CODEX_HOME, '.core-codex-resume-fail'))) {
          log('resume-rejected', { threadId, requestId: m.id }); return reject('fixture resume failure');
        }
      }
      return reply({ thread: { id: threadId, cwd: config.cwd }, cwd: config.cwd, model: 'fixture-model',
        approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite', networkAccess: false } });
    }
    if (m.method === 'turn/start') {
      assert(!active); assert.equal(p.threadId, threadId); assert.equal(p.cwd, config.cwd);
      assert.equal(p.approvalPolicy, 'on-request'); assert.equal(p.sandboxPolicy.type, 'workspaceWrite');
      assert.equal(p.sandboxPolicy.networkAccess, false);
      assert.deepEqual(p.sandboxPolicy.writableRoots, [config.cwd]);
      const text = p.input?.[0]?.text, kind = requestKind(text), state = readState();
      assert.equal(kind, ['WRITE', 'FOLLOW', 'HOLD', 'NEXT'][state.turns.length]);
      if (kind !== 'WRITE') assert.equal(state.written, true);
      if (kind === 'FOLLOW') assert(text.includes(config.answers.WRITE), 'follow-up includes delivered answer');
      active = { id: 'fixture-turn-' + (state.turns.length + 1) + '-' + config.nonce, kind };
      state.turns.push({ ...active, status: 'inProgress' }); saveState(state);
      log('turn-accepted', { kind, threadId, turnId: active.id, requestId: m.id, promptSha256: hash(text) });
      reply({ turn: { id: active.id, status: 'inProgress' } });
      if (kind === 'WRITE') {
        approvalRequest = true;
        return setTimeout(() => emit({ id: 900, method: 'item/commandExecution/requestApproval',
          params: { threadId, turnId: active.id, itemId: 'fixture-write', command: config.command, cwd: config.cwd,
            reason: 'Owned fixture writes one exact artifact after a single approval' } }), 30);
      }
      if (kind === 'HOLD') return;
      if (kind === 'NEXT') {
        const old = state.turns.find(row => row.kind === 'HOLD'); assert(old && old.status === 'interrupted');
        notify('item/agentMessage/delta', { threadId, turnId: old.id, itemId: 'stale', delta: config.staleText });
        notify('turn/completed', { threadId, turn: { id: old.id, status: 'completed', items: [] } });
        log('late-old-turn', { threadId, turnId: old.id, currentTurnId: active.id });
      }
      return setTimeout(() => terminal(active, 'completed', config.answers[kind]), 30);
    }
    if (m.method === 'turn/interrupt') {
      assert(active && active.kind === 'HOLD'); assert.equal(p.threadId, threadId); assert.equal(p.turnId, active.id);
      reply({}); return terminal(active, 'interrupted');
    }
    if (m.method === 'thread/unsubscribe') return reply({ status: 'unsubscribed' });
    if (m.method === 'model/list') return reply({ data: [] });
    return reject('unsupported fixture method');
  } catch (error) { log('fixture-error', { message: error.message, stack: error.stack }); process.exitCode = 72; lines.close(); process.stdin.destroy(); }
});
process.stdin.on('end', () => process.exit(process.exitCode || 0));
process.on('exit', code => log('exit', { code }));
