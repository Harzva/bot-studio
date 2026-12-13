#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const output = path.resolve(process.env.OPENBOT_UI_EVIDENCE || '/Volumes/酷狼/Benchmark/OpenBot/runs/team-sso-20261023/ui');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const head = read('renderer/index.html').split('</head>')[0];
const styleSources = [...head.matchAll(/<link\b[^>]*href="([^"?]+\.css)"[^>]*>|<style[^>]*>([\s\S]*?)<\/style>/g)];
const extractedCSS = styleSources.map((match) => match[2] || read(`renderer/${match[1]}`)).join('\n');
const checks = [];
const screenshots = [];
const errors = [];

const providers = [
  { id: 'saml-main', name: 'Northwind Workspace' },
  { id: 'oidc-people', name: 'People Operations' },
  { id: 'entra', name: 'Microsoft Entra ID' },
  { id: 'okta', name: 'Okta' },
  { id: 'google', name: 'Google Workspace' },
  { id: 'wecom', name: '企业微信' },
  { id: 'long-provider', name: 'Research, identity and workforce access for the international operations group' },
  { id: 'provider-escape', name: '<img src=x onerror=alert(1)> & Directory' },
  { id: 'extra-9', name: 'Provider nine' },
  { id: 'extra-10', name: 'Provider ten' },
];

function check(name, passed) {
  assert.ok(passed, name);
  checks.push(name);
  console.log(`PASS ${name}`);
}

async function createFixture(browser, options = {}) {
  const page = await browser.newPage({
    viewport: options.viewport || { width: 1440, height: 900 },
    colorScheme: options.colorScheme || 'light',
    reducedMotion: 'reduce',
  });
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.route('**/*', (route) => route.abort());
  const theme = `
    :root { --bg:#fff; --bg-panel:#fafafa; --bg-hover:#ececf0; --bg-active:#e3e7ed; --border:#d3d3d9; --border-soft:#e8e8ec; --text:#222226; --text-2:#51515a; --text-3:#686871; --accent:#0866d5; --mac-action:#0866d5; --mac-control:#fff; --mac-scrim:rgb(25 25 30 / 24%); --danger:#bd332c; --ok:#237344; }
    @media (prefers-color-scheme: dark) { :root { --bg:#171a20; --bg-panel:#1d2128; --bg-hover:#282e38; --bg-active:#303845; --border:#373e49; --border-soft:#2b313a; --text:#e8ebef; --text-2:#b5bdc8; --text-3:#9aa3b0; --accent:#78a5ff; --mac-action:#477bd4; --mac-control:#20252d; --mac-scrim:rgb(5 6 8 / 68%); --danger:#ff8a83; --ok:#6bd695; } }
    body { display:block; min-width:0; width:100vw; height:100vh; margin:0; overflow:hidden; background:#c9c9cb; font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; }
    #opener { position:absolute; top:0; left:0; }
  `;
  await page.setContent(`<!doctype html><html lang="${options.language || 'zh-CN'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${extractedCSS}</style><style>${theme}</style></head><body><button id="opener" type="button">真人团队</button></body></html>`);
  await page.addScriptTag({ content: `
    window.OpenBotI18n = { locale: document.documentElement.lang === 'en' ? 'en' : 'zh', t: (zh, en) => document.documentElement.lang === 'en' ? en : zh };
    window.fixture = {
      calls: [],
      providers: ${JSON.stringify(options.providers === undefined ? providers : options.providers)},
      providerFailures: ${Number(options.providerFailures || 0)},
      deferFirstProviders: ${options.deferFirstProviders ? 'true' : 'false'},
      providerResolvers: [],
      failStartCode: '',
      pollResponse: { ok:true, pending:true },
      status: { configured:true, signedIn:false, identityURL:'https://identity.example', nodeURL:'https://team.example', user:null },
      clone(value) { return JSON.parse(JSON.stringify(value)); },
    };
    window.bridge = { humanTeam(action, payload) {
      fixture.calls.push({ action, payload: payload || {} });
      if (action === 'status') return Promise.resolve(fixture.clone(fixture.status));
      if (action === 'authCapabilities') return Promise.resolve({ ok:true, passwordLogin:true, emailLogin:true, emailBinding:false });
      if (action === 'ssoProviders') {
        if (fixture.providerFailures > 0) { fixture.providerFailures--; return Promise.resolve({ ok:false, code:'HT_SSO_UNAVAILABLE' }); }
        if (fixture.deferFirstProviders && fixture.calls.filter(call => call.action === 'ssoProviders').length === 1) return new Promise(resolve => fixture.providerResolvers.push(resolve));
        return Promise.resolve({ ok:true, providers:fixture.providers });
      }
      if (action === 'startSSO') {
        if (fixture.failStartCode) return Promise.resolve({ ok:false, code:fixture.failStartCode });
        return Promise.resolve({ ok:true, pending:true, confirmationCode:'123456', expiresAt:'2026-10-23T03:00:00.000Z' });
      }
      if (action === 'pollSSO') return Promise.resolve(fixture.clone(fixture.pollResponse));
      if (action === 'cancelSSO') return Promise.resolve({ ok:true });
      if (action === 'sendCode') return Promise.resolve({ ok:true });
      if (action === 'signIn') {
        fixture.status = { configured:true, signedIn:true, identityURL:fixture.status.identityURL, nodeURL:fixture.status.nodeURL, user:{ id:'user-1', name:'Example Employee', email:payload.email } };
        return Promise.resolve({ ok:true });
      }
      if (action === 'signOut') {
        fixture.status = { configured:true, signedIn:false, identityURL:fixture.status.identityURL, nodeURL:fixture.status.nodeURL, user:null };
        return Promise.resolve({ ok:true });
      }
      if (action === 'configure') {
        fixture.status.identityURL = payload.identityURL;
        fixture.status.nodeURL = payload.nodeURL;
        return Promise.resolve({ ok:true });
      }
      if (action === 'state') return Promise.resolve({ account:fixture.status.user, teams:[], departments:[], members:[], rooms:[], transfers:[] });
      if (action === 'messages') return Promise.resolve({ messages:[], members:[] });
      return Promise.resolve({ ok:true });
    } };
  ` });
  await page.addScriptTag({ content: read('renderer/openbot-human-team.js') });
  await page.evaluate(() => {
    OpenBotHumanTeam.init({ bridge });
    const opener = document.getElementById('opener');
    opener.addEventListener('click', () => OpenBotHumanTeam.open({ opener }));
    OpenBotHumanTeam.open({ opener });
  });
  if (options.deferFirstProviders) {
    await page.waitForFunction(() => fixture.calls.some((call) => call.action === 'ssoProviders'));
  } else {
    await page.waitForSelector('.ht-auth-form');
    await page.waitForFunction(() => fixture.calls.filter((call) => call.action === 'ssoProviders').length > 0);
    if (!options.providerFailures && options.providers !== undefined && options.providers.length === 0) {
      await page.waitForFunction(() => !document.querySelector('.ht-sso[aria-busy="true"]'));
    } else if (!options.providerFailures) {
      await page.waitForSelector('.ht-sso-provider');
    } else {
      await page.waitForSelector('.ht-sso-error');
    }
  }
  if (!options.deferFirstProviders) {
    check('Opening the dialog initially focuses Close after authentication UI settles', await page.evaluate(() => document.activeElement.matches('.ht-close')));
  }
  await page.locator('[data-auth-mode="email"]').click();
  await page.waitForSelector('[name="email"]');
  await page.locator('.ht-close').focus();
  return page;
}

async function capture(page, name) {
  await page.screenshot({ path:path.join(output, name), fullPage:true });
  screenshots.push(name);
}

async function testConfirmationPage(browser) {
  const { renderSSOPage } = await import(pathToFileURL(path.join(root, 'services/team-identity/sso-page.mjs')));
  const html = renderSSOPage({
    kind:'confirm', language:'en', providerName:'<img src=x onerror=alert(1)> & Company',
    email:'person+test@example.com', flowId:'flow"<one>', csrfToken:'csrf&<token>',
    action:'/sso/confirm?next="<&safe=1',
  });
  check('Confirmation page includes employee, provider and a 6-digit code field', html.includes('person+test@example.com') && html.includes('&lt;img src=x onerror=alert(1)&gt; &amp; Company') && /name="code"[^>]*pattern="\[0-9\]\{6\}"/.test(html));
  check('Confirmation forms carry escaped flow and CSRF fields with approve and deny decisions', html.includes('value="flow&quot;&lt;one&gt;"') && html.includes('value="csrf&amp;&lt;token&gt;"') && html.includes('value="approve"') && html.includes('value="deny"') && html.includes('/sso/confirm?next=&quot;&lt;&amp;safe=1'));
  check('Browser confirmation never renders the confirmation code or executable scripts', !html.includes('123456') && !/<script\b/i.test(html) && !/https?:\/\//i.test(html));
  const retryHtml = renderSSOPage({ kind:'confirm', error:'Invalid <code> & please retry' });
  check('Wrong-code confirmation error is shown as escaped alert text', retryHtml.includes('role="alert"') && retryHtml.includes('Invalid &lt;code&gt; &amp; please retry') && !retryHtml.includes('<code>'));
  for (const kind of ['complete', 'cancelled', 'error']) {
    const terminal = renderSSOPage({ kind, language:'en', providerName:'Sensitive Provider', email:'private@example.com', flowId:'secret-flow', csrfToken:'secret-token', action:'/sensitive' });
    check(`${kind} page has no forms, credentials or action controls`, !/<form\b|<input\b|secret-flow|secret-token|private@example\.com|Sensitive Provider|<button\b/i.test(terminal));
  }
  const page = await browser.newPage({ viewport:{ width:980, height:760 }, colorScheme:'light', reducedMotion:'reduce' });
  await page.setContent(html);
  check('Browser cancel remains a secondary action beside the primary approval button', await page.evaluate(() => {
    const approve = document.querySelector('button[type="submit"]');
    const cancel = document.querySelector('.actions button[type="submit"]');
    return getComputedStyle(approve).backgroundColor !== getComputedStyle(cancel).backgroundColor && getComputedStyle(cancel).color !== 'rgb(255, 255, 255)';
  }));
  await capture(page, 'browser-confirm-en-light.png');
  await page.emulateMedia({ colorScheme:'dark' });
  await capture(page, 'browser-confirm-en-dark.png');
  await page.close();
}

(async () => {
  fs.mkdirSync(output, { recursive:true });
  const executablePath = process.env.OPENBOT_TEST_CHROMIUM || '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
  const browser = await chromium.launch({ executablePath, headless:true });
  let page;
  try {
    page = await createFixture(browser);
    check('Configured team login uses a general title and keeps email below company provider choices', await page.locator('.ht-auth-copy h2').innerText() === '登录团队账号' && await page.locator('.ht-auth-form').count() === 1 && await page.locator('label:has-text("邮箱") input[name="email"]').count() === 1 && await page.locator('.ht-sso').evaluate((node) => node.compareDocumentPosition(document.querySelector('.ht-auth-form')) & Node.DOCUMENT_POSITION_FOLLOWING));
    check('Provider list is capped at eight and provider names are text, not markup', await page.locator('[data-sso-provider]').count() === 8 && await page.locator('.ht-sso img').count() === 0 && await page.locator('.ht-sso-provider').last().innerText().then((text) => text.includes('<img') && text.includes('&')));
    check('Login state is compact and uses the existing surface without a shadowed nested card', await page.locator('.ht-sso').evaluate((node) => getComputedStyle(node).boxShadow === 'none' && getComputedStyle(node).borderRadius === '0px') && await page.locator('.ht-auth-methods').count() === 1);
    await page.keyboard.press('Tab');
    check('Tab remains within the human-team dialog when starting from Close', await page.evaluate(() => document.querySelector('[role="dialog"]').contains(document.activeElement)));
    await capture(page, 'sso-providers-zh-light-1440.png');
    await page.evaluate(() => OpenBotHumanTeam.refresh());
    await page.waitForTimeout(80);
    check('Provider list is fetched once per config and dialog across status refresh', await page.evaluate(() => fixture.calls.filter((call) => call.action === 'ssoProviders').length) === 1);

    await page.locator('[data-sso-provider="saml-main"]').click();
    await page.waitForSelector('.ht-sso-code');
    check('Pending login shows only the app confirmation code and an explicit browser instruction', await page.locator('.ht-sso-code').innerText() === '123456' && await page.locator('.ht-sso-pending').innerText().then((text) => text.includes('浏览器') && text.includes('6 位')) && await page.locator('[data-action="cancel-sso"]').isVisible());
    await capture(page, 'sso-pending-zh-light-1440.png');
    await page.waitForFunction(() => fixture.calls.some((call) => call.action === 'pollSSO'));
    check('SSO polling starts on the two-second cadence while pending', await page.evaluate(() => fixture.calls.filter((call) => call.action === 'pollSSO').length === 1));
    await page.locator('[data-action="cancel-sso"]').click();
    await page.waitForFunction(() => fixture.calls.some((call) => call.action === 'cancelSSO'));
    check('Visible cancel clears the confirmation code and restores provider focus', await page.locator('.ht-sso-code').count() === 0 && await page.evaluate(() => document.activeElement.matches('[data-sso-provider]')));

    await page.locator('[name="email"]').fill('person@example.com');
    await page.evaluate(() => { fixture.failStartCode = 'HT_SSO_BROWSER_FAILED'; });
    await page.locator('[data-sso-provider="saml-main"]').click();
    await page.waitForFunction(() => document.querySelector('.ht-status:not([hidden])')?.textContent.includes('无法打开公司登录浏览器'));
    check('Browser-launch failure preserves typed email, provider focus, and an enabled email action', await page.locator('[name="email"]').inputValue() === 'person@example.com' && await page.evaluate(() => document.activeElement.matches('[data-sso-provider]')) && await page.locator('[data-auth-submit]').isEnabled() && await page.locator('.ht-content').getAttribute('aria-busy') === 'false');
    await capture(page, 'sso-browser-error-zh-light-1440.png');
    await page.evaluate(() => { fixture.failStartCode = ''; });

    await page.locator('[data-sso-provider="saml-main"]').click();
    await page.waitForSelector('.ht-sso-code');
    await page.locator('[data-auth-submit="sendCode"]').click();
    await page.waitForFunction(() => fixture.calls.some((call) => call.action === 'sendCode'));
    const sendOrder = await page.evaluate(() => fixture.calls.filter((call) => ['cancelSSO', 'sendCode'].includes(call.action)).slice(-2).map((call) => call.action));
    check('Email code send cancels pending SSO first and keeps the typed address', sendOrder[0] === 'cancelSSO' && sendOrder[1] === 'sendCode' && await page.locator('[name="email"]').inputValue() === 'person@example.com' && await page.locator('[name="otp"]').isVisible());
    await page.locator('[name="otp"]').fill('456789');
    await page.locator('[data-sso-provider="saml-main"]').click();
    await page.waitForSelector('.ht-sso-code');
    await page.locator('[data-auth-submit="signIn"]').click();
    await page.waitForSelector('.ht-empty-start');
    const signInOrder = await page.evaluate(() => fixture.calls.filter((call) => ['cancelSSO', 'signIn'].includes(call.action)).slice(-2).map((call) => call.action));
    check('Email verification cancels pending SSO before signing in with the verified email', signInOrder[0] === 'cancelSSO' && signInOrder[1] === 'signIn');
    check('Successful email verification reaches the ordinary signed-in team state', await page.locator('.ht-sign-out').isVisible() && await page.locator('.ht-empty-start').count() === 1);
    await page.close();

    const errorPage = await createFixture(browser, { providerFailures:1 });
    check('Provider-load error offers an inline retry while leaving email usable', await errorPage.locator('.ht-sso-error').isVisible() && await errorPage.locator('[name="email"]').isEnabled() && await errorPage.locator('[data-auth-submit]').isEnabled());
    await capture(errorPage, 'sso-provider-error-zh-light-1440.png');
    await errorPage.locator('[data-action="retry-sso-providers"]').click();
    await errorPage.waitForSelector('[data-sso-provider="saml-main"]');
    check('Retry refetches providers and recovers without reloading the dialog', await errorPage.evaluate(() => fixture.calls.filter((call) => call.action === 'ssoProviders').length) === 2 && await errorPage.locator('[name="email"]').isEnabled());
    await errorPage.close();

    const emptyPage = await createFixture(browser, { providers:[] });
    check('Zero SSO providers leaves the original email form intact without an empty provider panel', await emptyPage.locator('.ht-sso').count() === 0 && await emptyPage.locator('[name="email"]').isVisible());
    await emptyPage.close();

    const stalePage = await createFixture(browser, { deferFirstProviders:true });
    await stalePage.keyboard.press('Escape');
    await stalePage.waitForFunction(() => fixture.calls.some((call) => call.action === 'cancelSSO') || !document.querySelector('#human-team-dialog:not([hidden])'));
    await stalePage.locator('#opener').click();
    await stalePage.waitForSelector('[data-sso-provider="saml-main"]');
    await stalePage.evaluate(() => fixture.providerResolvers[0]({ ok:true, providers:[{ id:'stale', name:'Stale provider response' }] }));
    await stalePage.waitForTimeout(50);
    check('Provider response from a closed dialog cannot replace the new dialog list', await stalePage.locator('[data-sso-provider="saml-main"]').count() === 1 && await stalePage.locator('[data-sso-provider="stale"]').count() === 0 && await stalePage.evaluate(() => document.activeElement.matches('.ht-close')));
    await stalePage.close();

    const configurePage = await createFixture(browser);
    await configurePage.locator('[data-sso-provider="saml-main"]').click();
    await configurePage.waitForSelector('.ht-sso-code');
    await configurePage.locator('[data-connection-details] > summary').click();
    await configurePage.locator('[name="identityURL"]').fill('https://identity-next.example');
    await configurePage.locator('[name="nodeURL"]').fill('https://team-next.example');
    await configurePage.locator('[data-form="configure"] [data-submit]').click();
    await configurePage.waitForFunction(() => fixture.calls.some((call) => call.action === 'configure'));
    const configureOrder = await configurePage.evaluate(() => fixture.calls.filter((call) => ['cancelSSO', 'configure'].includes(call.action)).slice(-2).map((call) => call.action));
    check('Connection reconfiguration cancels pending SSO before saving new addresses', configureOrder[0] === 'cancelSSO' && configureOrder[1] === 'configure');
    await configurePage.waitForFunction(() => fixture.calls.filter((call) => call.action === 'ssoProviders').length === 2);
    check('A changed service configuration fetches its SSO providers once', await configurePage.evaluate(() => fixture.calls.filter((call) => call.action === 'ssoProviders').length) === 2);
    await configurePage.waitForSelector('[data-sso-provider="saml-main"]');
    await configurePage.locator('[data-sso-provider="saml-main"]').click();
    await configurePage.waitForSelector('.ht-sso-code');
    await configurePage.keyboard.press('Escape');
    await configurePage.waitForFunction(() => !document.querySelector('#human-team-dialog:not([hidden])') && fixture.calls.some((call) => call.action === 'cancelSSO'));
    check('Escape closes the dialog, cancels pending SSO, and restores opener focus', await configurePage.evaluate(() => document.activeElement.id === 'opener'));
    await configurePage.close();

    const lifecyclePage = await createFixture(browser, { language:'en', viewport:{ width:980, height:760 }, colorScheme:'dark' });
    check('English dark SSO surface at 980px uses the general title and keeps providers and email form in bounds', await lifecyclePage.locator('.ht-auth-copy h2').innerText() === 'Sign in to your team' && await lifecyclePage.locator('.ht-auth-form').isVisible() && await lifecyclePage.locator('[data-sso-provider="long-provider"]').evaluate((node) => node.scrollWidth <= node.clientWidth) && await lifecyclePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await capture(lifecyclePage, 'sso-en-dark-980.png');
    await lifecyclePage.locator('[data-sso-provider="saml-main"]').click();
    await lifecyclePage.waitForSelector('.ht-sso-code');
    await lifecyclePage.evaluate(() => { fixture.status.signedIn = true; fixture.status.user = { id:'user-1', name:'Example Employee', email:'person@example.com' }; OpenBotHumanTeam.refresh(); });
    await lifecyclePage.waitForSelector('.ht-empty-start');
    await lifecyclePage.locator('.ht-sign-out').click();
    await lifecyclePage.waitForFunction(() => fixture.calls.some((call) => call.action === 'signOut'));
    await lifecyclePage.waitForSelector('.ht-auth-form');
    const signOutOrder = await lifecyclePage.evaluate(() => fixture.calls.filter((call) => ['cancelSSO', 'signOut'].includes(call.action)).slice(-2).map((call) => call.action));
    check('Sign-out cancels pending SSO before ending the team session', signOutOrder[0] === 'cancelSSO' && signOutOrder[1] === 'signOut' && await lifecyclePage.locator('.ht-auth-form').count() === 1);
    await lifecyclePage.close();

    await testConfirmationPage(browser);
    check('No renderer page errors', errors.length === 0);
    const files = ['renderer/openbot-human-team.js', 'renderer/openbot-human-team.css', 'services/team-identity/sso-page.mjs', 'test/human-team-sso-ui.e2e.cjs'];
    fs.writeFileSync(path.join(output, 'human-team-sso-ui-results.json'), JSON.stringify({ status:'passed', scope:'isolated production renderer component and server-rendered confirmation page; not packaged App acceptance', checks, screenshots, errors, files:Object.fromEntries(files.map((file) => [file, crypto.createHash('sha256').update(read(file)).digest('hex')])), generatedAt:new Date().toISOString() }, null, 2) + '\n');
  } catch (error) {
    if (page) await page.screenshot({ path:path.join(output, 'human-team-sso-ui-failure.png'), fullPage:true }).catch(() => {});
    fs.writeFileSync(path.join(output, 'human-team-sso-ui-failure.json'), JSON.stringify({ error:String(error), checks, errors }, null, 2));
    throw error;
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
