#!/usr/bin/env node
/**
 * 假智能体：给测试用的「一个同时会 CLI 与 ACP 的异构智能体」。
 *
 *   node test/fake-agent.js --version           → 版本
 *   node test/fake-agent.js exec --json -       → CLI 模式（读 stdin，吐 NDJSON）
 *   node test/fake-agent.js acp                 → ACP 模式（stdio JSON-RPC）
 *
 * 环境变量：
 *   FAKE_AGENT_REPLY  回复正文（默认一句话）
 *   FAKE_AGENT_FAIL   非空时 CLI 模式以 code 1 退出（测错误路径）
 */
'use strict';

const fs = require('fs');

const REPLY = process.env.FAKE_AGENT_REPLY || '假智能体收到：人设与上下文都在，这是 CLI/ACP 的回复。';
const FAIL = process.env.FAKE_AGENT_FAIL || '';
// 故意慢一点：让界面上的「执行中」状态有可观察的窗口（冒烟测试用）
const DELAY = Number(process.env.FAKE_AGENT_DELAY || 0) || 0;
if (process.env.FAKE_AGENT_IGNORE_TERM) process.on('SIGTERM', () => {});
if (process.env.FAKE_AGENT_PID_FILE) fs.writeFileSync(process.env.FAKE_AGENT_PID_FILE, String(process.pid));
if (process.env.FAKE_AGENT_CHILD_PID_FILE) {
  const source = "const fs=require('fs');process.on('SIGTERM',()=>{});fs.writeFileSync(process.env.FAKE_AGENT_CHILD_PID_FILE,String(process.pid));setInterval(()=>{},1000);";
  require('child_process').spawn(process.execPath, ['-e', source], { stdio: 'ignore', env: { ...process.env, FAKE_AGENT_PID_FILE: '' } });
}

function chunkText(text, size) {
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

/* ---------------------------- CLI 模式 ---------------------------- */

/* 有些 CLI 把提示词放在参数里（-p "<prompt>" / --print "<prompt>"），这里也认 */
function argvPrompt() {
  const argv = process.argv.slice(2);
  const takes = ['-p', '--print', '--prompt', '-x', '--message', '--single'];
  for (let i = 0; i < argv.length; i++) {
    if (takes.indexOf(argv[i]) >= 0) {
      const v = argv[i + 1];
      if (v && v.charAt(0) !== '-') return v;
    }
  }
  return '';
}

/** 把收到的提示词记下来（冒烟测试要验证协议，而不是只验证「跑通了」） */
function logPrompt(got) {
  const file = process.env.FAKE_AGENT_LOG;
  if (!file) return;
  try {
    fs.appendFileSync(file, JSON.stringify({ at: Date.now(), argv: process.argv.slice(2), prompt: got }) + '\n');
  } catch (e) {}
}

function runCli() {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { input += d; });
  process.stdin.on('end', () => {
    logPrompt((input + ' ' + argvPrompt()).trim());
    const begin = () => {
    if (process.env.FAKE_AGENT_HANG_LIVE) { setInterval(() => {}, 1000); return; }
    if (process.env.FAKE_AGENT_JSON_ERROR) {
      process.stdout.write(JSON.stringify({ type: 'error', message: process.env.FAKE_AGENT_JSON_ERROR }) + '\n');
      process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: process.env.FAKE_AGENT_FINAL_ERROR || process.env.FAKE_AGENT_JSON_ERROR } }) + '\n');
      process.stderr.write('WARN unknown model fallback\n'); process.exit(1); return;
    }
    if (FAIL) {
      if (process.env.FAKE_AGENT_PARTIAL_FAIL) process.stdout.write(JSON.stringify({ type: 'text', text: 'partial result' }) + '\n');
      process.stderr.write('fake agent: 我失败了\n');
      process.exit(1);
    }
    const got = (input + ' ' + argvPrompt()).trim();
    let reply = REPLY + (got ? '' : '（没收到提示词）');
    if (process.env.FAKE_AGENT_PROBE_PID) {
      let alive = false; try { process.kill(Number(process.env.FAKE_AGENT_PROBE_PID), 0); alive = true; } catch (e) {}
      reply = alive ? 'old-process-still-alive' : 'old-process-ended';
    }
    const parts = chunkText(reply, 8);
    let i = 0;
    const timer = setInterval(() => {
      if (i >= parts.length) {
        clearInterval(timer);
        // 最终结果事件（用于验证「没有增量时用 result 兜底」不会被重复计入）
        process.stdout.write(JSON.stringify({ type: 'result', result: reply }) + '\n');
        process.exit(0);
      }
      process.stdout.write(JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: parts[i] }
      }) + '\n');
      i++;
    }, 20);
    };
    if (DELAY > 0) setTimeout(begin, DELAY); else begin();
  });
}

/* ---------------------------- ACP 模式 ---------------------------- */

function runAcp() {
  let buf = '', sessionCount = 0, requestId = 0;
  let authenticated = !process.env.FAKE_AGENT_AUTH_REQUIRED;
  const sessionConfigs = new Map();
  const defaults = () => ({ configOptions: [
    { id: 'provider-model', name: 'Model', category: 'model', type: 'select', currentValue: 'model-a',
      options: [{ value: 'model-a', name: 'A' }, { value: 'model-b', name: 'B' }] },
    { id: 'fast', name: 'Fast', type: 'boolean', currentValue: false }
  ], modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'code', name: 'Code' }] } });
  const turns = new Map();
  const pending = new Map();
  const running = new Map();
  const log = (event) => {
    if (process.env.FAKE_AGENT_LOG) fs.appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ ...event, pid: process.pid, at: Date.now() }) + '\n');
  };
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const fail = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32000, message } });
  const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
  const request = (method, params) => new Promise((resolve) => {
    const id = requestId++;
    pending.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (data) => {
    buf += data;
    let index;
    while ((index = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, index).trim();
      buf = buf.slice(index + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (e) { continue; }
      handle(msg).catch((e) => fail(msg.id, e.message));
    }
  });
  async function handle(msg) {
    const method = msg.method;
    if (!method && Object.prototype.hasOwnProperty.call(msg, 'id')) {
      log({ responseId: msg.id, result: msg.result, error: msg.error });
      const done = pending.get(msg.id);
      if (done) { pending.delete(msg.id); done(msg); }
      return;
    }
    log({ method, params: msg.params });
    if (process.env.FAKE_AGENT_ACP_HANG === method) return;
    if (process.env.FAKE_AGENT_ACP_EXIT === method) { process.exit(2); return; }
    if (method === 'initialize') return reply(msg.id, {
      protocolVersion: process.env.FAKE_AGENT_BAD_VERSION ? 999 : 1,
      agentCapabilities: { loadSession: process.env.FAKE_AGENT_ACP_LOAD === '1', promptCapabilities: { image: false } },
      authMethods: process.env.FAKE_AGENT_AUTH_REQUIRED ? [{ id: 'browser', name: 'Browser login' }] : []
    });
    if (method === 'authenticate') {
      if (msg.params.methodId !== 'browser') return fail(msg.id, 'Unknown authentication method');
      authenticated = true;
      return reply(msg.id, {});
    }
    if (method === 'session/new') {
      if (!authenticated) return fail(msg.id, 'Authentication required');
      const sessionId = 'sess_fake_' + process.pid + '_' + (++sessionCount);
      turns.set(sessionId, 0);
      if (process.env.FAKE_AGENT_ACP_CONFIG) sessionConfigs.set(sessionId, defaults());
      return reply(msg.id, { sessionId, ...sessionConfigs.get(sessionId) });
    }
    if (method === 'session/load') {
      if (process.env.FAKE_AGENT_ACP_LOAD_FAIL) return fail(msg.id, 'fake load failed');
      turns.set(msg.params.sessionId, 20);
      // ACP requires history replay. This must not appear as the next answer.
      notify('session/update', { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HISTORY_REPLAY' } } });
      if (process.env.FAKE_AGENT_ACP_CONFIG) sessionConfigs.set(msg.params.sessionId, defaults());
      return reply(msg.id, sessionConfigs.get(msg.params.sessionId) || {});
    }
    if (method === 'session/set_config_option' || method === 'session/set_mode') {
      const config = sessionConfigs.get(msg.params.sessionId);
      if (!config) return fail(msg.id, 'configuration unavailable');
      if (process.env.FAKE_AGENT_CONFIG_FAIL) return fail(msg.id, 'configuration rejected');
      if (method === 'session/set_mode') { config.modes.currentModeId = msg.params.modeId; return reply(msg.id, {}); }
      const option = config.configOptions.find(option => option.id === msg.params.configId);
      if (!option) return fail(msg.id, 'unknown config');
      if (option.type === 'select' && 'type' in msg.params || option.type === 'boolean' && msg.params.type !== 'boolean') return fail(msg.id, 'incorrect v1 wire');
      if (!process.env.FAKE_AGENT_CONFIG_UNCONFIRMED) option.currentValue = msg.params.value;
      return reply(msg.id, { configOptions: config.configOptions });
    }
    if (method === 'session/prompt') {
      if (process.env.FAKE_AGENT_ENFORCE_SERIAL && running.size) return fail(msg.id, 'overlapping prompts');
      const sessionId = msg.params.sessionId;
      const text = (msg.params.prompt || []).map((p) => p.text || '').join('');
      const turn = (turns.get(sessionId) || 0) + 1;
      turns.set(sessionId, turn);
      const suffix = process.env.FAKE_AGENT_ECHO ? '|session:' + sessionId + '|turn:' + turn + '|prompt:' + text : '';
      if (process.env.FAKE_AGENT_ACP_PROMPT_FAIL || text === '__fail__') return fail(msg.id, 'fake prompt failed');
      if (process.env.FAKE_AGENT_ACP_OVERFLOW) { process.stdout.write('X'.repeat(8192)); return; }
      let report = '';
      if (process.env.FAKE_AGENT_ACP_PERMISSION) {
        const result = await request('session/request_permission', { sessionId, toolCall: { toolCallId: 'permission-test', title: 'Test operation' }, options: [
          { optionId: 'misleading-allow-name', kind: 'reject_once', name: 'Reject once' },
          { optionId: 'opaque-choice', kind: 'allow_once', name: 'Allow once' }
        ] });
        report += '|permission:' + JSON.stringify(result.result || result.error);
      }
      if (process.env.FAKE_AGENT_ACP_READ) {
        const result = await request('fs/read_text_file', { sessionId, path: process.env.FAKE_AGENT_ACP_READ, line: 2, limit: 1 });
        report += '|file:' + JSON.stringify(result.result || result.error);
      }
      const parts = chunkText(REPLY + suffix + report, 6);
      let index = 0;
      const begin = () => {
        const timer = setInterval(() => {
          if (index < parts.length) {
            notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: parts[index++] } } });
          } else {
            clearInterval(timer); running.delete(sessionId);
            reply(msg.id, { stopReason: 'end_turn', _echo: text.length });
          }
        }, process.env.FAKE_AGENT_FAST ? 1 : 15);
        running.set(sessionId, { timer, id: msg.id });
      };
      if (DELAY) {
        const timer = setTimeout(begin, DELAY);
        running.set(sessionId, { timer, id: msg.id });
      } else begin();
      return;
    }
    if (method === 'session/cancel') {
      const active = running.get(msg.params.sessionId);
      if (active) { clearTimeout(active.timer); clearInterval(active.timer); running.delete(msg.params.sessionId); reply(active.id, { stopReason: 'cancelled' }); }
      return;
    }
    if (Object.prototype.hasOwnProperty.call(msg, 'id')) fail(msg.id, 'unknown method ' + method);
  }
}

const argv = process.argv.slice(2);
if (argv.includes('--version') || argv.includes('-v')) {
  console.log('1.2.3');
  process.exit(0);
}
if (argv[0] === 'acp') {
  runAcp();
} else {
  runCli();
}
