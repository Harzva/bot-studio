#!/usr/bin/env node
'use strict';

// Owned deterministic App Server fixture for two isolated Bot/Home tasks.
// It is not Codex, never contacts a provider, and writes only approved entries
// from its own Home-local configuration.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');

const ID = /^[A-Za-z0-9_.:-]+$/;
const SHA = /^[0-9a-f]{64}$/;
const APPROVAL_ID = 900;
const APPROVAL_REASON = 'Owned multi-target fixture write';
let active = null;
let approvalOutstanding = null;
let approvalTimer = null;
let gateTimer = null;
let exitCode = 0;

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = error => {
  if (exitCode) return;
  exitCode = 72;
  if (gateTimer) clearInterval(gateTimer);
  if (approvalTimer) clearTimeout(approvalTimer);
  gateTimer = approvalTimer = null;
  const fields = { message: error?.message || String(error) };
  if (active) fields.threadId = active.threadId, fields.turnId = active.id;
  appendLog('fixture-error', fields);
  process.exitCode = 72;
  process.stdin.destroy();
};

let config = null;
let logFile = null;
function appendLog(event, fields = {}) {
  if (!logFile) return;
  fs.appendFileSync(logFile, JSON.stringify({
    event, pid: process.pid, at: Date.now(), role: config?.role || null, ...fields,
  }) + '\n', { mode: 0o600 });
}

const argv = process.argv.slice(2);
if (argv.length === 1 && argv[0] === '--version') {
  const home = process.env.CODEX_HOME;
  if (home) {
    try {
      const versionHome = fs.realpathSync(home);
      const versionConfig = JSON.parse(fs.readFileSync(
        path.join(versionHome, '.multi-target-fixture.json'), 'utf8'));
      logFile = versionConfig.log;
      appendLog('version', { argv });
    } catch (_) {
      // Version is intentionally available even when no runtime Home exists.
    }
  }
  process.stdout.write('codex-cli 0.163.0\n');
  process.exit(0);
}

try {
  const homeValue = process.env.CODEX_HOME;
  if (!homeValue || argv[0] !== 'app-server' || argv[1] === 'proxy') {
    appendLog('forbidden-cli', { argumentCount: argv.length });
    process.exit(argv.length === 1 && argv[0] === 'app-server' ? 70 : 71);
  }
  const realHome = fs.realpathSync(homeValue);
  if (process.env.CODEX_SQLITE_HOME !== homeValue) throw new Error('CODEX_SQLITE_HOME mismatch');
  const configPath = path.join(realHome, '.multi-target-fixture.json');
  config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  logFile = config.log;
  appendLog('spawn', { firstArgument: argv[0], argumentCount: argv.length });

  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('fixture config invalid');
  if (typeof config.nonce !== 'string' || !ID.test(config.nonce)) throw new Error('fixture nonce invalid');
  if (config.role !== 'A' && config.role !== 'B') throw new Error('fixture role invalid');
  for (const key of ['log', 'cwd', 'gateFile']) {
    if (typeof config[key] !== 'string' || !path.isAbsolute(config[key])) {
      throw new Error('fixture ' + key + ' must be absolute');
    }
  }
  if (!Array.isArray(config.writes) || config.writes.length !== (config.role === 'A' ? 2 : 0)) throw new Error('fixture writes invalid');
  config.writes.forEach((write, index) => {
    const expectedKind = index === 0 ? 'FIRST' : 'CORRECT';
    if (!write || write.kind !== expectedKind) throw new Error('fixture write kind invalid');
    if (typeof write.filename !== 'string' || !write.filename ||
        path.basename(write.filename) !== write.filename) throw new Error('fixture filename invalid');
    if (typeof write.content !== 'string' || typeof write.command !== 'string' ||
        typeof write.answer !== 'string') throw new Error('fixture write fields invalid');
    if (!SHA.test(write.contentSha256) || hash(write.content) !== write.contentSha256) {
      throw new Error('fixture content SHA mismatch');
    }
  });
  if (fs.realpathSync(config.cwd) !== fs.realpathSync(process.cwd())) {
    throw new Error('fixture cwd mismatch');
  }
} catch (error) {
  appendLog('fixture-error', { message: error.message });
  process.exit(72);
}

const stateFile = path.join(fs.realpathSync(process.env.CODEX_HOME), '.multi-target-state.json');
const readState = () => fs.existsSync(stateFile)
  ? JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  : { threadStarts: 0, turns: [] };
const saveState = state => fs.writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const notify = (method, params) => emit({ method, params });
const threadIdFor = start => 'multi-thread-' + config.nonce + '-' + config.role + '-' + start;
const turnIdFor = (start, turn) => 'multi-turn-' + config.nonce + '-' + config.role + '-' + start + '-' + turn;

function clearTimers() {
  if (gateTimer) clearInterval(gateTimer);
  if (approvalTimer) clearTimeout(approvalTimer);
  gateTimer = approvalTimer = null;
}

function terminal(turn, status, answer) {
  if (answer) notify('item/agentMessage/delta', {
    threadId: turn.threadId, turnId: turn.id, itemId: 'multi-answer-' + turn.id, delta: answer,
  });
  notify('turn/completed', {
    threadId: turn.threadId,
    turn: { id: turn.id, status, items: [] },
  });
  const state = readState();
  const saved = state.turns.find(row => row.id === turn.id);
  if (!saved || saved.status !== 'inProgress') throw new Error('fixture terminal state invalid');
  saved.status = status;
  saveState(state);
  appendLog('terminal', { kind: turn.kind, threadId: turn.threadId, turnId: turn.id, status });
  active = null;
}

function requestApproval(write) {
  if (!active || (active.kind === 'HOLD' ? 'FIRST' : active.kind) !== write.kind || approvalOutstanding || approvalTimer) {
    throw new Error('fixture approval state invalid');
  }
  approvalOutstanding = { write };
  approvalTimer = setTimeout(() => {
    try {
      approvalTimer = null;
      if (!active || !approvalOutstanding) throw new Error('fixture approval disappeared');
      emit({
        id: APPROVAL_ID,
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: active.threadId,
          turnId: active.id,
          itemId: 'multi-write-' + config.nonce + '-' + (write.kind === 'FIRST' ? 'first' : 'correct'),
          command: write.command,
          cwd: config.cwd,
          reason: APPROVAL_REASON,
        },
      });
    } catch (error) { fail(error); }
  }, 0);
}

function waitForGate(write) {
  gateTimer = setInterval(() => {
    try {
      if (!fs.existsSync(config.gateFile)) return;
      clearInterval(gateTimer);
      gateTimer = null;
      requestApproval(write);
    } catch (error) { fail(error); }
  }, 10);
}

function writeApprovedFile(write) {
  const state = readState();
  const saved = state.turns.find(row => row.id === active.id);
  if (!saved || saved.status !== 'inProgress') throw new Error('fixture write state invalid');
  if (state.writtenKinds?.[write.kind]) throw new Error('fixture write already used');
  const target = path.join(config.cwd, write.filename);
  fs.writeFileSync(target, write.content, { mode: 0o600, flag: 'wx' });
  if (hash(fs.readFileSync(target)) !== write.contentSha256) throw new Error('fixture written SHA mismatch');
  state.writtenKinds = { ...state.writtenKinds, [write.kind]: true };
  saveState(state);
  appendLog('file-written', {
    kind: write.kind, threadId: active.threadId, turnId: active.id,
    requestId: APPROVAL_ID, target, sha256: write.contentSha256,
  });
}

function acceptedTurnKind(text) {
  const kinds = ['HOLD', 'CORRECT'];
  const found = kinds
    .map(kind => ({ kind, index: text.indexOf('MULTI:' + config.nonce + ':' + kind) }))
    .filter(row => row.index >= 0)
    .sort((left, right) => left.index - right.index);
  if (found.length === 0) throw new Error('fixture marker invalid');
  return found[0].kind;
}

function validateTurnPolicy(params) {
  if (params.cwd !== config.cwd || params.approvalPolicy !== 'on-request' ||
      params.approvalsReviewer !== 'user' || params.sandboxPolicy?.type !== 'workspaceWrite' ||
      params.sandboxPolicy.networkAccess !== false ||
      JSON.stringify(params.sandboxPolicy.writableRoots) !== JSON.stringify([config.cwd])) {
    throw new Error('fixture turn policy invalid');
  }
}

function beginTurn(params, requestId) {
  if (active) throw new Error('fixture already has an active turn');
  const state = readState();
  if (!state.threadId || params.threadId !== state.threadId) throw new Error('fixture turn thread invalid');
  const expectedKind = state.turns.length === 0 ? 'HOLD'
    : config.role === 'A' && state.turns.length === 1 &&
      state.turns[0].kind === 'HOLD' && state.turns[0].status === 'completed' ? 'CORRECT' : null;
  const text = params.input?.find(item => typeof item?.text === 'string')?.text;
  if (!expectedKind || !text || acceptedTurnKind(text) !== expectedKind) {
    throw new Error('fixture unexpected turn');
  }
  validateTurnPolicy(params);
  const start = state.threadStarts;
  active = {
    id: turnIdFor(start, state.turns.length + 1), kind: expectedKind,
    threadId: state.threadId,
  };
  state.turns.push({ ...active, status: 'inProgress' });
  saveState(state);
  appendLog('turn-accepted', {
    kind: expectedKind, threadId: active.threadId, turnId: active.id, requestId,
  });
  emit({ id: requestId, result: { turn: { id: active.id, status: 'inProgress' } } });
  if (expectedKind === 'CORRECT') requestApproval(config.writes[1]);
  else if (config.role === 'A') waitForGate(config.writes[0]);
}

function startThread(params, requestId) {
  if (active) throw new Error('fixture thread starts while active');
  if (params.cwd !== config.cwd || params.approvalPolicy !== 'on-request' ||
      params.approvalsReviewer !== 'user' || params.sandbox !== 'workspace-write') {
    throw new Error('fixture thread policy invalid');
  }
  const state = readState();
  const first = !state.threadId && state.turns.length === 0;
  const secondForA = config.role === 'A' && (state.threadStarts || 0) === 1 &&
    state.turns.length === 1 && state.turns[0].kind === 'HOLD' &&
    state.turns[0].status === 'completed';
  if (!first && !secondForA) throw new Error('fixture unexpected thread/start');
  state.threadStarts = (state.threadStarts || 0) + 1;
  state.threadId = threadIdFor(state.threadStarts);
  saveState(state);
  appendLog('request', {
    method: 'thread/start', requestId, threadId: state.threadId, turnId: null,
  });
  emit({ id: requestId, result: {
    thread: { id: state.threadId, cwd: config.cwd }, cwd: config.cwd, model: 'multi-target-fixture',
    approvalPolicy: 'on-request', approvalsReviewer: 'user',
    sandbox: { type: 'workspaceWrite', networkAccess: false },
  } });
}

function resumeThread(params, requestId) {
  const state = readState();
  if (!state.threadId || params.threadId !== state.threadId || params.excludeTurns !== true) {
    throw new Error('fixture thread/resume mismatch');
  }
  appendLog('request', {
    method: 'thread/resume', requestId, threadId: state.threadId, turnId: null,
  });
  emit({ id: requestId, result: {
    thread: { id: state.threadId, cwd: config.cwd }, cwd: config.cwd, model: 'multi-target-fixture',
    approvalPolicy: 'on-request', approvalsReviewer: 'user',
    sandbox: { type: 'workspaceWrite', networkAccess: false },
  } });
}

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', line => {
  try {
    const message = JSON.parse(line);
    const params = message.params || {};
    if (message.id === APPROVAL_ID && Object.hasOwn(message, 'result')) {
      if (!approvalOutstanding || !active || (active.kind === 'HOLD' ? 'FIRST' : active.kind) !== approvalOutstanding.write.kind) {
        throw new Error('fixture unexpected approval response');
      }
      const write = approvalOutstanding.write;
      if (message.result?.decision !== 'accept') throw new Error('fixture approval was not accepted');
      approvalOutstanding = null;
      appendLog('approval-response', {
        kind: write.kind, threadId: active.threadId, turnId: active.id,
        requestId: APPROVAL_ID, decision: message.result.decision,
      });
      writeApprovedFile(write);
      const answer = write.answer;
      const turn = active;
      terminal(turn, 'completed', answer);
      return;
    }
    if (message.id == null) return;
    const reply = result => emit({ id: message.id, result });
    if (message.method === 'initialize') {
      appendLog('request', { method: message.method, requestId: message.id, threadId: null, turnId: null });
      return reply({ userAgent: 'codex/0.163.0' });
    }
    if (message.method === 'thread/start') return startThread(params, message.id);
    if (message.method === 'thread/resume') return resumeThread(params, message.id);
    if (message.method === 'turn/start') {
      appendLog('request', {
        method: message.method, requestId: message.id,
        threadId: params.threadId || null, turnId: null,
      });
      return beginTurn(params, message.id);
    }
    if (message.method === 'turn/interrupt') {
      if (config.role !== 'B' || !active || active.kind !== 'HOLD' ||
          params.threadId !== active.threadId || params.turnId !== active.id) {
        throw new Error('fixture unexpected turn/interrupt');
      }
      appendLog('request', {
        method: message.method, requestId: message.id,
        threadId: active.threadId, turnId: active.id,
      });
      reply({});
      return terminal(active, 'interrupted');
    }
    if (message.method === 'thread/unsubscribe') {
      const state = readState();
      if (params.threadId !== state.threadId) throw new Error('fixture unsubscribe thread invalid');
      appendLog('request', {
        method: message.method, requestId: message.id,
        threadId: params.threadId || null, turnId: null,
      });
      return reply({ status: 'unsubscribed' });
    }
    if (message.method === 'model/list') {
      appendLog('request', { method: message.method, requestId: message.id, threadId: null, turnId: null });
      return reply({ data: [] });
    }
    throw new Error('fixture unexpected request: ' + message.method);
  } catch (error) {
    fail(error);
  }
});

lines.on('close', () => {
  clearTimers();
  process.exit(exitCode || 0);
});

process.on('exit', code => {
  appendLog('exit', { code, ...(active ? { threadId: active.threadId, turnId: active.id } : {}) });
});
