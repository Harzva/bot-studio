'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ROOT = path.resolve(__dirname, '..');
const DESCRIPTOR = 'renderer/ui-baseline.json';
const HTML = 'renderer/index.html';
const SHA = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const LIMIT = 8 * 1024 * 1024;
const APPROVED = Object.freeze({
  "id": "openbot-native-ui-20261023-magpie-shared-settings",
  "uiSourceCommit": "18ac0b94293e8705fcd1bb923320ebc309813470",
  "kernelSourceCommit": "ad34688e97340643527d3039afb189670c4de353",
  "installedSourceSha256": "5f2d7d78d7fabfbac8be252a4ea17de4cc1e260f30e5d396a33b86716778a523"

});
// The set is deliberately independent of the descriptor: deleting a declared
// file must not weaken the guard. A reviewed new visual baseline updates both.
const FILES = Object.freeze([
  "renderer/openbot-local-discovery.js", "renderer/openbot-local-discovery.css",
  'renderer/openbot-executor-switch.js', 'renderer/openbot-executor-switch.css',
  'renderer/openbot-feishu.js', 'renderer/openbot-feishu.css', 'renderer/openbot-interconnect.js', 'renderer/openbot-interconnect.css',
  'renderer/openbot-bot-service.js', 'renderer/openbot-bot-service.css',
  'src/board-layout.js', 'src/bot-scope.js',
  'src/chat-handoffs.js', 'renderer/openbot-chat-handoffs.js', 'renderer/openbot-chat-handoffs.css',
  'renderer/openbot-browser.js', 'renderer/openbot-browser.css',
  'renderer/openbot-desktop.js', 'renderer/openbot-desktop.css',
  'renderer/openbot-agent-workspace.js', 'renderer/openbot-agent-workspace.css',
  'renderer/openbot-org-workspaces.js', 'renderer/openbot-org-workspaces.css',
  'renderer/openbot-team-mode.js', 'renderer/openbot-team-mode.css',
  'renderer/openbot-bot-dashboard.js', 'renderer/openbot-bot-dashboard.css',
  'renderer/openbot-meetings.js', 'renderer/openbot-meetings.css',
  'renderer/phone-connect.html',
  'renderer/org-chart-model.js', 'renderer/openbot-org-chart.js', 'renderer/openbot-org-chart.css',
  'renderer/assets/openbot-icon.png', 'renderer/assets/openbot-icon.svg',
  'renderer/assets/openbot-mark-ink.svg', 'renderer/assets/openbot-mark-white.svg',
  'renderer/assets/openbot-mark.png', 'renderer/assets/openbot-mark.svg',
  'renderer/delegation-graph-view.js', 'renderer/desktop-pet.css', 'renderer/desktop-pet.html', 'renderer/desktop-pet.js',
  'renderer/file-viewer.css', 'renderer/file-viewer.html', 'renderer/file-viewer.js',
  'renderer/openbot-avatars.css', 'renderer/openbot-avatars.js', 'renderer/openbot-board.css', 'renderer/openbot-board.js',
  'renderer/openbot-brain-view.js', 'renderer/openbot-brain.js', 'renderer/openbot-brand.js',
  'renderer/openbot-avatar-theme.css', 'renderer/openbot-brand-motion.js', 'renderer/openbot-brand-motion.css', 'renderer/openbot-dark-theme.css', 'renderer/openbot-i18n.js', 'renderer/openbot-theme.js', 'renderer/openbot-canvas.js',
  'renderer/openbot-characters.js', 'renderer/openbot-chat-layout.css', 'renderer/openbot-chat-layout.js',
  'renderer/openbot-composer-drafts.js', 'renderer/openbot-computer-capabilities.js',
  'renderer/openbot-cloud.css', 'renderer/openbot-cloud.js', 'renderer/openbot-companion.css', 'renderer/openbot-companion.js',
  'renderer/openbot-dialogs.js', 'renderer/openbot-file-cards.css', 'renderer/openbot-icons.js', 'renderer/openbot-inspector.js',
  'renderer/openbot-macos.css', 'renderer/openbot-markdown.js',
  'renderer/openbot-office.css', 'renderer/openbot-presence.js', 'renderer/openbot-produce-characters.js',
  'renderer/openbot-quiet-ui.css', 'renderer/openbot-settings.css',
  'renderer/openbot-app-catalog.js', 'renderer/openbot-history-media.js',
  'renderer/openbot-interactions.js', 'renderer/openbot-interactions.css',
  'renderer/assets/app-logos/aliyundrive.png',
  'renderer/assets/app-logos/baidu-netdisk.png',
  'renderer/assets/app-logos/quark-drive.png',
  'renderer/assets/app-logos/telegram.svg',
  'renderer/assets/app-logos/weixin.svg',
  'renderer/assets/app-logos/feishu.png',
  'renderer/assets/app-logos/dingtalk.svg',
  'renderer/assets/app-logos/qq.svg',
  'renderer/assets/app-logos/slack.svg',
  'renderer/assets/app-logos/discord.svg',
  'renderer/assets/app-logos/teams.svg',
  'renderer/assets/app-logos/notion.svg',
  'renderer/assets/app-logos/obsidian.svg',
  'renderer/assets/app-logos/github.svg',
  'renderer/assets/app-logos/gitlab.svg',
  'renderer/assets/app-logos/google-drive.svg',
  'renderer/assets/app-logos/gmail.svg',
  'renderer/assets/app-logos/google-calendar.svg',
  'renderer/assets/app-logos/outlook.svg',
  'renderer/assets/app-logos/onedrive.svg',
  'renderer/assets/app-logos/microsoft-365.svg',
  'renderer/assets/app-logos/todoist.svg',
  'renderer/assets/app-logos/dropbox.svg',
  'renderer/assets/app-logos/zoom.svg',
  'renderer/assets/app-logos/linear.svg',
  'renderer/assets/app-logos/jira.svg',
  'renderer/assets/app-logos/figma.svg',
  'renderer/assets/agent-logos/agy.svg',
  'renderer/assets/agent-logos/aider.png',
  'renderer/assets/agent-logos/amp.svg',
  'renderer/assets/agent-logos/claude.svg',
  'renderer/assets/agent-logos/cline.svg',
  'renderer/assets/agent-logos/codebuddy.svg',
  'renderer/assets/agent-logos/codex.svg',
  'renderer/assets/agent-logos/copilot.svg',
  'renderer/assets/agent-logos/cursor-agent.svg',
  'renderer/assets/agent-logos/dsh.svg',
  'renderer/assets/agent-logos/gemini.svg',
  'renderer/assets/agent-logos/generic.svg',
  'renderer/assets/agent-logos/goose.svg',
  'renderer/assets/agent-logos/grok.svg',
  'renderer/assets/agent-logos/kimi.svg',
  'renderer/assets/agent-logos/legacy.svg',
  'renderer/assets/agent-logos/manifest.json',
  'renderer/assets/agent-logos/opencode.svg',
  'renderer/assets/agent-logos/pi.svg',
  'renderer/assets/agent-logos/qwen.svg',
  'renderer/openbot-executor-picker.css',
  'renderer/openbot-executor-picker.js',
  'renderer/openbot-market.css', 'renderer/openbot-market.js',
  'renderer/assets/agent-logos/AIDER-LICENSE.txt',
  'renderer/assets/agent-logos/LOBE-ICONS-LICENSE.txt',
  'renderer/assets/agent-logos/PI-LICENSE.txt',
  'renderer/openbot-magpie.css',
  'renderer/openbot-magpie.js',
  'renderer/openbot-project-collaboration.css',
  'renderer/openbot-project-collaboration.js',
  'renderer/openbot-unified-workspace.css',
  'renderer/openbot-unified-workspace.js',
  "src/bot-role-labels.js", "renderer/openbot-role-label-settings.css",
  "renderer/openbot-chat-message-actions.js", "renderer/openbot-chat-message-actions.css", "renderer/openbot-sidebar-resize.js",
]);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const keysEqual = (value, keys) => plain(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
function fail(file, reason, code = 'UI_BASELINE_INVALID') {
  throw Object.assign(new Error('UI baseline: ' + file + ': ' + reason), { code, file });
}

// Only fixed, validated paths enter this reader. Check every component before
// opening a file so neither the descriptor nor a protected directory can point
// the check outside the source tree. Errors never include file contents.
function readFile(root, file, limit = LIMIT) {
  let current = root;
  const parts = file.split('/');
  try {
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) fail(file, 'symbolic links are not allowed');
      if (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) fail(file, 'expected a regular source file');
      if (i === parts.length - 1 && stat.size > limit) fail(file, 'source file exceeds the size limit');
    }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(current, flags);
    try {
      const bytes = fs.readFileSync(fd);
      if (bytes.length > limit) fail(file, 'source file exceeds the size limit');
      return bytes;
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error.code?.startsWith('UI_BASELINE_')) throw error;
    fail(file, error.code === 'ENOENT' ? 'required source file is missing' : 'cannot read a regular source file');
  }
}

function checkUiBaseline(root = ROOT) {
  const base = path.resolve(root);
  try {
    const stat = fs.lstatSync(base);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('<root>', 'expected a non-symlink source directory');
  } catch (error) {
    if (error.code?.startsWith('UI_BASELINE_')) throw error;
    fail('<root>', 'source directory is unavailable');
  }
  let descriptor;
  try { descriptor = JSON.parse(readFile(base, DESCRIPTOR, 65536).toString('utf8')); }
  catch (error) {
    if (error.code?.startsWith('UI_BASELINE_')) throw error;
    fail(DESCRIPTOR, 'invalid JSON');
  }
  const topKeys = ['schema', ...Object.keys(APPROVED), 'files', 'inlineStyles'];
  if (!keysEqual(descriptor, topKeys) || descriptor.schema !== 1 ||
      !COMMIT.test(descriptor.uiSourceCommit) || !COMMIT.test(descriptor.kernelSourceCommit) ||
      !SHA.test(descriptor.installedSourceSha256) ||
      Object.entries(APPROVED).some(([key, value]) => descriptor[key] !== value)) {
    fail(DESCRIPTOR, 'unrecognized approved baseline metadata');
  }
  if (!keysEqual(descriptor.files, FILES) || FILES.some(file => typeof descriptor.files[file] !== 'string' || !SHA.test(descriptor.files[file]))) {
    fail(DESCRIPTOR, 'protected file set or digest is invalid');
  }
  const styles = descriptor.inlineStyles;
  if (!keysEqual(styles, ['file', 'blocks', 'sha256']) || styles.file !== HTML ||
      !Number.isSafeInteger(styles.blocks) || styles.blocks < 1 || styles.blocks > 64 || !SHA.test(styles.sha256)) {
    fail(DESCRIPTOR, 'inline style declaration is invalid');
  }
  for (const file of FILES) {
    if (hash(readFile(base, file)) !== descriptor.files[file]) fail(file, 'approved UI bytes changed; review the visual baseline before updating it', 'UI_BASELINE_CHANGED');
  }
  const html = readFile(base, HTML).toString('utf8');
  // Whole tags include media attributes and order. Inline application JS is
  // intentionally not pinned, so verified backend bindings can be integrated.
  const blocks = Array.from(html.matchAll(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi), match => match[0]);
  if (blocks.length !== styles.blocks || hash(JSON.stringify(blocks)) !== styles.sha256) {
    fail(HTML, 'approved inline styles changed; review the visual baseline before updating it', 'UI_BASELINE_CHANGED');
  }
  const files = Object.fromEntries(FILES.map(file => [file, descriptor.files[file]]));
  const inlineStyles = { file: HTML, blocks: styles.blocks, sha256: styles.sha256 };
  return { ok: true, schema: 1, ...APPROVED, protectedFiles: FILES.length, inlineStyleBlocks: blocks.length,
    protectedSha256: hash(JSON.stringify({ files, inlineStyles })) };
}

if (require.main === module) {
  try { process.stdout.write(JSON.stringify(checkUiBaseline()) + '\n'); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
module.exports = { checkUiBaseline };
