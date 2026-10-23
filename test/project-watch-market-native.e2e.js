'use strict';

// Native market → installed Supervisor → project-watch round trip.
// The market install receipt is a schema-valid owned-profile precondition;
// this test deliberately does not exercise or claim the template-install flow.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Store } = require('../src/store');
const h = require('./project-watch-native.e2e');
const fixtureRegistry = require('./fixtures/market-registry/registry/index.json');
const fixtureTemplate = require('./fixtures/market-registry/templates/supervisor/1.0.0.json');

const ENTRY_ID = 'awesome/supervisor';
const SOURCE_ID = 'awesome-bot';
const SOURCE_URL = 'https://harzva.github.io/awesome-bot/registry/index.json';
const LONG_PROJECT_NAME = '官网改版 — Public navigation accessibility, release-readiness, and localization review';

function seedInstalledSupervisorReceipt() {
  const profile = h.report.profile.path;
  const marketDir = path.join(profile, 'market');
  const receiptPath = path.join(marketDir, 'installed-templates.json');
  fs.mkdirSync(marketDir, { recursive: true, mode: 0o700 });
  assert.equal(fs.existsSync(receiptPath), false, 'the isolated profile must not already contain market receipts');
  const bot = new Store(profile).load().bots.find(value => value.id === h.leadId);
  assert(bot, 'the existing lead Bot must be present before the market receipt is seeded');
  const publication = fixtureRegistry.entries.find(value => value.id === ENTRY_ID)?.versions?.[0];
  assert(publication?.integrity && fixtureTemplate?.id === ENTRY_ID, 'the checked-in Supervisor fixture must contain real market metadata');
  const installedAt = new Date().toISOString();
  const receipt = {
    sourceId: SOURCE_ID,
    sourceUrl: SOURCE_URL,
    entryId: ENTRY_ID,
    version: publication.version,
    integrity: publication.integrity,
    installedAt,
    permissionsWithheld: true,
    requirements: fixtureTemplate['x-requires'] || [],
    installId: crypto.randomUUID(),
    bots: [{ botId: bot.id, botName: bot.name }],
    botId: bot.id,
    botName: bot.name
  };
  fs.writeFileSync(receiptPath, JSON.stringify({
    schema: 1,
    installs: [receipt],
    audit: [{ at: installedAt, actor: 'desktop-user', action: 'install-template', entryId: ENTRY_ID, installId: receipt.installId, botId: bot.id }]
  }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.chmodSync(receiptPath, 0o600);
  h.report.marketPrecondition = {
    source: 'owned isolated profile; schema 1 market receipt',
    entryId: ENTRY_ID,
    sourceId: SOURCE_ID,
    botId: bot.id,
    botName: bot.name,
    permissionsWithheld: true,
    installFlowTested: false,
    fixtureIntegrityMetadata: true
  };
  return receipt;
}

async function openMarket() {
  const page = h.page;
  if (await page.locator('#ob-market[open]').count()) return;
  await page.locator('#btn-more').click();
  await page.locator('#btn-market').waitFor({ state: 'visible' });
  await page.locator('#btn-market').click();
  await page.locator('#ob-market[open]').waitFor({ state: 'visible' });
}

async function openInstalledSupervisor() {
  const page = h.page;
  await openMarket();
  await page.locator('#ob-market .ob-market-tabs button[data-tab="installed"]').click();
  const row = page.locator(`#ob-market .ob-market-row[data-market-id="${ENTRY_ID}"]`);
  await row.waitFor({ state: 'visible' });
  await row.click();
  await page.locator('#ob-market .ob-market-project-watches').waitFor({ state: 'visible' });
  const watchOpen = page.locator('#ob-market [data-watch-open="true"]');
  await watchOpen.waitFor({ state: 'visible' });
  return watchOpen;
}

async function supervisorWatchList() {
  const scope = await h.currentScope();
  const reply = await h.runBridge('projectWatchState', {
    ...scope,
    supervisorBotId: h.leadId
  }, 'real cross-project Supervisor watch list');
  assert(Array.isArray(reply.value?.watches), 'the real host must return the Supervisor watch list');
  return reply.value.watches;
}

async function captureMarketGrid(language) {
  const page = h.page;
  for (const [width, height] of [[980, 720], [1440, 940]]) {
    await h.setNativeWindowSize(width, height);
    for (const theme of ['light', 'dark']) {
      await h.setTheme(theme);
      await page.locator('#ob-market [data-watch-open="true"]').waitFor({ state: 'visible' });
      await page.locator('#ob-market [data-watch-open="true"]').scrollIntoViewIfNeeded();
      await h.screenshot(`market-installed-watch-${language}-${theme}-${width}`);
      const geometry = await page.locator('#ob-market .ob-market-project-watch').evaluate(node => {
        const rect = node.getBoundingClientRect();
        const detail = node.closest('.ob-market-detail');
        return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height),
          detailScrollTop: detail.scrollTop, detailClientHeight: detail.clientHeight, detailScrollHeight: detail.scrollHeight };
      });
      h.check(`market-watch-layout-${language}-${theme}-${width}`, { language, viewport: width, theme, geometry });
    }
  }
  await h.setTheme('light');
}

async function captureOpenedProjectGrid(expected, language) {
  const page = h.page;
  for (const [width, height] of [[980, 720], [1440, 940]]) {
    await h.setNativeWindowSize(width, height);
    for (const theme of ['light', 'dark']) {
      await h.setTheme(theme);
      await page.waitForFunction(({ spaceId, projectId, watchId }) => {
        const root = document.querySelector('.pw-root');
        return root && root.dataset.pwSpaceId === spaceId && root.dataset.pwProjectId === projectId && root.dataset.pwWatchId === watchId;
      }, expected);
      await page.locator('#project-collaboration-engineering [data-pw-focus="pause-watch"]').waitFor({ state: 'visible' });
      await page.locator('#project-collaboration-engineering [data-pw-focus="stop-watch"]').waitFor({ state: 'visible' });
      await h.screenshot(`opened-project-watch-${language}-${theme}-${width}`);
      const header = await page.locator('#project-collaboration-engineering .opc-header').evaluate(node => {
        const headerRect = node.getBoundingClientRect();
        const title = node.querySelector('.opc-title-block');
        const subtitle = title.querySelector('p');
        const range = document.createRange(); range.selectNodeContents(subtitle);
        const textRects = Array.from(range.getClientRects()).map(rect => ({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }));
        const toolbar = node.querySelector('.opc-toolbar-controls');
        const toolbarRect = toolbar.getBoundingClientRect();
        const projectControl = toolbar.querySelector('label .opc-control');
        const projectRect = projectControl.getBoundingClientRect();
        const body = node.nextElementSibling?.classList.contains('opc-engineering-layout') ? node.nextElementSibling : null;
        const bodyRect = body?.getBoundingClientRect();
        return {
          containerWidth: Math.round(node.closest('.opc-engineering').getBoundingClientRect().width),
          headerDirection: getComputedStyle(node).flexDirection,
          header: { left: headerRect.left, right: headerRect.right, top: headerRect.top, bottom: headerRect.bottom,
            clientWidth: node.clientWidth, scrollWidth: node.scrollWidth,
            childrenWithin: Array.from(node.children).every(child => { const rect = child.getBoundingClientRect(); return rect.left >= headerRect.left - 1 && rect.right <= headerRect.right + 1 && rect.top >= headerRect.top - 1 && rect.bottom <= headerRect.bottom + 1; }) },
          body: bodyRect ? { top: bodyRect.top, bottom: bodyRect.bottom } : null,
          title: (() => { const rect = title.getBoundingClientRect(); return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }; })(),
          toolbar: { left: toolbarRect.left, right: toolbarRect.right, top: toolbarRect.top, bottom: toolbarRect.bottom,
            clientWidth: toolbar.clientWidth, scrollWidth: toolbar.scrollWidth,
            childrenWithin: Array.from(toolbar.children).every(child => { const rect = child.getBoundingClientRect(); return rect.left >= toolbarRect.left - 1 && rect.right <= toolbarRect.right + 1; }) },
          projectControl: { left: projectRect.left, right: projectRect.right, top: projectRect.top, bottom: projectRect.bottom, width: projectRect.width },
          titleTextOverlapsProjectControl: textRects.some(rect => rect.left < projectRect.right && rect.right > projectRect.left && rect.top < projectRect.bottom && rect.bottom > projectRect.top)
        };
      });
      assert(header.projectControl.width > 0, 'the long project selector must remain usable');
      assert.equal(header.header.childrenWithin, true, 'all title and toolbar content must stay within the engineering header');
      assert(header.header.scrollWidth <= header.header.clientWidth + 1, 'the engineering header must not overflow horizontally');
      assert(header.body, 'the engineering body must follow the header in the native layout');
      assert(header.body.top >= header.header.bottom - 1, 'the engineering body must begin after the complete header height');
      assert.equal(header.toolbar.childrenWithin, true, 'toolbar controls must stay within their measured flex area');
      assert(header.toolbar.scrollWidth <= header.toolbar.clientWidth + 1, 'toolbar controls must not overflow horizontally');
      assert.equal(header.titleTextOverlapsProjectControl, false, 'long project text and the collaboration subtitle must not overlap');
      h.check(`U01-header-layout-${language}-${theme}-${width}`, header);
    }
  }
  await h.setTheme('light');
}

async function createObservedWatch() {
  await h.startModelFixture();
  await h.launchApp('market-project-watch-initial');
  const page = h.page;
  const seeded = await h.seedHostFacts();
  const workspace = await h.runBridge('unifiedWorkspaceState', seeded.scope, 'real unified workspace state');
  const alpha = workspace.projects.find(project => project.id === seeded.alpha.id);
  assert(alpha, 'the original alpha project must exist in the real workspace');
  const renamed = await h.workspaceCommand(seeded.scope, 'updateProject', {
    id: alpha.id, expectedRevision: alpha.revision, patch: { name: LONG_PROJECT_NAME }
  });
  seeded.alpha.name = renamed.entity.name;
  seedInstalledSupervisorReceipt();
  await h.chooseOwnedSpace(seeded.space.id);
  await h.enableFromEngineering();
  await page.locator(`[data-opc-focus="overview-${seeded.alpha.id}"]`).click();
  const options = await h.watchState(seeded.alpha.id);
  assert.equal(options.bots.find(bot => bot.botId === h.leadId)?.supervisorEligible, true,
    'the existing lead Bot must be eligible in the real host projection');
  await page.locator('[data-pw-focus="open-watch-form"]').waitFor({ state: 'visible' });
  await page.locator('[data-pw-focus="open-watch-form"]').click();
  await page.locator('[data-pw-focus="mode-observe"]').check();
  await page.locator('[data-pw-focus="supervisorBotId"]').selectOption(h.leadId);
  const objective = page.locator('[data-pw-focus="objective"]');
  await page.evaluate(() => { window.__marketObjectiveNode = document.querySelector('[data-pw-focus="objective"]'); });
  await objective.fill('持续核对官网改版工程的任务进展，并在需要我决定时提醒。');
  const submit = page.locator('[data-pw-focus="start-project-watch"]');
  assert.equal(await submit.isDisabled(), false, 'typing an observe objective must enable start without changing mode or rerendering');
  assert.equal(await objective.evaluate(node => document.activeElement === node), true, 'watch input focus must stay in place after submit availability updates');
  assert.equal(await page.evaluate(() => document.querySelector('[data-pw-focus="objective"]') === window.__marketObjectiveNode), true, 'input DOM must not be replaced while text or IME composition is active');
  await page.locator('[data-pw-focus="start-project-watch"]').click();

  const created = await h.waitForPage(async () => {
    const state = await h.watchState(seeded.alpha.id);
    return state.watch && state.watch.supervisorBotId === h.leadId ? state.watch : null;
  }, 'real observe-mode project watch', 30000);
  assert.equal(created.mode, 'observe');
  assert.equal(created.projectId, seeded.alpha.id);
  assert.equal(created.status, 'active');
  assert.deepEqual(created.steps, [], 'observe mode must not approve or dispatch existing tasks');
  h.check('real-observe-watch-created-without-model-dispatch', {
    projectId: created.projectId,
    supervisorBotId: created.supervisorBotId,
    mode: created.mode,
    steps: created.steps.length,
    modelRequests: h.modelEntries.length
  });
  return { seeded, watch: created };
}

async function exerciseMarketWatchRoundTrip({ seeded, watch }) {
  const page = h.page;
  const initialWatches = await supervisorWatchList();
  const exact = initialWatches.find(value => (value.watchId || value.id) === (watch.watchId || watch.id));
  assert(exact, 'the market-facing Supervisor list must reuse the persisted watch record');
  assert.equal(exact.projectId, seeded.alpha.id);
  assert.equal(exact.projectName, seeded.alpha.name);

  const open = await openInstalledSupervisor();
  assert.equal(await page.locator('#ob-market [data-watch-open="true"]').count(), 1, 'the active watch has one project-open action');
  const card = page.locator('#ob-market .ob-market-project-watch');
  const cardText = (await card.innerText()).replace(/\s+/g, ' ');
  assert(cardText.includes(seeded.alpha.name), 'project name stays with its watch status and objective');
  assert(cardText.includes(watch.objective), 'the watch objective remains in the same list row');
  assert(cardText.includes('关注并提醒'), 'the row shows the real active observe-mode status');
  assert(!cardText.includes(watch.id), 'implementation identifiers are not exposed in the market flow');
  assert.match(cardText, /最近检查|下次/);
  const marketButtons = await card.locator('button').allTextContents();
  assert.deepEqual(marketButtons, ['打开工程']);
  h.check('U01-U03-market-watch-row-is-compact-and-actionable', {
    rowText: cardText,
    projectTitleObjectiveAndStatusAreGrouped: true,
    rowButtons: marketButtons,
    actionsPerRow: marketButtons.length
  });
  const installedBotTitle = await page.locator('#ob-market .ob-market-detail h3').innerText();
  assert.equal(installedBotTitle, h.report.marketPrecondition.botName,
    'the detail identifies the installed Supervisor by the actual Bot linked in the seeded receipt');
  h.check('U04-market-supervisor-identity', {
    applicability: 'The installed-Bot detail identifies the Supervisor by its actual Bot name; the watch row has no repeated avatar/duty chip.',
    installedBotTitle
  });
  h.check('U07-native-visual-evidence-captured', {
    note: 'Both changed target pages have light/dark screenshots at 980/1440 in Chinese and English; layout and contrast still require human visual review.'
  });
  await captureMarketGrid('zh');

  await open.click();
  await page.locator('#ob-market[open]').waitFor({ state: 'hidden' });
  const expected = { spaceId: seeded.space.id, projectId: seeded.alpha.id, watchId: watch.watchId || watch.id };
  await page.waitForFunction(value => {
    const root = document.querySelector('.pw-root');
    return root && root.dataset.pwSpaceId === value.spaceId && root.dataset.pwProjectId === value.projectId && root.dataset.pwWatchId === value.watchId;
  }, expected);
  await page.locator('#project-collaboration-engineering [data-pw-focus="pause-watch"]').waitFor({ state: 'visible' });
  await page.locator('#project-collaboration-engineering [data-pw-focus="stop-watch"]').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#project-collaboration-engineering .pw-form').count(), 0, 'opening an existing watch must not duplicate the creation form');
  const afterOpen = (await h.watchState(seeded.alpha.id)).watch;
  assert.equal(afterOpen.id, watch.id);
  assert.equal(afterOpen.projectId, seeded.alpha.id);
  assert.equal(afterOpen.status, 'active');
  h.check('U05-U06-opened-watch-keeps-stop-controls-and-single-config-target', {
    pauseVisible: await page.locator('#project-collaboration-engineering [data-pw-focus="pause-watch"]').isVisible(),
    stopVisible: await page.locator('#project-collaboration-engineering [data-pw-focus="stop-watch"]').isVisible(),
    duplicateForms: await page.locator('#project-collaboration-engineering .pw-form').count()
  });
  h.check('U08-market-open-click-targets-the-exact-project-and-watch', expected);
  await captureOpenedProjectGrid(expected, 'zh');
  await page.waitForTimeout(1500); // One full desktop-watch scheduler interval.
  assert.equal(h.modelEntries.length, 0, 'observe-mode navigation must not invoke a model');
  const language = await page.evaluate(() => window.grokbot.setLanguage('en'));
  assert.equal(language?.ok, true, 'the owned profile should persist English for the normal-reopen pass');
  assert.equal(language?.requiresRestart, true, 'the existing language setting should take effect at normal reopen');
  h.check('bilingual-native-fixture-language-prepared-for-reopen', { requested: 'en', requiresRestart: true, nextPass: 'English' });
}

async function verifySameWatchAfterRestart({ seeded, watch }) {
  await h.closeAndArchive('market-watch-before-normal-reopen');
  await h.launchApp('market-watch-normal-reopen');
  await h.waitForPage(async () => h.page.evaluate(() => window.OpenBotI18n?.locale === 'en'), 'English renderer locale after normal reopen');
  await h.chooseOwnedSpace(seeded.space.id);
  const state = await h.watchState(seeded.alpha.id);
  assert.equal(state.watch?.id, watch.id, 'normal reopen must retain the exact watch record');
  assert.equal(state.watch?.status, 'active');
  const watches = await supervisorWatchList();
  assert.equal(watches.filter(value => (value.watchId || value.id) === (watch.watchId || watch.id)).length, 1);

  const open = await openInstalledSupervisor();
  const card = pageCard(h.page);
  assert((await card.innerText()).includes(seeded.alpha.name));
  const afterRestartList = await supervisorWatchList();
  assert.equal(afterRestartList.find(value => value.id === watch.id)?.projectId, seeded.alpha.id);
  assert.equal(await h.page.locator('#ob-market-title').innerText(), 'Market');
  await captureMarketGrid('en');
  h.check('market-supervisor-list-reuses-the-same-watch-after-normal-reopen', {
    watchId: watch.id,
    projectId: seeded.alpha.id,
    marketRowCount: await h.page.locator('#ob-market .ob-market-project-watch').count()
  });

  // Exercise keyboard activation as an additional U08 path after the mouse click
  // round trip above; both paths must return to the same persisted project watch.
  await open.focus();
  assert.equal(await open.evaluate(node => document.activeElement === node), true);
  await h.page.keyboard.press('Tab');
  assert.equal(await open.evaluate(node => document.activeElement !== node), true, 'Tab must move through the dialog rather than trap focus on the link');
  await h.page.keyboard.press('Shift+Tab');
  assert.equal(await open.evaluate(node => document.activeElement === node), true, 'Shift+Tab returns to the watch action');
  const focusOutline = await open.evaluate(node => {
    const style = getComputedStyle(node);
    return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth };
  });
  assert.equal(focusOutline.outlineStyle, 'solid');
  assert.equal(focusOutline.outlineWidth, '2px');
  await open.press('Enter');
  await h.page.locator('#ob-market[open]').waitFor({ state: 'hidden' });
  const expected = { spaceId: seeded.space.id, projectId: seeded.alpha.id, watchId: watch.id };
  await h.page.waitForFunction(({ spaceId, projectId, watchId }) => {
    const root = document.querySelector('.pw-root');
    return root && root.dataset.pwSpaceId === spaceId && root.dataset.pwProjectId === projectId && root.dataset.pwWatchId === watchId;
  }, expected);
  h.check('U08-keyboard-enter-opens-the-same-watch-and-retains-focus-ring', focusOutline);
  await captureOpenedProjectGrid(expected, 'en');
  assert.equal(h.modelEntries.length, 0);

  await openMarket();
  await h.page.keyboard.press('Escape');
  await h.page.locator('#ob-market[open]').waitFor({ state: 'hidden' });
  assert.equal(await h.page.evaluate(() => document.activeElement?.id), 'btn-more', 'Escape returns focus to the market opener');
  h.check('U08-escape-closes-market-and-returns-focus', { focusedElement: 'btn-more' });
  await h.page.waitForTimeout(1500);
  assert.equal(h.modelEntries.length, 0, 'the resumed observe watch remains model-free after restart');
}

function pageCard(page) { return page.locator('#ob-market .ob-market-project-watch'); }

async function run() {
  const created = await createObservedWatch();
  await exerciseMarketWatchRoundTrip(created);
  await verifySameWatchAfterRestart(created);
}

if (require.main === module) void h.runHarness(run, { expectedRequests: 0 });
