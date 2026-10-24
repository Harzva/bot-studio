'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const {fencedCommand}=require('../src/team-cli-file-fence');
test('actual macOS child may read/write its stage but cannot read another company or escape by symlink', {skip:process.platform!=='darwin'}, t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'file-fence-')));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const a=path.join(root,'A'),b=path.join(root,'B');fs.mkdirSync(a);fs.mkdirSync(b);fs.writeFileSync(path.join(b,'secret'),'company B');fs.symlinkSync(b,path.join(a,'escape'));
 // The fence runs Node below, not TeamAI. Give its backend read allowance a
 // private package-shaped path instead of requiring an optional CLI install.
 const backend=path.join(root,'runtime/node_modules/owned-fence-backend/dist/index.js');
 fs.mkdirSync(path.dirname(backend),{recursive:true});fs.writeFileSync(backend,'// Owned fence fixture; never executed.\n');
 const fence=fencedCommand({workspace:a,storageRoot:root,backend});
 const code=`const fs=require('node:fs');fs.writeFileSync('ours','A');const denied=[];for(const file of ${JSON.stringify([path.join(b,'secret'),path.join(a,'escape/secret')])}){try{fs.readFileSync(file);process.exit(7)}catch(e){denied.push(e.code)}}try{fs.writeFileSync(${JSON.stringify(path.join(b,'write'))},'bad');process.exit(8)}catch(e){denied.push(e.code)}console.log(JSON.stringify(denied));`;
 const r=spawnSync(fence.command,[...fence.prefix,'-e',code],{cwd:a,encoding:'utf8'});assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout),['EPERM','EPERM','EPERM']);assert.equal(fs.readFileSync(path.join(a,'ours'),'utf8'),'A');
 assert.throws(()=>fencedCommand({workspace:root,storageRoot:root,backend}),{code:'HT_SANDBOX_UNAVAILABLE'});
});
