'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

const sourcePath=path.join(__dirname,'../renderer/openbot-skin-market.js');
const source=fs.readFileSync(sourcePath,'utf8');
const testableSource=source.replace(
  'return Object.freeze({\n    mount: renderMarket,',
  'return Object.freeze({\n    __test: { pinCompanionForBot, escapeHtml },\n    mount: renderMarket,'
);

function load(overrides={}){
  const container={
    html:'',
    querySelectorAll:()=>[],
    querySelector:()=>null,
    prepend(){}
  };
  Object.defineProperty(container,'innerHTML',{get(){return this.html;},set(value){this.html=String(value);}});
  const document={
    readyState:'loading',
    addEventListener(){},
    createElement(){return {style:{},dataset:{},addEventListener(){}};},
    getElementById(){return null;}
  };
  const sandbox={console,setTimeout,clearTimeout,document,module:{exports:{}},exports:{},...overrides};
  vm.createContext(sandbox);
  vm.runInContext(testableSource,sandbox,{filename:sourcePath});
  return {api:sandbox.module.exports,container,sandbox};
}

test('market pins through the real bridge and confirms a multi-pet status',async()=>{
  let current=[{botId:'b1',avatar:'pal-orbit'},{botId:'b2',avatar:'pal-clawd'}];
  const calls=[];
  const bridge={
    async desktopCompanionStatus(){return {enabled:true,pinnedBots:current};},
    async setDesktopCompanion(enabled,options){
      calls.push({enabled,options});
      current=options.pinnedBots;
      return {enabled,pinnedBots:current};
    }
  };
  const {api}=load({grokbot:bridge,applyDesktopCompanionStatus:value=>value});

  await api.__test.pinCompanionForBot('b3','pal-whale','primary');
  assert.deepEqual(JSON.parse(JSON.stringify(current)),[{botId:'b3',avatar:'pal-whale'},{botId:'b1',avatar:'pal-orbit'},{botId:'b2',avatar:'pal-clawd'}]);
  await api.__test.pinCompanionForBot('b4','pal-deepseek-whale','secondary');
  assert.deepEqual(JSON.parse(JSON.stringify(current)),[{botId:'b3',avatar:'pal-whale'},{botId:'b4',avatar:'pal-deepseek-whale'},{botId:'b1',avatar:'pal-orbit'},{botId:'b2',avatar:'pal-clawd'}]);
  await api.__test.pinCompanionForBot('b5','pal-chatgpt','append');
  assert.deepEqual(JSON.parse(JSON.stringify(current.at(-1))),{botId:'b5',avatar:'pal-chatgpt'});
  assert(calls.every(call=>call.enabled===true&&call.options.singleOnly===false));
  assert.doesNotMatch(source,/\bwindow\.openbot\b/);
});

test('market rejects an unconfirmed pin instead of reporting false success',async()=>{
  const {api}=load({grokbot:{
    async desktopCompanionStatus(){return {enabled:true,pinnedBots:[]};},
    async setDesktopCompanion(){return {enabled:true,pinnedBots:[]};}
  }});
  await assert.rejects(api.__test.pinCompanionForBot('b1','pal-orbit','primary'),/COMPANION_PIN_NOT_CONFIRMED/);
});

test('market escapes manifest strings and whitelists card colors',()=>{
  const character={
    id:'owned"><img src=x onerror=alert(3)>',
    name:'<svg onload=alert(4)>',
    note:'\"><iframe src=javascript:alert(5)>',
    color:'red;background:url(javascript:alert(6))'
  };
  const pack={
    seriesId:'series"><img src=x onerror=alert(1)>',
    name:'<script>alert(2)</script>',
    badge:'<b>badge</b>',
    characters:[character.id]
  };
  const {api,container}=load({
    OpenBotSkinRegistry:{
      SCHEMA_VERSION:'openbot.skin-pack/1',
      listSkinPacks:()=>[pack],
      getSkinPack:()=>pack,
      setActiveSeries:()=>true
    },
    OpenBotCharacters:{characters:[character],svg:()=>'<svg></svg>'}
  });

  api.mount(container);
  const html=container.innerHTML;
  assert(html.includes('&lt;script&gt;alert(2)&lt;/script&gt;'));
  assert(html.includes('&lt;svg onload=alert(4)&gt;'));
  assert(html.includes('data-color="#075BFF"'));
  for(const payload of ['<script>alert(2)</script>','<svg onload=alert(4)>','<iframe src=javascript:alert(5)>','javascript:alert(6)']){
    assert(!html.includes(payload));
  }
});

test('standalone skin market dialog mounts without duplicating settings DOM IDs',()=>{
  const appended=[];
  const makeNode=(tag)=>{
    const node={
      tagName:String(tag||'div').toUpperCase(),
      id:'',
      className:'',
      hidden:false,
      style:{},
      dataset:{},
      attributes:{},
      children:[],
      textContent:'',
      _html:'',
      appendChild(child){this.children.push(child);return child;},
      setAttribute(k,v){this.attributes[k]=String(v);},
      getAttribute(k){return this.attributes[k];},
      addEventListener(){},
      querySelectorAll(){return [];},
      querySelector(){return null;},
      focus(){this._focused=true;}
    };
    Object.defineProperty(node,'innerHTML',{get(){return this._html;},set(v){this._html=String(v);}});
    return node;
  };
  const body=makeNode('body');
  body.appendChild=child=>{appended.push(child);body.children.push(child);return child;};
  const doc={
    readyState:'loading',
    body,
    contains:()=>true,
    addEventListener(){},
    createElement:makeNode,
    getElementById(){return null;}
  };
  const pack={seriesId:'cats',name:'猫咪系列',badge:'🐱',characters:['opcat']};
  const character={id:'opcat',name:'橘猫',note:'测试桌宠',color:'#ff8a3d'};
  const opener=makeNode('button');
  const {api,container}=load({
    document:doc,
    OpenBotSkinRegistry:{
      SCHEMA_VERSION:'openbot.skin-pack/1',
      listSkinPacks:()=>[pack],
      getSkinPack:()=>pack,
      setActiveSeries:()=>true
    },
    OpenBotCharacters:{characters:[character],svg:()=>'<svg></svg>'}
  });
  api.mount(container);
  assert.match(container.innerHTML,/id="skin-market-root"/);
  api.open({opener});
  assert.equal(appended.length,1);
  const overlay=appended[0];
  assert.equal(overlay.id,'ob-skin-dialog');
  assert.equal(overlay.hidden,false);
  const dialogBody=overlay.children[0].children[1];
  assert.doesNotMatch(dialogBody.innerHTML,/id="skin-market-root"/);
  assert.doesNotMatch(dialogBody.innerHTML,/id="skin-market-recall-all"/);
  assert.doesNotMatch(dialogBody.innerHTML,/data-setting=/);
  api.close();
  assert.equal(overlay.hidden,true);
  assert.equal(opener._focused,true);
});

test('skin registry includes lightweight @openbot/dsh-skin-bot-studio plugin and sanitizes asset URIs',()=>{
  const registry=require('../renderer/openbot-skin-registry');
  const pack=registry.getSkinPack('openbot.skin.bot-studio');
  assert.ok(pack);
  assert.equal(pack.seriesId,'bot-studio');
  assert.equal(pack.characters.length,12);
  assert.equal(pack.defaultCharacterId,'studio-kb');

  assert.equal(registry.sanitizeAssetUri('assets/bot-studio/role-knowledge.svg'),'assets/bot-studio/role-knowledge.svg');
  const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  assert.equal(registry.sanitizeAssetUri(png),png);
  assert.equal(registry.sanitizeAssetUri('javascript:alert(1)'),null);
  assert.equal(registry.sanitizeAssetUri('data:text/html;base64,PHNjcmlwdD4='),null);
  assert.equal(registry.sanitizeAssetUri('../etc/passwd.png'),null);
  const evilSvg='data:image/svg+xml;base64,'+Buffer.from('<svg><script>alert(1)</script></svg>').toString('base64');
  assert.equal(registry.sanitizeAssetUri(evilSvg),null);

  assert.throws(()=>registry.registerCustomSkinPack({
    schemaVersion:'openbot.skin-pack/1',
    id:'evil.skin.pack',
    seriesId:'evil',
    name:'Evil',
    characters:['x'],
    characterAssets:{x:'javascript:alert(1)'}
  }));
});

test('skin market renders bot-studio SVG cards, supports studio-* pin/avatar, and renders custom data-URI packs',async()=>{
  const registry=require('../renderer/openbot-skin-registry');
  const studioAvatars=require('../renderer/openbot-studio-avatars');
  const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  assert.equal(registry.registerCustomSkinPack({
    schemaVersion:'openbot.skin-pack/1',
    id:'bot-studio.skin.custom-clay-fixture',
    seriesId:'bot-studio-clay-fixture',
    name:'Clay Fixture',
    badge:'🏺',
    characters:['studio-kb'],
    characterMeta:{'studio-kb':{id:'studio-kb',name:'知识库蛇（软陶）',color:'#8FBA4B',note:'clay'}},
    characterAssets:{'studio-kb':png}
  }),true);

  const pinned=[];
  const {api,container}=load({
    OpenBotSkinRegistry:registry,
    OpenBotCharacters:{characters:[],svg:()=>'<svg></svg>'},
    OpenBotStudioAvatars:studioAvatars,
    grokbot:{
      async desktopCompanionStatus(){return {enabled:true,pinnedBots:pinned};},
      async setDesktopCompanion(enabled,options){pinned.splice(0,pinned.length,...options.pinnedBots);return {enabled,pinnedBots:[...pinned]};}
    },
    applyDesktopCompanionStatus:value=>value
  });

  registry.setActiveSeries('bot-studio');
  // Trigger initial render via simulated tab or mount after registry activeSeries; market defaults to 'cats', so mount first then re-mount after switching via custom pack or verify __test.pinCompanionForBot
  await api.__test.pinCompanionForBot('bot-1','studio-kb','primary');
  assert.deepEqual(JSON.parse(JSON.stringify(pinned)),[{botId:'bot-1',avatar:'studio-kb'}]);

  const {container:clayContainer,api:clayApi}=load({
    OpenBotSkinRegistry:{
      ...registry,
      listSkinPacks:()=>[registry.getSkinPack('bot-studio-clay-fixture')],
      getSkinPack:()=>registry.getSkinPack('bot-studio-clay-fixture')
    },
    OpenBotCharacters:{characters:[],svg:()=>'<svg></svg>'},
    OpenBotStudioAvatars:studioAvatars
  });
  clayApi.mount(clayContainer);
  assert.match(clayContainer.innerHTML,/class="skin-card-stage-img"/);
  assert.match(clayContainer.innerHTML,/data:image\/png;base64,/);

  const builtinStudioPack=registry.getSkinPack('openbot.skin.bot-studio');
  const {container:builtinContainer,api:builtinApi}=load({
    OpenBotSkinRegistry:{
      ...registry,
      listSkinPacks:()=>[builtinStudioPack],
      getSkinPack:()=>builtinStudioPack
    },
    OpenBotCharacters:{characters:[],svg:()=>'<svg></svg>'},
    OpenBotStudioAvatars:studioAvatars,
    activeBot:()=>({id:'b1',name:'KB',avatar:'studio-kb',color:'#8FBA4B'}),
    OpenBotAvatars:{markup:()=>'<span></span>'}
  });
  builtinApi.mount(builtinContainer);
  assert.match(builtinContainer.innerHTML,/src="assets\/bot-studio\/role-knowledge\.svg"/);
  assert.match(builtinContainer.innerHTML,/data-current-avatar="true"/);
});
