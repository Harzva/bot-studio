'use strict';
// Production renderer in hidden headless Chromium with an in-memory bridge.
// It never launches Electron, signs in to GitHub, or calls a live provider.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const out = process.env.OPENBOT_GITHUB_EVIDENCE;
assert(out && path.isAbsolute(out) && path.resolve(out).startsWith(path.join(root, 'evidence') + path.sep),
  'Set OPENBOT_GITHUB_EVIDENCE to the isolated run evidence directory');
fs.mkdirSync(out, { recursive: true, mode: 0o700 });

const checks = [], screenshots = [], errors = [], externalRequests = [];
let browser, page;
const check = (name, condition) => { assert.ok(condition, name); checks.push(name); console.log('PASS ' + name); };

(async () => {
  browser = await chromium.launch({
    executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true
  });
  page = await browser.newPage({ viewport: { width: 1440, height: 940 }, colorScheme: 'light', reducedMotion: 'reduce' });
  page.setDefaultTimeout(10000);
  await page.route(/^https?:/, route => { externalRequests.push(route.request().url()); return route.abort(); });
  page.on('pageerror', error => errors.push(error.stack || error.message));
  await page.addInitScript(() => {
    const noop = () => {};
    const makeBot = (id, name) => ({ id, name, avatar: 'pal-sprout', color: '#5b8cff', model: 'fixture',
      persona: '', temperature: 0.7, messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] },
      executionLocation: 'local', local: true });
    const fixture = {
      state: { version: 4, activeId: 'bot-a', primaryBotId: 'bot-a', view: 'chat', showProgress: true,
        showBotInteractions: false, bots: [makeBot('bot-a', 'Bot A'), makeBot('bot-b', 'Bot B')], shared: { files: [], skills: [] } },
      requests: [], polls: 0, authMode: 'pending', authSequence: 0, configured: false, paired: false, metadataReady: false, ready: false, needsStatusReady: false,
      connections: [], grants: [], deviceId: 'fixture-device-a', cleanupFailures: 0, failNextStatus: false,
      mobileWebStatusCalls: 0, mobileWebActions: [],
      phase() { return !this.configured ? 'unconfigured' : !this.paired ? 'configured' : 'paired'; },
      status() { return { ok: true, configured: this.configured, paired: this.paired, metadataReady: this.metadataReady, ready: this.ready,
        phase: this.phase(), deviceId: this.deviceId, fault: '', connections: this.connections.map(item => ({ ...item })),
        grants: this.grants.map(item => ({ ...item, actions: [...item.actions], activation: item.activation.map(entry => ({ ...entry })) })) }; }
    };
    const allowed = {
      status: [], setup: [], audit: [], openGitHub: [], manageGitHub: [],
      begin: ['label'], poll: ['authorizationId'], cancel: ['authorizationId'], registerBot: ['botId'],
      grant: ['botId', 'connectionId', 'actions'], revoke: ['botId', 'connectionId'],
      activate: ['botId', 'connectionId', 'action', 'grantRevision'], disconnect: ['connectionId'],
      cleanup: ['connectionId'], pruneAudit: ['throughId']
    };
    const connectedProjection = () => fixture.connections.find(item => item.status === 'connected') || null;
    const action = async request => {
      fixture.requests.push(JSON.parse(JSON.stringify(request)));
      if (!request || !allowed[request.action]) return { ok: false, code: 'BROKER_INVALID', message: 'RAW_BACKEND_SECRET_SENTINEL' };
      const input = request.input || {};
      if (Object.keys(input).some(key => !allowed[request.action].includes(key))) {
        return { ok: false, code: 'BROKER_INVALID', message: 'RAW_BACKEND_SECRET_SENTINEL' };
      }
      switch (request.action) {
        case 'status':
          if (fixture.failNextStatus) { fixture.failNextStatus = false; return { ok: false, code: 'BROKER_UNAVAILABLE', message: 'RAW_BACKEND_SECRET_SENTINEL' }; }
          if (fixture.needsStatusReady) { fixture.needsStatusReady = false; fixture.paired = true; fixture.metadataReady = true; fixture.ready = true; }
          return fixture.status();
        case 'setup': fixture.configured = true; fixture.paired = false; fixture.metadataReady = false; fixture.ready = false; fixture.needsStatusReady = true; return { ok: true, ...fixture.status() };
        case 'begin': fixture.authSequence += 1; fixture.authMode = 'pending';
          return { ok: true, authorizationId: 'fixture-auth-' + fixture.authSequence, userCode: 'ABCD-EFGH',
            verificationUri: 'https://github.com/login/device', expiresAt: Date.now() + 120000, pollAfterMs: 1500, status: 'pending' };
        case 'poll':
          fixture.polls += 1;
          if (fixture.authMode !== 'connected') return { ok: true, status: 'pending', pollAfterMs: 1500 };
          if (!connectedProjection()) fixture.connections = [{ id: 'github-account-a', providerId: 'github', label: 'Harzva', login: 'harzva',
            accountId: 'acct-fixture', status: 'connected', scopes: ['read:user'], authType: 'device' }];
          return { ok: true, status: 'connected', connection: connectedProjection() };
        case 'cancel': return { ok: true, status: 'canceled' };
        case 'openGitHub': return { ok: true };
        case 'manageGitHub': return { ok: true };
        case 'registerBot': return { ok: true, deviceId: fixture.deviceId, botId: input.botId };
        case 'grant': {
          const grant = { deviceId: fixture.deviceId, botId: input.botId, connectionId: input.connectionId,
            actions: input.actions.slice(), revision: fixture.grants.length + 1,
            activation: input.actions.map(actionId => ({ action: actionId, status: 'pending' })) };
          fixture.grants = fixture.grants.filter(item => item.botId !== input.botId || item.connectionId !== input.connectionId);
          fixture.grants.push(grant);
          return { ok: true, grant: { ...grant, actions: [...grant.actions], activation: grant.activation.map(item => ({ ...item })) } };
        }
        case 'activate': {
          const grant = fixture.grants.find(item => item.botId === input.botId && item.connectionId === input.connectionId);
          if (!grant || grant.revision !== input.grantRevision || !grant.actions.includes(input.action)) return { ok: false, code: 'BROKER_DENIED' };
          const activation = grant.activation.find(item => item.action === input.action);
          if (activation) activation.status = 'reactivated';
          return { ok: true, deviceId: fixture.deviceId, botId: input.botId, connectionId: input.connectionId,
            action: input.action, grantRevision: input.grantRevision };
        }
        case 'revoke': fixture.grants = fixture.grants.filter(item => item.botId !== input.botId || item.connectionId !== input.connectionId); return { ok: true };
        case 'disconnect': {
          const item = fixture.connections.find(connection => connection.id === input.connectionId);
          if (item) item.status = 'disconnected_cleanup_pending';
          fixture.grants = fixture.grants.filter(grant => grant.connectionId !== input.connectionId);
          return { ok: true, providerRevoked: false, cleanupPending: true, connection: item && { ...item } };
        }
        case 'cleanup': {
          if (fixture.cleanupFailures > 0) { fixture.cleanupFailures -= 1; return { ok: false, code: 'BROKER_UNAVAILABLE', message: 'RAW_BACKEND_SECRET_SENTINEL' }; }
          const item = fixture.connections.find(connection => connection.id === input.connectionId);
          if (item) item.status = 'disconnected';
          return { ok: true, providerRevoked: false, cleanupPending: false, connection: item && { ...item } };
        }
        case 'audit': return { ok: true, entries: [] };
        case 'pruneAudit': return { ok: true };
        default: return { ok: false, code: 'BROKER_INVALID' };
      }
    };
    const executors = [{ id: 'dsh', name: 'DeepSeek Harness', authentication: 'api-config' },
      { id: 'agent:codex', name: 'Codex' }, { id: 'agent:kimi', name: 'Kimi' }, { id: 'agent:gemini', name: 'Gemini' }].map(item => ({ ...item, available: true }));
    window.__fixture = fixture;
    window.grokbot = {
      isDesktop: true,superbotStatus:async()=>({enabled:false}),superbotSetEnabled:async()=>({enabled:false}), info: async () => ({ version: 'fixture' }), loadState: async () => fixture.state,
      saveState: async next => { Object.assign(fixture.state, next); return { ok: true }; },
      nodeRouteAction: async () => ({ok:true,bindings:[],preferLan:false}),
      ownerServicesAction: async () => ({ok:true,recipients:[],grants:[],inbox:[],policies:[]}),
      getConfig: async () => ({ hasKey: false, profiles: [], model: 'fixture' }), channelStatus: async () => ({}),
      listTasks: async () => ({ ok: true, tasks: [] }), listAgents: async () => ({ ok: true, agents: [] }),
      listCreationExecutors: async () => ({ ok: true, defaultExecutorId: 'dsh', executors }),
      mobileWebStatus: async () => {
        fixture.mobileWebStatusCalls += 1;
        return { ok: true, enabled: false, running: false, origin: '', address: '',
          addresses: [{ address: '192.168.4.10', label: 'en0 · 192.168.4.10' }],
          bots: fixture.state.bots.map(bot => ({ id: bot.id, name: bot.name })), devices: [],
          certificate: { fingerprint: '', expiresAt: null }, error: '' };
      },
      mobileWebAction: async request => { fixture.mobileWebActions.push(JSON.parse(JSON.stringify(request))); return { ok: false, error: 'Unexpected mobile-web action in this review' }; },
      appConnectionsAction: action, onDelta: noop, onDone: noop, onError: noop, onStatus: noop,
      onChannelStatus: noop, onChannelMessage: noop, onTaskUpdate: noop
    };
  });
  await page.goto(pathToFileURL(path.join(root, 'renderer/index.html')).href);
  await page.locator('#chat-input').waitFor();
  await page.locator('#btn-settings').click();
  await page.locator('#set-tab-apps').click();
  const card = page.locator('.apps-grid [data-app="github"]');
  const mobileCard = page.locator('#mobile-web-section');
  await page.waitForFunction(() => document.querySelector('[data-testid="github-service-state"]')?.dataset.state === 'setup');
  await page.waitForFunction(() => document.querySelector('#mobile-web-section #mwb-state')?.textContent === '已关闭' &&
    document.querySelector('#mobile-web-section #mwb-start')?.disabled === false);
  check('unconfigured service is explicit and does not show an account', await card.locator('[data-testid="app-account-bubble"]').count() === 0 &&
    (await page.locator('[data-testid="github-service-message"]').innerText()).includes('尚未配置'));
  const initialCoexistence = await page.evaluate(() => {
    const mobile = document.querySelector('#mobile-web-section');
    const github = document.querySelector('.apps-grid [data-app="github"]');
    if (!mobile || !github) return null;
    const a = mobile.getBoundingClientRect(), b = github.getBoundingClientRect();
    const overlaps = a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    return { mobileVisible: getComputedStyle(mobile).display !== 'none', githubVisible: getComputedStyle(github).display !== 'none',
      overlaps, mobileState: mobile.querySelector('#mwb-state')?.textContent || '', startDisabled: mobile.querySelector('#mwb-start')?.disabled,
      mobileActions: __fixture.mobileWebActions.length, mobileStatusCalls: __fixture.mobileWebStatusCalls };
  });
  check('mobile access and GitHub cards mount independently with mobile access off', initialCoexistence && initialCoexistence.mobileVisible &&
    initialCoexistence.githubVisible && !initialCoexistence.overlaps && initialCoexistence.mobileState === '已关闭' &&
    initialCoexistence.startDisabled === false && initialCoexistence.mobileActions === 0 && initialCoexistence.mobileStatusCalls === 1);
  await mobileCard.screenshot({ path: path.join(out, '06-mobile-web-light-default.png') }); screenshots.push('06-mobile-web-light-default.png');
  await card.screenshot({ path: path.join(out, '07-github-card-light-unconfigured.png') }); screenshots.push('07-github-card-light-unconfigured.png');
  await page.screenshot({ path: path.join(out, '01-unconfigured-light-desktop.png') }); screenshots.push('01-unconfigured-light-desktop.png');

  await page.locator('[data-testid="github-openbao-setup"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="github-service-state"]')?.dataset.state === 'ready');
  check('secure setup requires no credential fields and waits for a fresh ready status',
    await page.locator('[data-testid="github-openbao-setup"]').isHidden() && await page.locator('[data-app="github"] input').count() === 0);

  const accountList = card.locator('[data-testid="app-account-list"]');
  if (!(await accountList.getAttribute('open'))) await accountList.locator('summary').click();
  await card.locator('[data-testid="app-account-add"]').click();
  await page.locator('[data-testid="github-user-code"]').waitFor();
  check('device authorization exposes only a synthetic user code and fixed GitHub action',
    await page.locator('[data-testid="github-user-code"]').innerText() === 'ABCD-EFGH' && await page.locator('[data-testid="github-open-device"]').isEnabled());
  await page.setViewportSize({ width: 390, height: 760 });
  const narrowDialog = await page.locator('[data-testid="github-connection-dialog"]').boundingBox();
  check('device code dialog fits a 390px viewport', narrowDialog && narrowDialog.x >= 0 && narrowDialog.width <= 390 && narrowDialog.x + narrowDialog.width <= 390 && narrowDialog.height <= 760);
  await page.screenshot({ path: path.join(out, '02-device-code-narrow-light.png') }); screenshots.push('02-device-code-narrow-light.png');
  await page.locator('[data-testid="github-open-device"]').click();
  check('opening GitHub uses the fixed bridge action without an external renderer request', await page.evaluate(() => __fixture.requests.some(item => item.action === 'openGitHub')));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(100);
  const escapeState = await page.evaluate(() => ({ open: document.querySelector('[data-testid="github-connection-dialog"]').open,
    requests: __fixture.requests.map(item => item.action), active: document.activeElement?.getAttribute('data-testid') || '' }));
  check('Escape closes device authorization (' + JSON.stringify(escapeState) + ')', !escapeState.open);
  await page.waitForFunction(() => __fixture.requests.some(item => item.action === 'cancel'));
  const pollsBeforeWait = await page.evaluate(() => __fixture.polls);
  await page.waitForTimeout(1650);
  check('closing device authorization cancels it and stops future polling', await page.evaluate(() => __fixture.requests.filter(item => item.action === 'cancel').length === 1 && __fixture.polls === 0 && __fixture.polls === 0) && pollsBeforeWait === 0);
  const narrowCards = await page.evaluate(() => {
    const mobile = document.querySelector('#mobile-web-section'), github = document.querySelector('.apps-grid [data-app="github"]');
    const grid = document.querySelector('#set-panel-apps .apps-grid');
    if (!mobile || !github || !grid) return null;
    const box = node => { const r = node.getBoundingClientRect(); return { x: r.x, width: r.width, right: r.right }; };
    return { viewportWidth: innerWidth, mobile: box(mobile), github: box(github), columns: getComputedStyle(grid).gridTemplateColumns };
  });
  check('mobile access and GitHub cards fit the 390px layout', narrowCards && narrowCards.viewportWidth === 390 &&
    narrowCards.mobile.x >= 0 && narrowCards.mobile.right <= 390 && narrowCards.github.x >= 0 && narrowCards.github.right <= 390 &&
    narrowCards.columns.split(' ').length === 1);
  await mobileCard.screenshot({ path: path.join(out, '08-mobile-web-narrow-light.png') }); screenshots.push('08-mobile-web-narrow-light.png');
  await card.screenshot({ path: path.join(out, '09-github-card-narrow-light.png') }); screenshots.push('09-github-card-narrow-light.png');

  await card.locator('[data-testid="app-account-add"]').click();
  await page.locator('[data-testid="github-user-code"]').waitFor();
  await page.evaluate(() => { __fixture.authMode = 'connected'; });
  await page.waitForFunction(() => __fixture.requests.filter(item => item.action === 'poll').length > 0 &&
    document.querySelector('[data-app="github"] [data-testid="app-account-bubble"]'));
  check('successful device authorization adds one connected GitHub projection', await card.locator('[data-testid="app-account-bubble"]').count() === 1 &&
    (await card.innerText()).includes('@harzva'));
  await page.setViewportSize({ width: 1440, height: 940 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await mobileCard.screenshot({ path: path.join(out, '10-mobile-web-dark-default.png') }); screenshots.push('10-mobile-web-dark-default.png');
  await card.screenshot({ path: path.join(out, '11-github-card-dark-connected.png') }); screenshots.push('11-github-card-dark-connected.png');
  await card.locator('[data-testid="app-account-bubble"]').click();
  await card.locator('[data-testid="app-account-manage"]').click();
  await page.locator('[data-testid="github-bot-select"]').waitFor();
  check('permissions start with the active local Bot and both read-only actions unselected', await page.locator('[data-testid="github-bot-select"]').inputValue() === 'bot-a' &&
    !await page.locator('[data-testid="github-action-profile"]').isChecked() && !await page.locator('[data-testid="github-action-repos"]').isChecked());
  await page.screenshot({ path: path.join(out, '03-permissions-bot-a-dark.png') }); screenshots.push('03-permissions-bot-a-dark.png');
  await page.locator('[data-testid="github-action-profile"]').check();
  await page.locator('[data-testid="github-grant-enable"]').click();
  await page.waitForFunction(() => __fixture.grants.some(grant => grant.botId === 'bot-a' && grant.actions.includes('github.profile.read') &&
    grant.activation.some(item => item.action === 'github.profile.read' && item.status === 'reactivated')));
  check('Bot A receives only the selected profile read action', await page.evaluate(() => __fixture.grants.length === 1 &&
    __fixture.grants[0].botId === 'bot-a' && JSON.stringify(__fixture.grants[0].actions) === '["github.profile.read"]'));
  await page.screenshot({ path: path.join(out, '03a-bot-a-profile-enabled-dark.png') }); screenshots.push('03a-bot-a-profile-enabled-dark.png');
  await page.locator('[data-testid="github-bot-select"]').selectOption('bot-b');
  check('Bot B starts with independent empty permissions', !await page.locator('[data-testid="github-action-profile"]').isChecked() &&
    !await page.locator('[data-testid="github-action-repos"]').isChecked());
  await page.locator('[data-testid="github-action-repos"]').check();
  await page.locator('[data-testid="github-grant-enable"]').click();
  await page.waitForFunction(() => __fixture.grants.some(grant => grant.botId === 'bot-b' && grant.actions.includes('github.repos.list') &&
    grant.activation.some(item => item.action === 'github.repos.list' && item.status === 'reactivated')));
  check('Bot B receives only public repository listing permission', await page.evaluate(() => {
    const a = __fixture.grants.find(grant => grant.botId === 'bot-a');
    const b = __fixture.grants.find(grant => grant.botId === 'bot-b');
    return __fixture.grants.length === 2 && a.actions.join(',') === 'github.profile.read' && b.actions.join(',') === 'github.repos.list';
  }));
  await page.screenshot({ path: path.join(out, '03b-bot-b-public-repos-enabled-dark.png') }); screenshots.push('03b-bot-b-public-repos-enabled-dark.png');

  const activatesBeforeRestart = await page.evaluate(() => __fixture.requests.filter(item => item.action === 'activate').length);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('[data-testid="github-connection-dialog"]').open);
  await page.evaluate(() => { const grant = __fixture.grants.find(item => item.botId === 'bot-b'); grant.activation[0].status = 'pending'; });
  await page.locator('[data-testid="github-refresh-status"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="github-service-state"]')?.dataset.state === 'ready');
  check('refreshing a pending grant does not automatically reactivate it', await page.evaluate(() => __fixture.requests.filter(item => item.action === 'activate').length) === activatesBeforeRestart);
  await card.locator('[data-testid="app-account-bubble"]').click();
  await card.locator('[data-testid="app-account-manage"]').click();
  await page.locator('[data-testid="github-bot-select"]').selectOption('bot-b');
  await page.waitForFunction(() => !document.querySelector('[data-testid="github-activate-pending"]').hidden);
  check('pending activation needs an explicit owner confirmation', await page.locator('[data-testid="github-activate-pending"]').isEnabled());
  await page.locator('[data-testid="github-activate-pending"]').click();
  await page.waitForFunction(() => __fixture.requests.filter(item => item.action === 'activate').length > 2);
  check('explicit confirmation activates only Bot B public repository listing', await page.evaluate(() => {
    const latest = __fixture.requests.filter(item => item.action === 'activate').at(-1);
    return latest.input.botId === 'bot-b' && latest.input.action === 'github.repos.list' && Number.isSafeInteger(latest.input.grantRevision);
  }));

  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('[data-testid="github-connection-dialog"]').open);
  await page.evaluate(() => { __fixture.ready = false; __fixture.paired = true; __fixture.metadataReady = true; });
  await page.locator('[data-testid="github-refresh-status"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="github-service-state"]')?.dataset.state === 'unavailable');
  check('metadata stays visible during backend outage without a green connected badge', await card.locator('[data-testid="app-account-bubble"]').count() === 1 &&
    !(await card.evaluate(node => node.classList.contains('is-connected'))) && await card.locator('.apps-status').getAttribute('data-state') !== 'connected');
  await page.screenshot({ path: path.join(out, '04-metadata-ready-backend-outage-dark.png') }); screenshots.push('04-metadata-ready-backend-outage-dark.png');
  await card.locator('[data-testid="app-account-bubble"]').click();
  await card.locator('[data-testid="app-account-manage"]').click();
  await page.locator('[data-testid="github-bot-select"]').selectOption('bot-b');
  check('backend outage pauses positive permissions but leaves owner revocation enabled',
    await page.locator('[data-testid="github-action-repos"]').isDisabled() && await page.locator('[data-testid="github-grant-enable"]').isDisabled() &&
    await page.locator('[data-testid="github-revoke-grant"]').isEnabled());
  await page.locator('[data-testid="github-revoke-grant"]').click();
  await page.waitForFunction(() => !__fixture.grants.some(grant => grant.botId === 'bot-b'));
  check('Bot B can be revoked during backend outage while Bot A stays authorized', await page.evaluate(() => __fixture.grants.length === 1 &&
    __fixture.grants[0].botId === 'bot-a' && __fixture.grants[0].actions.join(',') === 'github.profile.read'));

  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('[data-testid="github-connection-dialog"]').open);
  await page.evaluate(() => { __fixture.ready = true; __fixture.connections[0].status = 'reconnect_required'; });
  await page.locator('[data-testid="github-refresh-status"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="github-manage-authorization"]')?.hidden === false);
  check('provider revocation is reported separately and offers GitHub authorization management',
    await page.locator('[data-testid="github-manage-authorization"]').isVisible());
  await page.locator('[data-testid="github-manage-authorization"]').click();
  check('GitHub management stays on the fixed bridge action', await page.evaluate(() => __fixture.requests.some(item => item.action === 'manageGitHub')));

  await page.evaluate(() => { __fixture.connections[0].status = 'connected'; });
  await page.locator('[data-testid="github-refresh-status"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="github-service-state"]')?.dataset.state === 'ready');
  await page.evaluate(() => { __fixture.cleanupFailures = 1; __fixture.ready = false; __fixture.paired = true; __fixture.metadataReady = true; });
  await page.locator('[data-testid="github-refresh-status"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="github-service-state"]')?.dataset.state === 'unavailable');
  await card.locator('[data-testid="app-account-bubble"]').click();
  await card.locator('[data-testid="app-account-manage"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="github-disconnect"]')?.disabled === false);
  check('owner can disconnect while backend is unavailable, with cleanup kept separate', await page.locator('[data-testid="github-action-profile"]').isDisabled() &&
    await page.locator('[data-testid="github-disconnect"]').isEnabled());
  await page.locator('[data-testid="github-disconnect"]').click();
  await page.waitForFunction(() => __fixture.requests.some(item => item.action === 'disconnect') &&
    __fixture.requests.some(item => item.action === 'cleanup'));
  await page.waitForFunction(() => document.querySelector('[data-testid="github-disconnect"]')?.innerText.includes('重试本机清理'));
  check('failed local cleanup remains visible and does not claim a connected state', await card.locator('[data-testid="app-account-bubble"]').count() === 1 &&
    await card.locator('.apps-status').getAttribute('data-state') !== 'connected' && (await page.locator('[data-testid="github-service-message"]').innerText()).includes('暂不可用'));
  const disconnectsBeforeRetry = await page.evaluate(() => __fixture.requests.filter(item => item.action === 'disconnect').length);
  await page.locator('[data-testid="github-disconnect"]').click();
  await page.waitForFunction(() => __fixture.connections[0].status === 'disconnected');
  check('retrying cleanup does not issue a second disconnect', await page.evaluate(() => __fixture.requests.filter(item => item.action === 'disconnect').length) === disconnectsBeforeRetry);

  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('[data-testid="github-connection-dialog"]').open);
  await page.evaluate(() => {
    __fixture.connections = [{ id: 'github-account-a', providerId: 'github', label: 'Harzva', login: 'harzva', accountId: 'acct-fixture',
      status: 'connected', scopes: ['read:user'], authType: 'device' }];
    __fixture.ready = false; __fixture.paired = false; __fixture.metadataReady = false;
  });
  await page.locator('[data-testid="github-refresh-status"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="github-service-state"]')?.dataset.state === 'unavailable');
  check('service outage hides connection bubbles instead of showing stale green status', await card.locator('[data-testid="app-account-bubble"]').count() === 0 &&
    (await page.locator('[data-testid="github-service-message"]').innerText()).includes('暂不可用'));
  await page.screenshot({ path: path.join(out, '05-service-outage-dark.png') }); screenshots.push('05-service-outage-dark.png');

  await page.evaluate(() => { __fixture.failNextStatus = true; });
  await page.locator('[data-testid="github-refresh-status"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="github-service-state"]')?.dataset.state === 'error');
  check('fixed broker errors never expose raw backend messages', !(await page.locator('#set-panel-apps').innerText()).includes('RAW_BACKEND_SECRET_SENTINEL'));
  const invalidRequests = await page.evaluate(() => __fixture.requests.filter(request => {
    const keys = Object.keys(request).sort().join(',');
    return keys !== 'action' && keys !== 'action,input';
  }).length);
  check('every renderer bridge request uses only the action and optional input envelope', invalidRequests === 0);
  check('no external requests or renderer errors; GitHub flow leaves mobile access off', externalRequests.length === 0 && errors.length === 0 &&
    await page.evaluate(() => __fixture.mobileWebActions.length === 0 && document.querySelector('#mobile-web-section #mwb-state')?.textContent === '已关闭' &&
      document.querySelector('#mobile-web-section #mwb-stop')?.hidden === true));
  fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify({ ok: true, scope: 'production renderer in headless Chromium with synthetic in-memory bridges; no Electron, OAuth, local listener, or live service', checks, screenshots, errors, externalRequests,
    combinedUi: { initialCoexistence, narrowCards } }, null, 2) + '\n');
})().catch(async error => {
  console.error(error.stack || error);
  if (page) {
    try { await page.screenshot({ path: path.join(out, 'failure.png') }); } catch (_) {}
  }
  fs.writeFileSync(path.join(out, 'failure.json'), JSON.stringify({ ok: false, error: error.stack || String(error), checks, screenshots, errors, externalRequests }, null, 2) + '\n');
  process.exitCode = 1;
}).finally(async () => { if (browser) await browser.close(); });
