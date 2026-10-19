'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ids = ['brain', 'devlead', 'designlead', 'verify', 'build', 'visual', 'longbot', 'remote', 'free'];
const names = ['HarvisBrain', '研发组长', '设计组长', 'VerifyBot', 'BuildBot', 'VisualBot',
  '负责跨空间验证与质量保障的机器人', '云端伙伴', '独立研究员'];
const avatars = ['orbit', 'nook', 'wink', 'sprout', 'pebble', 'luma', 'peek'];
const colors = ['#54bff3', '#a38af7', '#ff953e', '#99cd45', '#ffce48', '#f65b8b', '#49cfd6'];

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}

function seed(home, endpoint) {
  const bots = ids.concat(Array.from({ length: 12 }, (_, i) => 'extra' + i)).map((id, i) => ({
    id, name: names[i] || '执行伙伴' + String(i - ids.length + 1).padStart(2, '0'),
    avatar: avatars[i % avatars.length], color: colors[i % colors.length],
    harness: i % 2 ? 'pi' : 'dsh', providerId: '', model: 'owned-graph-model', temperature: 0.5,
    persona: 'OWNED_PRIVATE_PERSONA_' + id,
    toolsEnabled: false, containerEnabled: false, executionLocation: id === 'remote' ? 'node' : 'local',
    agent: null, messages: [], files: [], skills: [], memory: { profile: 'OWNED_PRIVATE_MEMORY_' + id, journal: [] }, createdAt: 100
  }));
  write(path.join(home, 'bots.json'), { version: 3, primaryBotId: 'brain', activeId: 'brain', bots,
    orgMinimal: false, view: 'chat', configOpen: false, showToolDetails: false, showProgress: true, shared: { skills: [], files: [] } });
  write(path.join(home, 'config.json'), { apiKey: 'OWNED_GRAPH_LOOPBACK_KEY', baseUrl: endpoint, model: 'owned-graph-model', profiles: [], activeProfileId: '' });
  return bots;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(60);
  }
  throw new Error('Timeout: ' + label);
}

// Same pinned Electron44/Playwright1.62.1 compatibility seam as the existing
// real workspace E2E: detach only test debuggers, then prove normal process exit.
// A failed normal exit is reported as a failure; no signal/app.exit fallback.
async function gracefulClose(closing, output) {
  const child = closing.process(), file = path.join(output, 'quit-' + child.pid + '.jsonl');
  const proof = { pid: child.pid, graceful: false, processSignalSent: false, lifecycleFile: path.basename(file) };
  const exited = new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode });
    else child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  let timer;
  try {
    const implementation = closing._connection?.toImpl?.(closing);
    const nodeSocket = implementation?._nodeConnection?._transport?._ws;
    const browserSocket = implementation?._browserContext?._browser?._connection?._transport?._ws;
    assert.equal(require('playwright-core/package.json').version, '1.62.1');
    assert.equal(typeof nodeSocket?.terminate, 'function');
    assert.equal(typeof browserSocket?.terminate, 'function');
    proof.quitRequest = await closing.evaluate(({ app }, file) => {
      const fs = process.getBuiltinModule('node:fs'), inspector = process.getBuiltinModule('node:inspector');
      const record = (event, code) => fs.appendFileSync(file, JSON.stringify({ event, at: Date.now(), ...(code == null ? {} : { code }) }) + '\n');
      for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, (_event, code) => record(event, code));
      setTimeout(() => {
        record('node-inspector-server-close-start');
        inspector.close();
        if (inspector.url() !== undefined) throw new Error('Owned test inspector server did not close');
        record('node-inspector-server-closed');
        record('scheduled-app-quit');
        app.quit();
      }, 500);
      return { scheduled: true, closesTestInspectorServer: true };
    }, file);
    nodeSocket.terminate();
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse).some(item => item.event === 'quit'), 'normal App quit before Chromium detach', 45000);
    browserSocket.terminate();
    const result = await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => resolve(null), 45000); timer.unref(); })]).finally(() => clearTimeout(timer));
    if (!result) throw new Error('Owned isolated App did not exit after normal quit');
    proof.exitCode = result.code; proof.signalCode = result.signal;
    proof.lifecycle = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    assert.equal(result.code, 0); assert.equal(result.signal, null);
    for (const event of ['node-inspector-server-closed', 'before-quit', 'will-quit', 'quit']) assert(proof.lifecycle.some(item => item.event === event));
    await closing.close();
    proof.graceful = true;
  } catch (error) {
    proof.error = error.message; proof.exitCode = child.exitCode; proof.signalCode = child.signalCode;
    proof.lifecycle = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    error.quitProof = proof;
    throw error;
  }
  return proof;
}

module.exports = { seed, write, until, sleep, gracefulClose };
