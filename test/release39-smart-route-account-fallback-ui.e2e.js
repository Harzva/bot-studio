'use strict';

// Source Electron UI journey using visible entry points and the real DOM.
// Account inventory and Smart Route use synthetic responses. The isolated
// profile performs no Codex sign-in, model run or account authorization.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { _electron } = require('playwright-core');
const { revealInspector } = require('./ui-helpers');

const repo = path.resolve(__dirname, '..');
const evidence = process.env.OPENBOT_UI_EVIDENCE;
assert(evidence && path.isAbsolute(evidence), 'OPENBOT_UI_EVIDENCE must be an absolute evidence directory');
fs.mkdirSync(evidence, { recursive: true, mode: 0o700 });
const profile = path.join(evidence, 'profile');
const home = path.join(evidence, 'home');
const temp = path.join(evidence, 'tmp');
for (const dir of [profile, home, temp]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const checks = [];
const screenshots = [];
const errors = [];
const report = { app: 'source Electron', scope: 'Smart Route account fallback with synthetic inventory and Smart Route bridge', checks, screenshots, errors };
function check(name, condition, detail) {
  assert.ok(condition, name + (detail ? ': ' + JSON.stringify(detail) : ''));
  checks.push({ name, detail: detail || null });
  console.log('PASS ' + name);
}

(async () => {
  const bin=path.join(temp,'bin');
  fs.mkdirSync(bin,{mode:0o700});
  if (process.env.OPENBOT_TEST_CODEX) fs.symlinkSync(fs.realpathSync(process.env.OPENBOT_TEST_CODEX),path.join(bin,'codex'));
  const env = { PATH:[bin,path.dirname(process.execPath),'/usr/bin','/bin','/usr/sbin','/sbin'].join(path.delimiter),LANG:'en_US.UTF-8',HOME:home,USERPROFILE:home,
    TMPDIR:temp,CODEX_HOME:path.join(home,'.codex'),CODEX_SQLITE_HOME:path.join(home,'.codex-db'),OPENBOT_ACCOUNT_URL:'',
    OWNED_ENCRYPTION_HOME:process.env.OWNED_ENCRYPTION_HOME||require('node:os').homedir(),
    OPENBOT_USERDATA:profile,OPENBOT_DISABLE_BG_DISCOVERY:'1',OPENBOT_NO_FOREGROUND:'1',
    OPENBOT_AGENT_HISTORY_SOURCES:'[]',OPENBOT_CODEX_HISTORY_SOURCES:'[]',OPENBOT_DISCOVERY_AGENT_HOMES_JSON:'[]' };
  if(process.env.OPENBOT_TEST_CODEX) env.OPENBOT_CODEX_APP_SERVER_BIN=path.join(bin,'codex');
  console.log('PHASE launching isolated Electron');
  const boot = path.join(temp,'source');
  fs.mkdirSync(boot,{mode:0o700});
  const {name,version,productName}=require('../package.json');
  fs.writeFileSync(path.join(boot,'package.json'), JSON.stringify({name,version,productName,main:'entry.cjs'}));
  fs.writeFileSync(path.join(boot,'entry.cjs'),`
    const {app,BrowserWindow,dialog,shell,session}=require('electron');
    const diagnostic=what=>require('fs').appendFileSync(${JSON.stringify(path.join(evidence,'activity.log'))}, String(what)+'\\n');
    process.on('uncaughtExceptionMonitor',e=>diagnostic(e.name));
    app.on('browser-window-created',(_,win)=>{
      diagnostic('created');
      win.webContents.on('did-finish-load',()=>diagnostic('loaded'));
    });
    if(process.env.OPENBOT_USERDATA!==${JSON.stringify(profile)}) throw new Error('Require isolated profile');
    app.setPath('home',process.env.HOME);
    app.setPath('appData',process.env.HOME);
    app.setPath('userData',process.env.OPENBOT_USERDATA);
    app.setPath('sessionData',${JSON.stringify(temp)});
    app.setAppPath(${JSON.stringify(repo)});
    app.setName(${JSON.stringify(productName)});
    app.disableHardwareAcceleration();
    app.dock?.hide();
    dialog.showErrorBox=(title)=>diagnostic('error: '+title);
    dialog.showMessageBox=async(win,opt)=>{diagnostic('unexpected dialog');return {response:(opt||win).cancelId??1};};
    shell.openExternal=async()=>{throw Error('No external navigation in an isolated test');};
    for (const flag of ['use-mock-keychain','password-store']) app.commandLine.removeSwitch(flag);
    app.whenReady().then(()=>{
      diagnostic('ready');
      const isolated = process.env.HOME;
      try {
        process.env.HOME=process.env.OWNED_ENCRYPTION_HOME;
        require('node:assert/strict')(require('electron').safeStorage.isEncryptionAvailable());
      } finally {
        process.env.HOME=isolated;
        delete process.env.OWNED_ENCRYPTION_HOME;
      }
      session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(_,next)=>next({cancel:true}));
    });
    BrowserWindow.prototype.show = BrowserWindow.prototype.showInactive = BrowserWindow.prototype.focus = function(){};
    require(${JSON.stringify(path.join(repo,'main.js'))});
  `,{mode:0o600});
  const app = await _electron.launch({ executablePath: require('electron'), args: [boot,
    '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost'],
    cwd: repo, env, timeout: 45000 });
  console.log('PHASE Electron launched; waiting for first window');
  await app.firstWindow();
  const page = app.windows().find(p=>p.url().includes('/renderer/index.html')) || await app.waitForEvent('window',{predicate:p=>p.url().includes('/renderer/index.html'),timeout:15000});
  console.log('PHASE first window acquired; waiting for app root');
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });

  try {
    await page.locator('#app').waitFor({ state: 'visible' });
    console.log('PHASE app root visible');
    await page.waitForLoadState('domcontentloaded');
    console.log('PHASE ready',await page.evaluate(()=>[document.readyState,document.fonts.status,
      document.querySelector('#app')?.innerText.slice(0,100),performance.getEntriesByType('resource').length]));
    await page.locator('#first-start-blank:visible, #empty-new:visible').first().waitFor();
    await (await app.browserWindow(page)).evaluate(win=>win.setSize(1440,900));
    await page.screenshot({ path: path.join(evidence, '00-app-root.png'), timeout: 45000 });
    screenshots.push('00-app-root.png');
    const ctaSnapshot = await page.locator('#empty-new').count().then(async count => ({ count,
      visible: count ? await page.locator('#empty-new').isVisible() : false,
      text: count ? await page.locator('#empty-new').innerText() : '',
      appText: (await page.locator('#app').innerText()).slice(0, 600) }));
    console.log('PHASE initial visible DOM', JSON.stringify(ctaSnapshot));
    console.log('PHASE desktop viewport set; waiting for the empty-state entry');
    if (await page.locator('#first-start-blank').isVisible()) await page.locator('#first-start-blank').click();
    await page.locator('#empty-new').waitFor({ state: 'visible', timeout: 5000 });
    await page.waitForTimeout(650);
    console.log('PHASE empty-state entry visible');
    const identity = await app.evaluate(({ app }) => ({ userData: app.getPath('userData'), title: app.getName() }));
    check('Electron uses the isolated profile', identity.userData === profile, identity);

    // Replace this process' inventory and Smart Route IPC. The UI
    // still opens through New Bot, saves a real local Codex binding in the
    // isolated profile, and uses the product's own controls and DOM.
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('codex-bot-home:action');
      ipcMain.handle('codex-bot-home:action', (_e,req) => {
        if(!['list','probe'].includes(req.action)) return {ok:false};
        return {ok:true,homes:[{key:'default',label:'Codex',source:'default',mode:'default',available:true,
          authState:'authenticated',accountReadVerified:true,probeStatus:'ready',creationDefaultUntil:Date.now()+90000}]};
      });
      const fixture = {
        eligible: true,
        fallbackEnabled: true,
        homes: [
          { homeId: 'a1b2c3d4e5f6', shortTag: 'Codex Home 2', label: 'Codex Home 2' },
          { homeId: 'f6e5d4c3b2a1', shortTag: 'Codex Home 3', label: 'Codex Home 3' }
        ],
        currentHomeId: '', calls: [], offerVersion: 0, offers: Object.create(null), failNext: false
      };
      globalThis.__release39SmartRouteFixture = fixture;
      ipcMain.removeHandler('smart-route:action');
      ipcMain.handle('smart-route:action', async (_event, request) => {
        const req = request && typeof request === 'object' ? request : {};
        fixture.calls.push(JSON.parse(JSON.stringify(req)));
        const policy = () => ({ fallbackEnabled: fixture.fallbackEnabled, modelMode: 'fixed',
          accountFallbackHomeId: fixture.currentHomeId || null });
        if (req.action === 'status') {
          fixture.offerVersion += 1;
          fixture.offers = Object.create(null);
          const homes = fixture.eligible ? fixture.homes.map((item, index) => {
            const offer = 'isolated-offer-' + fixture.offerVersion + '-' + index;
            fixture.offers[item.homeId] = offer;
            return { ...item, offer };
          }) : [];
          return { ok: true, botId: req.botId, policy: policy(), accountFallbackEligible: fixture.eligible,
            accountFallbackHomes: homes };
        }
        if (req.action === 'set-policy') {
          if (fixture.failNext) { fixture.failNext = false; return { ok: false, message: '模拟授权已取消' }; }
          if (req.allowAccountFallback === true) {
            if (req.accountFallbackOffer !== fixture.offers[req.accountFallbackHomeId]) {
              return { ok: false, message: '账号清单已变化，请重新核验' };
            }
            fixture.currentHomeId = req.accountFallbackHomeId;
          } else if (req.allowAccountFallback === false) {
            fixture.currentHomeId = '';
          } else {
            return { ok: false, message: '缺少明确授权状态' };
          }
          return { ok: true, botId: req.botId, policy: policy() };
        }
        return { ok: false, message: 'Unexpected Smart Route action' };
      });
    });

    // Use the real visible empty-state New Bot CTA, executor picker, and form.
    await page.evaluate(()=>window.__openbotRefreshCodexBotHomes({forceProbe:true}));
    console.log('PHASE opening New Bot from the visible empty-state CTA');
    await page.screenshot({ path: path.join(evidence, 'smart-route-home-empty-1440.png') });
    screenshots.push('smart-route-home-empty-1440.png');
    const emptyCta = await page.locator('#empty-new').evaluate(el => ({ text: el.innerText, disabled: el.disabled,
      rect: (() => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })() }));
    check('Empty-state New Bot entry is visible, enabled, and has a real hit area',
      emptyCta.rect.width >= 80 && emptyCta.rect.height >= 32 && !emptyCta.disabled, emptyCta);
    await page.locator('#empty-new').click();
    console.log('PHASE clicked New Bot CTA; waiting for actual creation dialog');
    await page.locator('#modal-mask:not(.hidden)').waitFor({ state: 'visible' });
    await page.locator('#m-name').fill('UI Review Codex');
    await page.locator('#m-executor-trigger').click();
    await page.locator('#m-executor-search').fill('Codex');
    const codexOption = page.locator('#m-executor-options [data-executor-id="agent:codex"]');
    await codexOption.waitFor({ state: 'visible' });
    check('Codex App Server is detected and selectable in the actual creation picker',
      await codexOption.getAttribute('aria-disabled') === 'false', { option: await codexOption.innerText(), disabled: await codexOption.getAttribute('aria-disabled') });
    await codexOption.click();
    console.log('PHASE creating an isolated Codex Bot');
    const createButton = page.locator('#m-create');
    await page.waitForFunction(() => {
      const button = document.getElementById('m-create');
      return button && !button.disabled;
    });
    await createButton.click();
    await page.locator('#modal-mask.hidden').waitFor({ state: 'attached' });
    await page.locator('#chat-input').waitFor({ state: 'visible' });
    console.log('PHASE setting a concrete model through visible Executor settings');

    // Codex App Server keeps its model in Executor settings. Set a concrete
    // model through that visible dialog, without fetching a catalog or running it.
    if (!(await page.locator('#composer-smart-route-btn').isVisible())) {
      await revealInspector(page, '#cfg-unbind');
      await page.locator('#cfg-unbind').click();
      await page.locator('#ob-executor-switch-overlay:not([hidden])').waitFor({ state: 'visible' });
      const modelInput = page.locator('#ob-executor-switch-model');
      await modelInput.waitFor({ state: 'visible' });
      await modelInput.fill('gpt-5.1');
      const saveModel = page.locator('[data-executor-switch-submit]');
      await page.waitForFunction(() => {
        const button = document.querySelector('[data-executor-switch-submit]');
        return button && !button.disabled;
      });
      await saveModel.click();
      const panel = page.locator('#ob-executor-switch-overlay');
      await panel.locator('.ob-executor-switch-status').filter({hasText:'模型与账号设置已保存'}).waitFor();
      assert.doesNotMatch(await panel.innerText(),/\b(undefined|null)\b/);
      await panel.locator('.ob-executor-switch-close').click();
      await page.locator('#ob-executor-switch-overlay[hidden]').waitFor({ state: 'attached' });
      // The inspector overlays the chat on a phone-sized viewport.
      if(await page.locator('#bot-pane-close').isVisible()) await page.locator('#bot-pane-close').click();
    }
    const routeTrigger = page.locator('#composer-smart-route-btn');
    await routeTrigger.waitFor({ state: 'visible' });
    check('Concrete default-home Codex App Server binding exposes the Smart Route entry through the real composer',
      await routeTrigger.getAttribute('aria-hidden') === 'false' && await routeTrigger.getAttribute('tabindex') === '0');

    async function openRoute() {
      if (await page.locator('#smart-route-popover').isHidden()) await routeTrigger.click();
      await page.locator('#smart-route-popover:not([hidden])').waitFor({ state: 'visible' });
    }
    async function closeRoute() {
      if (await page.locator('#smart-route-popover').isVisible()) await routeTrigger.click();
      await page.locator('#smart-route-popover[hidden]').waitFor({ state: 'attached' });
    }
    async function configureFixture(patch) {
      await app.evaluate((electron, value) => Object.assign(globalThis.__release39SmartRouteFixture, value), patch);
    }
    async function fixtureCalls() {
      return app.evaluate(() => globalThis.__release39SmartRouteFixture.calls.map(item => ({ ...item })));
    }

    await openRoute();
    const accountRow = page.locator('#smart-route-account-fallback');
    await accountRow.waitFor({ state: 'visible' });
    const initial = await page.evaluate(() => ({ expanded: document.getElementById('composer-smart-route-btn').getAttribute('aria-expanded'),
      selected: document.getElementById('sr-account-fallback-home').value,
      status: document.getElementById('sr-account-fallback-status').innerText,
      copy: document.getElementById('smart-route-account-fallback').innerText }));
    const statusCalls = (await fixtureCalls()).filter(item => item.action === 'status');
    check('Opening Smart Route probes eligibility and defaults to the primary account',
      initial.expanded === 'true' && initial.selected === '' && initial.status.includes('仅使用默认账号') &&
        statusCalls.some(item => item.probe === true && item.botId), initial);
    check('The Codex account dialog does not advertise generic cross-provider failover',
      await page.locator('#smart-route-popover input[type=checkbox]:visible').count() === 0 &&
      !await page.locator('#sr-btn-dual-auto').isVisible() &&
      (await page.locator('#smart-route-popover-title').innerText()) === 'Codex 备用账号');
    check('Copy scopes backup authorization to this personal Desktop and excludes Web, CLI and MCP',
      initial.copy.includes('仅限本机个人 Codex App Server') && initial.copy.includes('Web、CLI 与 MCP 不共享此授权'));
    await page.screenshot({ path: path.join(evidence, 'smart-route-default-desktop-1440.png'), fullPage: true });
    screenshots.push('smart-route-default-desktop-1440.png');

    const select = page.locator('#sr-account-fallback-home');
    await select.selectOption('a1b2c3d4e5f6');
    check('Choosing a backup account stages the change and waits for explicit authorization',
      await page.locator('#sr-account-fallback-commit').isVisible() &&
      (await page.locator('#sr-account-fallback-commit').innerText()).includes('授权') &&
      !(await fixtureCalls()).some(item => item.action === 'set-policy'));
    await page.locator('#sr-account-fallback-commit').click();
    await page.waitForFunction(() => document.getElementById('sr-account-fallback-status').innerText.includes('备用账号授权已保存'));
    const authorizedCalls = (await fixtureCalls()).filter(item => item.action === 'set-policy');
    const authorization = authorizedCalls[authorizedCalls.length - 1];
    const offerRendered = await page.evaluate(() => document.body.innerText.includes('isolated-offer-') || document.documentElement.outerHTML.includes('isolated-offer-'));
    check('Authorization sends only the selected account and its transient offer',
      authorization.allowAccountFallback === true && authorization.accountFallbackHomeId === 'a1b2c3d4e5f6' &&
        /^isolated-offer-\d+-0$/.test(authorization.accountFallbackOffer) &&
        !Object.hasOwn(authorization, 'fallbackEnabled') && !Object.hasOwn(authorization, 'modelMode') && !offerRendered, authorization);
    await page.screenshot({ path: path.join(evidence, 'smart-route-authorized-desktop-1440.png'), fullPage: true });
    screenshots.push('smart-route-authorized-desktop-1440.png');

    await select.selectOption('');
    await page.locator('#sr-account-fallback-commit').click();
    await page.waitForFunction(() => document.getElementById('sr-account-fallback-status').innerText.includes('已撤销备用账号授权'));
    const revoked = (await fixtureCalls()).filter(item => item.action === 'set-policy').at(-1);
    check('Revocation sends explicit false without Home ID or offer', revoked.allowAccountFallback === false &&
      !Object.hasOwn(revoked, 'accountFallbackHomeId') && !Object.hasOwn(revoked, 'accountFallbackOffer'), revoked);

    await configureFixture({ failNext: true });
    await select.selectOption('f6e5d4c3b2a1');
    await page.locator('#sr-account-fallback-commit').click();
    await page.waitForFunction(() => document.getElementById('sr-account-fallback-status').innerText.includes('模拟授权已取消'));
    const failed = await page.evaluate(() => ({ selected: document.getElementById('sr-account-fallback-home').value,
      status: document.getElementById('sr-account-fallback-status').innerText }));
    const callsAfterFailure = await fixtureCalls();
    check('Canceled authorization restores the saved default and refreshes account offers',
      failed.selected === '' && failed.status.includes('模拟授权已取消') && callsAfterFailure.at(-1)?.action === 'status', failed);
    await page.screenshot({ path: path.join(evidence, 'smart-route-error-desktop-1440.png'), fullPage: true });
    screenshots.push('smart-route-error-desktop-1440.png');

    const setPolicyCount = callsAfterFailure.filter(item => item.action === 'set-policy').length;
    await configureFixture({ fallbackEnabled: false });
    await closeRoute();
    await openRoute();
    await accountRow.waitFor({ state: 'visible' });
    const globalGate = await page.evaluate(() => ({ disabled: document.getElementById('sr-account-fallback-home').disabled,
      status: document.getElementById('sr-account-fallback-status').innerText }));
    check('Backup account selection stays disabled when ordinary fallback is off',
      globalGate.disabled && globalGate.status.includes('请先开启') &&
        (await fixtureCalls()).filter(item => item.action === 'set-policy').length === setPolicyCount, globalGate);

    await configureFixture({ fallbackEnabled: true, homes: [] });
    await closeRoute();
    await openRoute();
    await page.waitForFunction(() => document.getElementById('sr-account-fallback-status').innerText.includes('没有可核验'));
    check('No verified accounts keeps the default-only state explicit', await select.isDisabled());

    await configureFixture({ eligible: false });
    await closeRoute();
    await openRoute();
    await page.waitForFunction(() => document.getElementById('smart-route-account-fallback').hidden);
    check('Backend ineligibility hides the backup-account setting', await routeTrigger.isVisible());

    await configureFixture({ eligible: true, homes: [{ homeId: 'a1b2c3d4e5f6', shortTag: 'Codex Home 2', label: 'Codex Home 2' }] });
    await closeRoute();
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 375, height: 820 });
    await openRoute();
    await accountRow.waitFor({ state: 'visible' });
    const narrow = await page.locator('#smart-route-popover').evaluate(el => {
      const rect = el.getBoundingClientRect();
      const account = el.querySelector('#smart-route-account-fallback').getBoundingClientRect();
      return { viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth, left: rect.left,
        right: rect.right, width: rect.width, accountTop: account.top, accountBottom: account.bottom };
    });
    check('Narrow dark Smart Route popover wraps within a 375px viewport', narrow.scrollWidth <= narrow.viewport &&
      narrow.left >= 0 && narrow.right <= narrow.viewport && narrow.accountBottom > narrow.accountTop, narrow);
    await select.focus();
    const focus = await select.evaluate(el => ({ outline: getComputedStyle(el).outlineStyle,
      width: getComputedStyle(el).outlineWidth, shadow: getComputedStyle(el).boxShadow }));
    check('Account selector retains a visible keyboard focus indicator',
      (focus.outline !== 'none' && parseFloat(focus.width) >= 2) || focus.shadow !== 'none', focus);
    await page.screenshot({ path: path.join(evidence, 'smart-route-narrow-dark-375.png'), fullPage: true });
    screenshots.push('smart-route-narrow-dark-375.png');

    const activity=fs.readFileSync(path.join(evidence,'activity.log'),'utf8');
    assert.doesNotMatch(activity,/error:|unexpected dialog/i);
    report.errors = [...new Set(errors)];
    report.identity = identity;
    report.source = { index: sha(path.join(repo, 'renderer/index.html')), chatCss: sha(path.join(repo, 'renderer/openbot-chat-layout.css')) };
    report.ok = report.errors.length === 0 && checks.length === 16;
    fs.writeFileSync(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    assert.equal(report.ok, true, 'Smart Route isolated Electron UI checks');
    console.log(JSON.stringify(report, null, 2));
  } catch(error) {
    console.log('Fixture startup',errors.slice(0,3).map(x=>x.slice(0,120)));
    await page.screenshot({path:path.join(evidence,'failed.png'),timeout:3500}).catch(()=>{});
    console.log('Renderer phase',await page.evaluate(()=>[document.readyState,document.fonts.status,
      document.querySelector('#app')?.innerText.slice(0,95),Array.from(document.scripts).slice(-4).map(s=>s.src.split('/').pop())]).catch(()=>[]));
    throw error;
  } finally {
    let closeTimer;
    await Promise.race([app.close(), new Promise(resolve => {
      closeTimer = setTimeout(() => {
        try { app.process().kill('SIGKILL'); } catch (_) {}
        resolve();
      }, 3000);
    })]);
    if (closeTimer) clearTimeout(closeTimer);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
