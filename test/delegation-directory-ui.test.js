'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const evidenceDir = process.env.OPENBOT_UI_EVIDENCE ||
  '/Volumes/SanDisk/OpenBot/delegation-phase1-apply.73sS7hL8/evidence/ui';
const css = fs.readFileSync(path.join(root, 'renderer/openbot-human-team.css'), 'utf8');

function check(list, name, pass, detail = '') {
  list.push({ name, pass: Boolean(pass), ...(detail ? { detail } : {}) });
  assert.equal(pass, true, detail ? `${name}: ${detail}` : name);
}

async function openDevicesPage(browser, fixture, options = {}) {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 860 },
    colorScheme: options.scheme || 'light',
  });
  await page.route('**/*', route => route.abort());
  await page.setContent(
    '<!doctype html><html lang="' + (options.language || 'zh-CN') + '"><head><meta charset="utf-8"><style>' + css + '</style><style>' +
    ':root{--bg:#fff;--bg-panel:#fafafa;--bg-hover:#ececf0;--bg-active:#e3e7ed;--border:#d3d3d9;--border-soft:#e8e8ec;--text:#222226;--text-2:#51515a;--text-3:#686871;--accent:#0866d5;--mac-action:#0866d5;--mac-control:#fff;--mac-scrim:rgb(25 25 30 / 24%);--danger:#bd332c;--ok:#237344}' +
    '@media(prefers-color-scheme:dark){:root{--bg:#171a20;--bg-panel:#1d2128;--bg-hover:#282e38;--bg-active:#303845;--border:#373e49;--border-soft:#2b313a;--text:#e8ebef;--text-2:#b5bdc8;--text-3:#9aa3b0;--accent:#78a5ff;--mac-action:#477bd4;--mac-control:#20252d;--mac-scrim:rgb(5 6 8 / 68%);--danger:#ff8a83;--ok:#6bd695}}' +
    'body{margin:0;background:#c9c9cb;color:var(--text);font:13px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}</style></head><body><button id="opener">Settings</button></body></html>'
  );
  await page.addScriptTag({ content: `
    window.OpenBotI18n = {
      locale: ${JSON.stringify(options.language || 'zh-CN')},
      t: (zh, en) => document.documentElement.lang === 'en' ? en : zh
    };
    window.__dirCalls = [];
    window.fixture = ${JSON.stringify(fixture)};
    window.bridge = {
      humanTeam: async (action, input) => {
        window.__dirCalls.push({ action, input: input || {} });
        const f = window.fixture;
        if (action === 'status') return structuredClone(f.status);
        if (action === 'networkDirectory') return structuredClone(f.directory);
        if (action === 'state') return { account: f.status.user, teams: [], members: [], rooms: [], departments: [], transfers: [] };
        if (action === 'authCapabilities') return { ok: true, passwordLogin: true, emailLogin: false, emailBinding: false };
        if (action === 'ssoProviders') return { ok: true, providers: [] };
        if (['networkConnect', 'networkRevoke', 'assignTask', 'submitTask'].includes(action)) {
          throw new Error('Forbidden action from read-only directory test: ' + action);
        }
        return { ok: true };
      },
      onNodeExecutionStatus: () => () => {}
    };
  ` });
  await page.addScriptTag({ path: path.join(root, 'renderer/openbot-human-team.js') });
  await page.evaluate(() => {
    OpenBotHumanTeam.init({ bridge: window.bridge, personal: true });
    OpenBotHumanTeam.open({ opener: document.getElementById('opener') });
  });
  await page.locator('[data-account-panel="devices"]').waitFor();
  await page.waitForTimeout(150);
  return page;
}

test('delegated directory UI renders fresh/unverified/stale read-only rows without probing or dispatching', async t => {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const browser = await chromium.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  });
  t.after(async () => { await browser.close(); });

  const now = Date.now();
  const baseDirectory = {
    available: true,
    readOnly: true,
    source: 'local-cache',
    observedAt: now - 2000,
    localDeviceId: 'mac-controller',
    hosts: [],
    devices: [
      { id: 'mac-controller', name: 'MacController', platform: 'darwin', online: true, executor: false, observedAt: now - 1000, directoryState: 'fresh', execution: { state: 'controller', readyBotCount: 0 }, dispatchable: false, canDelegate: false },
      { id: 'nas-verified', name: 'VerifiedNode', platform: 'linux', online: true, executor: true, observedAt: now - 1000, directoryState: 'fresh', execution: { state: 'ready', readyBotCount: 2 }, dispatchable: false, canDelegate: false },
      { id: 'edge-unverified', name: 'UnverifiedNode', platform: 'linux', online: true, executor: true, directoryState: 'unknown', execution: { state: 'unknown', readyBotCount: 0 }, dispatchable: false, canDelegate: false },
      { id: 'old-stale', name: 'StaleNode', platform: 'linux', online: false, executor: true, observedAt: now - 600_000, directoryState: 'stale', execution: { state: 'unknown', readyBotCount: 0 }, dispatchable: false, canDelegate: false },
    ],
  };

  let currentFixture = {
    status: {
      configured: true,
      signedIn: true,
      identityURL: 'https://id.invalid',
      nodeURL: 'https://hub.invalid',
      user: { id: 'usr_01', email: 'owner@example.com', name: 'Owner' },
      network: {
        available: true,
        localDeviceId: 'mac-controller',
        devices: baseDirectory.devices,
        hosts: [],
      },
    },
    directory: baseDirectory,
  };

  const variants = [];

  for (const v of [
    { id: 'zh-light', language: 'zh-CN', scheme: 'light', file: 'delegation-directory-zh-light.png' },
    { id: 'en-dark', language: 'en', scheme: 'dark', file: 'delegation-directory-en-dark.png' },
  ]) {
    const checks = [];
    const page = await openDevicesPage(browser, currentFixture, v);
    const panelText = await page.locator('[data-account-panel="devices"]').innerText();
    const calls = await page.evaluate(() => window.__dirCalls.map(c => c.action));

    check(checks, 'displays VerifiedNode and StaleNode', panelText.includes('VerifiedNode') && panelText.includes('StaleNode'), panelText);
    check(checks, 'shows distinct observed / unverified / stale labels',
      v.language === 'zh-CN'
        ? panelText.includes('已观测') && panelText.includes('未验证') && panelText.includes('已过期')
        : panelText.includes('observed') && panelText.includes('unverified') && panelText.includes('stale'),
      panelText);
    check(checks, 'does not trigger connect/revoke/dispatch actions',
      !calls.some(a => ['networkConnect', 'networkRevoke', 'assignTask', 'submitTask', 'requestAI'].includes(a)),
      JSON.stringify(calls));

    await page.screenshot({ path: path.join(evidenceDir, v.file) });
    variants.push({ variant: v.id, screenshot: path.join(evidenceDir, v.file), checks, calls });
    await page.close();
  }

  // Scope change + revoke removes node cleanly after reopen/refresh
  currentFixture = {
    ...currentFixture,
    status: {
      ...currentFixture.status,
      network: { available: false, localDeviceId: null, devices: [], hosts: [] },
    },
    directory: { available: false, readOnly: true, source: 'local-cache', observedAt: null, devices: [], hosts: [] },
  };
  const clearedPage = await openDevicesPage(browser, currentFixture, { language: 'zh-CN', scheme: 'light' });
  const clearedText = await clearedPage.locator('[data-account-panel="devices"]').innerText();
  assert.equal(clearedText.includes('VerifiedNode'), false);
  await clearedPage.screenshot({ path: path.join(evidenceDir, 'delegation-directory-cleared.png') });
  await clearedPage.close();

  const receipt = {
    ok: true,
    checkedAt: new Date().toISOString(),
    variants,
    files: {
      rendererJsSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'renderer/openbot-human-team.js'))).digest('hex'),
    },
  };
  fs.writeFileSync(path.join(evidenceDir, 'directory-ui-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
});
