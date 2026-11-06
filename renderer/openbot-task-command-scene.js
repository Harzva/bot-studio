/* Pixel workshop for the task command view. Canvas is visual only; DOM owns interaction.
 * Wood/ivory materials, seeded grain and keyboard/contact shadows are adapted from
 * Habblaud's furniture kit (MIT, Copyright (c) 2026 Márcio Junior; vendor/habblaud/LICENSE).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OpenBotTaskCommandScene = api;
})(typeof window === 'object' ? window : this, function () {
  'use strict';

  const WOOD = ['#e7c698', '#d6af82', '#b48764', '#8c664e'];
  const IVORY = ['#f4eee1', '#e5dfd0', '#b7b6ad', '#767c7e'];
  const TILE = ['#94a5af', '#90a2ad', '#8d9fab', '#91a2ae', '#8b9da9', '#93a4ad'];
  const STAGE = {
    running: '#9ee4bc', queued: '#e3bc77', 'awaiting-approval': '#f3c180', 'awaiting-input': '#f3c180',
    waiting: '#f3c180', review: '#b8c0f4', failed: '#ed9d84', interrupted: '#bb9996', blocked: '#ed9d84',
    ended: '#a3bebf', delivered: '#b8c0f4', accepted: '#9ee4bc', canceled: '#bb9996', draft: '#b5c3cb'
  };
  const PALETTE = ['#658dba', '#67997c', '#bc8461', '#8277ae', '#bf778e', '#579da0', '#bd9858'];
  const FORMS = {
    orbit: 0, capsule: 0, sprout: 1, pebble: 2, mochi: 2, wink: 3, tuantuan: 3,
    luma: 4, moon: 4, nook: 5, fold: 5, peek: 6, openai: 0, claude: 3, deepseek: 4,
    kimi: 5, antigravity: 6, grok: 2, pi: 1, qwen: 4, glm: 2, openclaw: 3
  };
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
  const mix = (a, b, t) => a + (b - a) * t;
  const pt = (x, y) => [Math.round(x), Math.round(y)];
  const shift = (p, x, y) => p.map(([px, py]) => [px + x, py + y]);
  function hash(s) {
    let n = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) n = Math.imul(n ^ s.charCodeAt(i), 0x01000193);
    return n >>> 0;
  }
  function rng(seed) {
    return () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function tint(hex, to, amount) {
    const n = parseInt(hex.slice(1), 16);
    const target = parseInt(to.slice(1), 16);
    const channel = bits => Math.round(mix(n >> bits & 255, target >> bits & 255, amount));
    return `rgb(${channel(16)},${channel(8)},${channel(0)})`;
  }
  function identityColor(value, seed) {
    if (/^#[0-9a-f]{6}$/i.test(value || '')) return value;
    if (/^#[0-9a-f]{3}$/i.test(value || '')) return '#' + value.slice(1).replace(/./g, digit => digit + digit);
    return PALETTE[seed % PALETTE.length];
  }
  function rect(ctx, x, y, w, h, color) {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
  }
  // Scan line rasterization deliberately preserves a single pixel grid on every sloped edge.
  function poly(ctx, points, color) {
    ctx.fillStyle = color;
    const ys = points.map(p => p[1]);
    for (let y = Math.floor(Math.min(...ys)); y < Math.max(...ys); y++) {
      const sample = y + 0.5;
      const xs = [];
      for (let i = 0; i < points.length; i++) {
        const [ax, ay] = points[i];
        const [bx, by] = points[(i + 1) % points.length];
        if ((ay <= sample && by > sample) || (by <= sample && ay > sample)) xs.push(mix(ax, bx, (sample - ay) / (by - ay)));
      }
      xs.sort((a, b) => a - b);
      for (let i = 0; i + 1 < xs.length; i += 2) {
        const x = Math.round(xs[i]);
        ctx.fillRect(x, y, Math.round(xs[i + 1]) - x, 1);
      }
    }
  }
  function pixelLine(ctx, a, b, color) {
    let [x, y] = a;
    const [ex, ey] = b;
    const dx = Math.abs(ex - x), dy = -Math.abs(ey - y);
    const sx = x < ex ? 1 : -1, sy = y < ey ? 1 : -1;
    let err = dx + dy;
    ctx.fillStyle = color;
    for (;;) {
      ctx.fillRect(x, y, 1, 1);
      if (x === ex && y === ey) break;
      const e = 2 * err;
      if (e >= dy) { err += dy; x += sx; }
      if (e <= dx) { err += dx; y += sy; }
    }
  }
  function contact(ctx, x, y, w, h) {
    rect(ctx, x + 2, y + h - 1, w - 4, 1, 'rgba(39,54,70,.13)');
    rect(ctx, x + 1, y, w - 2, h - 1, 'rgba(39,54,70,.22)');
    if (h > 2) rect(ctx, x, y + 1, w, h - 2, 'rgba(39,54,70,.09)');
  }
  function edges(ctx, p, h, left, right) {
    poly(ctx, [p[0], p[3], [p[3][0], p[3][1] + h], [p[0][0], p[0][1] + h]], right);
    poly(ctx, [p[3], p[2], [p[2][0], p[2][1] + h], [p[3][0], p[3][1] + h]], left);
  }
  function top(ctx, p, h, ramp) {
    edges(ctx, p, h, ramp[1], ramp[2]);
    poly(ctx, p, ramp[0]);
    pixelLine(ctx, p[3], p[2], ramp[1]);
  }
  function floorGeometry(w, h) {
    const wallBase = Math.round(clamp(h * .24, 34, 70));
    const floorTop = Math.round(clamp(wallBase + 4, 39, h - 42));
    const floorBottom = h - 14;
    // Keep the established task/Bot anchor field stable while raising the wall line.
    const layoutTop = Math.round(clamp(h * .28 + 4, 39, h - 42));
    const topInset = Math.round(clamp(w * .035, 6, 18));
    const frontInset = Math.round(clamp(w * .014, 3, 8));
    const floorDepth = Math.max(1, floorBottom - floorTop);
    const layoutDepth = Math.max(1, floorBottom - layoutTop);
    return {
      p: (u, v) => {
        const depth = clamp(v, 0, 1);
        const left = mix(topInset, frontInset, depth);
        const right = mix(w - topInset, w - frontInset, depth);
        return pt(left + u * (right - left), layoutTop + depth * layoutDepth + (u - .5) * depth * 3);
      },
      wallBase, floorTop, floorBottom, floorDepth, narrow: w < 195
    };
  }
  function planter(ctx, x, y, seed, tall) {
    const rand = rng(seed);
    const size = tall ? 2 : 1;
    const pot = [[x - 6, y - 9], [x + 3, y - 10], [x + 7, y - 7], [x - 2, y - 6]];
    contact(ctx, x - 7, y, 16, 4);
    top(ctx, pot, 8, ['#b7a892', '#cabc9f', '#938878']);
    poly(ctx, [[x - 4, y - 8], [x + 2, y - 9], [x + 4, y - 7], [x - 2, y - 6]], '#4f584e');
    for (let i = 0; i < 9; i++) {
      const side = i % 2 ? -1 : 1;
      const spread = 2 + Math.floor(rand() * 6);
      const height = (5 + Math.floor(rand() * 9)) * size;
      const end = [x + spread * side, y - 8 - height];
      pixelLine(ctx, [x, y - 8], end, '#456d58');
      rect(ctx, end[0] - 2, end[1] - 1, 5, 3, i % 3 ? '#5e8b68' : '#799976');
      rect(ctx, end[0] - 1, end[1] - 2, 3, 1, '#8cac86');
    }
  }
  function windowWall(ctx, a, b, height) {
    const w = b[0] - a[0];
    const wall = [a, b, [b[0], b[1] - height], [a[0], a[1] - height]];
    poly(ctx, shift(wall, 0, 3), '#748892');
    poly(ctx, wall, '#f2ece0');
    poly(ctx, [a, b, [b[0], b[1] - 3], [a[0], a[1] - 3]], '#b4b7ae');
    for (let i = 0; i < 3; i++) {
      const start = (7 + i * (w - 12) / 3) / w;
      const end = (4 + (i + 1) * (w - 12) / 3) / w;
      const left = pt(mix(a[0], b[0], start), mix(a[1], b[1], start) - 7);
      const right = pt(mix(a[0], b[0], end), mix(a[1], b[1], end) - 7);
      const lh = height - 12;
      poly(ctx, [left, right, [right[0], right[1] - lh], [left[0], left[1] - lh]], '#afc4ca');
      poly(ctx, [left, right, [right[0], right[1] - lh + 3], [left[0], left[1] - lh + 3]], '#c5d8da');
      pixelLine(ctx, [left[0], left[1] - lh + 3], [right[0], right[1] - lh + 3], '#ecf2e9');
      pixelLine(ctx, left, right, '#a79984');
      pixelLine(ctx, pt(mix(left[0], right[0], .33), left[1] - 2), pt(mix(left[0], right[0], .62), left[1] - lh + 5), '#e0e9e4');
    }
    pixelLine(ctx, wall[3], wall[2], '#fbf8ed');
    pixelLine(ctx, a, b, '#8c9492');
  }
  function cubby(ctx, x, y, narrow) {
    const w = narrow ? 27 : 38;
    const p = [[x - 4, y - 23], [x + w - 4, y - 20], [x + w - 9, y - 15], [x - 9, y - 18]];
    contact(ctx, x - 11, y, w + 6, 4);
    top(ctx, p, 18, WOOD);
    const a = p[3], b = p[2];
    for (let i = 0; i < 2; i++) {
      const l = [a[0] + 3, a[1] + 3 + 7 * i];
      const r = [b[0] - 3, b[1] + 3 + 7 * i];
      poly(ctx, [l, r, [r[0], r[1] + 5], [l[0], l[1] + 5]], '#94765e');
      for (let j = 0; j < (narrow ? 3 : 5); j++) {
        const xx = l[0] + 2 + j * 5;
        const yy = Math.round(mix(l[1], r[1], (xx - l[0]) / (r[0] - l[0])));
        rect(ctx, xx, yy + (j % 2), 4, 4, ['#b7c5be', '#d6c398', '#e3ded0', '#a1b3c2', '#caa288'][j]);
      }
    }
    rect(ctx, x - 7, y - 1, 3, 3, '#806954');
    rect(ctx, x + w - 14, y + 2, 3, 3, '#806954');
  }
  function furnitureFrame(furniture, name) {
    const frame = furniture && furniture[name];
    const image = frame && frame.image;
    return frame && image && image.complete && image.naturalWidth > 0 && frame.w > 0 && frame.h > 0 ? frame : null;
  }
  function drawFurniture(ctx, furniture, name, x, y, scale = 1) {
    const frame = furnitureFrame(furniture, name);
    if (!frame) return false;
    const unit = Math.max(.01, Number(scale) || 1);
    const dx = Math.round(x - frame.ax * unit), dy = Math.round(y - frame.ay * unit);
    ctx.imageSmoothingEnabled = false;
    try {
      ctx.drawImage(frame.image, frame.x, frame.y, frame.w, frame.h,
        dx, dy, Math.max(1, Math.round(frame.w * unit)), Math.max(1, Math.round(frame.h * unit)));
      return true;
    } catch (_) { return false; }
  }
  function floorTile(ctx, furniture, x, y) {
    if (drawFurniture(ctx, furniture, 'floor', x, y, 1)) return true;
    rect(ctx, x, y, 64, 64, TILE[(Math.floor(x / 64) + Math.floor(y / 64)) % TILE.length]);
    pixelLine(ctx, [x, y], [x + 63, y], '#9babb2');
    pixelLine(ctx, [x, y + 1], [x, y + 63], '#9babb2');
    return false;
  }
  function drawFallbackRug(ctx, x, y, width, height) {
    const left = x - Math.round(width / 2), topY = y - Math.round(height / 2);
    rect(ctx, left + 2, topY + height - 1, width - 4, 2, 'rgba(68,53,43,.17)');
    rect(ctx, left, topY, width, height, '#9c7258');
    rect(ctx, left + 2, topY + 2, width - 4, height - 4, '#dfc5a0');
    rect(ctx, left + 5, topY + 5, width - 10, height - 10, '#d0ae89');
    pixelLine(ctx, [left + 7, topY + 7], [left + width - 8, topY + 7], '#efdcc0');
    pixelLine(ctx, [left + 7, topY + height - 8], [left + width - 8, topY + height - 8], '#efdcc0');
    const step = Math.max(8, Math.round(width / 18));
    for (let xx = left + 10; xx < left + width - 8; xx += step) {
      rect(ctx, xx, topY + 10, 2, 2, '#b78f70');
      rect(ctx, xx + 3, topY + height - 12, 2, 2, '#b78f70');
    }
  }
  function drawRoom(ctx, w, h, geometry, furniture) {
    const {wallBase, floorTop, floorBottom, floorDepth, narrow} = geometry;
    rect(ctx, 0, 0, w, h, '#f1ede4');

    // Cream plaster wall, quiet timber panels and one continuous oak baseboard.
    rect(ctx, 0, 0, w, wallBase, '#f4efe4');
    rect(ctx, 0, 0, w, 4, '#eee7d9');
    const panelBottom = Math.max(12, wallBase - 8);
    for (let x = Math.round(w * .035); x < w; x += Math.max(22, Math.round(w / 11))) {
      rect(ctx, x, 7, 1, panelBottom - 10, '#eae2d5');
      rect(ctx, x + 2, 9, 1, Math.max(0, panelBottom - 16), '#f8f4eb');
    }
    rect(ctx, 0, panelBottom, w, 2, '#c8aa83');
    rect(ctx, 0, panelBottom + 2, w, 2, '#e3d4bd');
    rect(ctx, 0, wallBase - 1, w, 5, '#9f7a5e');
    rect(ctx, 0, wallBase + 3, w, 2, '#d6c4a9');

    const tileImage = furnitureFrame(furniture, 'floor');
    for (let y = floorTop; y < h; y += 64) for (let x = 0; x < w; x += 64) floorTile(ctx, furniture, x, y);
    if (!tileImage) {
      for (let y = floorTop + 16; y < h; y += 32) pixelLine(ctx, [0, y], [w, y], '#8296a1');
      for (let x = 32; x < w; x += 64) pixelLine(ctx, [x, floorTop], [x, h], '#8296a1');
    }

    const topSide = Math.round(clamp(w * .04, 8, 16));
    const frontSide = Math.round(clamp(w * .025, 5, 11));
    const innerTop = floorTop + Math.round(clamp(h * .025, 5, 10));
    const innerBottom = floorBottom - Math.round(clamp(h * .035, 7, 13));
    const wood = [pt(topSide, innerTop), pt(w - topSide, innerTop),
      pt(w - frontSide, innerBottom), pt(frontSide, innerBottom)];
    poly(ctx, wood, '#d4b58f');
    const rand = rng(190124);
    const plankCount = Math.max(5, Math.round((innerBottom - innerTop) / 13));
    for (let row = 0; row <= plankCount; row++) {
      const v = row / plankCount;
      const y = Math.round(mix(innerTop, innerBottom, v));
      const left = Math.round(mix(wood[0][0], wood[3][0], v)) + 1;
      const right = Math.round(mix(wood[1][0], wood[2][0], v)) - 1;
      pixelLine(ctx, [left, y], [right, y], row % 2 ? '#bd9c78' : '#c7a681');
      pixelLine(ctx, [left + 1, y + 1], [right - 1, y + 1], '#e1c7a5');
      let seam = left + 17 + Math.floor(rand() * 19);
      while (seam < right - 8) {
        rect(ctx, seam, y - 5, 1, 5, '#c09e79');
        rect(ctx, seam + 2, y - 4, 1, 3, '#e2c8a7');
        seam += 45 + Math.floor(rand() * 30);
      }
      if (row % 2 === 0 && right - left > 50) {
        const grainX = left + 12 + Math.floor(rand() * Math.max(1, right - left - 34));
        rect(ctx, grainX, y - 4, 4 + Math.floor(rand() * 5), 1, 'rgba(141,105,72,.25)');
      }
    }

    // Warm daylight lands from the wall window onto the work rug.
    const leftWindow = Math.round(w * .42), rightWindow = Math.round(w * .59);
    poly(ctx, [[leftWindow, wallBase + 1], [rightWindow, wallBase + 1],
      [Math.round(w * .76), floorBottom], [Math.round(w * .27), floorBottom]], 'rgba(255,245,214,.20)');

    // The desaturated blue-gray tile stays as a clean perimeter around the warm room.
    const outer = [pt(2, floorTop), pt(w - 2, floorTop), pt(w - 3, floorBottom), pt(3, floorBottom)];
    pixelLine(ctx, outer[0], outer[1], '#8fa0a7');
    pixelLine(ctx, outer[3], outer[2], '#718793');
    pixelLine(ctx, [3, floorBottom + 1], [w - 3, floorBottom + 1], '#647b89');

    const wallY = wallBase - 1;
    const wallShelf = drawFurniture(ctx, furniture, 'shelf_wall', Math.round(w * .12), wallY, narrow ? .85 : 1);
    if (!wallShelf) cubby(ctx, Math.round(w * .12), wallY + 25, narrow);
    const windowScale = narrow ? 1 : 1.35;
    const windowA = Math.round(w * .43), windowB = Math.round(w * .58);
    const hasWindowA = drawFurniture(ctx, furniture, 'window', windowA, wallY, windowScale);
    const hasWindowB = drawFurniture(ctx, furniture, 'window', windowB, wallY, windowScale);
    if (!hasWindowA && !hasWindowB) {
      windowWall(ctx, [Math.round(w * .38), wallY], [Math.round(w * .62), wallY], Math.max(16, wallBase - 20));
    }
    const whiteboard = drawFurniture(ctx, furniture, 'whiteboard', Math.round(w * .79), wallY, narrow ? .78 : .92);
    if (!whiteboard) {
      const bx = Math.round(w * .76), by = wallBase - 26;
      rect(ctx, bx - 22, by, 45, 21, '#988b74');
      rect(ctx, bx - 20, by + 2, 41, 16, '#f6f1e6');
      pixelLine(ctx, [bx - 16, by + 7], [bx + 12, by + 7], '#b0b7b0');
      pixelLine(ctx, [bx - 16, by + 11], [bx + 6, by + 11], '#c4ac89');
    }
    const poster = drawFurniture(ctx, furniture, 'poster', Math.round(w * .94), wallY, narrow ? .8 : 1);
    if (!poster) {
      rect(ctx, Math.round(w * .91), wallBase - 27, 13, 17, '#947c64');
      rect(ctx, Math.round(w * .91) + 2, wallBase - 25, 9, 12, '#e3d8c4');
      rect(ctx, Math.round(w * .91) + 4, wallBase - 23, 5, 2, '#7995a0');
    }

    const rugAnchor = [Math.round(w * .5), Math.round(floorTop + floorDepth * .54)];
    const rugScale = Math.min(w * .66 / 112, floorDepth * .78 / 72);
    if (!drawFurniture(ctx, furniture, 'rug', rugAnchor[0], rugAnchor[1], rugScale)) {
      drawFallbackRug(ctx, rugAnchor[0], rugAnchor[1], Math.round(112 * rugScale), Math.round(72 * rugScale));
    }

    // Side-room furniture frames the work zone and stays outside ordinary task seats.
    const backShelf = drawFurniture(ctx, furniture, 'bookshelf', Math.round(w * .88), Math.round(floorTop + floorDepth * .31), narrow ? .72 : 1);
    if (!backShelf) cubby(ctx, Math.round(w * .88), Math.round(floorTop + floorDepth * .31), narrow);
    const cabinet = drawFurniture(ctx, furniture, 'filing_cabinet', Math.round(w * .08), Math.round(floorTop + floorDepth * .65), 1);
    if (!cabinet) {
      const cx = Math.round(w * .08), cy = Math.round(floorTop + floorDepth * .65);
      rect(ctx, cx - 8, cy - 24, 16, 24, '#9f8061');
      rect(ctx, cx - 6, cy - 21, 12, 6, '#d9c5a5');
      rect(ctx, cx - 6, cy - 13, 12, 6, '#d9c5a5');
      rect(ctx, cx - 1, cy - 18, 3, 1, '#786b5c');
      rect(ctx, cx - 1, cy - 10, 3, 1, '#786b5c');
    }
    const cooler = drawFurniture(ctx, furniture, 'water_cooler', Math.round(w * .93), Math.round(floorTop + floorDepth * .57), 1);
    if (!cooler) {
      const cx = Math.round(w * .93), cy = Math.round(floorTop + floorDepth * .57);
      rect(ctx, cx - 6, cy - 30, 12, 28, '#e5e2d8');
      rect(ctx, cx - 5, cy - 29, 10, 7, '#b9d3d2');
      rect(ctx, cx - 3, cy - 14, 6, 2, '#8098a1');
      rect(ctx, cx - 2, cy - 9, 4, 1, '#7d9da7');
    }
    const sofa = drawFurniture(ctx, furniture, 'sofa', Math.round(w * .18), Math.round(floorTop + floorDepth * .87), 1);
    if (!sofa) {
      const sx = Math.round(w * .18), sy = Math.round(floorTop + floorDepth * .87);
      rect(ctx, sx - 25, sy - 18, 50, 13, '#798d99');
      rect(ctx, sx - 22, sy - 24, 44, 9, '#9aa9aa');
      rect(ctx, sx - 25, sy - 9, 5, 8, '#896b50');
      rect(ctx, sx + 20, sy - 9, 5, 8, '#896b50');
    }
    const coffeeTable = drawFurniture(ctx, furniture, 'coffee_table', Math.round(w * .29), Math.round(floorTop + floorDepth * .88), 1);
    if (!coffeeTable) {
      const tx = Math.round(w * .29), ty = Math.round(floorTop + floorDepth * .88);
      poly(ctx, [[tx - 15, ty - 5], [tx + 12, ty - 4], [tx + 17, ty], [tx - 10, ty + 1]], '#c99e6e');
      rect(ctx, tx - 8, ty, 3, 8, '#8a6b4e'); rect(ctx, tx + 9, ty + 1, 3, 7, '#8a6b4e');
    }
    const lamp = drawFurniture(ctx, furniture, 'floor_lamp', Math.round(w * .95), Math.round(floorTop + floorDepth * .88), 1);
    if (!lamp) {
      const lx = Math.round(w * .95), ly = Math.round(floorTop + floorDepth * .88);
      rect(ctx, lx - 1, ly - 30, 2, 28, '#7b7163');
      poly(ctx, [[lx - 7, ly - 31], [lx + 2, ly - 31], [lx + 7, ly - 24], [lx - 3, ly - 24]], '#e4c892');
      rect(ctx, lx - 5, ly - 2, 9, 2, '#8a755b');
    }
    const plantA = drawFurniture(ctx, furniture, 'plant_tall', Math.round(w * .045), Math.round(floorTop + floorDepth * .94), narrow ? .8 : 1);
    if (!plantA) planter(ctx, Math.round(w * .045), Math.round(floorTop + floorDepth * .94), 12335, !narrow);
    const plantB = drawFurniture(ctx, furniture, 'plant_small', Math.round(w * .84), Math.round(floorTop + floorDepth * .93), 1);
    if (!plantB) planter(ctx, Math.round(w * .84), Math.round(floorTop + floorDepth * .93), 9842, false);
  }

  function keyboard(ctx, x, y, w) {
    rect(ctx, x + 1, y + 3, w, 1, '#aa8d70');
    rect(ctx, x, y, w, 3, '#d9dce2');
    for (let i = 0; i < w - 1; i += 2) {
      rect(ctx, x + i + 1, y, 1, 1, '#f4f5f7');
      rect(ctx, x + i, y + 1, 1, 1, '#f4f5f7');
    }
    rect(ctx, x, y + 2, w, 1, '#a9aeb8');
  }
  function monitor(ctx, x, y, w, kind, stage, seed) {
    const status = Object.prototype.hasOwnProperty.call(STAGE, stage) ? STAGE[stage] : STAGE.draft;
    rect(ctx, x + 2, y + 14, w - 2, 1, '#a98b6c');
    rect(ctx, x + Math.floor(w / 2) - 1, y + 9, 4, 5, IVORY[2]);
    rect(ctx, x + Math.floor(w / 2) - 4, y + 13, 10, 1, IVORY[1]);
    rect(ctx, x + 1, y + 1, w + 1, 10, IVORY[3]);
    rect(ctx, x, y, w, 10, IVORY[0]);
    rect(ctx, x + 1, y + 1, w - 2, 7, '#344b61');
    rect(ctx, x + 1, y + 1, w - 2, 1, '#5f778a');
    const rand = rng(seed);
    if (/research|analysis|review|report/i.test(kind)) {
      for (let i = 0; i < w - 6; i += 2) {
        const h = 2 + Math.floor(rand() * 3);
        rect(ctx, x + 3 + i, y + 7 - h, 1, h, i % 4 ? status : '#8fa9bc');
      }
    } else if (/image|design|creative|visual/i.test(kind)) {
      poly(ctx, [[x + 3, y + 6], [x + 6, y + 2], [x + 10, y + 6]], '#9eb4c0');
      poly(ctx, [[x + 7, y + 6], [x + 11, y + 3], [x + 14, y + 6]], status);
    } else {
      for (let i = 0; i < 3; i++) {
        const y0 = y + 2 + i * 2;
        rect(ctx, x + 3, y0, 3 + Math.floor(rand() * 4), 1, i === 0 ? status : '#859eaf');
        if (i !== 2) rect(ctx, x + 11, y0, 3 + Math.floor(rand() * 2), 1, '#8b9cb5');
      }
    }
    rect(ctx, x + w - 3, y + 9, 1, 1, status);
  }
  function packet(ctx, x, y, check) {
    rect(ctx, x - 5, y - 3, 11, 7, '#8c8471');
    rect(ctx, x - 5, y - 4, 10, 7, '#f6f0dd');
    if (check) {
      pixelLine(ctx, [x - 2, y - 1], [x, y + 1], '#588572');
      pixelLine(ctx, [x, y + 1], [x + 3, y - 2], '#588572');
    } else {
      pixelLine(ctx, [x - 4, y - 3], [x, y], '#bda887');
      pixelLine(ctx, [x, y], [x + 4, y - 3], '#bda887');
    }
  }
  function resultTray(ctx, x, y, accepted) {
    const p = [[x - 6, y - 3], [x + 8, y - 2], [x + 6, y + 3], [x - 8, y + 2]];
    top(ctx, p, 3, ['#728693', '#596e7d', '#455d6d']);
    packet(ctx, x, y - 1, accepted);
  }
  function drawDeskFallback(ctx, station) {
    const {x, y, task, large, compact} = station;
    const seed = hash(task.id);
    const random = rng(seed);
    const w = compact ? 25 : large ? 38 : 31;
    const p = [[x - w + 9, y - 23], [x + w, y - 19], [x + w - 9, y - 9], [x - w, y - 13]];
    const rug = [[x - w + 3, y - 10], [x + w + 12, y - 5], [x + w + 2, y + 8], [x - w - 8, y + 3]];
    poly(ctx, rug, large ? '#b99572' : '#c6a581');
    pixelLine(ctx, rug[3], rug[2], large ? '#e0c6a2' : '#d8bb96');
    contact(ctx, x - w - 1, y - 4, 2 * w - 6, 6);
    // Feet and the small drawer pedestal beneath the warm wood top.
    rect(ctx, x - w + 3, y - 12, 4, 12, IVORY[2]);
    rect(ctx, x - w + 3, y - 12, 1, 11, IVORY[0]);
    rect(ctx, x + w - 9, y - 9, 4, 11, IVORY[2]);
    rect(ctx, x + w - 9, y - 9, 1, 10, IVORY[0]);
    const drawer = [[x + w - 19, y - 13], [x + w - 6, y - 12], [x + w - 9, y - 8], [x + w - 22, y - 9]];
    top(ctx, drawer, 10, IVORY);
    rect(ctx, x + w - 20, y - 4, 10, 1, '#aaaba4');
    rect(ctx, x + w - 18, y - 6, 4, 1, '#7f8c93');
    rect(ctx, x + w - 18, y - 2, 4, 1, '#7f8c93');
    top(ctx, p, 3, WOOD);
    for (let i = 0; i < 5; i++) {
      const t = (2 + i * 2) / 12;
      const a = pt(mix(p[0][0], p[3][0], t), mix(p[0][1], p[3][1], t));
      const b = pt(mix(p[1][0], p[2][0], t), mix(p[1][1], p[2][1], t));
      const f = .12 + random() * .48;
      const to = f + .12 + random() * .13;
      pixelLine(ctx, pt(mix(a[0], b[0], f), mix(a[1], b[1], f)), pt(mix(a[0], b[0], to), mix(a[1], b[1], to)), '#d7b387');
    }
    const displayX = x - (large ? 13 : 11);
    monitor(ctx, displayX, y - 34, large ? 22 : 19, task.workType || '', task.stage, seed);
    keyboard(ctx, x - 7, y - 16, large ? 16 : 13);
    rect(ctx, x + 9, y - 15, 3, 3, '#e8e7df');
    rect(ctx, x + 10, y - 15, 1, 1, '#abb2b3');
    if (!compact) {
      rect(ctx, x - w + 10, y - 22, 3, 4, '#b17c69');
      rect(ctx, x - w + 10, y - 23, 3, 1, '#f0ded0');
      rect(ctx, x - w + 13, y - 21, 1, 2, '#c59781');
    }
    if (station.result) resultTray(ctx, station.result.x, station.result.y + 1, task.stage === 'accepted');
    else if (large && !compact) {
      const accent = Object.prototype.hasOwnProperty.call(STAGE, task.stage) ? STAGE[task.stage] : STAGE.draft;
      rect(ctx, x + 19, y - 24, 9, 8, '#bcb8a9');
      rect(ctx, x + 18, y - 26, 9, 8, IVORY[0]);
      rect(ctx, x + 19, y - 24, 5, 1, '#9ca8a9');
      rect(ctx, x + 19, y - 22, 4, 1, '#aeb8b7');
      rect(ctx, x + 24, y - 20, 2, 1, accent);
    }
  }

  function deskAsset(task) {
    if (task.hasResult || ['awaiting-approval', 'awaiting-input', 'review', 'delivered', 'accepted'].includes(task.stage)) return 'desk_documents';
    if (task.stage === 'running') return 'desk_active';
    return 'desk';
  }
  function drawDesk(ctx, station, furniture) {
    const {x, y, task, large, compact} = station;
    const asset = deskAsset(task);
    if (!furnitureFrame(furniture, asset)) { drawDeskFallback(ctx, station); return; }

    if (large && !compact) {
      // Two native 34px desks share one edge, making a single collaborative bench
      // while retaining one task marker, one result target and one semantic anchor.
      const scale = 1.2;
      const offset = Math.round(17 * scale);
      drawFurniture(ctx, furniture, 'office_chair_front', x - Math.round(19 * scale), y + Math.round(10 * scale), scale);
      drawFurniture(ctx, furniture, 'office_chair_front', x + Math.round(19 * scale), y + Math.round(10 * scale), scale);
      drawFurniture(ctx, furniture, asset, x - offset, y, scale);
      drawFurniture(ctx, furniture, asset, x + offset, y, scale);
    } else {
      drawFurniture(ctx, furniture, asset, x, y, 1);
    }
    if (station.result) resultTray(ctx, station.result.x, station.result.y + 1, task.stage === 'accepted');
  }

  function botArt(ctx, actor, portrait) {
    const {x, y, person} = actor;
    const seed = hash(person.id);
    const avatar = typeof person.avatar === 'string' ? person.avatar.replace(/^(pal|agent)-/, '') : '';
    const form = Object.prototype.hasOwnProperty.call(FORMS, avatar) ? FORMS[avatar] : hash(avatar || person.id) % 7;
    const color = identityColor(person.color, seed);
    const ink = tint(color, '#304759', .70);
    const body = tint(color, '#e4e9df', .17);
    const shine = tint(color, '#fff5e5', .48);
    const shade = tint(color, '#364c5a', .30);
    const face = '#344b61';
    const eyes = ['#e5f2ea', '#e4eed8', '#f6ead1'][seed % 3];
    const d = person.working ? 1 : 0;
    const lean = person.working ? (actor.side || 1) : 0;
    const hx = x + lean;
    const hy = y - 16 + d;
    contact(ctx, x - 8, y, 16, 4);
    rect(ctx, x - 5, y - 3, 4, 4, ink);
    rect(ctx, x + 2, y - 3, 4, 4, ink);
    rect(ctx, x - 5, y, 4, 1, shade);
    rect(ctx, x + 2, y, 4, 1, shade);
    rect(ctx, x - 5, y - 9, 11, 7, ink);
    rect(ctx, x - 4, y - 8, 9, 5, body);
    rect(ctx, x - 3, y - 8, 7, 1, shine);
    rect(ctx, x + 4, y - 7, 1, 4, shade);
    const arm = person.working ? 4 : 2;
    rect(ctx, x - 5 - arm, y - 7, arm, 4, ink);
    rect(ctx, x + 6, y - 7, arm, 4, ink);
    rect(ctx, x - 4 - arm, y - 6, arm - 1, 2, shade);
    rect(ctx, x + 6, y - 6, arm - 1, 2, shade);
    if (person.working) {
      // Fixed attentive pose; a single warm key and the hands show work without idle movement.
      rect(ctx, x + lean * 8 - 1, y - 5, 3, 2, '#e4dac2');
      rect(ctx, x + lean * 8, y - 5, 1, 1, '#edf1e5');
    }
    const badge = roleWeight(person);
    rect(ctx, x - 1, y - 6, badge ? 3 : 2, 2, badge ? '#efd8a3' : shine);
    if (portrait) {
      ctx.drawImage(portrait, hx - Math.floor(portrait.width / 2), hy + 6 - portrait.height);
      return;
    }
    const broad = form === 2 ? 1 : 0;
    const slim = form === 6 ? 1 : 0;
    const left = hx - 7 - broad + slim;
    const right = hx + 8 + broad - slim;
    const crest = form === 2 ? 0 : 1;
    const cap = [[left + 2, hy - 5 - crest], [right - 3, hy - 5 - crest], [right - 1, hy - 3], [right, hy + 3], [right - 2, hy + 6], [left + 2, hy + 6], [left, hy + 4], [left, hy - 3]];
    poly(ctx, cap, ink);
    poly(ctx, [[left + 2, hy - 4 - crest], [right - 3, hy - 4 - crest], [right - 2, hy - 2], [right - 1, hy + 3], [right - 3, hy + 5], [left + 2, hy + 5], [left + 1, hy + 3], [left + 1, hy - 2]], body);
    rect(ctx, left + 2, hy - 4 - crest, right - left - 5, 1, shine);
    rect(ctx, right - 2, hy - 1, 1, 4, shade);
    if (form === 0 || form === 6) {
      rect(ctx, hx + 1, hy - 9, 1, 4, ink);
      rect(ctx, hx, hy - 10, 3, 2, shine);
      if (form === 6) rect(ctx, hx + 3, hy - 8, 1, 3, shade);
    } else if (form === 1) {
      rect(ctx, hx, hy - 10, 1, 5, ink);
      rect(ctx, hx - 3, hy - 10, 3, 2, shade);
      rect(ctx, hx + 1, hy - 11, 3, 2, shine);
    } else if (form === 3) {
      rect(ctx, left, hy - 7, 3, 4, ink);
      rect(ctx, right - 3, hy - 7, 3, 4, ink);
      rect(ctx, left + 1, hy - 7, 1, 2, shine);
      rect(ctx, right - 2, hy - 7, 1, 2, shine);
    } else if (form === 4) {
      rect(ctx, left - 1, hy - 1, 3, 5, ink);
      rect(ctx, right - 2, hy - 1, 3, 5, ink);
      rect(ctx, left - 1, hy, 1, 2, shine);
      rect(ctx, right, hy, 1, 2, shine);
    } else if (form === 5) {
      rect(ctx, left + 1, hy - 7, 5, 3, ink);
      rect(ctx, left + 2, hy - 8, 3, 2, shine);
      rect(ctx, right - 5, hy - 7, 2, 3, shade);
    }
    rect(ctx, hx - 5 + slim, hy - 2, 10 - 2 * slim, 5, face);
    rect(ctx, hx - 4 + slim, hy - 3, 8 - 2 * slim, 1, shade);
    rect(ctx, hx - 3 + (seed % 2), hy - 1, form === 2 ? 3 : 2, 2, eyes);
    rect(ctx, hx + 2, hy - 1, form === 5 ? 1 : 2, 2, eyes);
    if (seed % 3 === 0) rect(ctx, hx, hy + 3, 1, 1, '#f1d5ac');
  }

  const EMPTY = {tasks: [], bots: []};
  const IDS = item => item && typeof item.id === 'string' && item.id;
  function roleWeight(person) {
    return ['coordinator', 'lead', 'leader', 'owner', 'requester', 'primary', 'initiator', 'assignee'].includes(person.role) ? 1 : 0;
  }
  function peopleOf(task) {
    const people = new Map();
    for (const person of Array.isArray(task.participants) ? task.participants : []) {
      if (!IDS(person)) continue;
      const previous = people.get(person.id);
      if (!previous) people.set(person.id, person);
      else people.set(person.id, {...(roleWeight(person) > roleWeight(previous) ? person : previous), working: previous.working || person.working});
    }
    return Array.from(people.values());
  }
  function syncSlots(slots, tasks) {
    const live = new Set(tasks.map(task => task.id));
    const inSlots = new Set();
    for (let i = 0; i < slots.length; i++) {
      if (!live.has(slots[i])) slots[i] = null;
      else inSlots.add(slots[i]);
    }
    const pending = tasks.filter(task => !inSlots.has(task.id));
    for (let i = 0; i < slots.length && pending.length; i++) {
      if (!slots[i]) slots[i] = pending.shift().id;
    }
  }
  function positions(w, h) {
    if (w >= 460 && h >= 210) return [[.50, .28], [.50, .72], [.20, .28], [.80, .72], [.20, .72], [.80, .28]];
    if (w >= 260 && h >= 165) return [[.24, .24], [.77, .74], [.23, .73], [.77, .25]];
    return [[w < 200 ? .68 : .53, .23], [w < 200 ? .38 : .49, .79]];
  }
  function anchorStation(task, x, y, large, compact) {
    const result = task.hasResult ? {x: x + (compact ? 17 : large ? 25 : 21), y: y - 20} : null;
    return {task, x, y, large, compact, result, actors: []};
  }
  function focusActors(station, w, h) {
    const {x, y, task} = station;
    const narrow = w < 195;
    const edge = narrow ? 42 : w < 260 ? 52 : 61;
    const low = clamp(Math.round(h * .17), 22, 42);
    // Two peers near the work surface; the rest form a shallow open arc around it.
    const seats = [
      [-edge, -2], [edge, 3], [-edge - 18, 20], [edge + 18, 24],
      [-edge + 8, low + 10], [edge - 7, low + 14], [-edge - 27, low + 24], [edge + 26, low + 28]
    ];
    const ordered = peopleOf(task).sort((a, b) => roleWeight(b) - roleWeight(a) || Number(!!b.working) - Number(!!a.working));
    return ordered.slice(0, narrow ? 6 : 8).map((person, i) => {
      const [dx, dy] = seats[i];
      return {person, x: clamp(x + dx, 13, w - 13), y: clamp(y + dy, 28, h - 24), taskId: task.id, side: dx < 0 ? 1 : -1};
    });
  }
  function overviewActors(stations, w) {
    const choices = [];
    for (const station of stations) {
      for (const person of peopleOf(station.task)) choices.push({station, person});
    }
    // Resolve multiple assignments before choosing a seat. A real working assignment
    // wins, then an active task, then the person's lead role and the stable slot order.
    choices.sort((a, b) => Number(!!b.person.working) - Number(!!a.person.working)
      || Number(b.station.task.stage === 'running') - Number(a.station.task.stage === 'running')
      || roleWeight(b.person) - roleWeight(a.person));
    const ids = new Set();
    for (const {station, person} of choices) {
      if (ids.has(person.id) || station.actors.length >= 2) continue;
      ids.add(person.id);
      const side = station.actors.length ? -1 : 1;
      const offset = station.compact ? 33 : 42;
      const x = clamp(station.x - side * offset, 13, w - 13);
      const y = station.y + (side === 1 ? 1 : 5);
      station.actors.push({person, x, y, taskId: station.task.id, side});
    }
  }
  function layout(state, slots, geometry, w, h) {
    const tasksById = new Map(state.tasks.map(task => [task.id, task]));
    const selected = tasksById.get(state.selectedId);
    if (selected) {
      const [x, y] = geometry.p(.50, w < 195 ? .44 : .48);
      const station = anchorStation(selected, x, y, true, w < 195);
      station.actors = focusActors(station, w, h);
      return [station];
    }
    const stations = [];
    const seats = positions(w, h);
    seats.forEach(([u, v], index) => {
      const task = tasksById.get(slots[index]);
      if (!task) return;
      const [x, y] = geometry.p(u, v);
      stations.push(anchorStation(task, x, y, false, w < 200));
    });
    overviewActors(stations, w);
    return stations;
  }
  function anchorsFor(stations, scaleX, scaleY) {
    const tasks = stations.map(({task, x, y, compact, large, result}) => {
      const half = compact ? 28 : large ? 42 : 35;
      return {id: task.id, x: (x - half) * scaleX, y: (y - 34) * scaleY, width: 2 * half * scaleX, height: 44 * scaleY,
        ...(result ? {result: {x: result.x * scaleX, y: result.y * scaleY}} : {})};
    });
    const bots = stations.flatMap(station => station.actors.map(({person, x, y, taskId, side}) => ({
      id: person.id, x: (x + (person.working ? side : 0)) * scaleX, y: (y - 16 + Number(!!person.working)) * scaleY, taskId
    })));
    return {tasks, bots};
  }
  function effectFor(event, stations) {
    const station = stations.find(item => item.task.id === event.taskId);
    if (!station) return null;
    const from = station.actors.find(actor => actor.person.id === event.fromId);
    const to = station.actors.find(actor => actor.person.id === event.toId);
    const tray = station.result || {x: station.x + 18, y: station.y - 12};
    if (event.type === 'accepted') return {type: event.type, to: tray, duration: 460};
    return {
      type: event.type,
      from: from ? {x: from.x, y: from.y - 10} : {x: station.x - 19, y: station.y - 19},
      to: to ? {x: to.x, y: to.y - 10} : tray,
      duration: 620
    };
  }
  function drawEffect(ctx, effect, elapsed) {
    const t = clamp(elapsed / effect.duration, 0, 1);
    if (effect.type === 'handoff') {
      const u = t * t * (3 - 2 * t);
      const at = (f, jump) => pt(mix(effect.from.x, effect.to.x, f), mix(effect.from.y, effect.to.y, f) - Math.sin(f * Math.PI) * jump);
      for (let i = 3; i > 0; i--) {
        if (u < i * .08) continue;
        const [x, y] = at(u - i * .08, 14);
        rect(ctx, x, y, 2, 2, ['#f5efd7', '#ded7b6', '#bfbca3'][i - 1]);
      }
      const [x, y] = at(u, 14);
      packet(ctx, x, y, false);
    } else {
      const {x, y} = effect.to;
      const n = Math.round(7 + t * 5);
      ctx.globalAlpha = Math.sin((.16 + t * .84) * Math.PI);
      pixelLine(ctx, [x - n - 2, y], [x - n, y], '#f5f3d1');
      pixelLine(ctx, [x + n, y], [x + n + 2, y], '#f5f3d1');
      pixelLine(ctx, [x, y - n - 2], [x, y - n], '#f5f3d1');
      packet(ctx, x, y, true);
      ctx.globalAlpha = 1;
    }
  }
  function drawStations(ctx, stations, portraitFor, furniture) {
    const ordered = [];
    for (const station of stations) {
      ordered.push({y: station.y, draw: () => drawDesk(ctx, station, furniture)});
      for (const actor of station.actors) ordered.push({y: actor.y + 2, draw: () => botArt(ctx, actor, portraitFor(actor.person.artwork))});
    }
    ordered.sort((a, b) => a.y - b.y);
    ordered.forEach(item => item.draw());
  }
  function normalize(data) {
    const seen = new Set();
    const tasks = (Array.isArray(data.tasks) ? data.tasks : []).filter(task => {
      if (!IDS(task) || seen.has(task.id)) return false;
      seen.add(task.id);
      return true;
    });
    return {tasks, selectedId: data.selectedId, event: data.event};
  }
  function signatureFor(state, slots) {
    const byId = new Map(state.tasks.map(task => [task.id, task]));
    return JSON.stringify([state.selectedId, [state.selectedId, ...slots].map(id => {
      const task = byId.get(id);
      return task ? [id, task.stage, !!task.hasResult, task.workType, peopleOf(task).map(person => [person.id, person.color, person.avatar, person.artwork, person.role, !!person.working])] : null;
    })]);
  }
  function create(canvas, options = {}) {
    const doc = canvas && canvas.ownerDocument;
    const win = doc && doc.defaultView;
    const ctx = canvas && canvas.getContext('2d', {alpha: false});
    const onLayout = typeof options.onLayout === 'function' ? options.onLayout : () => {};
    if (!ctx || !win) return {update() { onLayout(EMPTY); }, destroy() {}};
    const room = doc.createElement('canvas');
    const roomCtx = room.getContext('2d', {alpha: false});
    const work = doc.createElement('canvas');
    const workCtx = work.getContext('2d', {alpha: false});
    const animation = doc.createElement('canvas');
    const animationCtx = animation.getContext('2d', {alpha: false});
    if (!roomCtx || !workCtx || !animationCtx) return {update() { onLayout(EMPTY); }, destroy() {}};
    const query = typeof options.reducedMotion === 'boolean' ? null : win.matchMedia?.('(prefers-reduced-motion: reduce)');
    let reduced = typeof options.reducedMotion === 'boolean' ? options.reducedMotion : !!query?.matches;
    const furniture = options.furniture && typeof options.furniture === 'object' ? options.furniture : {};
    const atlasImage = Object.values(furniture).map(frame => frame && frame.image).find(Boolean) || null;
    let state = {tasks: [], selectedId: null, event: null};
    const slots = Array(6).fill(null);
    const seenEvents = new Set();
    let width = 0, height = 0, dpr = 0, w = 0, h = 0, geometry, stations = [];
    let paintKey = '', activeEvent = null, raf = 0, destroyed = false, roomDirty = true;

    function furnitureLoaded() {
      if (destroyed) return;
      roomDirty = true;
      paintKey = '';
      paint();
    }
    if (atlasImage && !atlasImage.complete && typeof atlasImage.addEventListener === 'function') {
      atlasImage.addEventListener('load', furnitureLoaded, {once: true});
    }

    // Use the canonical local portrait, sampled onto the workshop grid. The
    // cutout keeps the avatar's real contour, details and palette at game scale.
    const portraits = new Map();
    function portraitFor(key) {
      if (!key || typeof options.avatarSource !== 'function' || typeof win.Image !== 'function') return null;
      if (portraits.has(key)) return portraits.get(key).canvas || null;
      const source = options.avatarSource(key);
      if (!source) return null;
      const item = {image: new win.Image(), canvas: null};
      portraits.set(key, item);
      item.image.onload = () => {
        if (destroyed) return;
        try {
          const sample = doc.createElement('canvas');
          sample.width = 64; sample.height = 64;
          const sampleCtx = sample.getContext('2d', {willReadFrequently: true});
          sampleCtx.drawImage(item.image, 0, 0, 64, 64);
          const {data} = sampleCtx.getImageData(0, 0, 64, 64);
          let left = 64, top = 64, right = -1, bottom = -1;
          for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
            if (data[(y * 64 + x) * 4 + 3] < 112) continue;
            left = Math.min(left, x); right = Math.max(right, x);
            top = Math.min(top, y); bottom = Math.max(bottom, y);
          }
          if (right < left) return;
          const width = right - left + 1, height = bottom - top + 1;
          const scale = Math.min(21 / width, 20 / height);
          const sprite = doc.createElement('canvas');
          sprite.width = Math.max(1, Math.round(width * scale));
          sprite.height = Math.max(1, Math.round(height * scale));
          const spriteCtx = sprite.getContext('2d', {willReadFrequently: true});
          spriteCtx.drawImage(sample, left, top, width, height, 0, 0, sprite.width, sprite.height);
          const bitmap = spriteCtx.getImageData(0, 0, sprite.width, sprite.height);
          for (let i = 0; i < bitmap.data.length; i += 4) {
            bitmap.data[i + 3] = bitmap.data[i + 3] < 108 ? 0 : 255;
            for (let c = 0; c < 3; c++) bitmap.data[i + c] = Math.round(bitmap.data[i + c] / 12) * 12;
          }
          spriteCtx.putImageData(bitmap, 0, 0);
          item.canvas = sprite;
          paintKey = '';
          paint();
        } catch (_) {
          // Keep the stable pixel fallback if a bundled asset cannot be sampled.
        } finally { item.image.onload = null; item.image.onerror = null; }
      };
      item.image.onerror = () => { item.image.onload = null; item.image.onerror = null; };
      item.image.src = source;
      return null;
    }

    function cancel() {
      if (raf) win.cancelAnimationFrame(raf);
      raf = 0;
      activeEvent = null;
    }
    function present(layer = work) {
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(layer, 0, 0, canvas.width, canvas.height);
    }
    function frame(now) {
      raf = 0;
      if (destroyed || !activeEvent) return;
      if (doc.hidden || !width || reduced) { cancel(); return; }
      const {effect} = activeEvent;
      if (activeEvent.start == null) activeEvent.start = now;
      const elapsed = now - activeEvent.start;
      if (elapsed >= effect.duration) {
        activeEvent = null;
        present();
        return;
      }
      animationCtx.drawImage(work, 0, 0);
      drawEffect(animationCtx, effect, elapsed);
      present(animation);
      raf = win.requestAnimationFrame(frame);
    }
    function measure() {
      const nextWidth = canvas.clientWidth, nextHeight = canvas.clientHeight;
      const nextDpr = clamp(win.devicePixelRatio || 1, 1, 3);
      if (nextWidth === width && nextHeight === height && nextDpr === dpr) return false;
      width = nextWidth;
      height = nextHeight;
      dpr = nextDpr;
      if (!width || !height) { cancel(); return true; }
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      // Each painted pixel is about two CSS px; the logical grid is shared by every sprite.
      const step = 2;
      w = Math.max(1, Math.round(width / step));
      h = Math.max(1, Math.round(height / step));
      for (const layer of [room, work, animation]) { layer.width = w; layer.height = h; }
      geometry = floorGeometry(w, h);
      roomDirty = true;
      return true;
    }
    function paint() {
      if (destroyed) return;
      const resized = measure();
      if (!width || !height) {
        if (resized) onLayout(EMPTY);
        return;
      }
      if (roomDirty) {
        if (w >= 105 && h >= 105) drawRoom(roomCtx, w, h, geometry, furniture);
        else rect(roomCtx, 0, 0, w, h, '#f4efe4');
        roomDirty = false;
        paintKey = '';
      }
      const key = signatureFor(state, slots);
      if (resized || key !== paintKey) {
        paintKey = key;
        stations = w >= 105 && h >= 105 ? layout(state, slots, geometry, w, h) : [];
        workCtx.drawImage(room, 0, 0);
        drawStations(workCtx, stations, portraitFor, furniture);
        if (activeEvent) {
          const effect = effectFor(activeEvent.event, stations);
          if (effect) activeEvent.effect = effect;
          else cancel();
        }
        present();
        onLayout(anchorsFor(stations, width / w, height / h));
      }
    }
    function update(data = {}) {
      if (destroyed) return;
      state = normalize(data);
      syncSlots(slots, state.tasks);
      paint();
      const {event} = state;
      if (!IDS(event) || (event.type !== 'handoff' && event.type !== 'accepted') || seenEvents.has(event.id)) return;
      seenEvents.add(event.id);
      if (seenEvents.size > 128) seenEvents.delete(seenEvents.values().next().value);
      if (reduced || doc.hidden || !width || !height || !win.requestAnimationFrame) return;
      const effect = effectFor(event, stations);
      if (!effect) return;
      cancel();
      activeEvent = {event, effect, start: null};
      raf = win.requestAnimationFrame(frame);
    }
    function motionChanged() {
      reduced = !!query.matches;
      if (reduced && activeEvent) { cancel(); if (width && height) present(); }
    }
    function visibilityChanged() {
      if (doc.hidden) cancel();
      else { paint(); if (width && height) present(); }
    }
    const observer = win.ResizeObserver ? new win.ResizeObserver(paint) : null;
    observer?.observe(canvas);
    win.addEventListener('resize', paint);
    doc.addEventListener('visibilitychange', visibilityChanged);
    query?.addEventListener?.('change', motionChanged);
    return {
      update,
      destroy() {
        if (destroyed) return;
        destroyed = true;
        cancel();
        observer?.disconnect();
        win.removeEventListener('resize', paint);
        doc.removeEventListener('visibilitychange', visibilityChanged);
        query?.removeEventListener?.('change', motionChanged);
        atlasImage?.removeEventListener?.('load', furnitureLoaded);
        for (const portrait of portraits.values()) {
          portrait.image.onload = null; portrait.image.onerror = null;
          if (portrait.canvas) { portrait.canvas.width = 1; portrait.canvas.height = 1; }
        }
        portraits.clear();
        for (const layer of [room, work, animation]) { layer.width = 1; layer.height = 1; }
      }
    };
  }

  return {create};
});
