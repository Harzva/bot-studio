'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');
const {fixture}=require('./desktop-plugin-fixture');
const {openDesktopPluginStore}=require('../src/desktop-plugin-store');
test('actual ASAR host starts, invokes and reaps the physically unpacked plain-Node worker',async t=>{
 const f=await fixture(t),store=await openDesktopPluginStore({home:f.home,keys:f.keys});f.cleanup.push(()=>store.close());
 const a=f.archive('1.0.0');store.acceptCatalog(f.sign([a.release]));const record=await store.admit({publisher:'test-publisher',id:'example',version:'1.0.0',sourcePath:a.file});
 const snapshot=path.join(f.root,'snapshot'),archive=path.join(f.root,'app.asar');fs.mkdirSync(path.join(snapshot,'src'),{recursive:true});
 for(const name of ['desktop-plugin-process.js','desktop-plugin-worker.js','desktop-plugin-contract.js','dsh-module.js'])fs.copyFileSync(path.join(__dirname,'../src',name),path.join(snapshot,'src',name));
 fs.mkdirSync(path.join(snapshot,'node_modules'),{recursive:true});fs.cpSync(path.dirname(require.resolve('semver/package.json')),path.join(snapshot,'node_modules/semver'),{recursive:true});
 fs.writeFileSync(path.join(snapshot,'package.json'),'{}');
 const asar=await import('@electron/asar'),{desktopAsarOptions}=await import('../scripts/package-mac.mjs');await asar.createPackageWithOptions(snapshot,archive,desktopAsarOptions);
 for(const name of ['src/desktop-plugin-worker.js','src/desktop-plugin-contract.js'])assert(asar.statFile(archive,name).unpacked);
 const input=path.join(f.root,'record.json');fs.writeFileSync(input,JSON.stringify(record));
 const runner=path.join(f.root,'run.cjs');fs.writeFileSync(runner,`const fs=require('fs'),assert=require('assert/strict');const {launchDesktopPlugin}=require(${JSON.stringify(archive+'/src/desktop-plugin-process.js')});(async()=>{const p=launchDesktopPlugin({record:JSON.parse(fs.readFileSync(${JSON.stringify(input)})),epoch:1,isCurrent:()=>true,execPath:${JSON.stringify(process.execPath)}});try{assert.equal(await p.invoke('example.read',{}, {scope:{bot:'owned'},capabilities:['example.read']}),'1.0.0');}finally{await p.stop();}assert.throws(()=>process.kill(p.pid,0),{code:'ESRCH'});console.log('PACKAGED_WORKER_OK');})().catch(e=>{console.error(e);process.exitCode=1});`);
 const output=execFileSync(require('electron'),[runner],{env:{PATH:'/usr/bin:/bin',ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8',timeout:20000});assert.match(output,/PACKAGED_WORKER_OK/);
});
