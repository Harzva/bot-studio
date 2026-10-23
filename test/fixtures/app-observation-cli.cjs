'use strict';
// Owned Claude-shaped fixture: launches the real per-turn MCP proxy, asserts an
// actual image block and never invokes a provider or reads user credentials.
const fs = require('fs'), { spawn } = require('child_process'), readline = require('readline'), assert = require('assert/strict');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('owned-observation 1.0'); process.exit(0); }
let input = '', proxy;
const waiters = new Map(); let id = 0;
const log = entry => fs.appendFileSync(process.env.OBSERVATION_FIXTURE_LOG, JSON.stringify(entry) + '\n');
process.stdin.on('data', value => input += value);
process.stdin.on('end', () => run().catch(error => { log({ error: error.message }); process.exitCode = 1; }).finally(async () => {
  if (proxy && proxy.exitCode === null) { proxy.stdin.end(); await new Promise(resolve => proxy.once('close', resolve)); }
}));
function rpc(method, params) {
  const key = ++id;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('MCP timeout')), 10000);
    waiters.set(key, { resolve, reject, timer });
    proxy.stdin.write(JSON.stringify({ jsonrpc:'2.0', id:key, method, params }) + '\n');
  });
}
async function run() {
  const servers = JSON.parse(argv[argv.indexOf('--mcp-config') + 1]).mcpServers;
  const config = servers.app_observation;
  assert(config, 'Owned observation fixture requires the exact app_observation bridge');
  proxy = spawn(config.command, config.args, { env: { ...process.env, ...config.env }, stdio:['pipe','pipe','pipe'] });
  readline.createInterface({ input:proxy.stdout }).on('line', line => {
    const value = JSON.parse(line), waiter = waiters.get(value.id); if (!waiter) return;
    clearTimeout(waiter.timer); waiters.delete(value.id); value.error ? waiter.reject(Error(value.error.message)) : waiter.resolve(value.result);
  });
  await rpc('initialize', { protocolVersion:'2025-03-26', capabilities:{}, clientInfo:{name:'owned-observation',version:'1'} });
  const listing = await rpc('tools/list', {});
  assert.deepEqual(listing.tools.map(t => t.name), ['app_observe']);
  const fresh = [...input.matchAll(/\[NATIVE_FRESH(?::(application|screen))?\]/g)].at(-1);
  const captureId = fresh ? undefined : [...input.matchAll(/"captureId":"([a-f0-9]{32})"/g)].at(-1)?.[1];
  const args = captureId ? { captureId } : {source:fresh?.[1] || 'app'};
  if (args.source === 'application') {
    const listing = await rpc('tools/call', { name:'app_observe', arguments:{action:'list-apps'} });
    assert(!listing.isError); assert(!listing.content.some(c=>c.type==='image'));
    args.targetId = listing.structuredContent.applications[0].targetId;
  }
  const result = await rpc('tools/call', { name:'app_observe', arguments:args });
  assert(!result.isError, JSON.stringify(result.structuredContent));
  const image = result.content.find(c => c.type === 'image'); assert(image && image.data.length > 100);
  const bytes = Buffer.from(image.data, 'base64'); assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  log({ imageBytes:bytes.length, source:result.structuredContent.source, captureId:result.structuredContent.captureId, attached:!!captureId, endpoint:config.env.OPENBOT_COMPUTER_BRIDGE_ENDPOINT });
  console.log(JSON.stringify({ type:'result', result:'NATIVE_IMAGE_CONFIRMED：收到当前 App 图片。' }));
}
