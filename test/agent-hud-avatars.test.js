'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const catalog=require('../renderer/openbot-agent-avatars');
const {companionView}=require('../src/companion-window');
const root=path.resolve(__dirname,'..');
function renderer(){
  const window={OpenBotAgentAvatars:catalog};
  const document={getElementById:()=>null,addEventListener(){},readyState:'loading'};
  vm.runInNewContext(fs.readFileSync(path.join(root,'renderer/openbot-avatars.js'),'utf8'),{window,document});
  return window.OpenBotAvatars;
}
test('Agent identities survive renderer and companion validation without accepting paths or inherited keys',()=>{
  const avatars=renderer();
  assert.equal(catalog.ids.length,20);
  for(const id of catalog.ids){
    assert.equal(avatars.normalize(id),id);
    assert.equal(companionView({bots:[{id:'bot',avatar:id}]},[],new Map(),new Map(),new Map()).bot.avatar,id);
    assert.match(avatars.markup(id,'#123456'),new RegExp('assets/agent-hud/'+id.slice(6)+'-light.png'));
  }
  for(const id of ['agent-../../secret','agent-constructor','agent-<script>','constructor']){
    assert.equal(avatars.normalize(id),'orbit');
    assert.equal(catalog.forExecutor(id),null);
  }
  assert.equal(catalog.forExecutor('agent:codex'),'agent-openai');
  assert.equal(catalog.forExecutor('agent:agy'),'agent-antigravity');
  assert.equal(catalog.forExecutor('agent:gemini'),null);
  assert.equal(catalog.forExecutor('agent:workbuddy'),'agent-workbuddy','the admitted WorkBuddy adapter uses its existing artwork');
});
test('every renderer entry loads the shared Agent registry before avatar normalization',()=>{
  for(const name of ['index.html','desktop-pet.html','game-room-viewer.html']){
    const html=fs.readFileSync(path.join(root,'renderer',name),'utf8');
    assert(html.indexOf('src="openbot-agent-avatars.js"')<html.indexOf('src="openbot-avatars.js"'));
  }
});

test('all 40 shipped images match their recorded hashes and proprietary Clawd sprites are absent',()=>{
  const crypto=require('node:crypto'),dir=path.join(root,'renderer/assets/agent-hud');
  const hashes=new Map(fs.readFileSync(path.join(dir,'SHA256SUMS.txt'),'utf8').trim().split('\n').map(line=>{const [hash,file]=line.trim().split(/\s+/);return [file,hash];}));
  assert.equal(hashes.size,40);
  for(const c of catalog.characters)for(const theme of ['light','dark']){
    const name=c.key+'-'+theme+'.png',bytes=fs.readFileSync(path.join(dir,name));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),hashes.get(name));
    assert.equal(bytes.readUInt32BE(16),256);assert.equal(bytes.readUInt32BE(20),256);
  }
  const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(dir,e.name)):[path.join(dir,e.name)]);
  assert(!walk(path.join(root,'vendor/agent-hud-artwork')).some(f=>/clawd.*(?:json|\.(?:ts|js|png))$/i.test(f)));
  assert(fs.statSync(path.join(root,'vendor/agent-hud-artwork/LICENSE')).size>10000);
  assert(fs.statSync(path.join(root,'vendor/agent-hud-artwork/src/assets/LobeIcons-LICENSE.txt')).size>1000);
});

test('automatic avatars exhaust unused artwork first, while existing duplicate portraits keep distinct, stable identities',()=>{
  const avatars=renderer();
  const bots=[
    {id:'fixed-a',name:'🤖',avatar:'agent-openai',avatarChoice:'manual'},
    {id:'fixed-b',name:'🤖',avatar:'agent-openai',avatarChoice:'manual'},
    {id:'main',name:'主脑',avatar:'orbit'}
  ];
  assert.equal(avatars.availableAvatar([], 'agent-openai'),'agent-openai');
  const old=[{id:'a',avatar:'orbit'},{id:'b',avatar:'orbit'},{id:'c',avatar:'orbit'}];
  const projected=avatars.sidebarIdentities(old);
  assert.equal(projected.has('a'),false);
  assert.equal(new Set(old.map(bot=>projected.get(bot.id)?.artwork || bot.avatar)).size,3);
  assert.deepEqual(projected,avatars.sidebarIdentities([...old].reverse()));
  const collision={id:'new',name:'New',createdAt:12345,avatar:projected.get('b').artwork};
  const afterAddition=avatars.sidebarIdentities([collision,...old]);
  assert.equal(afterAddition.get('b').artwork,projected.get('b').artwork);
  assert.notEqual(afterAddition.get(collision.id).artwork,collision.avatar);
  const selected=new Set();
  for(let i=0;i<avatars.legacyIds.length-1;i++){
    const id=avatars.availableAvatar(bots,'agent-openai');
    assert(!bots.some(bot=>avatars.displayFor(bot.avatar)===avatars.displayFor(id)));
    selected.add(id); bots.push({id:'new-'+i,name:'Bot',avatar:id});
  }
  assert.equal(selected.size,6);
  const forward=avatars.sidebarIdentities(bots), reverse=avatars.sidebarIdentities([...bots].reverse());
  assert.deepEqual(forward.get('fixed-a'),reverse.get('fixed-a'));
  assert.deepEqual(forward.get('fixed-b'),reverse.get('fixed-b'));
  assert.notEqual(forward.get('fixed-a').letter,forward.get('fixed-b').letter);
  assert(!forward.get('main')?.artwork);
  assert.equal(bots[1].avatar,'agent-openai');
});
