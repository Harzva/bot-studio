'use strict';
// Production renderer in headless Chromium. Appearance writes use the real
// Appearance service and an isolated ui-appearance.json profile.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const appearanceControls = {
  theme: '#set-theme', language: '#set-language', font: '#set-chat-font', fontSize: '#set-chat-font-size',
  chatNavigation: '#s-history-side',
  ...Object.fromEntries(['small', 'medium', 'large'].map(size => [`avatar-${size}`, `[data-avatar-size-option="${size}"]`]))
};
const roleControls = scope => {
  const prefix = scope === 'global' ? 'set-role-label' : 'set-role-label-bot';
  return {
    [`${scope}-scope`]: '#set-role-label-scope',
    ...(scope === 'bot' ? { 'bot-target': '#set-role-label-bot' } : {}),
    ...Object.fromEntries(['primary', 'leader', 'member'].flatMap(role => ['zh', 'en'].map(language =>
      [`${scope}-${role}-${language}`, `#${prefix}-${role}-${language}`]))),
    [`${scope}-save`]: `#set-role-label-${scope}-save`,
    [`${scope}-restore`]: `#role-label-${scope}-panel .role-label-reset-menu > summary`
  };
};
const restoreControls = scope => scope === 'global' ? { 'global-restore-defaults': '#set-role-label-global-reset' } :
  Object.fromEntries(['primary', 'leader', 'member'].map(role =>
    [`bot-restore-${role}`, `#role-label-bot-panel [data-role-label-reset="${role}"]`]));
const transparent = color => color === 'transparent' || /,\s*0\)$/.test(color);
const painted = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));

async function setGeneralSettingsTheme(page, scheme, emulateNativeTheme) {
  const theme = page.locator('#set-theme');
  if (await theme.inputValue() !== scheme) await theme.selectOption(scheme);
  await page.waitForFunction(async value => {
    const theme = document.querySelector('#set-theme');
    const preferences = await window.grokbot.getAppearance();
    return theme.value === value && !theme.disabled && preferences.theme === value && preferences.effective === value;
  }, scheme);
  // Headless Chromium has no Electron nativeTheme. Mirror the effective value
  // returned by the isolated Appearance service; packaged Electron needs no override.
  if (emulateNativeTheme) await page.emulateMedia({ colorScheme: (await page.evaluate(() => window.grokbot.getAppearance())).effective });
  await page.waitForFunction(value => {
    const root = getComputedStyle(document.documentElement);
    return matchMedia(`(prefers-color-scheme: ${value})`).matches &&
      (value === 'dark' ? root.colorScheme === 'dark' : root.colorScheme.split(' ').includes('light'));
  }, scheme);
  await painted(page);
}

async function measureGeneralSettings(page, scheme, out) {
  const theme = await page.evaluate(async () => {
    const { theme: saved, effective } = await window.grokbot.getAppearance();
    return { selected: document.querySelector('#set-theme').value, saved, effective,
      media: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
      colorScheme: getComputedStyle(document.documentElement).colorScheme,
      surface: getComputedStyle(document.querySelector('#set-mask')).backgroundColor };
  });
  for (const key of ['selected', 'saved', 'effective', 'media']) assert.equal(theme[key], scheme, `settings theme: ${key}`);
  assert.ok(scheme === 'dark' ? theme.colorScheme === 'dark' : theme.colorScheme.split(' ').includes('light'), `computed CSS color scheme: ${theme.colorScheme}`);

  const controls = {}, keyboard = {}, screenshots = {};
  const stateOf = locator => locator.evaluate(el => {
    const s = getComputedStyle(el);
    let surroundingBackground;
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      const fill = getComputedStyle(parent).backgroundColor;
      if (fill !== 'transparent' && !/,\s*0\)$/.test(fill)) { surroundingBackground = fill; break; }
    }
    return { tag: el.localName, border: [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth],
      boxShadow: s.boxShadow, background: s.backgroundColor, outlineWidth: s.outlineWidth,
      outlineStyle: s.outlineStyle, outlineColor: s.outlineColor, outlineOffset: s.outlineOffset,
      surroundingBackground, focused: document.activeElement === el, focusVisible: el.matches(':focus-visible') };
  });
  const resetPointerAndFocus = async () => {
    const sidebar = await page.locator('.settings-sidebar').boundingBox();
    assert.ok(sidebar);
    await page.mouse.move(sidebar.x + 4, sidebar.y + 8);
    await page.evaluate(() => document.activeElement?.blur());
    await painted(page);
  };
  const measure = async set => {
    for (const [name, selector] of Object.entries(set)) {
      const el = page.locator(selector);
      assert.ok(await el.isVisible() && await el.isEnabled(), `${scheme}: ${name} is usable`);
      const style = await stateOf(el);
      assert.deepEqual(style.border, ['0px', '0px', '0px', '0px'], `${scheme}: ${name} has a border`);
      assert.equal(style.boxShadow, 'none', `${scheme}: ${name} has a shadow`);
      assert.ok(!style.focused && !style.focusVisible && (style.outlineStyle === 'none' || style.outlineWidth === '0px'), `${scheme}: ${name} has a resting outline`);
      if (style.tag === 'input' || style.tag === 'select') {
        const outside = style.surroundingBackground || theme.surface;
        assert.ok(!transparent(style.background) && style.background !== outside,
          `${scheme}: ${name} field fill ${style.background} blends into ${outside}`);
      }
      controls[name] = style;
    }
  };
  const tabTo = async (name, selector) => {
    const el = page.locator(selector);
    // Use actual Tab navigation in the modal, so focus-visible is not inferred
    // from a class or a synthetic key event. Start one Tab before the target.
    await el.focus();
    await page.keyboard.press('Shift+Tab');
    assert.ok(!(await stateOf(el)).focused, `${scheme}: keyboard did not leave ${name}`);
    await page.keyboard.press('Tab');
    const style = await stateOf(el);
    // An outward ring is seen against its surroundings. A filled primary
    // button may legitimately use the same accent for its fill and ring.
    const behindOutline = parseFloat(style.outlineOffset) < 0 ? style.background : style.surroundingBackground || theme.surface;
    assert.ok(style.focused && style.focusVisible && style.outlineStyle === 'solid' && parseFloat(style.outlineWidth) >= 2 &&
      !transparent(style.outlineColor) && style.outlineColor !== behindOutline,
    `${scheme}: keyboard outline is missing for ${name}: ${JSON.stringify(style)}`);
    keyboard[name] = style;
  };
  const scrollTo = selector => page.locator(selector).evaluate(el => {
    const port = el.closest('.settings-panels');
    port.scrollTop += el.getBoundingClientRect().top - port.getBoundingClientRect().top - 24;
  });
  const shot = async (kind, visible) => {
    await painted(page);
    const view = await page.evaluate(selectors => {
      const port = document.querySelector('.settings-panels').getBoundingClientRect();
      const area = { left: Math.max(0, port.left), right: Math.min(innerWidth, port.right),
        top: Math.max(0, port.top), bottom: Math.min(innerHeight, port.bottom) };
      const boxes = Object.fromEntries(Object.entries(selectors).map(([name, selector]) => {
        const el = document.querySelector(selector), { left, right, top, bottom } = el.getBoundingClientRect();
        const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
        return [name, { left, right, top, bottom, hit: el.contains(hit) }];
      }));
      return { width: innerWidth, height: innerHeight, area, boxes };
    }, visible);
    for (const [name, box] of Object.entries(view.boxes)) {
      assert.ok(box.hit && box.left >= view.area.left && box.right <= view.area.right && box.top >= view.area.top && box.bottom <= view.area.bottom,
        `${scheme}: ${name} is clipped or covered in ${kind}: ${JSON.stringify({ box, view: view.area })}`);
    }
    const file = `settings-general-${scheme}-${kind}.png`;
    const png = await page.screenshot({ path: path.join(out, file), animations: 'disabled', scale: 'css' });
    screenshots[kind] = { file, sha256: crypto.createHash('sha256').update(png).digest('hex'), ...view };
  };

  await resetPointerAndFocus();
  await measure(appearanceControls);
  const avatars = await page.locator('#set-sidebar-avatar-size [role=radio]').evaluateAll(items => items.map(el =>
    ({ size: el.dataset.avatarSizeOption, checked: el.getAttribute('aria-checked') === 'true', tabIndex: el.tabIndex })));
  const selected = avatars.filter(el => el.checked);
  assert.equal(avatars.length, 3);
  assert.equal(selected.length, 1);
  const selectedAvatar = `avatar-${selected[0].size}`;
  const selectedBackground = controls[selectedAvatar].background;
  assert.ok(selected[0].tabIndex === 0 && !transparent(selectedBackground) && selectedBackground !== theme.surface &&
    avatars.filter(el => !el.checked).every(el => el.tabIndex === -1 && controls[`avatar-${el.size}`].background !== selectedBackground),
  `${scheme}: selected avatar size does not stand out through its background`);
  await scrollTo('section[aria-labelledby="set-appearance-heading"]');
  await shot('appearance', appearanceControls);
  for (const [name, selector] of Object.entries(appearanceControls)) {
    if (name.startsWith('avatar-') && name !== selectedAvatar) continue;
    await tabTo(name, selector);
  }
  await tabTo('theme', appearanceControls.theme);
  await scrollTo('section[aria-labelledby="set-appearance-heading"]');
  await shot('appearance-focus', appearanceControls);

  const scopeSelect = page.locator('#set-role-label-scope');
  for (const scope of ['global', 'bot']) {
    if (await scopeSelect.inputValue() !== scope) await scopeSelect.selectOption(scope);
    const set = roleControls(scope), menuItems = restoreControls(scope);
    await resetPointerAndFocus();
    await measure(set);
    for (const [name, selector] of Object.entries(set)) await tabTo(name, selector);
    await resetPointerAndFocus();
    await scrollTo('#set-bot-role-labels');
    await shot(`labels-${scope}`, set);
    await page.locator(set[`${scope}-restore`]).click();
    await resetPointerAndFocus();
    await measure(menuItems);
    for (const [name, selector] of Object.entries(menuItems)) await tabTo(name, selector);
    await scrollTo('#set-bot-role-labels');
    await shot(`restore-${scope}-focus`, { [`${scope}-restore`]: set[`${scope}-restore`], ...menuItems });
    await page.keyboard.press('Escape');
    assert.ok(!(await page.locator(Object.values(menuItems)[0]).isVisible()), `${scheme}: restore menu closes with Escape`);
  }
  await scopeSelect.selectOption('global');
  await resetPointerAndFocus();
  return { theme, controls, keyboard, avatars, screenshots };
}

async function measureCompactPeers(page, out, { ordinary, pinned, notify, filename = 'sidebar-active-peers-compact-large.png' }) {
  const tasks = [[ordinary, pinned], [pinned, ordinary]].map(([botId, delegatorBotId], index) => ({
    id: `qa-compact-peer-${index}`, botId, delegatorBotId, dispatchSource: 'bot', status: 'running',
    title: 'Compact delegation fixture'
  }));
  assert.equal(await page.locator('#sidebar').getAttribute('data-compact'), 'true');
  assert.equal(await page.locator('#sidebar').getAttribute('data-avatar-size'), 'large');
  try {
    // Feed the renderer's ordinary task-update path. No executor is started.
    await notify(tasks);
    const ids = { ordinary, pinned };
    for (const id of Object.values(ids)) {
      const row = page.locator(`#bot-list .bot-item[data-id="${id}"]`);
      await row.locator('.bot-peer-overlay[data-peer-direction="outgoing"]:not([hidden])').waitFor();
      await row.locator('.bot-peer-overlay[data-peer-direction="incoming"]:not([hidden])').waitFor();
    }
    await page.locator('#bot-list').evaluate(el => el.scrollTo(0, 0));
    await painted(page);
    const geometry = await page.evaluate(ids => {
      const list = document.querySelector('#bot-list');
      const listRect = list.getBoundingClientRect(), left = listRect.left + list.clientLeft;
      const clip = { left, right: left + list.clientWidth, top: listRect.top + list.clientTop, bottom: listRect.top + list.clientTop + list.clientHeight };
      const box = el => {
        if (!el) return null;
        const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
        const y = (top + bottom) / 2;
        return { left, right, top, bottom, width, height,
          edgeHits: [left + 1, right - 1].map(x => list.contains(document.elementFromPoint(x, y))) };
      };
      const rows = Object.fromEntries(Object.entries(ids).map(([role, id]) => {
        const row = list.querySelector(`.bot-item[data-id="${id}"]`), stack = row.querySelector('.bot-avatar-stack');
        const part = selector => box(stack.querySelector(`:scope > ${selector}`));
        return [role, { pinned: row.classList.contains('sidebar-pinned-bot'), stack: box(stack), portrait: part('.ob-avatar'),
          incoming: part('.bot-peer-overlay[data-peer-direction="incoming"]:not([hidden])'),
          outgoing: part('.bot-peer-overlay[data-peer-direction="outgoing"]:not([hidden])'),
          signal: part('.bot-node-signal'), star: part('.bot-primary-corner') }];
      }));
      return { clip, overflowX: getComputedStyle(list).overflowX, rows };
    }, ids);
    const png = await page.locator('#sidebar').screenshot({ path: path.join(out, filename), animations: 'disabled' });
    return { ...geometry, shot: { file: filename, sha256: crypto.createHash('sha256').update(png).digest('hex') } };
  } finally {
    await notify(tasks.map(task => ({ ...task, status: 'done' })));
  }
}

function assertCompactPeers(proof, portraitSize = 54) {
  const { clip, rows } = proof;
  assert.equal(rows.ordinary.pinned, false);
  assert.equal(rows.pinned.pinned, true);
  for (const [role, row] of Object.entries(rows)) {
    assert.ok(Math.abs(row.portrait.width - portraitSize) < .6 && Math.abs(row.portrait.height - portraitSize) < .6,
      `${role} large compact portrait is ${portraitSize}px`);
    for (const part of ['portrait', 'incoming', 'outgoing', 'signal', ...(role === 'pinned' ? ['star'] : [])]) {
      const box = row[part];
      assert.ok(box && box.width > 0 && box.height > 0 && box.left >= clip.left - .6 && box.right <= clip.right + .6 &&
        box.top >= clip.top - .6 && box.bottom <= clip.bottom + .6 && box.edgeHits.every(Boolean),
      `${role} ${part} is clipped: ${JSON.stringify({ clip, box, stack: row.stack })}`);
    }
    for (const peer of [row.incoming, row.outgoing]) {
      for (const badge of [row.signal, row.star].filter(Boolean)) {
        assert.ok(badge.right <= peer.left + .6 || peer.right <= badge.left + .6 ||
          badge.bottom <= peer.top + .6 || peer.bottom <= badge.top + .6, `${role} active peer covers a sidebar badge`);
      }
    }
  }
}

module.exports = { setGeneralSettingsTheme, measureGeneralSettings, measureCompactPeers, assertCompactPeers };

function runSourceChecks() {
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const { Appearance } = require('../src/appearance');
const root = path.resolve(__dirname, '..');
assert.equal(fs.realpathSync(process.cwd()), fs.realpathSync(root), 'run from this isolated source tree');
const out = process.env.OPENBOT_AVATAR_EVIDENCE;
assert(out && path.isAbsolute(out) && out.includes(`${path.sep}evidence${path.sep}tmp${path.sep}`), 'explicit isolated evidence/tmp directory required');
fs.mkdirSync(out, { recursive: true });
const profileDir = path.join(out, 'isolated-profile');
fs.mkdirSync(profileDir, { recursive: true });
const appearanceFile = path.join(profileDir, 'ui-appearance.json');
if (fs.existsSync(appearanceFile)) throw new Error('refusing to reuse an existing isolated profile');
const nativeTheme = () => {
  let themeSource = 'light';
  return {
    get themeSource() { return themeSource; },
    set themeSource(value) { themeSource = value; },
    get shouldUseDarkColors() { return themeSource === 'dark'; }
  };
};
const getAppearance = () => new Appearance(profileDir, nativeTheme(), { systemLocale: 'zh-CN' });
assert.equal(getAppearance().set('light').effective, 'light');
const bot = (id, name, avatar) => ({ id, name, avatar, color: '#5b8cff', model: 'fixture', persona: '', temperature: .7, messages: [], files: [], skills: [], channels: {}, memory: { profile: '', journal: [] } });
const state = {
  version: 4,
  activeId: 'primary',
  primaryBotId: 'primary',
  view: 'chat',
  showProgress: true,
  showBotInteractions: true,
  bots: [{ ...bot('primary', '主伙伴', 'pal-sprout'), executionLocation: 'node' },
    { ...bot('ordinary-one', 'Codex', 'agent-openai'), executionLocation: 'node' }, bot('ordinary-two', 'Kimi', 'agent-kimi')],
  shared: { files: [], skills: [] }
};
const executors = [{ id: 'dsh', name: 'DeepSeek Harness', authentication: 'api-config' }, { id: 'agent:codex', name: 'Codex' }, { id: 'agent:kimi', name: 'Kimi' }].map(item => ({ ...item, available: true }));
const checks = [], screenshots = [], measurements = [], errors = [];
const generalSettings = {};
let compactPeers, resizedCompactPeers;
let browser;
const check = (name, condition) => { assert.ok(condition, name); checks.push(name); console.log('PASS ' + name); };
const report = () => fs.writeFileSync(path.join(out, 'sidebar-avatar-size-verification.json'), JSON.stringify({
  ok: true,
  scope: 'Production renderer in headless Chromium; synthetic IPC bridge delegates appearance reads/writes to Appearance and the isolated profile file; no Electron or installed app',
  profile: appearanceFile,
  checks,
  measurements,
  generalSettings,
  compactPeers,
  resizedCompactPeers,
  screenshots,
  errors
}, null, 2) + '\n');

(async () => {
  browser = await chromium.launch({
    executablePath: process.env.OPENBOT_TEST_CHROMIUM || '/Users/mac/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    headless: true
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, colorScheme: 'light', reducedMotion: 'reduce',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Electron/44.0.0 Safari/537.36' });
  page.setDefaultTimeout(10000);
  await page.route(/^https?:/, route => route.abort());
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(({ bots, executorsList }) => {
    window.__avatarSizeState = structuredClone(bots);
    window.__avatarSizeExecutors = structuredClone(executorsList);
    const botState = window.__avatarSizeState;
    const emit = () => {};
    const taskListeners = new Set();
    window.__avatarSizeTaskUpdate = event => taskListeners.forEach(callback => callback(event));
    window.grokbot = {
      isDesktop: true,
      uiLanguage: 'zh-CN',
      info: async () => ({ version: '0.14.4' }),
      loadState: async () => botState,
      saveState: async next => { Object.assign(botState, next); return { ok: true }; },
      getConfig: async () => ({ hasKey: false, profiles: [], model: 'fixture' }),
      superbotStatus: async () => ({ ok: true, enabled: false }),
      superbotSetEnabled: async enabled => ({ ok: true, enabled: enabled === true }),
      channelStatus: async () => ({}),
      listTasks: async () => ({ ok: true, tasks: [] }),
      listBotShortcuts: async ({ botId }) => ({ ok: true, botId, revision: 0, items: [], features: [] }),
      listAgents: async () => ({ ok: true, agents: [] }),
      listCreationExecutors: async () => ({ ok: true, defaultExecutorId: 'dsh', executors: window.__avatarSizeExecutors }),
      getAppearance: async () => window.__appearanceGet(),
      setAppearance: async theme => window.__appearanceSet(theme),
      setLanguage: async language => window.__appearanceSetLanguage(language),
      setChatTypography: async value => window.__appearanceSetTypography(value),
      setSidebarAvatarSize: async size => window.__appearanceSetSidebarAvatarSize(size),
      onAppearanceChanged: callback => { window.__appearanceChanged = callback; return emit; },
      onDelta: emit, onDone: emit, onError: emit, onStatus: emit, onChannelStatus: emit, onChannelMessage: emit,
      onTaskUpdate: callback => {
        taskListeners.add(callback);
        return () => taskListeners.delete(callback);
      }
    };
  }, { bots: state, executorsList: executors });
  await page.exposeFunction('__appearanceGet', () => getAppearance().view());
  await page.exposeFunction('__appearanceSet', theme => getAppearance().set(theme));
  await page.exposeFunction('__appearanceSetLanguage', language => getAppearance().setLanguage(language));
  await page.exposeFunction('__appearanceSetTypography', value => getAppearance().setChatTypography(value));
  await page.exposeFunction('__appearanceSetSidebarAvatarSize', size => getAppearance().setSidebarAvatarSize(size));
  await page.goto(pathToFileURL(path.join(root, 'renderer/index.html')).href);
  await page.locator('#bot-list .bot-item').first().waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#sidebar')?.dataset.avatarSize === 'medium');
  check('A fresh profile selects medium by default', await page.locator('#set-sidebar-avatar-size [aria-checked="true"]').getAttribute('data-avatar-size-option') === 'medium');

  const measure = async () => page.evaluate(() => {
    const sidebar = document.querySelector('#sidebar');
    const avatarSize = selector => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { width: Math.round(rect.width), height: Math.round(rect.height) };
    };
    const pinned = '#sidebar-pinned-bots .bot-item .bot-avatar-stack > .ob-avatar';
    const ordinary = '#bot-list .bot-item:not(.sidebar-pinned-bot) .bot-avatar-stack > .ob-avatar';
    return {
      setting: sidebar.dataset.avatarSize,
      compact: sidebar.dataset.compact === 'true',
      ordinary: avatarSize(ordinary),
      pinned: avatarSize(pinned),
      pinnedTile: Math.round(document.querySelector('#sidebar-pinned-bots .bot-item')?.getBoundingClientRect().height || 0),
      ordinaryRow: Math.round(document.querySelector('#bot-list .bot-item:not(.sidebar-pinned-bot)')?.getBoundingClientRect().height || 0),
      star: avatarSize('#sidebar-pinned-bots .bot-primary-corner'),
      dragHandle: !!document.querySelector('#bot-list .bot-item:not(.sidebar-pinned-bot) .bot-avatar-stack[data-drag-handle="chat"]'),
      headerAvatar: avatarSize('#bot-header #btn-avatar .ob-avatar')
    };
  });
  const screenshot = async name => {
    await page.locator('#sidebar').screenshot({ path: path.join(out, name + '.png') });
    screenshots.push(name + '.png');
  };
  const headerAvatarBaseline = (await measure()).headerAvatar;
  check('The independent chat-header avatar is present before size changes', headerAvatarBaseline !== null && headerAvatarBaseline.width > 0);
  const listAvatarBaseline = await page.evaluate(() => {
    const reference = document.createElement('span');
    reference.className = 'ob-avatar ob-avatar--list';
    reference.style.cssText = 'position:fixed;left:-10000px;top:0';
    document.body.appendChild(reference);
    const rect = reference.getBoundingClientRect();
    reference.remove();
    return { width: Math.round(rect.width), height: Math.round(rect.height) };
  });

  const group = page.locator('#set-sidebar-avatar-size');
  const openSettings = async () => {
    const trigger = page.locator('#ob-sidebar-account-trigger');
    const settingsButton = page.locator('#btn-settings');
    if (!await settingsButton.isVisible()) await trigger.click();
    await settingsButton.click();
    await group.waitFor({ state: 'visible' });
  };
  await openSettings();
  await setGeneralSettingsTheme(page, 'light', true);
  const detail = page.locator('#set-display-detail');
  const settings = page.locator('#set-mask');
  const avatarNote = page.locator('#set-sidebar-avatar-size-note');
  const avatarStatus = page.locator('#set-sidebar-avatar-size-status');
  await detail.waitFor({ state: 'visible' });
  check('Settings start with the compact display and keep their controls visible',
    await settings.getAttribute('data-settings-detail') === 'compact' &&
    await detail.getAttribute('aria-checked') === 'false' && (await page.locator('#set-display-detail-label').innerText()).trim() === '显示说明' && !await avatarNote.isVisible() &&
    await group.isVisible() && await avatarStatus.isVisible());
  const compactSettings = 'settings-explanations-compact-light.png';
  await page.screenshot({ path: path.join(out, compactSettings), animations: 'disabled' });
  screenshots.push(compactSettings);

  await detail.press('Space');
  await avatarNote.waitFor({ state: 'visible' });
  check('Space shows explanations and preserves focus on the header button',
    await settings.getAttribute('data-settings-detail') === 'detailed' &&
    await detail.getAttribute('aria-checked') === 'true' && await detail.evaluate(el => el === document.activeElement));
  const detailedSettings = 'settings-explanations-detailed-light.png';
  await page.screenshot({ path: path.join(out, detailedSettings), animations: 'disabled' });
  screenshots.push(detailedSettings);
  await page.reload();
  await page.locator('#bot-list .bot-item').first().waitFor({ state: 'visible' });
  await openSettings();
  check('Settings retain the detailed preference after renderer reload',
    await settings.getAttribute('data-settings-detail') === 'detailed' && await avatarNote.isVisible());
  await detail.press('Enter');
  await avatarNote.waitFor({ state: 'hidden' });
  const search = page.locator('#set-search');
  await search.fill('置顶和紧凑模式');
  const found = page.locator('#set-search-list .settings-search-result').filter({ hasText: '侧栏 Bot 头像大小' });
  await found.waitFor({ state: 'visible' });
  check('Compact mode keeps hidden explanations searchable and the display control reachable', await detail.isVisible());
  await found.click();
  await group.waitFor({ state: 'visible' });
  check('Opening a search match retains compact mode and its live status',
    await settings.getAttribute('data-settings-detail') === 'compact' && !await avatarNote.isVisible() && await avatarStatus.isVisible());
  await page.locator('#set-general-health-summary').scrollIntoViewIfNeeded();
  check('Lower settings remain reachable by scrolling in compact mode', await page.evaluate(() => {
    const panel = document.querySelector('.settings-panels');
    const item = document.querySelector('#set-general-health-summary').getBoundingClientRect();
    const clip = panel.getBoundingClientRect();
    return panel.scrollTop > 0 && item.top >= clip.top && item.bottom <= clip.bottom;
  }));
  await page.locator('.settings-panels').evaluate(el => el.scrollTo(0, 0));

  check('All three size choices are visible radios with roving focus', await group.locator('[role="radio"]').count() === 3 &&
    await group.locator('[role="radio"][tabindex="0"]').count() === 1);
  const scopeNote = await page.locator('#set-sidebar-avatar-size-note').innerText();
  check('The setting description names regular, pinned, and compact layouts', scopeNote.includes('普通、置顶和紧凑模式') || scopeNote.includes('regular, pinned, and compact layouts'));

  for (const size of ['small', 'medium', 'large']) {
    const button = group.locator(`[data-avatar-size-option="${size}"]`);
    await button.click();
    await page.waitForFunction(expected => document.querySelector('#sidebar')?.dataset.avatarSize === expected &&
      document.querySelector(`#set-sidebar-avatar-size [data-avatar-size-option="${expected}"]`)?.getAttribute('aria-checked') === 'true', size);
    await page.waitForFunction(() => /已保存在本机|Saved on this device/.test(document.querySelector('#set-sidebar-avatar-size-status')?.textContent || ''));
    const metrics = await measure();
    measurements.push({ layout: 'normal', size, ...metrics });
    check(`${size} ordinary sidebar avatar measures ${metrics.ordinary.width}×${metrics.ordinary.height}px`, metrics.ordinary.width > 0 && metrics.ordinary.width === metrics.ordinary.height);
    check(`${size} pinned sidebar avatar measures ${metrics.pinned.width}×${metrics.pinned.height}px`, metrics.pinned.width > 0 && metrics.pinned.width === metrics.pinned.height);
    check(`${size} normal rows fit their avatar faces`, metrics.ordinaryRow >= metrics.ordinary.height && metrics.pinnedTile >= metrics.pinned.height);
    check(`${size} preserves pin marker and drag affordance`, metrics.star !== null && metrics.dragHandle);
    check(`${size} leaves the chat header avatar at its original ${headerAvatarBaseline.width}px size`,
      metrics.headerAvatar.width === headerAvatarBaseline.width && metrics.headerAvatar.height === headerAvatarBaseline.height);
    check(`${size} writes the actual isolated appearance profile`, JSON.parse(fs.readFileSync(appearanceFile, 'utf8')).sidebarAvatarSize === size);
    await page.locator('#set-close').click();
    await screenshot(`sidebar-${size}-normal-light`);
    await openSettings();
  }
  const normalMeasurements = measurements.filter(item => item.layout === 'normal');
  check('Small matches the existing list avatar baseline', normalMeasurements[0].ordinary.width === listAvatarBaseline.width &&
    normalMeasurements[0].ordinary.height === listAvatarBaseline.height);
  check('Normal avatar choices increase monotonically from small through large', normalMeasurements[0].ordinary.width < normalMeasurements[1].ordinary.width &&
    normalMeasurements[1].ordinary.width < normalMeasurements[2].ordinary.width);
  check('Normal small and medium pinned avatars retain their 12px margin over list avatars',
    normalMeasurements.slice(0, 2).every(item => item.pinned.width - item.ordinary.width === 12));
  check('Normal large avatars are 60px in the list and 80px when pinned',
    normalMeasurements[2].ordinary.width === 60 && normalMeasurements[2].pinned.width === 80);
  check('Normal row heights do not shrink as avatar size increases', normalMeasurements[0].ordinaryRow <= normalMeasurements[1].ordinaryRow &&
    normalMeasurements[1].ordinaryRow <= normalMeasurements[2].ordinaryRow &&
    normalMeasurements[0].pinnedTile <= normalMeasurements[1].pinnedTile && normalMeasurements[1].pinnedTile <= normalMeasurements[2].pinnedTile);

  const lightRadioStyle = await group.locator('[role="radio"]').evaluateAll(nodes => nodes.every(node =>
    getComputedStyle(node).borderWidth === '0px' && getComputedStyle(node).boxShadow === 'none'));
  check('Light theme uses a single flat radio surface without borders or inset shadow', lightRadioStyle);
  check('Mouse selection does not keep a keyboard focus ring', !(await group.locator('[aria-checked="true"]').evaluate(node => node.matches(':focus-visible'))));
  await page.screenshot({ path: path.join(out, 'settings-avatar-size-light.png') });
  screenshots.push('settings-avatar-size-light.png');

  await page.locator('#set-sidebar-avatar-size [data-avatar-size-option="small"]').focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => document.querySelector('#sidebar')?.dataset.avatarSize === 'medium' &&
    document.querySelector('#set-sidebar-avatar-size [data-avatar-size-option="medium"]')?.getAttribute('aria-checked') === 'true');
  await page.waitForFunction(() => /已保存在本机|Saved on this device/.test(document.querySelector('#set-sidebar-avatar-size-status')?.textContent || ''));
  check('Arrow keys move and persist the checked radio choice', await page.evaluate(() => document.activeElement?.dataset.avatarSizeOption === 'medium'));
  const keyboardFocus = await group.locator('[data-avatar-size-option="medium"]').evaluate(node => ({
    visible: node.matches(':focus-visible'),
    outlineStyle: getComputedStyle(node).outlineStyle,
    outlineWidth: getComputedStyle(node).outlineWidth
  }));
  check('Keyboard focus receives the visible radio outline', keyboardFocus.visible && keyboardFocus.outlineStyle === 'solid' && keyboardFocus.outlineWidth !== '0px');
  check('Device size stays out of the Bot profile persistence object', await page.evaluate(() =>
    !Object.prototype.hasOwnProperty.call(window.__avatarSizeState, 'sidebarAvatarSize')));

  const recordSettings = async scheme => {
    const proof = await measureGeneralSettings(page, scheme, out);
    generalSettings[scheme] = proof;
    screenshots.push(...Object.values(proof.screenshots).map(shot => shot.file));
    check(`${scheme} general settings use flat controls, a filled avatar selection, and visible Tab focus`, true);
  };
  await recordSettings('light');
  await setGeneralSettingsTheme(page, 'dark', true);
  await page.locator('#set-close').click();
  await screenshot('sidebar-medium-normal-dark');
  await openSettings();
  await page.locator('#set-sidebar-avatar-size [data-avatar-size-option="medium"]').click();
  await page.waitForFunction(() => document.querySelector('#sidebar')?.dataset.avatarSize === 'medium');
  await page.waitForFunction(() => /已保存在本机|Saved on this device/.test(document.querySelector('#set-sidebar-avatar-size-status')?.textContent || ''));
  await group.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(out, 'settings-avatar-size-dark.png') });
  screenshots.push('settings-avatar-size-dark.png');
  check('Dark theme shows the same three unframed radio buttons', await group.locator('[role="radio"]').count() === 3 &&
    await group.locator('[role="radio"]:not([aria-checked="true"])').evaluateAll(nodes => nodes.every(node => getComputedStyle(node).borderWidth === '0px')));
  await recordSettings('dark');
  check('Light and dark use different computed settings surfaces', generalSettings.light.theme.surface !== generalSettings.dark.theme.surface);

  await page.locator('#set-close').click();
  await page.locator('#btn-toggle-sidebar').click();
  await page.waitForFunction(() => document.querySelector('#sidebar')?.dataset.compact === 'true');
  await openSettings();
  for (const size of ['small', 'medium', 'large']) {
    await group.locator(`[data-avatar-size-option="${size}"]`).click();
    await page.waitForFunction(expected => document.querySelector('#sidebar')?.dataset.avatarSize === expected &&
      /已保存在本机|Saved on this device/.test(document.querySelector('#set-sidebar-avatar-size-status')?.textContent || ''), size);
    const metrics = await measure();
    measurements.push({ layout: 'compact', size, ...metrics });
    check(`${size} keeps square pinned and ordinary avatar faces in compact mode`, metrics.compact &&
      metrics.pinned.width === metrics.pinned.height && metrics.ordinary.width === metrics.ordinary.height &&
      metrics.pinned.width === metrics.ordinary.width);
    check(`${size} compact rows fit their avatar faces`, metrics.ordinaryRow >= metrics.ordinary.height && metrics.pinnedTile >= metrics.pinned.height);
    check(`${size} preserves the compact drag handle and pin marker`, metrics.dragHandle && metrics.star !== null);
    await page.locator('#set-close').click();
    await screenshot(`sidebar-${size}-compact-dark`);
    await openSettings();
  }
  const compactMeasurements = measurements.filter(item => item.layout === 'compact');
  check('Compact avatar choices increase monotonically from small through large', compactMeasurements[0].ordinary.width < compactMeasurements[1].ordinary.width &&
    compactMeasurements[1].ordinary.width < compactMeasurements[2].ordinary.width);
  check('Compact row heights do not shrink as avatar size increases', compactMeasurements[0].ordinaryRow <= compactMeasurements[1].ordinaryRow &&
    compactMeasurements[1].ordinaryRow <= compactMeasurements[2].ordinaryRow &&
    compactMeasurements[0].pinnedTile <= compactMeasurements[1].pinnedTile && compactMeasurements[1].pinnedTile <= compactMeasurements[2].pinnedTile);

  await page.locator('#set-close').click();
  await page.locator('#btn-toggle-sidebar').click();
  await page.waitForFunction(() => document.querySelector('#sidebar')?.dataset.compact !== 'true');
  await openSettings();
  await group.locator('[data-avatar-size-option="large"]').click();
  await page.waitForFunction(() => document.querySelector('#sidebar')?.dataset.avatarSize === 'large' &&
    /已保存在本机|Saved on this device/.test(document.querySelector('#set-sidebar-avatar-size-status')?.textContent || ''));
  const persisted = JSON.parse(fs.readFileSync(appearanceFile, 'utf8'));
  check('Large persists before renderer reload', persisted.sidebarAvatarSize === 'large');
  await page.reload();
  await page.locator('#bot-list .bot-item').first().waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#sidebar')?.dataset.avatarSize === 'large');
  check('Renderer reload reads the large value from a newly opened real Appearance store', getAppearance().view().sidebarAvatarSize === 'large');
  await openSettings();
  check('All radio state and renderer sizing match the reloaded profile', await group.locator('[data-avatar-size-option="large"]').getAttribute('aria-checked') === 'true' &&
    (await measure()).ordinary.width === normalMeasurements[2].ordinary.width);
  check('Only sidebar Bot list stacks carry the selected size data attribute', await page.evaluate(() => {
    const sidebar = document.querySelector('#sidebar');
    return sidebar.dataset.avatarSize === 'large' && !document.querySelector('#bot-header')?.dataset.avatarSize &&
      !document.querySelector('#messages')?.dataset.avatarSize;
  }));
  await page.locator('#set-close').click();
  await page.locator('#btn-toggle-sidebar').click();
  await page.waitForFunction(() => document.querySelector('#sidebar')?.dataset.compact === 'true');
  const peersFixture = { ordinary: 'ordinary-one', pinned: 'primary',
    notify: tasks => page.evaluate(items => items.forEach(task => window.__avatarSizeTaskUpdate({ task })), tasks) };
  compactPeers = await measureCompactPeers(page, out, peersFixture);
  screenshots.push(compactPeers.shot.file);
  assertCompactPeers(compactPeers);
  check('Large portraits and peer badges fit the fully collapsed sidebar', true);
  const resizer = page.locator('#sidebar-resize-handle');
  await resizer.press('ArrowRight');
  await resizer.press('ArrowRight');
  const resized = await measure();
  check('Widening the compact sidebar grows the avatars to 60px',
    resized.compact && resized.ordinary.width === 60 && resized.pinned.width === 60);
  resizedCompactPeers = await measureCompactPeers(page, out, {
    ...peersFixture, filename: 'sidebar-active-peers-resized-compact-large.png'
  });
  screenshots.push(resizedCompactPeers.shot.file);
  assertCompactPeers(resizedCompactPeers, 60);
  check('Peer badges stay visible in the wider compact sidebar', true);
  assert.deepEqual(errors, []);
  report();
})().catch(error => {
  fs.writeFileSync(path.join(out, 'sidebar-avatar-size-failure.json'), JSON.stringify({ ok: false, error: String(error), checks, generalSettings, compactPeers, screenshots, errors }, null, 2) + '\n');
  console.error(error);
  process.exitCode = 1;
}).finally(async () => { if (browser) await browser.close(); });
}

if (require.main === module) runSourceChecks();
