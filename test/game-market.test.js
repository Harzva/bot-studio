'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createRequire}=require('node:module');
const {GameMarketService}=require('../src/game-market');
const requireRuntime=createRequire(path.join(process.env.OPENBOT_REFERENCE_ROOT||path.resolve(__dirname,'..'),'package.json'));
const runtimeModule=requireRuntime('@openbot/bot-agent-runtime');
const evidence=fs.realpathSync(process.env.GAME_MARKET_EVIDENCE||os.tmpdir());
function setup(t,options={}){const dir=fs.mkdtempSync(path.join(evidence,'game-market-'));const market=new GameMarketService({home:path.join(dir,'home'),runtimeModule,...options});t.after(()=>market.close());return {dir,market};}

test('all discovered games download, admit, load, finish and replay from the installed bytes',{timeout:120000},async t=>{
 const {dir,market}=setup(t);assert.equal(market.list().games.length,8);assert.equal(market.list().totalInstalledBytes,0);
 const results=[];
 for(const g of market.list().games){
  await assert.rejects(async()=>market.load(g.id),{code:'GAME_MARKET_NOT_INSTALLED'});
  const installed=await market.install({gameId:g.id});assert.equal(installed.game.state,'installed');assert(installed.game.installed.diskBytes>0);
  assert.equal((await market.install({gameId:g.id})).alreadyInstalled,true);
  const start=market.start({gameId:g.id,seed:7});
  await assert.rejects(market.uninstall({gameId:g.id}),{code:'GAME_MARKET_BUSY'});
  const end=await market.play({runId:start.id});assert.equal(end.status,'finished',g.id);assert(end.result,g.id);assert.equal(end.modelCalls,0);
  const row=market.history().find(r=>r.id===start.id),engine=market.load(g.id).engine;
  let state=engine.start(row.botIds,row.seed);for(const a of row.actions)state=engine.apply(state,a).state;
  assert.deepEqual(state.result,row.result,g.id+' replay');
  results.push({id:g.id,turns:end.turn,result:end.result,packageBytes:g.downloadBytes,installedBytes:installed.game.installed.diskBytes});
 }
 fs.writeFileSync(path.join(dir,'all-games-results.json'),JSON.stringify(results,null,2));
 const restarted=new GameMarketService({home:market.home,runtimeModule});assert.equal(restarted.list().games.filter(g=>g.state==='installed').length,8);restarted.close();
 const before=market.history().length;for(const g of market.list().games)await market.uninstall({gameId:g.id});
 assert.equal(market.list().totalInstalledBytes,0);assert.equal(market.history().length,before);assert.equal(fs.readdirSync(market.cache).length,0);assert.equal(fs.readdirSync(market.artifacts).length,0);
 console.log('All-game results:',path.join(dir,'all-games-results.json'));
});

test('download pins reject corrupt archives without executing or admitting them',async t=>{
 const catalogRoot=path.join(fs.mkdtempSync(path.join(evidence,'game-market-catalog-')),'catalog');
 fs.cpSync(path.join(__dirname,'../vendor/game-market'),catalogRoot,{recursive:true});
 const doc=JSON.parse(fs.readFileSync(path.join(catalogRoot,'catalog.json'))),first=doc.entries[0];
 const archive=path.join(catalogRoot,first.packageFile),b=fs.readFileSync(archive);b[20]^=1;fs.writeFileSync(archive,b);
 const {market}=setup(t,{catalogRoot});await assert.rejects(market.install({gameId:first.id}),{code:'GAME_MARKET_HASH_MISMATCH'});
 assert.equal(market.list().totalInstalledBytes,0);assert.equal(fs.readdirSync(market.artifacts).length,0);
});

test('bounded fetch fixture checks pinned content before admission',async t=>{
 const catalogRoot=path.join(fs.mkdtempSync(path.join(evidence,'game-market-online-')),'catalog');
 fs.cpSync(path.join(__dirname,'../vendor/game-market'),catalogRoot,{recursive:true});
 const doc=JSON.parse(fs.readFileSync(path.join(catalogRoot,'catalog.json')));doc.entries=[doc.entries.find(g=>g.id==='sealed-bid')];doc.entries[0].downloadUrl='https://example.invalid/sealed-bid.tgz';
 const archive=fs.readFileSync(path.join(catalogRoot,doc.entries[0].packageFile));fs.writeFileSync(path.join(catalogRoot,'catalog.json'),JSON.stringify(doc));let calls=0;
 const {market}=setup(t,{catalogRoot,fetchImpl:async(url,opts)=>{calls++;assert.equal(opts.redirect,'error');return new Response(archive);}});
 await market.install({gameId:'sealed-bid'});assert.equal(calls,1);assert.equal(market.list().games[0].state,'installed');
});

test('modified installed code is rejected before launch; stop preserves replay data',async t=>{
 const {market}=setup(t);await market.install({gameId:'sealed-bid'});const start=market.start({gameId:'sealed-bid'});market.step({runId:start.id});market.stop({runId:start.id});
 const r=market.read().installs[0],file=path.join(r.bundlePath,'adapter.cjs');fs.chmodSync(file,0o600);fs.appendFileSync(file,'\nthrow Error("must not run");');
 assert.throws(()=>market.load('sealed-bid'),{code:'GAME_MARKET_TAMPERED'});assert.equal(market.list().games.find(g=>g.id==='sealed-bid').state,'damaged');assert.equal(market.history()[0].actions.length,1);
});

test('invalid identifiers, seat counts, and data-directory links fail closed',async t=>{
 const {dir,market}=setup(t);await assert.rejects(market.install({gameId:'../outside'}));await market.install({gameId:'magictower'});
 assert.throws(()=>market.start({gameId:'magictower',seats:2}));assert.throws(()=>market.start({gameId:'magictower',seed:NaN}));
 const link=path.join(dir,'link');fs.symlinkSync(market.home,link);assert.throws(()=>new GameMarketService({home:link,runtimeModule}));
});

test('close fences new admission and drains delayed and queued installs before returning',async t=>{
 const catalogRoot=path.join(fs.mkdtempSync(path.join(evidence,'game-market-drain-')),'catalog');
 fs.cpSync(path.join(__dirname,'../vendor/game-market'),catalogRoot,{recursive:true});
 const doc=JSON.parse(fs.readFileSync(path.join(catalogRoot,'catalog.json')));doc.entries=[doc.entries.find(g=>g.id==='sealed-bid')];doc.entries[0].downloadUrl='https://example.invalid/sealed-bid.tgz';
 const archive=fs.readFileSync(path.join(catalogRoot,doc.entries[0].packageFile));fs.writeFileSync(path.join(catalogRoot,'catalog.json'),JSON.stringify(doc));
 let release,entered;const started=new Promise(resolve=>entered=resolve),gate=new Promise(resolve=>release=resolve);
 const {market}=setup(t,{catalogRoot,fetchImpl:async()=>{entered();await gate;return new Response(archive);}});
 assert.equal(market.isBusy(),false);
 const install=market.install({gameId:'sealed-bid'}),queued=market.install({gameId:'sealed-bid'});
 assert.equal(market.isBusy(),true);await started;
 let drained=false;const closing=market.close().then(()=>{drained=true;});
 assert.equal(market.close(),market.drain());
 await assert.rejects(market.install({gameId:'sealed-bid'}),{code:'GAME_MARKET_CLOSED'});
 await assert.rejects(market.uninstall({gameId:'sealed-bid'}),{code:'GAME_MARKET_CLOSED'});
 assert.throws(()=>market.start({gameId:'sealed-bid'}),{code:'GAME_MARKET_CLOSED'});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(drained,false);assert.equal(market.isBusy(),true);
 release();assert.equal((await install).alreadyInstalled,false);assert.equal((await queued).alreadyInstalled,true);await closing;
 assert.equal(market.isBusy(),false);
 const rows=JSON.parse(fs.readFileSync(market.receiptsFile));assert.equal(rows.installs.length,1);
 const snapshot=fs.readFileSync(market.receiptsFile);await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(fs.readFileSync(market.receiptsFile),snapshot);
});

test('close waits for existing play finally to persist and rejects new previews',async t=>{
 const {market}=setup(t);await market.install({gameId:'sealed-bid'});
 const run=market.start({gameId:'sealed-bid',seed:7});let closedReturned=false,lateWrites=0,saves=0;
 const save=market.saveRun.bind(market);market.saveRun=id=>{if(closedReturned)lateWrites++;saves++;return save(id);};
 const play=market.play({runId:run.id});assert.equal(market.isBusy(),true);
 const closing=market.close();assert.equal(market.isBusy(),true);
 await assert.rejects(market.play({runId:run.id}),{code:'GAME_MARKET_CLOSED'});
 assert.throws(()=>market.step({runId:run.id}),{code:'GAME_MARKET_CLOSED'});
 assert.throws(()=>market.stop({runId:run.id}),{code:'GAME_MARKET_CLOSED'});
 const result=await play;await closing;closedReturned=true;
 assert.equal(result.status,'stopped');assert.equal(market.isBusy(),false);assert(saves>=2);
 const row=market.history().find(row=>row.id===run.id);assert.equal(row.status,'stopped');assert.equal(row.actions.length,result.turn);
 await new Promise(resolve=>setImmediate(resolve));assert.equal(lateWrites,0);
});

test('close propagates a play final-save failure instead of confirming a clean drain',async t=>{
 const dir=fs.mkdtempSync(path.join(evidence,'game-market-save-failure-'));
 const market=new GameMarketService({home:path.join(dir,'home'),runtimeModule});
 await market.install({gameId:'sealed-bid'});const run=market.start({gameId:'sealed-bid'});
 const save=market.saveRun.bind(market);let saves=0;
 market.saveRun=id=>{if(++saves>1)throw Error('owned history write failure');return save(id);};
 const play=market.play({runId:run.id});const closing=market.close();
 await assert.rejects(play,/owned history write failure/);await assert.rejects(closing,/owned history write failure/);
 assert.equal(market.isBusy(),false);
 assert.equal(market.close(),closing);
});

test('Zuma preserves the pinned engine, single-player tick semantics and original Canvas resources without enabling a Canvas host',async t=>{
 const {market}=setup(t);await market.install({gameId:'zuma'});
 const {record,engine}=market.load('zuma'),crypto=require('node:crypto');
 assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(record.bundlePath,'upstream/engine.js'))).digest('hex'),'09a58e9e4239dc307ebfb217f4e3b5f54ef3d8b879e849ec142ee9d67404609f');
 assert(fs.existsSync(path.join(record.bundlePath,'upstream/ui/index.html')));
 const view=JSON.parse(fs.readFileSync(path.join(record.bundlePath,'ui/view.json')));assert.equal(view.renderer,'host-rules-preview');assert.equal(view.standalone,null);
 assert.throws(()=>engine.start(['a','b'],1));
 const original=require(path.join(record.bundlePath,'upstream/engine.js'));
 let state=engine.start(['solo'],7),raw=original.start(7);assert.equal(state.current,0);assert.equal(state.turn,0);
 assert.equal(engine.observe(state).currentBotId,'solo');assert.deepEqual(state.payload,raw);
 const before=structuredClone(state);assert.throws(()=>engine.apply(state,'aim:1'));assert.deepEqual(state,before);
 while(!state.result){const action=engine.choose(state);raw=original.step(raw,action);state=engine.apply(state,action).state;assert.equal(state.turn,raw.tick);assert.equal(state.current,0);assert.deepEqual(state.payload,raw);}
 assert(['won','lost'].includes(raw.status));assert.equal(state.result.scores.solo,raw.score);
 assert.deepEqual(state.result.winnerBotIds,raw.status==='won'?['solo']:[]);
 let lost=engine.start(['solo'],1);while(!lost.result)lost=engine.apply(lost,'wait').state;
 assert.equal(lost.result.details.status,'lost');assert.deepEqual(lost.result.winnerBotIds,[]);assert.equal(lost.result.scores.solo,0);assert.deepEqual(engine.legalActions(lost),[]);
});
