'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { _electron } = require('playwright-core');
const { createIsolatedUiHome } = require('./full-integration-candidate-helper');
const { gracefulClose, until } = require('./org-chart-fixtures');
const { Store } = require('../src/store');
const { prepareUnifiedProfile } = require('../src/unified-workspace-profile');

const root = path.resolve(__dirname, '..');
const out = process.env.OPENBOT_A2UI_EVIDENCE;
const candidate = process.env.OPENBOT_A2UI_CANDIDATE;
const catalogId = 'https://github.com/Harzva/A2Page/catalogs/page-v1';
const snapshot = {
  version: '1.0',
  createSurface: {
    surfaceId: 'page', catalogId,
    components: [
      { id: 'root', component: 'Column', children: ['intro', 'check'] },
      { id: 'intro', component: 'Text', text: 'Review the launch follow-ups' },
      { id: 'check', component: 'CheckBox', label: 'Confirm rollback reviewer', value: { '@path': '/confirmed' } },
    ],
    dataModel: { confirmed: false },
  },
};

async function main() {
  const task = '/Volumes/SanDisk/OpenBot/a2ui-voice-release-20261118/';
  assert.equal(root, task + 'source');
  assert(out?.startsWith(task) && process.env.TMPDIR?.startsWith(task));
  assert(candidate?.startsWith('/Volumes/SanDisk/OpenBot/build-runs/') && candidate.endsWith('/Bot Studio.app'));
  assert.equal(await fs.realpath(candidate), candidate);
  const shell = path.join(candidate, 'Contents/MacOS/Bot Studio');
  const { env, profile } = createIsolatedUiHome('a2ui-native-');
  const reply = 'Here is your checklist.\n\n```a2ui\n' + JSON.stringify(snapshot) + '\n```';
  const bot = {
    id: 'a2ui_fixture', name: 'Meeting Bot', avatar: 'orbit', color: '#2878f2', toolsEnabled: false,
    messages: [{ id: 'msg_a2ui', role: 'bot', text: reply, ts: Date.now() }],
    files: [], skills: [], channels: {}, memory: { profile: '', journal: [] },
  };
  const seeded = new Store(profile).save({
    bots: [bot], activeId: bot.id, primaryBotId: bot.id, view: 'chat', botMode: 'all', shared: { files: [], skills: [] },
  });
  assert.equal(seeded.ok, true);
  await prepareUnifiedProfile({ home: profile, archiveRoot: profile + '.unified-recovery',
    upgradeOwnerStores: true, isBoundaryHeld: () => true });
  const app = await _electron.launch({ executablePath: shell, args: ['--use-mock-keychain'], cwd: root, env, timeout: 45000 });
  const errors = [];
  let identity;
  try {
    identity = await app.evaluate(({ app }) => ({
      path: app.getAppPath(), profile: app.getPath('userData'), isPackaged: app.isPackaged,
    }));
    assert.deepEqual(identity, { path: candidate + '/Contents/Resources/app.asar', profile, isPackaged: true });
    const win = await until(() => app.windows().find(window => window.url().endsWith('/renderer/index.html')),
      'workspace window', 20000);
    win.on('pageerror', error => errors.push(error.message));
    const check = win.getByRole('checkbox', { name: 'Confirm rollback reviewer' });
    await check.waitFor({ timeout: 15000 });
    assert.equal(await check.isChecked(), false);
    await check.check();
    assert.equal(await check.isChecked(), true);
    await win.waitForTimeout(1200);
    assert.equal(await check.isChecked(), true);
    const history = await win.evaluate(() => window.grokbot.loadState());
    assert.equal(history.bots.find(bot => bot.id === 'a2ui_fixture').messages[0].text, reply);
    const composer = win.locator('#chat-input');
    await composer.fill('/a2ui Review the meeting');
    await composer.press('Enter');
    await win.waitForFunction(() => document.querySelector('#chat-input').value.startsWith('Review the meeting\n\n'));
    assert.match(await composer.inputValue(), /\`\`\`a2ui/);
    const draft = await composer.inputValue();
    await composer.dispatchEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
    assert.equal(await composer.inputValue(), draft);
    assert.equal((await win.evaluate(() => window.grokbot.loadState())).bots.find(bot => bot.id === 'a2ui_fixture').messages.length, 1);
    assert.deepEqual(errors, []);
    await win.screenshot({ path: path.join(out, 'electron-chat.png'), animations: 'disabled' });
    await fs.writeFile(path.join(out, 'electron-report.json'), JSON.stringify({
      identity, check: 'Saved synthetic reply mounts in isolated Electron; checkbox changes only local surface state.',
    }, null, 2));
  } finally {
    assert.equal((await gracefulClose(app, out, { timeoutMs: 60000 })).graceful, true);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
