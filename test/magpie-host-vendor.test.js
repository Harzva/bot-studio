'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
test('public Magpie host is pinned byte-for-byte and legacy exports use that same implementation',()=>{
 const root=path.resolve(__dirname,'../vendor/dsh-magpie-openbot'),pin=require(root+'/OPENBOT-PIN.json');
 assert.equal(pin.repository,'https://github.com/Harzva/dsh-magpie-openbot');assert.equal(pin.version,'0.2.1');assert.match(pin.commit,/^[a-f0-9]{40}$/);
 for(const [name,expected] of Object.entries(pin.files)){const file=path.join(root,name);assert(!fs.lstatSync(file).isSymbolicLink());assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),expected,name);}
 const api=require(root);assert.equal(require('../src/magpie-manager').MagpieManager,api.MagpieManager);assert.equal(require('../src/local-dsh-bundle').installLocalDshBundle,api.installLocalDshBundle);
 const main=fs.readFileSync(path.resolve(__dirname,'../main.js'),'utf8');assert(main.includes("createMagpieHost } = require('./vendor/dsh-magpie-openbot')"));assert(main.includes('registerDshAndMiscIpc({ handle'));
 const ipc=fs.readFileSync(path.resolve(__dirname,'../src/main-domains/ipc-dsh-and-misc.js'),'utf8');
 assert(ipc.includes("mainCtx.magpieConnections().invoke(operation, input)"));
});
