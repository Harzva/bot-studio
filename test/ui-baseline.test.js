'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkUiBaseline } = require('../scripts/check-ui-baseline');

const root = path.resolve(__dirname, '..');
const descriptorPath = 'renderer/ui-baseline.json';
const approved = JSON.parse(fs.readFileSync(path.join(root, descriptorPath), 'utf8'));
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-ui-baseline-'));
  const source = path.join(dir, 'source'); fs.mkdirSync(source);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of [descriptorPath, 'renderer/index.html', ...Object.keys(approved.files)]) {
    const target = path.join(source, name); fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, name), target);
  }
  const changeDescriptor = mutate => {
    const value = JSON.parse(fs.readFileSync(path.join(source, descriptorPath), 'utf8'));
    mutate(value); fs.writeFileSync(path.join(source, descriptorPath), JSON.stringify(value));
  };
  return { dir, source, file: name => path.join(source, name), changeDescriptor };
}
function rejected(source, file, code = 'UI_BASELINE_INVALID') {
  assert.throws(() => checkUiBaseline(source), error => error.code === code && error.file === file && error.message.includes(file));
}

test('actual integrated source keeps the approved native UI assets and styles with a stable finite summary', () => {
  const result = checkUiBaseline(root);
  assert.equal(result.id, 'openbot-native-ui-20261022-project-collaboration'); assert.equal(result.protectedFiles, 136);
  assert.equal(result.inlineStyleBlocks, 1); assert.match(result.protectedSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(checkUiBaseline(root), result);
  assert(!JSON.stringify(result).includes(root));
  assert.equal(result.uiSourceCommit, approved.uiSourceCommit);
});

test('a source copy without Git still verifies and permits new inline backend bindings', t => {
  const f = fixture(t); const before = checkUiBaseline(f.source);
  const html = fs.readFileSync(f.file('renderer/index.html'), 'utf8');
  fs.writeFileSync(f.file('renderer/index.html'), html + '\n<script>window.ownedBackendBinding = true;</script>\n');
  assert.deepEqual(checkUiBaseline(f.source), before);
  assert(!fs.existsSync(f.file('.git')));
});

for (const file of ['renderer/openbot-project-collaboration.js', 'renderer/openbot-project-collaboration.css', 'renderer/openbot-feishu.js', 'renderer/openbot-feishu.css', 'renderer/openbot-interconnect.js', 'renderer/openbot-interconnect.css', 'renderer/openbot-bot-service.js', 'renderer/openbot-bot-service.css', 'src/chat-handoffs.js', 'renderer/openbot-chat-handoffs.js', 'renderer/openbot-chat-handoffs.css', 'renderer/openbot-executor-picker.js', 'renderer/openbot-executor-picker.css', 'renderer/openbot-avatar-theme.css', 'renderer/openbot-i18n.js', 'renderer/openbot-browser.js', 'renderer/openbot-browser.css', 'renderer/assets/app-logos/aliyundrive.png', 'renderer/assets/app-logos/baidu-netdisk.png', 'renderer/assets/app-logos/quark-drive.png', 'renderer/phone-connect.html', 'renderer/openbot-meetings.js', 'renderer/openbot-meetings.css', 'renderer/openbot-bot-dashboard.js', 'renderer/openbot-bot-dashboard.css', 'renderer/org-chart-model.js', 'renderer/openbot-org-chart.js', 'renderer/openbot-org-chart.css', 'renderer/openbot-org-workspaces.js', 'renderer/openbot-org-workspaces.css', 'renderer/openbot-agent-workspace.js', 'renderer/openbot-agent-workspace.css', 'renderer/openbot-quiet-ui.css', 'renderer/openbot-avatars.js', 'src/board-layout.js', 'src/bot-scope.js',
  'renderer/openbot-app-catalog.js', 'renderer/openbot-history-media.js', 'renderer/openbot-interactions.js', 'renderer/openbot-interactions.css', 'renderer/openbot-composer-drafts.js', 'renderer/openbot-computer-capabilities.js', 'renderer/openbot-desktop.js', 'renderer/openbot-desktop.css', 'renderer/assets/app-logos/telegram.svg', 'renderer/assets/app-logos/feishu.png',
  'renderer/openbot-team-mode.js', 'renderer/openbot-team-mode.css', 'renderer/openbot-unified-workspace.js', 'renderer/openbot-unified-workspace.css', 'renderer/assets/agent-logos/AIDER-LICENSE.txt', 'renderer/assets/agent-logos/LOBE-ICONS-LICENSE.txt', 'renderer/assets/agent-logos/PI-LICENSE.txt', 'renderer/assets/agent-logos/agy.svg', 'renderer/assets/agent-logos/aider.png', 'renderer/assets/agent-logos/amp.svg', 'renderer/assets/agent-logos/claude.svg', 'renderer/assets/agent-logos/cline.svg', 'renderer/assets/agent-logos/codebuddy.svg', 'renderer/assets/agent-logos/codex.svg', 'renderer/assets/agent-logos/copilot.svg', 'renderer/assets/agent-logos/cursor-agent.svg', 'renderer/assets/agent-logos/dsh.svg', 'renderer/assets/agent-logos/gemini.svg', 'renderer/assets/agent-logos/generic.svg', 'renderer/assets/agent-logos/goose.svg', 'renderer/assets/agent-logos/grok.svg', 'renderer/assets/agent-logos/kimi.svg', 'renderer/assets/agent-logos/legacy.svg', 'renderer/assets/agent-logos/manifest.json', 'renderer/assets/agent-logos/opencode.svg', 'renderer/assets/agent-logos/pi.svg', 'renderer/assets/agent-logos/qwen.svg']) {
  test('rejects a changed native visual asset: ' + file, t => {
    const f = fixture(t); fs.appendFileSync(f.file(file), '\n/* owned old-UI replacement */\n');
    rejected(f.source, file, 'UI_BASELINE_CHANGED');
  });
}

test('rejects changed, additional and removed inline styles without locking ordinary page scripts', t => {
  const f = fixture(t), file = f.file('renderer/index.html'), html = fs.readFileSync(file, 'utf8');
  for (const changed of [html.replace('<style>', '<style>\nbody { color: red; }'),
    html + '<style>.owned { display:none; }</style>', html.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/i, '')]) {
    fs.writeFileSync(file, changed); rejected(f.source, 'renderer/index.html', 'UI_BASELINE_CHANGED');
  }
});

test('missing protected files and weakened or escaped descriptor paths fail before any alternative file read', t => {
  const f = fixture(t); fs.unlinkSync(f.file('renderer/openbot-avatars.js'));
  rejected(f.source, 'renderer/openbot-avatars.js');
  f.changeDescriptor(value => { delete value.files['renderer/openbot-avatars.js']; });
  rejected(f.source, descriptorPath);
  f.changeDescriptor(value => { value.files['../owned-private-fixture'] = 'a'.repeat(64); });
  rejected(f.source, descriptorPath);
});

test('unknown metadata, changed provenance and malformed hashes cannot silently redefine the baseline', t => {
  const f = fixture(t), original = fs.readFileSync(f.file(descriptorPath));
  for (const mutate of [value => { value.privatePath = '/OWNED_PRIVATE_FIXTURE'; },
    value => { value.uiSourceCommit = 'a'.repeat(40); }, value => { value.installedSourceSha256 = 'b'.repeat(64); },
    value => { value.files['src/board-layout.js'] = 'not-a-digest'; },
    value => { value.inlineStyles.file = '../owned-private-fixture'; }]) {
    fs.writeFileSync(f.file(descriptorPath), original); f.changeDescriptor(mutate); rejected(f.source, descriptorPath);
  }
});

test('a substituted descriptor digest does not approve unchanged source, while declaration key order is immaterial', t => {
  const f = fixture(t), original = fs.readFileSync(f.file(descriptorPath));
  const before = checkUiBaseline(f.source);
  f.changeDescriptor(value => {
    const styles = value.inlineStyles;
    value.inlineStyles = { sha256: styles.sha256, blocks: styles.blocks, file: styles.file };
    value.files = Object.fromEntries(Object.entries(value.files).reverse());
  });
  assert.deepEqual(checkUiBaseline(f.source), before);
  fs.writeFileSync(f.file(descriptorPath), original);
  f.changeDescriptor(value => { value.files['src/board-layout.js'] = 'a'.repeat(64); });
  rejected(f.source, 'src/board-layout.js', 'UI_BASELINE_CHANGED');
});

for (const target of ['descriptor', 'file', 'directory']) {
  test('rejects symbolic links in a protected ' + target, t => {
    const f = fixture(t); const outside = path.join(f.dir, 'owned-outside');
    if (target === 'directory') {
      fs.renameSync(f.file('renderer/assets'), outside); fs.symlinkSync(outside, f.file('renderer/assets'), 'dir');
      rejected(f.source, 'renderer/assets/openbot-icon.png');
    } else {
      const name = target === 'descriptor' ? descriptorPath : 'src/board-layout.js';
      fs.renameSync(f.file(name), outside); fs.symlinkSync(outside, f.file(name)); rejected(f.source, name);
    }
  });
}

test('CLI fails closed with a relative filename and no source contents when the descriptor is invalid', t => {
  const f = fixture(t); fs.mkdirSync(f.file('scripts'));
  fs.copyFileSync(path.join(root, 'scripts/check-ui-baseline.js'), f.file('scripts/check-ui-baseline.js'));
  fs.writeFileSync(f.file(descriptorPath), '{ "OWNED_PRIVATE_FIXTURE": ');
  const result = spawnSync(process.execPath, [f.file('scripts/check-ui-baseline.js')], { encoding: 'utf8', timeout: 3000 });
  assert.equal(result.status, 1); assert.equal(result.stdout, ''); assert.match(result.stderr, /renderer\/ui-baseline\.json: invalid JSON/);
  assert(!result.stderr.includes('OWNED_PRIVATE_FIXTURE')); assert(!result.stderr.includes(f.dir));
});
