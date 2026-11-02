'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createDesktopPluginResources}=require('../src/desktop-plugin-resources');
function context(extra={}){const cleanup=[];return {pluginId:'example',epoch:1,scope:{botId:'one'},assertCurrent(){},own(fn){cleanup.push(fn);return fn;},cleanup,...extra};}
test('opaque resources fence another BOT, plugin, kind and generation',async()=>{
  const r=createDesktopPluginResources(),c=context();let closed=0;const native={secretPath:'/host/private'};
  const h=r.retain(c,'image',native,()=>{closed++;});assert.deepEqual(Object.keys(h).sort(),['kind','resourceId']);
  assert.equal(await r.use(c,h.resourceId,'image',x=>x===native),true);
  for(const other of [context({scope:{botId:'two'}}),context({pluginId:'other'}),context({epoch:2})])await assert.rejects(r.use(other,h.resourceId,'image',()=>assert.fail('cross-owner access')),{code:'DESKTOP_PLUGIN_RESOURCE'});
  await assert.rejects(r.use(c,h.resourceId,'terminal',()=>{}),{code:'DESKTOP_PLUGIN_RESOURCE'});
  await r.release(c,h.resourceId,'image');assert.equal(closed,1);assert.equal(r.size(),0);
});
test('revoked context refuses access and worker cleanup closes retained resources',async()=>{
  let revoked=false,closed=0;const c=context({assertCurrent(){if(revoked)throw new Error('revoked');}}),r=createDesktopPluginResources();const h=r.retain(c,'recording',{},()=>closed++);revoked=true;
  await assert.rejects(r.use(c,h.resourceId,'recording',()=>{}),/revoked/);await c.cleanup[0]();assert.equal(closed,1);assert.equal(r.size(),0);
});
