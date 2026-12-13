'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs');
const {createDesktopPluginDownloads}=require('../src/desktop-plugin-download');
const {fixture}=require('./desktop-plugin-fixture');
const origins=['https://example.org','https://assets.example.org'];
test('signed artifact byte length and hash are checked before writing a private import',async t=>{
  const f=await fixture(t),bytes=Buffer.from('exact package');const release={artifact:{url:'https://example.org/pkg',bytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex')}};
  const d=createDesktopPluginDownloads({origins,fetch:async()=>new Response(bytes)});const item=await d.artifact(release,f.root);assert.equal(fs.readFileSync(item.file,'utf8'),'exact package');assert.equal(fs.statSync(item.file).mode&0o777,0o600);item.remove();assert.equal(fs.existsSync(item.file),false);
  const bad=createDesktopPluginDownloads({origins,fetch:async()=>new Response('wrong package')});await assert.rejects(bad.artifact(release,f.root));
});
test('only explicitly trusted HTTPS redirect origins can supply a catalog',async()=>{
  let calls=0;const d=createDesktopPluginDownloads({origins,fetch:async()=>{calls++;return new Response(null,{status:302,headers:{location:'http://127.0.0.1/secret'}});}});
  await assert.rejects(d.catalog('https://example.org/catalog'));assert.equal(calls,1);
  const good=createDesktopPluginDownloads({origins,fetch:async url=>url==='https://example.org/catalog'?new Response(null,{status:302,headers:{location:'https://assets.example.org/catalog'}}):new Response('{"a":1}')});assert.deepEqual(await good.catalog('https://example.org/catalog'),{a:1});
});
test('hanging transport is bounded and user cancellation is respected',async()=>{
  const d=createDesktopPluginDownloads({origins,timeoutMs:30,fetch:async()=>new Promise(()=>{})});await assert.rejects(d.catalog('https://example.org/catalog'),{code:'DESKTOP_PLUGIN_TIMEOUT'});
  const ac=new AbortController();ac.abort(new Error('user stopped'));await assert.rejects(d.catalog('https://example.org/catalog',{signal:ac.signal}),/user stopped/);
});
