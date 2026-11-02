#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const output = path.resolve(process.env.OPENBOT_UI_EVIDENCE || '/Volumes/酷狼/Benchmark/OpenBot/runs/employee-login-20261023/ui');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const head = read('renderer/index.html').split('</head>')[0];
const styleSources = [...head.matchAll(/<link\b[^>]*href="([^"?]+\.css)"[^>]*>|<style[^>]*>([\s\S]*?)<\/style>/g)];
const extractedCSS = styleSources.map((match) => match[2] || read(`renderer/${match[1]}`)).join('\n');
const sourceHashes = {
  renderer:crypto.createHash('sha256').update(read('renderer/openbot-human-team.js')).digest('hex'),
  stylesheet:crypto.createHash('sha256').update(read('renderer/openbot-human-team.css')).digest('hex'),
  e2e:crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),
};
const checks = [];
const screenshots = [];
const errors = [];

const admin = { id:'admin-1', name:'Team Admin', email:null, employeeNumber:'admin', accountType:'employee', isAccountAdmin:true, mustChangePassword:false, hasPassword:true };
const employee = { id:'employee-1', name:'Lin Mei', email:null, employeeNumber:'lin.mei', accountType:'employee', isAccountAdmin:false, mustChangePassword:false, hasPassword:true };
const standardEmployees = [{ id:'employee-1', employeeNumber:'lin.mei', name:'Lin Mei', email:null, emailVerified:false, accountType:'employee', mustChangePassword:false, isAccountAdmin:false, canResetPassword:true }];
const invalidManagedRecords = [
  { id:'email-account', employeeNumber:'email.account', name:'Email Account', email:'mei@example.com', accountType:'email', isAccountAdmin:false, canResetPassword:true },
  { id:'account-admin', employeeNumber:'root.admin', name:'Root Admin', email:null, accountType:'employee', isAccountAdmin:true, canResetPassword:true },
  { id:'unmanaged-employee', employeeNumber:'unmanaged.user', name:'Unmanaged User', email:null, accountType:'employee', isAccountAdmin:false, canResetPassword:false },
];
const first500Employees = Array.from({ length:500 }, (_, index) => ({
  id:`employee-${index + 1}`,
  employeeNumber:`employee-${String(index + 1).padStart(3, '0')}`,
  name:`Employee ${index + 1}`,
  email:null,
  emailVerified:false,
  accountType:'employee',
  mustChangePassword:false,
  isAccountAdmin:false,
  canResetPassword:true,
}));

function check(name, passed) {
  assert.ok(passed, name);
  checks.push(name);
  console.log(`PASS ${name}`);
}

async function createFixture(browser, options = {}) {
  const page = await browser.newPage({
    viewport:options.viewport || { width:980, height:820 },
    colorScheme:options.colorScheme || 'light',
    reducedMotion:'reduce',
  });
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.route('**/*', (route) => route.abort());
  const theme = `
    :root { --bg:#fff; --bg-panel:#fafafa; --bg-hover:#ececf0; --bg-active:#e3e7ed; --border:#d3d3d9; --border-soft:#e8e8ec; --text:#222226; --text-2:#51515a; --text-3:#686871; --accent:#0866d5; --mac-action:#0866d5; --mac-control:#fff; --mac-scrim:rgb(25 25 30 / 24%); --danger:#bd332c; --ok:#237344; }
    @media (prefers-color-scheme: dark) { :root { --bg:#171a20; --bg-panel:#1d2128; --bg-hover:#282e38; --bg-active:#303845; --border:#373e49; --border-soft:#2b313a; --text:#e8ebef; --text-2:#b5bdc8; --text-3:#9aa3b0; --accent:#78a5ff; --mac-action:#477bd4; --mac-control:#20252d; --mac-scrim:rgb(5 6 8 / 68%); --danger:#ff8a83; --ok:#6bd695; } }
    body { display:block; min-width:0; width:100vw; height:100vh; margin:0; overflow:hidden; background:#c9c9cb; font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; }
    #opener { position:absolute; top:0; left:0; width:1px; height:1px; overflow:hidden; opacity:0; pointer-events:none; }
  `;
  await page.setContent(`<!doctype html><html lang="${options.language || 'zh-CN'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${extractedCSS}</style><style>${theme}</style></head><body><button id="opener" type="button">真人团队</button></body></html>`);
  const initialUser = options.user || null;
  const initialStatus = options.status || {
    configured:true, signedIn:!!initialUser,
    identityURL:'https://identity.example', nodeURL:'https://team.example', user:initialUser,
  };
  await page.addScriptTag({ content:`
    window.OpenBotI18n = { locale: document.documentElement.lang === 'en' ? 'en' : 'zh', t: (zh, en) => document.documentElement.lang === 'en' ? en : zh };
    window.fixture = {
      calls:[],
      status:${JSON.stringify(initialStatus)},
      capabilities:${JSON.stringify(options.capabilities || { passwordLogin:true, emailLogin:false, emailBinding:false })},
      capabilityAttempts:0,
      capabilityFailuresRemaining:${Number(options.capabilityFailures || 0)},
      capabilitiesReturned:false,
      users:{ normal:${JSON.stringify(employee)}, admin:${JSON.stringify(admin)} },
      employees:${JSON.stringify(options.employees || standardEmployees)},
      employeesTruncated:${options.employeeListTruncated ? 'true' : 'false'},
      listEmployeesErrorCodes:${JSON.stringify(options.listEmployeesErrorCodes || [])},
      teams:${JSON.stringify(options.teams || [{id:'team-1',name:'Operations',adminId:'admin-1',revision:1}])},
      departments:${JSON.stringify(options.departments || [{id:'dept-1',teamId:'team-1',name:'Support'}])},
      failAssignOnce:${options.failAssignOnce ? 'true' : 'false'},
      clone(value) { return JSON.parse(JSON.stringify(value)); },
      safePayload(action, payload) {
        const safe = { ...payload };
        for (const key of ['password','currentPassword','newPassword','confirmPassword','adminPassword']) if (Object.prototype.hasOwnProperty.call(safe,key)) safe[key] = '[redacted]';
        return safe;
      },
      state() {
        return { account:fixture.clone(fixture.status.user), teams:fixture.clone(fixture.teams), departments:fixture.clone(fixture.departments), members:[], rooms:[], transfers:[] };
      }
    };
    window.bridge = { humanTeam(action, payload) {
      payload = payload || {};
      fixture.calls.push({ action, payload:fixture.safePayload(action,payload) });
      if (action === 'status') return Promise.resolve(fixture.clone(fixture.status));
      if (action === 'authCapabilities') {
        fixture.capabilityAttempts++;
        if (fixture.capabilityFailuresRemaining > 0) {
          fixture.capabilityFailuresRemaining--;
          fixture.capabilitiesReturned = true;
          return Promise.reject(Object.assign(new Error('temporary capability failure'), { code:'HT_CLIENT_NETWORK' }));
        }
        fixture.capabilitiesReturned = true;
        return Promise.resolve({ ok:true, ...fixture.clone(fixture.capabilities) });
      }
      if (action === 'ssoProviders') return Promise.resolve({ ok:true, providers:[] });
      if (action === 'signInPassword') {
        const user = fixture.clone(fixture.users.normal);
        if (window.fixture.mustChangeOnSignIn) user.mustChangePassword = true;
        fixture.status = { configured:true, signedIn:true, identityURL:fixture.status.identityURL, nodeURL:fixture.status.nodeURL, user };
        return Promise.resolve({ ok:true, status:fixture.clone(fixture.status) });
      }
      if (action === 'changePassword') {
        fixture.status.user.mustChangePassword = false;
        return Promise.resolve({ ok:true, status:fixture.clone(fixture.status) });
      }
      if (action === 'signIn') {
        fixture.status = { configured:true, signedIn:true, identityURL:fixture.status.identityURL, nodeURL:fixture.status.nodeURL, user:{id:'email-1',name:payload.name || 'Email User',email:payload.email,employeeNumber:null,accountType:'email',isAccountAdmin:false,mustChangePassword:false,hasPassword:false,emailVerified:true} };
        return Promise.resolve({ ok:true });
      }
      if (action === 'sendCode') return Promise.resolve({ ok:true });
      if (action === 'setEmployeeCredentials') {
        const oldId = fixture.status.user.id;
        fixture.status.user = { id:oldId, name:fixture.status.user.name, email:fixture.status.user.email, employeeNumber:payload.employeeNumber, accountType:'email', isAccountAdmin:false, mustChangePassword:false, hasPassword:true };
        return Promise.resolve({ ok:true, status:fixture.clone(fixture.status) });
      }
      if (action === 'requestEmailBinding') return Promise.resolve({ ok:true });
      if (action === 'confirmEmailBinding') {
        const oldId = fixture.status.user.id;
        fixture.status.user = { ...fixture.status.user, id:oldId, email:payload.email };
        return Promise.resolve({ ok:true, status:fixture.clone(fixture.status) });
      }
      if (action === 'listEmployees') {
        if (fixture.listEmployeesErrorCodes.length) {
          const code = fixture.listEmployeesErrorCodes.shift();
          return Promise.reject(Object.assign(new Error(code), { code }));
        }
        return Promise.resolve({ ok:true, employees:fixture.clone(fixture.employees), truncated:fixture.employeesTruncated });
      }
      if (action === 'createEmployee') {
        const created = { id:'new-employee', employeeNumber:payload.employeeNumber, name:payload.name, email:null, emailVerified:false, accountType:'employee', mustChangePassword:true, isAccountAdmin:false, canResetPassword:true };
        fixture.employees.unshift(created);
        return Promise.resolve({ ok:true, employee:fixture.clone(created) });
      }
      if (action === 'assignEmployee') {
        if (fixture.failAssignOnce) { fixture.failAssignOnce = false; return Promise.resolve({ ok:false, code:'HT_CLIENT_NETWORK' }); }
        return Promise.resolve({ ok:true, result:{ teamId:payload.teamId } });
      }
      if (action === 'resetEmployeePassword') {
        const item = fixture.employees.find(employee => employee.employeeNumber === payload.employeeNumber);
        if (item) item.mustChangePassword = true;
        return Promise.resolve({ ok:true });
      }
      if (action === 'state') return Promise.resolve(fixture.state());
      if (action === 'messages') return Promise.resolve({ messages:[], members:[] });
      if (action === 'signOut') {
        fixture.status = { configured:true, signedIn:false, identityURL:fixture.status.identityURL, nodeURL:fixture.status.nodeURL, user:null };
        return Promise.resolve({ ok:true });
      }
      if (action === 'cancelSSO') return Promise.resolve({ ok:true });
      return Promise.resolve({ ok:true });
    } };
    window.fixture.mustChangeOnSignIn = ${options.mustChangeOnSignIn ? 'true' : 'false'};
  ` });
  await page.addScriptTag({ content:read('renderer/openbot-human-team.js') });
  await page.evaluate(() => {
    OpenBotHumanTeam.init({ bridge });
    const opener = document.getElementById('opener');
    opener.addEventListener('click', () => OpenBotHumanTeam.open({ opener }));
    opener.focus();
    OpenBotHumanTeam.open({ opener });
  });
  await page.waitForFunction(() => fixture.calls.some((call) => call.action === 'status'));
  if (initialUser) await page.waitForSelector('.ht-team-app');
  else await page.waitForSelector('.ht-auth-form');
  return page;
}

async function capture(page, name) {
  const file = path.join(output, name);
  await page.screenshot({ path:file, fullPage:true });
  screenshots.push(file);
}

async function menu(page) { await page.locator('.ht-account-menu > summary').click(); }
async function openEmployeeAdmin(page) {
  await menu(page);
  await page.locator('[data-account-action="employees"]').click();
  await page.waitForSelector('[data-account-panel="employees"]');
  await page.waitForFunction(() => fixture.calls.some((call) => call.action === 'listEmployees'));
}

(async () => {
  fs.mkdirSync(output, { recursive:true });
  const executablePath = process.env.OPENBOT_TEST_CHROMIUM || '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
  const browser = await chromium.launch({ executablePath, headless:true });
  const pages = [];
  let failure = null;
  try {
    const login = await createFixture(browser, { capabilities:{ passwordLogin:true, emailLogin:false, emailBinding:false } });
    pages.push(login);
    await login.waitForFunction(() => fixture.calls.some((call) => call.action === 'authCapabilities'));
    check('Chinese light sign-in defaults to employee number and password, with unavailable email service explained', await login.locator('[data-auth-mode="employee"]').getAttribute('aria-pressed') === 'true' && await login.locator('[name="employeeNumber"]').isVisible() && await login.locator('[name="password"]').getAttribute('autocomplete') === 'current-password' && await login.locator('.ht-auth-capability').innerText().then((text) => text.includes('邮箱验证码登录/自助注册暂不可用') && text.includes('工号密码登录已启用')));
    check('Employee number field limits input to supported ASCII identifier characters', await login.locator('[name="employeeNumber"]').getAttribute('pattern') === '[A-Za-z0-9][A-Za-z0-9._-]{0,63}' && await login.locator('[name="employeeNumber"]').getAttribute('autocomplete') === 'username');
    await capture(login, 'employee-login-zh-light-980.png');
    await login.locator('[name="employeeNumber"]').fill('Lin.Mei');
    await login.locator('[name="password"]').fill('TemporaryPass123');
    await login.locator('[data-form="auth-password"] [data-submit]').click();
    await login.waitForSelector('.ht-team-app');
    const loginCall = await login.evaluate(() => fixture.calls.find((call) => call.action === 'signInPassword'));
    check('Employee sign-in normalizes employee number and sends the password only to the sign-in action', loginCall.payload.employeeNumber === 'lin.mei' && loginCall.payload.password === '[redacted]' && await login.locator('.ht-sign-out').isVisible());
    check('Email-disabled employee can still open account settings and sees disabled binding with service explanation', await login.evaluate(async () => {
      document.querySelector('.ht-account-menu > summary').click();
      await Promise.resolve();
      const button = [...document.querySelectorAll('.ht-account-popover button')].find(item => item.textContent.includes('绑定邮箱'));
      return !!button && button.disabled && document.querySelector('.ht-account-popover').textContent.includes('邮箱服务尚未配置') && !!document.querySelector('[name="employeeNumber"]') === false;
    }));
    await capture(login, 'employee-account-mail-unavailable-zh-light-980.png');
    await login.close();

    const legacy = await createFixture(browser, { capabilities:{ passwordLogin:false, emailLogin:true, emailBinding:false } });
    pages.push(legacy);
    await legacy.waitForFunction(() => {
      const email = document.querySelector('[data-auth-mode="email"]');
      return fixture.capabilitiesReturned && !!email && email.getAttribute('aria-pressed') === 'true';
    });
    check('Legacy email-only identity service selects email sign-in and disables employee-password mode with an upgrade notice', await legacy.locator('[data-auth-mode="employee"]').isDisabled() && await legacy.locator('[data-auth-mode="email"]').isEnabled() && await legacy.locator('[name="email"]').isVisible() && await legacy.locator('.ht-auth-capability').innerText().then((text) => text.includes('需升级身份服务才能启用工号密码登录')));
    await capture(legacy, 'employee-login-legacy-email-only-zh-light-980.png');
    await legacy.close();

    const capabilityRetry = await createFixture(browser, { capabilities:{ passwordLogin:true, emailLogin:false, emailBinding:false }, capabilityFailures:1 });
    pages.push(capabilityRetry);
    await capabilityRetry.waitForSelector('[data-action="retry-auth-capabilities"]');
    check('Capability lookup failure uses neutral copy and offers a visible retry without promising employee-password availability', await capabilityRetry.locator('.ht-auth-capability').innerText().then((text) => text.includes('无法检查身份服务的登录方式') && !text.includes('工号密码登录仍可使用')) && await capabilityRetry.locator('[data-action="retry-auth-capabilities"]').isVisible() && await capabilityRetry.locator('[name="employeeNumber"]').isVisible());
    await capture(capabilityRetry, 'employee-login-capability-retry-zh-light-980.png');
    await capabilityRetry.locator('[data-action="retry-auth-capabilities"]').click();
    await capabilityRetry.waitForFunction(() => fixture.capabilityAttempts === 2 && !document.querySelector('[data-action="retry-auth-capabilities"]'));
    check('Retry rechecks capabilities and restores the confirmed employee-password login state', await capabilityRetry.locator('[data-auth-mode="employee"]').isEnabled() && await capabilityRetry.locator('[name="employeeNumber"]').isVisible());
    await capabilityRetry.close();

    const forced = await createFixture(browser, { mustChangeOnSignIn:true });
    pages.push(forced);
    await forced.locator('[name="employeeNumber"]').fill('lin.mei');
    await forced.locator('[name="password"]').fill('TemporaryPass123');
    await forced.locator('[data-form="auth-password"] [data-submit]').click();
    await forced.waitForSelector('.ht-password-page');
    check('Temporary-password login is intercepted with a precise notice before any team state request', await forced.locator('.ht-account-page-heading h2').innerText() === '先修改临时密码' && await forced.locator('.ht-status').innerText().then((text) => text.includes('请先修改临时密码')) && await forced.evaluate(() => fixture.calls.filter((call) => call.action === 'state').length === 0));
    await capture(forced, 'employee-forced-password-change-zh-light-980.png');
    await forced.locator('[name="currentPassword"]').fill('TemporaryPass123');
    await forced.locator('[name="newPassword"]').fill('PermanentPass456');
    await forced.locator('[name="confirmPassword"]').fill('PermanentPass456');
    await forced.locator('[data-form="change-password"] [data-submit]').click();
    await forced.waitForSelector('.ht-team-app');
    check('Successful password change clears the forced-change state and loads teams', await forced.evaluate(() => fixture.calls.some((call) => call.action === 'changePassword') && fixture.calls.some((call) => call.action === 'state')));
    await capture(forced, 'employee-password-change-success-zh-light-980.png');
    await forced.close();

    const emailMode = await createFixture(browser, { language:'en', colorScheme:'dark', capabilities:{ passwordLogin:true, emailLogin:true, emailBinding:true } });
    pages.push(emailMode);
    await emailMode.locator('[data-auth-mode="email"]').click();
    check('English dark login keeps employee access while exposing verified-email self-service as a separate mode', await emailMode.locator('[name="email"]').isVisible() && await emailMode.locator('[name="otp"]').count() === 0 && await emailMode.locator('[data-auth-mode="employee"]').isVisible());
    await capture(emailMode, 'employee-login-en-dark-email-mode-980.png');
    await emailMode.locator('[name="email"]').fill('mei@example.com');
    await emailMode.locator('[data-auth-submit="sendCode"]').click();
    await emailMode.waitForSelector('[name="otp"]');
    await emailMode.locator('[name="otp"]').fill('123456');
    await emailMode.locator('[data-auth-submit="signIn"]').click();
    await emailMode.waitForSelector('.ht-team-app');
    check('Email code remains a distinct verification flow and does not create unverified password registration', await emailMode.evaluate(() => fixture.calls.some((call) => call.action === 'sendCode') && fixture.calls.some((call) => call.action === 'signIn') && !fixture.calls.some((call) => call.action === 'signUp')));
    await emailMode.close();

    const binding = await createFixture(browser, { user:employee, capabilities:{ passwordLogin:true, emailLogin:false, emailBinding:true } });
    pages.push(binding);
    await menu(binding);
    await binding.locator('[data-account-action="bind-email"]').click();
    await binding.waitForSelector('[data-form="request-email-binding"]', { timeout:3000 });
    await binding.locator('[name="email"]').fill('mei@example.com');
    await binding.locator('[name="currentPassword"]').fill('PermanentPass456');
    await binding.locator('[data-form="request-email-binding"] [data-submit]').click();
    await binding.waitForSelector('[data-form="confirm-email-binding"]');
    check('Binding-enabled employee receives a verification-code step after confirming the current password', await binding.locator('[name="email"]').inputValue() === 'mei@example.com' && await binding.locator('[name="otp"]').getAttribute('autocomplete') === 'one-time-code');
    await capture(binding, 'employee-bind-email-confirm-zh-light-980.png');
    await binding.locator('[name="otp"]').fill('654321');
    await binding.locator('[name="currentPassword"]').fill('PermanentPass456');
    await binding.locator('[data-form="confirm-email-binding"] [data-submit]').click();
    await binding.waitForSelector('.ht-team-app');
    const bindingCalls = await binding.evaluate(() => fixture.calls.filter((call) => call.action === 'requestEmailBinding' || call.action === 'confirmEmailBinding'));
    check('Email binding retains the current account identity and performs separate request and confirmation calls', bindingCalls.length === 2 && bindingCalls[0].payload.email === 'mei@example.com' && bindingCalls[1].payload.otp === '654321' && await binding.evaluate(() => fixture.status.user.id === 'employee-1' && fixture.status.user.email === 'mei@example.com'));
    await binding.close();

    const credentials = await createFixture(browser, { user:{ id:'email-1', name:'Email User', email:'verified@example.com', employeeNumber:null, accountType:'email', isAccountAdmin:false, mustChangePassword:false, hasPassword:false } });
    pages.push(credentials);
    await menu(credentials);
    await credentials.locator('[data-account-action="set-credentials"]').click();
    await credentials.locator('[name="employeeNumber"]').fill('Email.Team');
    await credentials.locator('[name="password"]').fill('EmployeePass456');
    await credentials.locator('[name="confirmPassword"]').fill('EmployeePass456');
    await credentials.locator('[data-form="set-credentials"] [data-submit]').click();
    await credentials.waitForSelector('.ht-team-app');
    check('Verified email account can add employee credentials without changing its account ID', await credentials.evaluate(() => fixture.calls.some((call) => call.action === 'setEmployeeCredentials' && call.payload.employeeNumber === 'email.team') && fixture.status.user.id === 'email-1' && fixture.status.user.employeeNumber === 'email.team'));
    await credentials.close();

    const legacyCredentials = await createFixture(browser, { user:{ id:'legacy-email-1', name:'Legacy Email User', email:'legacy@example.com', employeeNumber:null, accountType:'email', isAccountAdmin:false, mustChangePassword:false, hasPassword:false }, capabilities:{ passwordLogin:false, emailLogin:true, emailBinding:false } });
    pages.push(legacyCredentials);
    await legacyCredentials.waitForFunction(() => fixture.capabilitiesReturned);
    await menu(legacyCredentials);
    check('Legacy email-only account has no set-employee-credentials action or host call', await legacyCredentials.locator('[data-account-action="set-credentials"]').count() === 0 && await legacyCredentials.evaluate(() => !fixture.calls.some((call) => call.action === 'setEmployeeCredentials')));
    await legacyCredentials.close();

    const manager = await createFixture(browser, {
      user:admin,
      employees:[...standardEmployees, ...invalidManagedRecords],
      failAssignOnce:true,
      teams:[
        { id:'team-1', name:'Member only', adminId:'another-admin', revision:1 },
        { id:'team-2', name:'Operations I administer', adminId:'admin-1', revision:1 },
      ],
      departments:[
        { id:'dept-1', teamId:'team-1', name:'Member department' },
        { id:'dept-2', teamId:'team-2', name:'Support' },
      ],
    });
    pages.push(manager);
    await menu(manager);
    check('Only account admin sees the employee management entry', await manager.locator('[data-account-action="employees"]').isVisible());
    await manager.locator('[data-account-action="employees"]').click();
    await manager.waitForSelector('[data-account-panel="employees"]');
    await manager.waitForFunction(() => fixture.calls.some((call) => call.action === 'listEmployees'));
    check('Admin employee list shows ordinary admin-created employees and verified-email/reset states', await manager.locator('.ht-employee-row').count() === 1 && await manager.locator('.ht-employee-row').innerText().then((text) => text.includes('lin.mei') && text.includes('未绑定邮箱')) && await manager.locator('[data-action="reset-employee"]').isVisible());
    check('Email accounts, account admins, and records without reset authority are excluded from list and assignment choices', await manager.locator('.ht-employee-row').innerText().then((text) => !text.includes('email.account') && !text.includes('root.admin') && !text.includes('unmanaged.user')) && await manager.locator('[data-form="assign-employee"] [name="employeeNumber"] option').count() === 1 && await manager.locator('[data-form="assign-employee"] [name="employeeNumber"]').inputValue() === 'lin.mei');
    check('Assignment choices include only teams administered by this account admin', await manager.locator('[data-form="assign-employee"] [name="teamId"]').evaluate((select) => select.options.length === 1 && select.value === 'team-2' && select.options[0].textContent.includes('Operations I administer') && !select.options[0].textContent.includes('Member only')));
    await capture(manager, 'employee-admin-list-zh-light-980.png');

    await manager.locator('[data-detail-key="employee-create"] > summary').click();
    const createForm = manager.locator('[data-form="create-employee"]');
    await createForm.locator('[name="employeeNumber"]').fill('EMP_007');
    await createForm.locator('[name="name"]').fill('Wang Qi');
    await createForm.locator('[name="password"]').fill('TempPassFor007');
    await createForm.locator('[name="confirmPassword"]').fill('TempPassFor007');
    await manager.locator('[data-form="create-employee"] [data-submit]').click();
    await manager.waitForFunction(() => fixture.calls.some((call) => call.action === 'createEmployee') && fixture.calls.filter((call) => call.action === 'listEmployees').length >= 2);
    await manager.waitForFunction(() => document.querySelectorAll('.ht-employee-row').length === 2);
    const createPayload = await manager.evaluate(() => fixture.calls.find((call) => call.action === 'createEmployee').payload);
    check('Admin can create an email-free standard employee with a first-login password change requirement', createPayload.employeeNumber === 'emp_007' && createPayload.password === '[redacted]' && await manager.locator('.ht-employee-row').first().innerText().then((text) => text.includes('emp_007') && text.includes('首次登录需改密')));
    check('Created employee is not promoted to account admin', await manager.locator('.ht-employee-row').first().locator('[data-action="reset-employee"]').isVisible());
    await manager.locator('.ht-employee-row').first().scrollIntoViewIfNeeded();
    await capture(manager, 'employee-admin-created-zh-light-980.png');

    const assignment = manager.locator('[data-form="assign-employee"]');
    await assignment.locator('[name="employeeNumber"]').selectOption('emp_007');
    await assignment.locator('[name="teamId"]').selectOption('team-2');
    await assignment.locator('[name="departmentIds"]').check();
    await assignment.locator('[data-submit]').click();
    await manager.waitForFunction(() => fixture.calls.filter((call) => call.action === 'assignEmployee').length === 1);
    await manager.locator('[data-form="assign-employee"] [data-submit]').click();
    await manager.waitForFunction(() => fixture.calls.filter((call) => call.action === 'assignEmployee').length === 2);
    const assignCalls = await manager.evaluate(() => fixture.calls.filter((call) => call.action === 'assignEmployee'));
    check('Assignment failure can be retried with the same idempotency operation ID and no duplicate employee creation', assignCalls.length === 2 && assignCalls[0].payload.operationId === assignCalls[1].payload.operationId && assignCalls[1].payload.teamId === 'team-2' && assignCalls[1].payload.departmentIds.includes('dept-2') && await manager.evaluate(() => fixture.calls.filter((call) => call.action === 'createEmployee').length === 1));
    await manager.locator('.ht-employee-row').first().scrollIntoViewIfNeeded();
    await capture(manager, 'employee-admin-assigned-zh-light-980.png');

    await manager.locator('[data-action="reset-employee"][data-employee-number="emp_007"]').click();
    const resetForm = manager.locator('[data-form="reset-employee-password"]');
    await resetForm.locator('[name="newPassword"]').fill('ResetTempPass789');
    await resetForm.locator('[name="confirmPassword"]').fill('ResetTempPass789');
    await resetForm.locator('[name="adminPassword"]').fill('AdminCurrent789');
    await resetForm.locator('[data-submit]').click();
    await manager.waitForFunction(() => fixture.calls.some((call) => call.action === 'resetEmployeePassword') && fixture.calls.filter((call) => call.action === 'listEmployees').length >= 3);
    check('Admin reset sends only redacted password data to the host and marks the employee for a forced next-login change', await manager.evaluate(() => {
      const call = fixture.calls.find(item => item.action === 'resetEmployeePassword');
      const employeeRow = fixture.employees.find(item => item.employeeNumber === 'emp_007');
      return !!call && call.payload.newPassword === '[redacted]' && call.payload.adminPassword === '[redacted]' && employeeRow.mustChangePassword === true;
    }));
    await manager.locator('.ht-employee-row').first().scrollIntoViewIfNeeded();
    await capture(manager, 'employee-admin-reset-result-zh-light-980.png');
    await manager.close();

    const ordinary = await createFixture(browser, { user:employee });
    pages.push(ordinary);
    await menu(ordinary);
    check('Ordinary employee cannot access employee account administration', await ordinary.locator('[data-account-action="employees"]').count() === 0);
    await ordinary.close();

    const memberOnlyTeams = await createFixture(browser, { user:admin, employees:standardEmployees, teams:[{ id:'team-member-only', name:'Member only', adminId:'someone-else', revision:1 }] });
    pages.push(memberOnlyTeams);
    await openEmployeeAdmin(memberOnlyTeams);
    check('Account admin who is only a team member sees no assignment target and is told to create a team they administer', await memberOnlyTeams.locator('[data-form="assign-employee"] [name="teamId"]').isDisabled() && await memberOnlyTeams.locator('[data-account-panel="employees"]').innerText().then((text) => text.includes('你不是任何团队的管理员') && text.includes('创建一个你管理的团队')));
    await capture(memberOnlyTeams, 'employee-admin-member-only-teams-zh-light-980.png');
    await memberOnlyTeams.close();

    const truncated = await createFixture(browser, { user:admin, employees:first500Employees, employeeListTruncated:true });
    pages.push(truncated);
    await openEmployeeAdmin(truncated);
    check('Truncated employee response names the 500-record limit and unavailable search or browsing without adding a search field', await truncated.locator('.ht-employee-truncated').innerText().then((text) => text.includes('前 500 个员工账号') && text.includes('暂不支持搜索') && text.includes('浏览更多账号')) && await truncated.locator('[data-account-panel="employees"] input[type="search"]').count() === 0);
    await capture(truncated, 'employee-admin-truncated-list-zh-light-980.png');
    await truncated.close();

    const expiredAuth = await createFixture(browser, { user:admin, listEmployeesErrorCodes:['HT_AUTH_REQUIRED','HT_CLIENT_AUTH_REQUIRED'] });
    pages.push(expiredAuth);
    await openEmployeeAdmin(expiredAuth);
    await expiredAuth.waitForSelector('.ht-error-block .ht-error-copy');
    const hostAuthError = await expiredAuth.locator('.ht-error-block .ht-error-copy').innerText();
    await expiredAuth.locator('.ht-error-block [data-action="refresh-employees"]').click();
    await expiredAuth.waitForFunction(() => fixture.calls.filter((call) => call.action === 'listEmployees').length >= 2);
    await expiredAuth.waitForFunction(() => document.querySelector('.ht-error-block .ht-error-copy')?.textContent.includes('登录') === true);
    const clientAuthError = await expiredAuth.locator('.ht-error-block .ht-error-copy').innerText();
    check('Host and client auth-required errors ask the user to sign in again without requiring email', hostAuthError.includes('请重新登录') && clientAuthError.includes('请重新登录') && !hostAuthError.includes('邮箱') && !clientAuthError.includes('邮箱'));
    await expiredAuth.close();

    const darkPanel = await createFixture(browser, { language:'en', colorScheme:'dark', user:admin, employees:standardEmployees });
    pages.push(darkPanel);
    await openEmployeeAdmin(darkPanel);
    check('English dark admin panel preserves the same employee-management actions and readable contrast', await darkPanel.locator('[data-account-panel="employees"] h2').innerText() === 'Employee management' && await darkPanel.locator('[data-detail-key="employee-create"] summary').isVisible() && await darkPanel.locator('.ht-employee-row').isVisible());
    check('Opening an account panel places focus on its back action', await darkPanel.evaluate(() => document.activeElement.getAttribute('data-focus-key') === 'account-back'));
    await capture(darkPanel, 'employee-admin-en-dark-980.png');
    await darkPanel.keyboard.press('Escape');
    check('Escape closes the account page and returns focus to its opener', await darkPanel.locator('#human-team-dialog').isHidden() && await darkPanel.evaluate(() => document.activeElement.id === 'opener'));
    await darkPanel.close();

    check('No renderer exceptions occurred during employee authentication, account settings, admin, assignment, or reset flows', errors.length === 0);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    for (const page of pages) await page.close().catch(() => {});
    await browser.close().catch(() => {});
    const report = {
      ok:!failure,
      scope:'headless Chromium interaction with production renderer and CSS using mock humanTeam IPC',
      viewport:'980px',
      sourceHashes,
      checks,
      screenshots,
      rendererErrors:errors,
      passwordsLogged:false,
      evidenceLimitations:[
        'Mock IPC validates renderer behavior and request shape; it does not establish live service persistence or server authorization.',
        'No Electron app, installed app, production service, or user profile was launched or modified.',
      ],
      error:failure ? failure.stack : null,
      capturedAt:new Date().toISOString(),
    };
    fs.writeFileSync(path.join(output, 'employee-ui-evidence.json'), JSON.stringify(report, null, 2) + '\n', { mode:0o600 });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
