#!/usr/bin/env node
'use strict';
// Read-only Mac integration check. The caller must set an empty, synthetic
// profile and provide the opt-in launcher PATH. Never submit model content.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFileSync}=require('node:child_process');
const {detectAgents,findBin,getSpec}=require('../src/agents');
const {desktopClaudeGateway}=require('../src/claude-gateway-repair');
async function run(){
  const home=os.homedir(),data=process.env.OPENBOT_USERDATA;
  assert.equal(process.argv[2],'--catalog-only');
  assert.equal(process.platform,'darwin');
  assert.equal(process.env.OPENBOT_MACOS_CLAUDE_APPS,'1');
  assert.notEqual(home,os.userInfo().homedir);
  const root=path.dirname(home);
  assert(path.basename(root).startsWith('claude-discovery-'));
  for(const p of [home,data,process.env.CODEX_HOME,process.env.CODEX_SQLITE_HOME,process.env.CLAUDE_CONFIG_DIR]){
    assert(path.dirname(p)===root&&fs.realpathSync(p)===p);
    assert.deepEqual(fs.readdirSync(p),[]);
  }
  assert(!process.env.OPENBOT_CLI_HOME&&!process.env.OPENBOT_MAGPIE_BIN);
  assert(!process.env.PATH.split(':').some(dir=>dir.startsWith(os.userInfo().homedir+'/')));
  assert.equal(Object.keys(process.env).filter(key=>/TOKEN|SECRET|KEY|AUTH/i.test(key)).length,0);
  const bot={id:'sample_ink',name:'墨墨',agent:{id:'claude',transport:'cli'},executionLocation:'local'};
  const ctx={app:{getPath:key=>{assert.equal(key,'userData');return data;}},
    botById:id=>{assert.equal(id,bot.id);return bot;},assertExecutionOpen:()=>{},
    settingsCommitContext:{assertCurrent:()=>assert.fail('no setup or dispatch allowed')}};
  const router=desktopClaudeGateway(ctx);
  delete process.env.OPENBOT_MACOS_CLAUDE_APPS;
  const normal=desktopClaudeGateway(ctx);
  const off=await normal.status(bot.id);
  assert.equal(off.issue,'CLAUDE_GATEWAY');assert.deepEqual(off.models,[]);
  console.log('PASS Default isolated HOME stays disconnected');
  const executable=findBin(getSpec('claude').bin,process.env.PATH);
  assert(executable&&path.isAbsolute(executable));
  assert.equal(fs.realpathSync(executable),fs.realpathSync(path.join(os.userInfo().homedir,'.local/bin/claude')));
  const version=execFileSync(executable,['--version'],{timeout:8000,encoding:'utf8',cwd:home,stdio:['ignore','pipe','ignore']}).match(/\d+\.\d+\.\d+/)?.[0];
  assert(version);
  console.log('PASS Claude Code executable',version);
  // Exercise the product's own catalog, with the launcher's restricted PATH.
  // Finding the desktop binary is sufficient here. Do not run Codex, open a
  // sign-in flow or treat a detected installation as a verified account.
  const [planner,worker]=await detectAgents({catalog:['codex','claude'].map(getSpec),
    env:{...process.env},probeVersion:false});
  assert(planner.installed&&worker.installed&&getSpec('codex').appserver&&worker.transports.cli);
  assert.equal(fs.realpathSync(worker.path),fs.realpathSync(executable));
  assert(planner.path.startsWith('/Applications/'));
  assert.equal(planner.authentication,'unknown');
  assert.equal(planner.verification.liveTask,'unverified');
  console.log('PASS Independent launcher detects Codex App Server and Claude CLI without using a Codex account');
  const hit=await router.status(bot.id);
  assert.equal(hit.issue,'');assert(!hit.configured&&!hit.current);
  assert(hit.models.length&&hit.models.every(id=>id.startsWith('openrouter/anthropic/claude-')));
  assert(hit.models.some(id=>id.includes('haiku')));
  assert(!JSON.stringify(hit).includes('http://'));
  console.log('PASS Magpie provided',hit.models.length,'Claude choices including Haiku');
  assert.equal(process.env.HOME,home);assert.equal(os.homedir(),home);
  assert.deepEqual(fs.readdirSync(data),[]);
  assert.deepEqual(fs.readdirSync(process.env.CODEX_HOME),[]);
  assert.deepEqual(fs.readdirSync(process.env.CODEX_SQLITE_HOME),[]);
  console.log('PASS No route saved, model message, Codex access or HOME change');
}
run().catch(err=>{console.error('FAIL macOS catalog discovery',err.code||'UNKNOWN',String(err.stack).match(/claude-mac-installation\.e2e\.cjs:\d+/)?.[0]||'');process.exitCode=1;});
