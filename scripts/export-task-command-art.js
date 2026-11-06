'use strict';

// Render the already-vendored MIT art once. No Habblaud world, network or
// actors are started; the product only loads the resulting local atlas.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { chromium } = require('playwright-core');

const source = path.resolve(__dirname, '..');
const runtime = fs.readFileSync(path.join(source, 'renderer/plugins/habblaud/runtime.js'), 'utf8');
const marker = 'return __toCommonJS(openbot_entry_exports);';
if (runtime.split(marker).length !== 2) throw new Error('Habblaud bundle entry changed');
const expose = runtime.replace(marker,
  'return {furnitureSprites,drawRug,drawFloor,drawWindowView,drawScreen,drawBoard};');
const specs = {
  desk: ['desk', 'wood'], desk_active: ['desk', 'wood', 'code'], desk_documents: ['desk', 'wood', 'docs'],
  desk_back: ['desk_back', 'wood'], office_chair: ['office_chair'], office_chair_front: ['office_chair_front'],
  bookshelf: ['bookshelf'], binder_shelf: ['binder_shelf'], plant_tall: ['plant_tall', 'monstera'],
  plant_small: ['plant_small', 'succulent'], sofa: ['sofa', 'down'], floor_lamp: ['floor_lamp'],
  coffee_table: ['coffee_table'], filing_cabinet: ['filing_cabinet'], window: ['window'],
  poster: ['poster', 'code'], whiteboard: ['whiteboard'], shelf_wall: ['shelf_wall'],
  printer: ['printer'], water_cooler: ['water_cooler'], bench: ['bench'], coffee_machine: ['coffee_machine']
};
const seed = 913075;

async function exportArt() {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.OPENBOT_TEST_CHROMIUM || undefined });
  try {
    const page = await browser.newPage();
    await page.route('**/*', route => route.abort());
    await page.addScriptTag({ content: expose });
    const atlas = await page.evaluate(({specs, seed}) => {
      const art = window.OpenBotHabblaudRuntime;
      const sprites = [];
      for (const [key, [kind, variant, screen]] of Object.entries(specs)) {
        const {base, front} = art.furnitureSprites(kind, variant, 0, {seed});
        const canvas = document.createElement('canvas');
        canvas.width = base.canvas.width; canvas.height = base.canvas.height;
        const ctx = canvas.getContext('2d');
        if (kind === 'window' && base.rects?.glass) art.drawWindowView(ctx, base.rects.glass, 12, 0, seed);
        ctx.drawImage(base.canvas, 0, 0);
        if (screen && base.rects?.screen) art.drawScreen(ctx, base.rects.screen, screen, 0, seed);
        if (front) ctx.drawImage(front.canvas, base.ax - front.ax, base.ay - front.ay);
        sprites.push({key, canvas, ax: base.ax, ay: base.ay});
      }
      const rug = document.createElement('canvas');
      rug.width = 112; rug.height = 72;
      art.drawRug(rug.getContext('2d'), 0, 0, rug.width, rug.height, '#d4aa87', seed);
      sprites.push({key: 'rug', canvas: rug, ax: 56, ay: 36});
      const rugSmall = document.createElement('canvas');
      rugSmall.width = 72; rugSmall.height = 46;
      art.drawRug(rugSmall.getContext('2d'), 0, 0, rugSmall.width, rugSmall.height, '#aab6b4', seed + 1);
      sprites.push({key: 'rug_small', canvas: rugSmall, ax: 36, ay: 23});
      const floor = document.createElement('canvas');
      floor.width = 64; floor.height = 64;
      art.drawFloor(floor.getContext('2d'), 'carpet', 0, 0, floor.width, floor.height, {seed, tint: '#b8c3c7'});
      sprites.push({key: 'floor', canvas: floor, ax: 0, ay: 0});
      const width = 256, frames = {};
      let x = 1, y = 1, row = 0;
      for (const sprite of sprites) {
        const {width: w, height: h} = sprite.canvas;
        if (x + w + 1 > width) { x = 1; y += row + 2; row = 0; }
        frames[sprite.key] = {x, y, w, h, ax: sprite.ax, ay: sprite.ay};
        x += w + 2; row = Math.max(row, h);
      }
      const out = document.createElement('canvas');
      out.width = width; out.height = y + row + 1;
      const ctx = out.getContext('2d');
      for (const {key, canvas} of sprites) ctx.drawImage(canvas, frames[key].x, frames[key].y);
      return {png: out.toDataURL('image/png').split(',')[1], frames};
    }, {specs, seed});
    const png = Buffer.from(atlas.png, 'base64');
    const dir = path.join(source, 'renderer/assets/task-command-office');
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'atlas.png'), png);
    fs.writeFileSync(path.join(source, 'renderer/openbot-task-command-art.js'), [
      '/* Generated from the bundled Habblaud MIT art by scripts/export-task-command-art.js. */',
      '(function (root) {',
      "  'use strict';",
      '  var frames = ' + JSON.stringify(atlas.frames, null, 2).replace(/\n/g, '\n  ') + ';',
      '  root.OpenBotTaskCommandArt = function () {',
      '    var image = new Image();',
      "    image.src = 'assets/task-command-office/atlas.png';",
      '    return Object.fromEntries(Object.entries(frames).map(function (pair) {',
      '      return [pair[0], Object.assign({ image: image }, pair[1])];',
      '    }));',
      '  };',
      '})(window);',
      ''
    ].join('\n'));
    const sha = data => createHash('sha256').update(data).digest('hex');
    console.log(JSON.stringify({sprites: Object.keys(atlas.frames).length, sha256: sha(png), runtimeSha256: sha(runtime), frames: atlas.frames}));
  } finally { await browser.close(); }
}

exportArt().catch(error => { console.error(error); process.exitCode = 1; });
