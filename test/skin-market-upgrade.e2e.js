'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { createIsolatedUiHome, removeOwnedUiHome } = require('./full-integration-candidate-helper');
const { gracefulClose, until } = require('./org-chart-fixtures');
const catalog = require('../src/skin-material-packs-catalog.json');
const { waitForProfileArchive } = require('../src/unified-workspace-profile');

const source = path.resolve(__dirname, '..');
const evidence = process.env.OPENBOT_SKIN_EVIDENCE;
assert.ok(evidence && path.isAbsolute(evidence), 'Provide OPENBOT_SKIN_EVIDENCE for the isolated source run');
fs.mkdirSync(evidence, { recursive: true });
const { owned, profile, env } = createIsolatedUiHome('studio-skins-');
const entry = path.join(owned, 'hidden-source-entry.cjs');
const release = id => path.join(source, 'plugins/skin-materials', catalog.find(pack => pack.id === id).file);
const errors = [], checks = [];
const report = { checks, errors };
function record(label) { checks.push(label); console.log('PASS ' + label); }

fs.writeFileSync(entry, `
  const { app, BrowserWindow } = require('electron');
  if (process.env.OPENBOT_USERDATA !== ${JSON.stringify(profile)}) throw Error('Hidden runner requires the owned profile');
  app.setActivationPolicy('prohibited');
  BrowserWindow.prototype.show = function () {};
  BrowserWindow.prototype.showInactive = function () {};
  BrowserWindow.prototype.focus = function () {};
  require(${JSON.stringify(path.join(source, 'main.js'))});
`);
const id = 'skin_fixture';
fs.writeFileSync(path.join(profile, 'bots.json'), JSON.stringify({
  version: 3, primaryBotId: id, activeId: id, view: 'chat', botMode: 'all',
  bots: [{ id, name: '材质验收 Bot', avatar: 'studio-kb', avatarChoice: 'manual', avatarSkin: 'clay', avatarPalette: 'indigo', color: '#8FBA4B',
    harness: 'dsh', model: '', messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } }],
  shared: { skills: [], files: [] }
}));
fs.writeFileSync(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, theme: 'light', language: 'zh-CN' }));

async function main() {
  let app;
  try {
    app = await _electron.launch({
      executablePath: require('electron'), args: [entry, '--use-mock-keychain'], cwd: source, timeout: 45000,
      env: { ...env, OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]', OPENBOT_CODEX_HISTORY_SOURCES: '[]', OPENBOT_AGENT_HISTORY_SOURCES: '[]' }
    });
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile);
    const page = await until(() => app.windows().find(win => win.url().endsWith('/renderer/index.html')), 'hidden candidate renderer');
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(10000);
    await page.waitForFunction(() => typeof window.activeBot === 'function' && window.activeBot()?.id === 'skin_fixture');
    await (await app.browserWindow(page)).evaluate(win => win.setSize(1240, 900));

    const currentAvatar = '#bot-list .ob-avatar[data-display-avatar="studio-kb"]';
    assert.equal(await page.locator(currentAvatar).count(), 1);
    assert.equal(await page.locator(currentAvatar + ' img.ob-material-avatar').count(), 0);
    assert.equal(await page.evaluate(() => window.activeBot().avatarSkin), 'clay');
    record('legacy clay selection retains the ID and displays its base avatar while absent');

    await page.locator('#btn-rail-skin').click();
    const dialog = page.locator('#ob-skin-dialog');
    const material = skin => dialog.locator('[data-material-pack-row="' + skin + '"]');
    const action = (skin, name) => material(skin).locator('[data-material-pack-action="' + name + '"]');
    await dialog.locator('[data-series="bot-studio"]').click();
    await dialog.locator('.skin-material-disclosure > summary').press('Enter');
    const card = dialog.locator('[data-char-id="studio-kb"]');
    assert.equal(await card.locator('.skin-card-mat-btn').count(), 4);
    assert.equal(await card.locator('.skin-card-pal-dot').count(), 6);
    assert.equal(await card.locator('[data-skin-material="clay"]').isDisabled(), true);
    await page.screenshot({ path: path.join(evidence, 'material-missing-light.png') });
    async function picker(file) {
      await app.evaluate(({ dialog }, file) => {
        dialog.showOpenDialog = async () => file ? { canceled: false, filePaths: [file] } : { canceled: true, filePaths: [] };
      }, file);
    }
    await picker(null);
    await action('clay', 'import').click();
    await page.waitForFunction(() => !document.querySelector('#ob-skin-dialog [data-material-pack-row="clay"] button[aria-disabled="true"]'));
    assert.equal(await action('clay', 'remove').count(), 0);
    record('native picker cancellation keeps the pack uninstalled');

    await picker(release('felt'));
    await action('clay', 'import').click();
    await material('clay').getByRole('status').getByText('安装失败，请检查所选发行文件').waitFor();
    assert.equal(await action('clay', 'remove').count(), 0);
    record('other material archive is refused through the product picker');

    await picker(release('clay'));
    await action('clay', 'import').click();
    await action('clay', 'remove').waitFor();
    const loaded = selector => page.waitForFunction(selector => {
      const img = document.querySelector(selector);
      return img && img.complete && img.naturalWidth > 0 && img.src.startsWith('openbot-skin:');
    }, selector);
    await loaded('#ob-skin-dialog [data-char-id="studio-kb"] img.skin-card-stage-img--material');
    await loaded(currentAvatar + ' img.ob-material-avatar');
    assert.match(await card.locator('img.skin-card-stage-img--material').getAttribute('src'), /studio-kb-192\.webp$/);
    assert.match(await page.locator(currentAvatar + ' img').getAttribute('src'), /studio-kb-64\.webp$/);
    assert.match(await card.locator('img.skin-card-stage-img--material').getAttribute('style'), /hue-rotate\(/);
    const focus = page.locator(':focus');
    assert.equal(await focus.getAttribute('data-material-pack-action'), 'remove');
    record('verified local install restores the prior palette and loads real tier-specific images through the scoped protocol');
    await page.screenshot({ path: path.join(evidence, 'material-clay-light.png') });

    await page.evaluate(() => window.grokbot.setDesktopCompanion(true, { pin: { botId: 'skin_fixture', avatar: 'studio-kb', skin: 'clay', palette: 'indigo' } }));
    const pet = await until(() => app.windows().find(win => win.url().includes('/renderer/desktop-pet.html')), 'hidden companion window');
    pet.on('pageerror', error => errors.push(error.message));
    await pet.waitForFunction(() => {
      const img = document.querySelector('#pet-avatar img.ob-material-avatar');
      return img?.complete && img.naturalWidth > 0 && img.src.endsWith('studio-kb-192.webp');
    });
    record('the existing desktop companion uses the same installed assets in its private Electron partition');

    await picker(release('felt'));
    await action('felt', 'import').click();
    await action('felt', 'remove').waitFor();
    await action('clay', 'remove').click();
    await action('clay', 'download').waitFor();
    await page.waitForFunction(selector => document.querySelector(selector) && !document.querySelector(selector + ' img.ob-material-avatar'), currentAvatar);
    await pet.waitForFunction(() => document.querySelector('#pet-avatar .ob-avatar') && !document.querySelector('#pet-avatar img.ob-material-avatar'));
    assert.equal(await page.evaluate(() => window.activeBot().avatarSkin), 'clay');
    assert.equal(await card.locator('[data-skin-material="felt"]').isEnabled(), true);
    record('uninstall returns to the base avatar and retains the choice as the other pack stays usable');

    await dialog.locator('#ob-skin-dialog-close').click();
    await page.locator('#btn-avatar').click();
    await page.locator('#bot-appearance-popover [data-app-skin="felt"]').click();
    await page.locator('#bot-appearance-popover [data-app-palette="lilac"]').click();
    await loaded(currentAvatar + ' img.ob-material-avatar');
    await page.reload();
    await page.waitForFunction(() => window.activeBot?.()?.avatarSkin === 'felt' && window.activeBot().avatarPalette === 'lilac');
    await loaded(currentAvatar + ' img.ob-material-avatar');
    assert.match(await page.locator(currentAvatar + ' img').getAttribute('src'), /felt\/.*studio-kb-64\.webp$/);
    record('installed material appears in the quick avatar picker and survives a renderer restart');

    assert.ok((await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every(win => !win.isVisible()))));
    assert.deepEqual(errors, []);
    record('all isolated source windows stayed hidden with zero renderer errors');
  } finally {
    if (app) {
      report.exit = await gracefulClose(app, evidence, { timeoutMs: 45000 });
      assert.equal(report.exit.graceful, true);
      const archive = await waitForProfileArchive({home:profile,timeoutMs:30000});
      assert.equal(archive.status,'complete','Isolated archive must finish before removing the test home');
      record('confirmed exit archive completed before isolated profile cleanup');
    }
    removeOwnedUiHome(owned);
    fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
