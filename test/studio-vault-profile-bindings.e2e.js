'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('playwright-core');
const { createProfilePackageImporter } = require('../src/profile-package-import');
const { previewPackage, project, readPackageDocument } = require('../src/profile-package');

const checkout = path.resolve(__dirname, '..');
const renderer = path.join(checkout, 'renderer');
const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
const mainScript = fs.readFileSync(path.join(checkout, 'main.js'), 'utf8');
const part = (source, start, end) => {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert(first >= 0 && last > first);
  return source.slice(first, last);
};
const snapshots = process.env.OPENBOT_PROFILE_BINDINGS_EVIDENCE;
const chrome = process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

async function main() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-profile-bindings-'));
  const importedRole = { id: 'writer', name: 'Release coordinator', title: 'Maintainer', persona: 'Verify the release notes.',
    tags: [{ type: 'role', label: 'Editor' }], skills: [{ id: 'verify', name: 'Check notes', desc: 'Check the source' }],
    harness: 'dsh', agent: { id: 'codex' }, messages: [{ text: 'PRIVATE_FIXTURE_HISTORY' }] };
  const sourceState = { bots: [importedRole], hiddenBotIds: [importedRole.id], shared: { skills: [] } };
  const packageFor = scope => readPackageDocument(JSON.parse(JSON.stringify(project({
    state: sourceState, selection: scope === 'custom' ? { scope, botIds: ['writer'] } : { scope },
    config: {}, spaces: [], now: 1,
  }))));
  const profile = packageFor('custom');
  const full = packageFor('vault');
  assert.deepEqual(profile.profile.preferences.hiddenBotIds, ['writer']);
  const defaultVisibility = project({ state: { bots: [{ ...importedRole, messages: [] }] },
    selection: { scope: 'custom', botIds: ['writer'] }, config: {}, spaces: [], now: 1 });
  assert.equal(defaultVisibility.profile.preferences.hiddenBotIds, undefined);
  let state = { bots: [{ id: 'writer', name: 'Existing local Bot' }], primaryBotId: 'writer', shared: { files: [], skills: [] } };
  let config = { profiles: [] }, commits = 0, chosen = profile, confirmed = true;
  const confirmations = [];
  const importer = createProfilePackageImporter({ home, getState: () => state, getConfig: () => config,
    isIdle: () => true, getOrganization: () => assert.fail('A role package opens no organization'),
    commit(next, settings) { commits++; state = next; config = settings; }
  });
  const loadProfile = vm.runInNewContext(part(mainScript, 'function packageImportSummary(', 'async function importProfileIntoNewVault(') + '\nimportScopedProfile', {
    require: createRequire(path.join(checkout, 'main.js')), profilePackageImporter: () => importer, win: {},
    uiText: (_zh, en) => en, assertExecutionOpen: () => {},
    dialog: { async showMessageBox(_win, options) { confirmations.push(options); return { response: confirmed ? 1 : 0 }; } }
  });

  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  try {
    const page = await browser.newPage({ viewport: { width: 980, height: 740 } });
    page.setDefaultTimeout(6000);
    await page.route('**/*', route => route.abort());
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent('<button id="btn-studio-vault">Vaults</button>' +
      part(html, '<dialog id="studio-vault-dialog"', '<dialog id="profile-package-dialog"') +
      '<dialog id="association-preview" aria-label="Link preview"><button>Close preview</button></dialog>');
    for (const [, css] of html.slice(0, html.indexOf('</head>')).matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)) {
      await page.addStyleTag({ content: css });
    }
    for (const stylesheet of ['openbot-macos.css', 'openbot-quiet-ui.css', 'openbot-interactions.css', 'openbot-settings.css', 'openbot-dark-theme.css']) {
      await page.addStyleTag({ path: path.join(renderer, stylesheet) });
    }
    await page.exposeFunction('importLocalFixture', () => loadProfile(chosen));
    await page.exposeFunction('previewSharedFixture', () => ({ ok: true, ...previewPackage(profile), receiptId: 'owned-preview',
      expiresAt: 1, botNames: [importedRole.name], workspaceNames: [] }));
    await page.exposeFunction('importSharedFixture', () => loadProfile(profile, { confirmed: true }));
    await page.addScriptTag({ content: `
      var $ = selector => document.querySelector(selector);
      var tr = (_zh, en) => en;
      for (var el of document.querySelectorAll('[data-i18n-en]')) el.textContent = el.dataset.i18nEn;
      var state = { bots: [], botMode: 'all', view: 'chat' }, profileBusy = false, allowPreview = true;
      var scope = { spaceId: 'personal', scopeRevision: 4 }, associations = [];
      var bridge = {
        listStudioVaults: async () => ({ ok: true, canCreate: false, items: [] }), openStudioVault: async () => ({}),
        unifiedWorkspaceDetail: async () => ({}), getConfig: async () => ({}),
        importMetaProfile: () => importLocalFixture(),
        profileShare: (action, request) => action === 'preview' ? previewSharedFixture(request) : importSharedFixture(request),
      };
      var unifiedWorkspaceController = { async openProfileAssociations(ids, options) {
        associations.push(ids);
        if (!allowPreview) return false;
        var preview = $('#association-preview');
        preview.addEventListener('close', () => options.returnFocus.focus(), { once: true });
        preview.showModal();
        return true;
      } };
      $('#association-preview button').onclick = () => $('#association-preview').close();
      function unifiedWorkspaceScope(){ return scope; }
      function sameSidebarWorkspaceScope(a,b){ return a.spaceId === b.spaceId && a.scopeRevision === b.scopeRevision; }
      function botById(id){ return state.bots.find(bot => bot.id === id); }
      function isBotHidden(id){ return state.hiddenBotIds.includes(id); }
      var openedBot, botView;
      function setBotListView(view){ botView = view; }
      function selectBot(id){ openedBot = id; return true; }
      function profileBusyState(busy){ profileBusy = busy; }
      function applySnapshot(value){ Object.assign(state, value); }
      function supportsProfileShare(){ return true; }
      function setProfileShareStatus(selector, text){ $(selector).textContent = text; }
      function profilePackageSummary(){ return '1 Bot'; }
      function formatProfileShareDate(){ return 'Fixture expiry'; }
      function profileStatus(){} function toast(){} function renderAll(){} function applyConfigView(){}
      function syncSettingsProfile(){} function initUnifiedWorkspace(){}
      ${part(html, 'var studioVaultDialogState = null;', 'function pushFleet(')}
      bindStudioVaultDialog();
    ` });
    const result = page.locator('#studio-vault-share-result');
    const choose = page.locator('#studio-vault-profile-projects');
    const openFile = async () => {
      await page.locator('#btn-studio-vault').click();
      await page.locator('#studio-vault-import').click();
      await page.locator('#studio-vault-import-submit').click();
    };

    confirmed = false;
    await openFile();
    await page.locator('#studio-vault-status').filter({ hasText: 'Import canceled' }).waitFor();
    assert.equal(commits, 0);
    assert.match(confirmations[0].detail, /Release coordinator · Maintainer · Editor · Default DSH/);
    assert.match(confirmations[0].detail, /Verify the release notes.*Skills Check notes.*Executors to connect locally codex/s);
    assert.doesNotMatch(confirmations[0].detail, /PRIVATE_FIXTURE_HISTORY/);
    await page.locator('#studio-vault-dialog-close').click();

    confirmed = true;
    await openFile();
    await result.waitFor();
    await choose.waitFor();
    assert.equal(await page.locator('#studio-vault-title').textContent(), 'BOT Profile imported');
    assert.equal(commits, 1);
    assert.equal((await page.evaluate(() => associations)).length, 0);
    const remapped = state.bots.find(bot => bot.name === importedRole.name);
    assert(remapped && remapped.id !== importedRole.id);
    assert.deepEqual(remapped.messages, []);
    assert.equal(remapped.agent, null);
    assert.equal(remapped.harness, 'dsh');
    assert.deepEqual(state.hiddenBotIds, [remapped.id]);
    assert.match(await page.locator('#studio-vault-share-result-text').textContent(), /1 Bot in the sidebar’s Hidden Bots/);
    if (snapshots) {
      await page.locator('#studio-vault-profile-projects:enabled').waitFor();
      await page.screenshot({ path: path.join(snapshots, 'role-import-light.png'), animations: 'disabled' });
    }
    await page.locator('#studio-vault-share-open-bot').click();
    assert.deepEqual(await page.evaluate(() => ({ openedBot, botView, hidden: state.hiddenBotIds })),
      { openedBot: remapped.id, botView: 'hidden', hidden: [remapped.id] });
    await openFile();
    await result.waitFor();
    assert.equal(commits, 1);

    await page.evaluate(() => { scope = { spaceId: 'team-fixture', scopeRevision: 5 }; });
    await choose.click();
    await page.locator('#studio-vault-status').filter({ hasText: 'workspace changed' }).waitFor();
    assert.equal((await page.evaluate(() => associations)).length, 0);
    await page.locator('#studio-vault-share-done').click();

    await page.evaluate(() => { scope = { spaceId: 'personal', scopeRevision: 6 }; allowPreview = false; });
    await openFile();
    await result.waitFor();
    await choose.press('Enter');
    await page.locator('#studio-vault-status').filter({ hasText: 'Could not open' }).waitFor();
    assert.equal(await choose.evaluate(el => el === document.activeElement), true);
    await page.evaluate(() => { allowPreview = true; });
    await choose.press('Enter');
    await page.getByRole('dialog', { name: 'Link preview' }).waitFor();
    assert.deepEqual(await page.evaluate(() => associations), [[remapped.id], [remapped.id]]);
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: 'Link preview' }).waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.id === 'btn-studio-vault');

    await page.locator('#btn-studio-vault').click();
    await page.locator('#studio-vault-import').click();
    await page.locator('#studio-vault-import-link').click();
    await page.locator('#studio-vault-share-link').fill('https://fixture.invalid/profile');
    await page.locator('#studio-vault-share-preview').click();
    await page.locator('#studio-vault-share-roles').filter({ hasText: 'Skills Check notes' }).waitFor();
    assert.match(await page.locator('#studio-vault-share-executors').textContent(), /locally codex/);
    assert.match(await page.locator('#studio-vault-share-warnings').textContent(), /locally/);
    assert.equal(commits, 1);
    if (snapshots) {
      await page.screenshot({ path: path.join(snapshots, 'role-share-preview-light.png'), animations: 'disabled' });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.screenshot({ path: path.join(snapshots, 'role-share-preview-dark.png'), animations: 'disabled' });
    }
    await page.locator('#studio-vault-import-submit').click();
    await result.waitFor();
    assert.equal(commits, 1);
    assert.equal((await page.evaluate(() => associations)).length, 2);
    await page.locator('#studio-vault-share-done').click();

    chosen = full;
    await openFile();
    await result.waitFor();
    assert.equal(await page.locator('#studio-vault-title').textContent(), 'Profile imported');
    assert.equal(commits, 2);
    assert.deepEqual(errors, []);
    console.log('PASS role preview and cancellation, role-only file/link import, exact remap, opt-in links, focus, scope change and full Vault labelling');
  } finally {
    await browser.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
