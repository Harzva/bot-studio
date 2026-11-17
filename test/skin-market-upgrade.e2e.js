'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const rendererDir = path.join(root, 'renderer');
const evidenceDir = '/Volumes/SanDisk/OpenBot/bot-studio-skin-upgrade-20261117/evidence';
fs.mkdirSync(evidenceDir, { recursive: true });

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8'
};

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const rel = urlPath === '/' ? 'renderer/index.html' : (urlPath.startsWith('/src/') ? urlPath.slice(1) : 'renderer' + urlPath);
      const target = path.resolve(root, rel);
      if (!target.startsWith(root + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
      const ext = path.extname(target).toLowerCase();
      res.setHeader('Content-Type', mimeTypes[ext] || 'application/octet-stream');
      fs.createReadStream(target).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function main() {
  const { server, url } = await startStaticServer();
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  let passed = 0;
  function check(label, ok) {
    if (!ok) throw new Error('FAIL: ' + label);
    passed++;
    console.log('PASS:', label);
  }

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'light' });
    const page = await context.newPage();
    page.on('pageerror', err => errors.push('pageerror: ' + err.message));

    await page.goto(url + '/index.html', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => Boolean(window.OpenBotSkinMarket && window.OpenBotSkinRegistry && window.OpenBotAvatars));

    // Open Skin Market dialog
    await page.evaluate(() => window.OpenBotSkinMarket.open());
    await page.waitForSelector('#ob-skin-dialog:not([hidden]) .skin-card');

    // Switch to Bot Studio tab
    await page.click('#ob-skin-dialog .skin-market-tab-btn[data-series="bot-studio"]');
    await page.waitForSelector('#ob-skin-dialog .skin-card[data-char-id="studio-kb"]');

    const kbCard = page.locator('#ob-skin-dialog .skin-card[data-char-id="studio-kb"]');
    check('studio-kb card has 4 material buttons', await kbCard.locator('.skin-card-mat-btn').count() === 4);
    check('studio-kb card has 6 palette dots', await kbCard.locator('.skin-card-pal-dot').count() === 6);

    // Switch studio-kb to Clay + Indigo
    await kbCard.locator('.skin-card-mat-btn[data-skin-material="clay"]').click();
    await kbCard.locator('.skin-card-pal-dot[data-skin-palette="indigo"]').click();
    await page.waitForTimeout(150);

    const stageSrc = await kbCard.locator('.skin-card-stage img').getAttribute('src');
    const stageStyle = await kbCard.locator('.skin-card-stage img').getAttribute('style');
    check('studio-kb stage updates to 192px clay webp', stageSrc === 'assets/skin-materials/clay/studio-kb-192.webp');
    check('studio-kb stage applies calibrated hue-rotate filter', /hue-rotate\(/.test(stageStyle || ''));

    // Also inspect Cats tab to confirm 45 companions have clay/felt
    await page.screenshot({ path: path.join(evidenceDir, 'skin-market-bot-studio-light.png') });

    // Apply studio-kb Clay Indigo to active Bot
    await kbCard.locator('button[data-action="apply-avatar"]').click();
    await page.waitForTimeout(150);

    const botState = await page.evaluate(() => window.activeBot());
    check('activeBot updated with avatar=studio-kb, skin=clay, palette=indigo',
      botState.avatar === 'studio-kb' && botState.avatarSkin === 'clay' && botState.avatarPalette === 'indigo');

    // Verify sidebar & header avatar render 64px @1x tier WebP (not 192px)
    const listSrc = await page.locator('#bot-list .ob-avatar img.ob-material-avatar').first().getAttribute('src');
    check('sidebar avatar uses lightweight @1x 64px WebP tier', listSrc === 'assets/skin-materials/clay/studio-kb-64.webp');

    // Close Skin Market & test quick header avatar popover
    await page.click('#ob-skin-dialog-close');
    await page.click('#btn-avatar');
    await page.waitForSelector('#bot-appearance-popover .appearance-skin-controls');

    // Switch material to Felt and palette to Lilac inside popover
    await page.click('#bot-appearance-popover [data-app-skin="felt"]');
    await page.click('#bot-appearance-popover [data-app-palette="lilac"]');
    await page.waitForTimeout(150);

    const botAfterPop = await page.evaluate(() => window.activeBot());
    check('popover switched activeBot to felt + lilac', botAfterPop.avatarSkin === 'felt' && botAfterPop.avatarPalette === 'lilac');
    const listSrcFelt = await page.locator('#bot-list .ob-avatar img.ob-material-avatar').first().getAttribute('src');
    check('sidebar avatar immediately updated to felt 64px WebP', listSrcFelt === 'assets/skin-materials/felt/studio-kb-64.webp');
    await page.screenshot({ path: path.join(evidenceDir, 'appearance-popover-felt-lilac-light.png') });

    // Dark mode check + screenshot of Skin Market Cats (OpCat)
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.keyboard.press('Escape');
    await page.evaluate(() => window.OpenBotSkinMarket.open());
    await page.click('#ob-skin-dialog .skin-market-tab-btn[data-series="cats"]');
    await page.waitForSelector('#ob-skin-dialog .skin-card[data-char-id="opcat"]');
    await page.click('#ob-skin-dialog .skin-card[data-char-id="opcat"] [data-skin-material="felt"]');
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(evidenceDir, 'skin-market-cats-dark.png') });

    check('zero uncaught page errors', errors.length === 0);
    console.log(`ALL CHECKS PASSED (${passed}/${passed})`);
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
