'use strict';
// Isolated, non-provider measurement. Run the original node:test suite for acceptance.
const {performance} = require('node:perf_hooks');
const {pathToFileURL} = require('node:url');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const dc = require('node:diagnostics_channel');
const {admitted} = require('../src/dsh-startup-readiness');
const sample = () => ({cpus: Math.min(os.cpus().length, os.availableParallelism()), values: os.loadavg()});
async function main() {
  const host = sample();
  if (!admitted(host)) { console.log(JSON.stringify({status:'host-busy',host})); process.exitCode = 33; return; }
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-startup-')));
  const events = [];
  const start = performance.now();
  const record = event => events.push([event, Math.round(100 * (performance.now() - start)) / 100]);
  const rt = await import(pathToFileURL(require.resolve('@openbot/bot-agent-runtime')).href);
  record('imported');
  const store = new rt.BotProfileStore({ rootDir: root });
  await store.configure({botId:'bot_a', plugins:[]});
  const profile = await store.get('bot_a');
  record('configured');
  let callbacks = 0;
  function spawned({process: child}) {
    if (!child?.once) return;
    record('spawn-requested');
    child.once('spawn', () => {
      record('spawned');
      child.stdout?.once('data', () => record('first-output'));
    });
    child.once('exit', () => record('child-exit'));
  }
  dc.subscribe('child_process', spawned);
  const keepAlive = setInterval(() => {}, 1000);
  const run = async i => {
    try {
      const response = await rt.runDshProfile({ profile, prompt:'隔离夹具任务。', timeoutMs:1200,
        callModel: async () => { callbacks++; record('callback'); return {content:'夹具完成。'}; },
        onEvent: e => record(e.type) });
      record('resolved-' + i);
      return response.text === '夹具完成。' ? 'completed' : 'invalid-response';
    } catch (err) { record('rejected-' + i); return err.code || 'unknown'; }
  };
  record('dispatch');
  const outcomes = await Promise.all([run(1),run(2)]).finally(() => {
    dc.unsubscribe('child_process', spawned); clearInterval(keepAlive);
  });
  const end = sample();
  const lockRetained = fs.existsSync(path.join(profile.envDir,'run.lock'));
  const ok = outcomes.sort().join(',') === 'BOT_BUSY,completed' && callbacks === 1 && !lockRetained;
  console.log(JSON.stringify({scope:'diagnostic', node:process.version, host, end, timeoutMs:1200,
    events, callbacks, outcomes, lockRetained, externalModelCalls:0, ok}));
  if (ok) fs.rmSync(root,{recursive:true,force:true});
  else process.exitCode = 1;
}
main().catch(error => { console.error(error); process.exitCode = 1; });
