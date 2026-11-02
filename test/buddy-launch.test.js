'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveBuddyLaunch: resolve } = require('../src/buddy-launch');
function fixture(t) { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-')); t.after(() => fs.rmSync(root, { recursive: true, force: true })); return root; }
function write(p, data, mode = 0o644) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data, { mode }); }
function app(root) { const a = path.join(root, 'WorkBuddy.app'), cli = path.join(a, 'Contents/Resources/app.asar.unpacked/cli'); write(path.join(a, 'Contents/MacOS/Electron'), 'electron', 0o755); write(path.join(cli, 'bin/codebuddy'), 'script'); write(path.join(cli, 'dist/codebuddy-lite-wb.mjs'), 'lite'); write(path.join(cli, 'package.json'), JSON.stringify({name:'@genie/agent-cli',version:'2.165.0'})); write(path.join(cli, 'product.json'), JSON.stringify({productName:'WorkBuddy',dataFolderName:'.workbuddy'})); return {a, cli}; }
function standalone(root) { const pkg = path.join(root, 'pkg'), bin = path.join(pkg, 'bin/codebuddy'); write(bin, '#!/usr/bin/env node\n', 0o755); write(path.join(pkg, 'package.json'), JSON.stringify({name:'@tencent-ai/codebuddy-code',version:'1'})); return bin; }
test('WorkBuddy native bootstrap keeps eval source separate from its pinned CLI path', async t => {
 const {detectAgents,agentLaunch,getSpec}=require('../src/agents');
 const root=fixture(t),{a,cli}=app(root),env={HOME:root,OPENBOT_WORKBUDDY_APP:a};
 const spec=getSpec('workbuddy'); const [found]=await detectAgents({env,catalog:[spec]});
 assert.equal(found.installed,true);
 const launched=agentLaunch(spec,{env,bin:found.path,expectedLaunchIdentity:found.launchIdentity});
 assert.equal(launched.args[0],'--eval');
 assert.equal(launched.args[2],fs.realpathSync(path.join(cli,'bin/codebuddy')));
 assert.ok(launched.identityPaths.some(p=>p.endsWith('/workbuddy-bootstrap.js')));
 assert.ok(launched.identityPaths.some(p=>p.endsWith('/preload.cjs')));
 assert.ok(!launched.args.includes(launched.env.CODEBUDDY_GATEWAY_PASSWORD));
 const vm=require('node:vm');let nativeReads=0;
 assert.throws(()=>vm.runInNewContext(launched.args[1],{require,process:{execPath:launched.command,argv:[launched.command,launched.args[2]],_linkedBinding(){nativeReads++;}}}),/WORKBUDDY_NATIVE_STORAGE_UNVERIFIED/);
 assert.equal(nativeReads,0,'unverified binary cannot read native storage');
});
test('WorkBuddy binds same app and isolates inherited credentials', t => { const root=fixture(t), {a,cli}=app(root); const env={HOME:root, CODEBUDDY_API_KEY:'x', ACC_PRODUCT_CONFIG:'x', WORKBUDDY_CONFIG_DIR:'/custom', PATH:'/bin'}; const r=resolve('workbuddy',{env,platform:'darwin',workbuddyApps:[a]}); assert.equal(r.command,path.join(a,'Contents/MacOS/Electron')); assert.equal(r.env.CODEBUDDY_CONFIG_DIR,'/custom'); assert.equal(r.env.WORKBUDDY_CONFIG_DIR,'/custom'); assert.equal(r.env.ACC_PRODUCT_CONFIG,undefined); assert.equal(r.env.CODEBUDDY_API_KEY,undefined); assert.equal(r.env.CODEBUDDY_FORCE_LITE_WB_BUNDLE,'1'); assert.ok(r.identityPaths.includes(path.join(cli,'product.json'))); assert.deepEqual(r.acpArgs.slice(0,2),['--acp','--serve']); });
test('wrong product, missing runtime, escaping symlink and non-mac fail closed', t => { const root=fixture(t), {a,cli}=app(root); const opts={env:{HOME:root},platform:'darwin',workbuddyApps:[a]}; assert.equal(resolve('workbuddy',{...opts,platform:'linux'}),null); write(path.join(cli,'product.json'),JSON.stringify({productName:'CodeBuddy',dataFolderName:'.workbuddy'})); assert.equal(resolve('workbuddy',opts),null); write(path.join(cli,'product.json'),JSON.stringify({productName:'WorkBuddy',dataFolderName:'.workbuddy'})); const rt=path.join(a,'Contents/MacOS/Electron'); fs.unlinkSync(rt); assert.equal(resolve('workbuddy',opts),null); const external=path.join(root,'electron'); write(external,'x',0o755); fs.symlinkSync(external,rt); assert.equal(resolve('workbuddy',opts),null); });
test('reject wrapper and continue PATH; explicit override fails closed', t => { const root=fixture(t), bin=standalone(root), first=path.join(root,'first'), second=path.join(root,'second'); write(path.join(first,'codebuddy'),'#!/bin/sh\nexec /Applications/WorkBuddy.app/lite-wb "$@"',0o755); fs.mkdirSync(second); write(path.join(second,'node'),'node',0o755); fs.symlinkSync(bin,path.join(second,'codebuddy')); const opts={env:{HOME:root},pathEnv:[first,second].join(path.delimiter)}; assert.equal(resolve('codebuddy',opts).path,bin); assert.equal(resolve('codebuddy',{...opts,env:{...opts.env,OPENBOT_CODEBUDDY_BIN:path.join(first,'codebuddy')}}),null); });
test('official JavaScript launcher can mention WorkBuddy; fingerprints bundles and preserves only its own config', t => { const root=fixture(t), bin=standalone(root), pkg=path.dirname(path.dirname(bin)); write(bin, '#!/usr/bin/env node\n// lite-wb fallback\n', 0o755); write(path.join(pkg,'dist/codebuddy.js'),'bundle'); const node=path.join(root,'node'); write(node,'node',0o755); const r=resolve('codebuddy',{env:{PATH:root,OPENBOT_CODEBUDDY_BIN:bin,CODEBUDDY_CONFIG_DIR:'/codebuddy',WORKBUDDY_CONFIG_DIR:'/workbuddy',CODEBUDDY_API_KEY:'secret',NODE_OPTIONS:'--require evil',ELECTRON_RUN_AS_NODE:'1'}}); assert.equal(r.command,node); assert.deepEqual(r.args,[bin]); assert.ok(r.identityPaths.includes(node)); assert.equal(r.env.NODE_OPTIONS,undefined); assert.equal(r.env.ELECTRON_RUN_AS_NODE,undefined); assert.equal(r.env.CODEBUDDY_CONFIG_DIR,'/codebuddy'); assert.equal(r.env.WORKBUDDY_CONFIG_DIR,undefined); assert.equal(r.env.CODEBUDDY_API_KEY,undefined); assert.ok(r.identityPaths.includes(path.join(pkg,'dist/codebuddy.js'))); assert.equal(resolve('codebuddy',{env:{OPENBOT_CODEBUDDY_BIN:bin,CODEBUDDY_CONFIG_DIR:'relative'}}),null); });
test('WorkBuddy requires absolute root and creates fresh gateway passwords', t => { const root=fixture(t), {a}=app(root); const opts={env:{HOME:root},platform:'darwin',workbuddyApps:[a]}; const a1=resolve('workbuddy',opts), a2=resolve('workbuddy',opts); assert.equal(a1.env.WORKBUDDY_CONFIG_DIR,path.join(root,'.openbot-native','workbuddy')); assert.notEqual(a1.env.CODEBUDDY_CONFIG_DIR,path.join(root,'.workbuddy')); assert.equal(fs.existsSync(a1.env.CODEBUDDY_CONFIG_DIR),false); assert.match(a1.env.CODEBUDDY_GATEWAY_PASSWORD,/^[0-9a-f]{64}$/); assert.notEqual(a1.env.CODEBUDDY_GATEWAY_PASSWORD,a2.env.CODEBUDDY_GATEWAY_PASSWORD); assert.ok(!a1.identityPaths.includes(a)); assert.equal(resolve('workbuddy',{...opts,env:{HOME:root,WORKBUDDY_CONFIG_DIR:'relative'}}),null); });

test('JavaScript launcher fails closed without Node and native executable stays direct', t => { const root=fixture(t), bin=standalone(root); assert.equal(resolve('codebuddy',{env:{PATH:root,OPENBOT_CODEBUDDY_BIN:bin}}),null); write(bin,Buffer.from([0xcf,0xfa,0xed,0xfe]),0o755); const r=resolve('codebuddy',{env:{PATH:root,OPENBOT_CODEBUDDY_BIN:bin}}); assert.equal(r.command,bin); assert.deepEqual(r.args,[]); });
test('discovered Node symlink retargeting is rejected at launch', async t => {
 const {detectAgents,agentLaunch}=require('../src/agents');
 const root=fixture(t), bin=standalone(root), nodeA=path.join(root,'node-a'), nodeB=path.join(root,'node-b'), nodeLink=path.join(root,'node');
 write(nodeA,'first',0o755); write(nodeB,'second',0o755); fs.symlinkSync(nodeA,nodeLink);
 const env={PATH:root,OPENBOT_CODEBUDDY_BIN:bin}; const spec={id:'codebuddy',name:'CodeBuddy',bin:'codebuddy',acp:{args:[]}};
 const [found]=await detectAgents({env,pathEnv:root,catalog:[spec]}); assert.equal(found.installed,true);
 const opts={env,pathEnv:root,bin:bin,expectedLaunchIdentity:found.launchIdentity};
 assert.equal(agentLaunch(spec,opts).command,nodeA);
 fs.unlinkSync(nodeLink); fs.symlinkSync(nodeB,nodeLink);
 assert.throws(()=>agentLaunch(spec,opts),{code:'EXECUTOR_EXECUTABLE_CHANGED'});
});
test('unchanged CLI PATH alias survives catalog preflight and launch identity checks', async t => {
 const {ExecutorCatalog}=require('../src/executor-catalog'); const agents=require('../src/agents');
 const root=fixture(t), bin=standalone(root), node=path.join(root,'node'), alias=path.join(root,'codebuddy'); write(node,'node',0o755); fs.symlinkSync(bin,alias);
 const env={PATH:root,HOME:root}; const catalog=new ExecutorCatalog({env}); const prepared=await catalog.preflight({executorId:'agent:codebuddy'},{purpose:'switch'});
 const launch=agents.agentLaunch(agents.getSpec('codebuddy'),{env,pathEnv:root,bin:prepared.executableIdentity.path,expectedLaunchIdentity:prepared.launchIdentity});
 assert.equal(launch.path,bin); assert.equal(launch.command,node);
});
