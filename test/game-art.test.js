'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const art = require('../renderer/openbot-game-art');
const engine = require('../src/game-plugin/engine.cjs');
const root = path.resolve(__dirname, '../renderer');
const manifest = require('../renderer/assets/game/manifest.json');
test('every physical game piece resolves to the correct unique local SVG face', () => {
  const poker = Array.from({length:54}, (_,id) => art.resolve(engine.pokerLabel(id), 'cards'));
  const mahjong = Array.from({length:34}, (_,id) => art.resolve(engine.tileLabel(id*4), 'tiles'));
  assert(poker.every(x => x && x.kind === 'poker' && !x.back));
  assert(mahjong.every(x => x && x.kind === 'mahjong' && !x.back));
  assert.equal(new Set(poker.map(x=>x.src)).size,54);
  assert.equal(new Set(mahjong.map(x=>x.src)).size,34);
  assert.equal(art.resolve('1筒','tiles').src,'assets/game/mahjong/Pin1.svg');
  assert.equal(art.resolve('1条','tiles').src,'assets/game/mahjong/Sou1.svg');
  assert.equal(art.resolve('♠10','cards').src,'assets/game/poker/TS.svg');
  assert.equal(art.resolve('♠A','cards').src,'assets/game/poker/AS.svg');
  assert.equal(art.resolve('小王','cards').src,'assets/game/poker/2J.svg');
  assert.equal(art.resolve('大王','cards').src,'assets/game/poker/1J.svg');
  assert(art.resolve('■','tiles').back);assert(art.resolve('back','cards').back);
  assert.equal(art.resolve('../../secret','tiles'),null);assert.equal(art.resolve('<img src=x>','cards'),null);
});
test('every sealed-bid lot family resolves to its own original vector motif', () => {
  const families = require('../src/game-plugin/games/sealed-bid/engine.cjs').FAMILIES.map(f => f.id);
  assert.deepEqual(families, ['tea','silk','porcelain','jade','ink','lacquer']);
  const lots = families.map(id => art.resolve(id, 'lots'));
  assert(lots.every(x => x && x.kind === 'lot' && !x.back));
  assert.equal(new Set(lots.map(x => x.src)).size, families.length);
  assert.equal(art.resolve('tea', 'lots').src, 'assets/game/lots/tea.svg');
  assert.equal(art.resolve('../lots/tea', 'lots'), null);
  assert.equal(art.resolve('tea', 'cards'), null);
});
test('113 resolvable artworks and 119 manifest assets are local, intact, vector-only and licensed', () => {
  const items=art.inventory();assert.equal(items.length,113);assert.equal(manifest.license,'CC0-1.0 AND MIT');
  const counts=items.reduce((out,item)=>(out[item.kind]=(out[item.kind]||0)+1,out),{});
  assert.deepEqual(counts,{poker:55,mahjong:35,rails:11,lot:6,caravan:6});
  const resolved=new Set(items.map(item=>item.src.replace('assets/game/','')));
  assert.equal(resolved.size,113,'Each public piece has one unique asset');
  assert.equal(Object.keys(manifest.files).length,119);
  assert.deepEqual(Object.keys(manifest.files).filter(rel=>!resolved.has(rel)).sort(),
    ['towers/east.svg','towers/lamp.svg','towers/north.svg','towers/south.svg','towers/storm.svg','towers/west.svg']);
  assert.equal(manifest.files['poker/1B.svg'].template,'poker-back.svg');
  assert.equal(manifest.files['poker/1B.svg'].license,'MIT');
  assert.equal(manifest.files['poker/AS.svg'].license,'CC0-1.0');
  for(const item of items) {
    const rel=item.src.replace('assets/game/',''),bytes=fs.readFileSync(path.join(root,item.src)),svg=bytes.toString('utf8');
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),manifest.files[rel].sha256,item.src);
    assert(/<svg\b/.test(svg)&&/viewBox=/.test(svg),item.src);
    assert(!/<(?:image|script|foreignObject|text)\b/i.test(svg),'No raster/font placeholders: '+item.src);
    assert(!/\bon\w+\s*=|(?:xlink:)?href\s*=\s*["'](?!#)|@import|data:image/i.test(svg),item.src);
    assert(item.alt && !item.src.includes('..'));
    if(item.kind==='mahjong') assert(svg.includes(item.back?'game-mahjong-back-body':'game-mahjong-face-body'),'Standalone tile body: '+item.src);
  }
  // Manifest-only tower assets retain the same integrity/static-resource gate.
  // Inventory size alone must not bypass verification of a shipped asset.
  for(const [rel,entry] of Object.entries(manifest.files)) {
    assert(!rel.includes('..')&&!path.isAbsolute(rel),rel);
    const bytes=fs.readFileSync(path.join(root,'assets/game',rel)),svg=bytes.toString('utf8');
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),entry.sha256,rel);
    assert.equal(bytes.length,entry.bytes,rel);
    assert(['MIT','CC0-1.0','CC0-1.0 AND MIT'].includes(entry.license),rel);
    assert(/<svg\b/.test(svg)&&/viewBox=/.test(svg),rel);
    assert(!/<(?:image|script|foreignObject|text)\b/i.test(svg),'No raster/font placeholders: '+rel);
    assert(!/\bon\w+\s*=|(?:xlink:)?href\s*=\s*["'](?!#)|@import|data:image/i.test(svg),rel);
    if(rel.startsWith('rails/')||rel.startsWith('caravan/')) {
      const source=manifest.sources[rel.split('/')[0]];
      assert.equal(entry.license,'MIT');assert.equal(source.license,'MIT');
      assert(source.author&&source.method);assert(entry.source==='original'||/original/.test(entry.method));
    }
  }
  const licenses=fs.readFileSync(path.join(root,'assets/game/LICENSES.md'),'utf8');
  assert(licenses.includes('Rails (')&&licenses.includes('Caravan Routes:'));
  assert(licenses.includes('Permission is hereby granted, free of charge')&&licenses.includes('Copyright (c) 2026 OpenBot contributors'));
  for(const [name,template] of Object.entries(manifest.templates)) {
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.resolve(__dirname,'../scripts/game-art-templates',name))).digest('hex'),template.sha256);
  }
});
