#!/usr/bin/env node
/** Export a reviewed tracked-file snapshot. Never operates on a public worktree. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fingerprintInputs } from '../src/build-fingerprint.js';

const ROOT_FILES = new Set(['.gitattributes', '.gitignore', 'main.js', 'preload.js', 'package.json', 'package-lock.json',
  'LICENSE', 'THIRD_PARTY_LICENSES.txt', 'README.md', 'README.zh-CN.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CHANGELOG.md',
  'bin/openbot', 'bin/openbot-mcp', 'bin/openbot-office.cjs',
  'native/browser-ocr.swift', 'native/app-audio-bridge.swift', 'native/app-rpa-helper.swift',
  'mobile-web/index.html', 'mobile-web/styles.css', 'mobile-web/app.js',
  'desktop-runtime/PROTOCOL.md', 'build/icon.icns', 'build/icon.png', 'roles/supervisor.fleet.json', '.github/workflows/pages.yml', 'docs/app-logo-sources.md', 'docs/published-site.md']);
const PREFIXES = ['src/', 'node/', 'desktop-runtime/', 'renderer/', 'vendor/', 'cloud-resources/', 'deploy/', 'test/', 'scripts/', 'website/', 'services/team-identity/', 'sdk/cli/', 'web-replica/',
  ...['algorithm-lab', 'asset-evolution', 'botbar', 'contextstudio', 'desktop-capture', 'form-draft',
    'game-market', 'mac-computer', 'n8n-workflows', 'nas', 'obsidian', 'openscreen', 'optional-packs',
    'proactive-review', 'project-media', 'skin-materials', 'superterminal', 'team-planner', 'virtual-office']
    .map(id => `plugins/${id}/`)];
const LOCAL_ONLY = new Set(['scripts/supervisor-market-receipt.js', 'scripts/run-native-handoff-electron-fixture.zsh',
  'web-replica/verify/step0-probe.js']);
// Keep the optional client/channel adapters and the frozen mobile shell together
// with their server contracts. Never select builds or private integration state.
const INTEGRATION_FILES = new Set(['integrations/THIRD_PARTY_NOTICES.txt',
  'integrations/android-preview/AndroidManifest.xml', 'integrations/android-preview/README.md',
  'integrations/android-preview/build.mjs', 'integrations/android-preview/res/drawable/openbot_mark.xml',
  'integrations/android-preview/res/values/strings.xml', 'integrations/android-preview/res/xml/network_security_config.xml',
  'integrations/android-preview/src/com/openbot/preview/MainActivity.java', 'integrations/android-preview/verify-config.py',
  'integrations/android-preview/web/app.js', 'integrations/android-preview/web/index.html', 'integrations/android-preview/web/styles.css',
  'integrations/channels/delivery-store.mjs', 'integrations/channels/feishu.mjs', 'integrations/channels/weixin.mjs',
  'integrations/teamai/package.json', 'integrations/teamai/package-lock.json', 'integrations/teamai/PROVENANCE.json', 'integrations/teamai/TEAMAI-LICENSE.txt',
  'integrations/channels/feishu-group.mjs', 'integrations/channels/feishu-phone.mjs',
  'integrations/gitops/README.md', 'integrations/gitops/config.example.json',
  'integrations/gitops/events.cjs', 'integrations/gitops/feishu-webhook.cjs',
  'integrations/gitops/github-actions/README.md', 'integrations/gitops/github-actions/generate_workflow.py',
  'integrations/gitops/github-actions/gitops-event-relay.yml', 'integrations/gitops/github-actions/relay.py',
  'integrations/gitops/github-actions/test_relay.py', 'integrations/gitops/nginx.locations.conf.example',
  'integrations/gitops/openbot-gitops.service.example', 'integrations/gitops/run.cjs',
  'integrations/gitops/server.cjs', 'integrations/voice-call/host.cjs',
  'integrations/voice-call/openbot-voice.locations.conf', 'integrations/voice-call/server.cjs',
  'integrations/voice-call/start.cjs', 'integrations/voice-call/web/admin.html',
  'integrations/voice-call/web/admin.js', 'integrations/voice-call/web/app.js',
  'integrations/voice-call/web/call.html', 'integrations/voice-call/web/style.css',
  'integrations/client.mjs', 'integrations/mcp.mjs', 'integrations/package-lock.json', 'integrations/package.json']);
const PRODUCT_DOCS = new Set(['brand', 'cloud-resource-dedupe', 'plugin-standardization', 'quickstart', 'local-mode', 'execution-hosts', 'phone-link-status', 'agent-workspace',
  'cloud-onboarding', 'agent-runtime', 'dsh-runtime-integration', 'external-integrations', 'app-authorizations',
  'meta-profile', 'upgrading', 'self-host', 'computer-tools', 'cloud-desktop', 'chat-navigation-polish',
  'browser-workbench', 'interface-language', 'chat-drafts', 'appearance', 'bot-settings', 'consolidation', 'workspaces-and-human-teams', 'ui-acceptance-checklist', 'company-pilot', 'human-team', 'human-team-workspaces'].map(name => `docs/${name}.md`));
// Add only screenshots explicitly reviewed for the current product snapshot.
const APPROVED_SCREENSHOTS = new Set(['website/public/screens/chat.png', 'website/public/screens/matrix.png']);
const TEXT = /(?:\.(?:[cm]?js|jsx|tsx?|json|md|txt|sh|zsh|command|patch|vue|py|java|xml|html|css|swift|jxa|yml|yaml|svg|mts|conf|service|example|dockerignore)|^bin\/openbot(?:-mcp)?|(?:^|\/)Dockerfile|(?:^|\/)\.(?:gitignore|gitattributes))$/i;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
function stop(code, details) { const e = new Error(code); e.code = code; e.details = details; throw e; }
function git(source, args) { return execFileSync('git', ['-C', source, ...args], { maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }); }
function inside(parent, child) { const p = path.relative(parent, child); return p === '' || (!p.startsWith('..' + path.sep) && p !== '..' && !path.isAbsolute(p)); }
function assertPlainParents(target, root) {
  let p = target;
  while (true) {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) stop('SOURCE_SYMLINK', { path: path.relative(root, p) || '.' });
    if (p === root) break;
    const parent = path.dirname(p); if (parent === p) stop('INVALID_SOURCE_PATH'); p = parent;
  }
}
function selected(name) {
  if (LOCAL_ONLY.has(name)) return false;
  if (/(?:^|\/)(?:screens|screenshots)\//.test(name) && /\.(?:png|jpe?g|webp|gif|mp4|webm)$/i.test(name) && !APPROVED_SCREENSHOTS.has(name)) return false;
  if (/(?:^|\/)(?:node_modules|\.config|\.git|dist|outputs|verification|archive)(?:\/|$)/.test(name)) return false;
  if (/(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.netrc|id_rsa|id_ed25519)$/.test(name) && !/\.env\.example$/.test(name)) return false;
  if (/\.(?:pem|p12|pfx|key)$/i.test(name)) return false;
  if (/(?:^|\/)(?:WORKLOG|WORKBUDDY|OPENBOT-CURRENT|OPENBOT-COORDINATION|mainline)(?:\.|$)/i.test(name) && !/\.(?:svg|png|webp|ico)$/i.test(name)) return false;
  if (/(?:-verification|-deployment|-prior-attempts)\.json$/.test(name)) return false;
  return ROOT_FILES.has(name) || INTEGRATION_FILES.has(name) || PRODUCT_DOCS.has(name) || APPROVED_SCREENSHOTS.has(name) || PREFIXES.some(p => name.startsWith(p));
}
function portableTest(name, text, changes) {
  let next = text;
  if (name.startsWith('test/')) {
    // Synthetic filesystem/host tests must also run on CI and other Macs.
    // Only relocate their scratch directory; retain all lifecycle, permission,
    // digest and publication assertions. Local source keeps its volume policy.
    if (['test/app-demo-artifacts.test.js', 'test/app-demo-host.test.js', 'test/app-demo-plugin.test.js'].includes(name)) {
      next = next.replace(/const (?:VOLUME|volume|info) = [\s\S]*?const parent = [^\n]+;/,
        `const fixtureRoot = fs.realpathSync(process.env.OPENBOT_TEST_ARTIFACTS_DIR || require('node:os').tmpdir());\nassert(path.isAbsolute(fixtureRoot));\nconst parent = path.join(fixtureRoot, ${JSON.stringify(path.basename(name, '.test.js') + '-fixtures')});`);
    }
    // Fixed private acceptance locations are not distributable launch targets.
    // Keep every identity/hash assertion while relocating these test-only paths.
    next = next.replace(/(['"])\/Users\/mac\/WorkBuddy\/2026-10-18-01-38-45([^'"\n]*)\1/g,
      (_, quote, suffix) => `require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', ${JSON.stringify(suffix.replace(/^\//,''))})`);
    // Historical acceptance paths are not distribution inputs. Preserve package
    // identity checks while relocating their fixture paths to an isolated temp
    // root. Never apply these transformations to shipped application code.
    next = next.replace(/(['"])\/Users\/(?:mac|harzva)\/Documents\/Codex\/[^'"\n]+\/native-mainline-evidence\/([^'"\n]+)\1/g,
      (_, quote, relative) => `require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', ${JSON.stringify(relative)})`);
    if (name === 'test/project-collaboration-ui.e2e.js') next = next.replace(/require\(['"]\/Users\/[^'"\n]+\/node_modules\/playwright-core['"]\)/g, "require('playwright-core')");
    if (name === 'test/local-dsh-bundle.test.js') next = next.replace(/const realSource='[^'\n]+';/,
      "const realSource=path.join(__dirname,'../vendor/dsh-magpie-openbot/vendor/dsh-x-magpie-0.7.2.tgz');");
    if (name === 'test/probe-cfg.js') next = next.replace(/const root = path.resolve\('\/Users\/[^'\n]+'\);/,
      "const root = path.resolve(__dirname, '..');");
    next = next.replace(/process\.env\.AWESOME_REPO \|\| '\/Users\/[^'\n]+\/awesome-bot'/g,
      "process.env.AWESOME_REPO || require('node:path').resolve(__dirname, '../../awesome-bot')");
    if (name === 'test/executor-native-local.e2e.js') {
      // A real-account test requires explicit binaries on the caller's host.
      // Missing inputs fail before any process is launched.
      next = next.replace(/process\.env\.OPENBOT_NATIVE_LOCAL_CODEX \|\| '\/Users\/[^'\n]+'/g, 'process.env.OPENBOT_NATIVE_LOCAL_CODEX');
      next = next.replace(/process\.env\.OPENBOT_NATIVE_LOCAL_CLAUDE \|\|\s*'\/Users\/[^'\n]+'/g, 'process.env.OPENBOT_NATIVE_LOCAL_CLAUDE');
    }
    next = next.replace(/'\/Users\/[^'\/]+\/Applications\/OpenBot\.app'/g, "path.join(os.homedir(), 'Applications', 'OpenBot.app')");
    if (name === 'test/cloud-first-install.e2e.js') next = next.replace(/const privateDir='\/Users\/[^']+';/,
      "const privateDir=process.env.OPENBOT_FIRST_INSTALL_PRIVATE_DIR;\nassert(typeof privateDir==='string' && path.isAbsolute(privateDir),'Set OPENBOT_FIRST_INSTALL_PRIVATE_DIR to a dedicated private acceptance directory');");
    if (name === 'test/cloud-lifecycle.e2e.js') {
      next = next.replace(/const privateDir = '\/Users\/[^']+';/,
        "const privateDir = process.env.OPENBOT_CLOUD_LIFECYCLE_PRIVATE_DIR;\nassert(typeof privateDir === 'string' && path.isAbsolute(privateDir), 'Set OPENBOT_CLOUD_LIFECYCLE_PRIVATE_DIR to a dedicated private acceptance directory');");
      next = next.replace("const sshTarget=process.env.OPENBOT_CLOUD_LIFECYCLE_SSH_TARGET||'wave-aliyun';",
        "const sshTarget=process.env.OPENBOT_CLOUD_LIFECYCLE_SSH_TARGET;");
    }
  }
  if (next !== text) changes.push({ path: name, kind: 'portable-owned-acceptance-inputs' });
  return next;
}
function sanitizeGuide(name, text, files, changes) {
  // These upstream READMEs are not part of the signed native payload. Keep
  // runtime files and provenance intact, and make the public source links
  // resolve inside this repository instead of the upstream monorepo.
  if (/^plugins\/mac-computer\/native\/README(?:\.zh)?\.md$/.test(name)) {
    const next = text.replaceAll('](../../cua/src/protocol.ts)', '](protocol.schema.json)')
      .replaceAll('](../README.zh.md)', '](../README.md)');
    if (next !== text) changes.push({path: name, kind: 'vendored-documentation-links',
      sourceSha256: sha(text), exportedSha256: sha(next)});
    return next;
  }
  const androidGuide = name === 'integrations/android-preview/README.md';
  if (!PRODUCT_DOCS.has(name) && !['CHANGELOG.md', 'README.md', 'README.zh-CN.md'].includes(name) && !androidGuide) return text;
  const original = text;
  if (name === 'docs/brand.md') text = text.split('## 历史设计记录')[0].trimEnd() + '\n';
  if (androidGuide) {
    text = text.replace(/^(# [^\n]+\n\n)[^\n]+/, '$1这是实验性的 Android WebView 壳与同源手机页面，需要单独配置 Hub、Android 工具链和设备授权。包名 `com.openbot.preview`、当前版本 `0.9.2-dev.2`，与正式产品分开安装；它不是完整移动端发行版，不附带模型、执行框架或服务器密钥。');
    text = text.replace(/^## 本次工具来源[\s\S]*?(?=^## 配套手机页面)/m,
      '## 工具来源\n\nSDK 归档依据 [Google SDK 仓库元数据](https://dl.google.com/android/repository/repository2-3.xml)校验，JDK 依据 [Adoptium 官方 API](https://api.adoptium.net/v3/assets/latest/21/hotspot?architecture=aarch64&image_type=jdk&os=mac&vendor=eclipse)的 SHA-256 校验。工具与签名不随仓库或 APK 分发；构建脚本与应用源码沿用项目许可。\n\n');
    text = text.replace(/具体命令、私有证据和边界见 \[[^\]]+\]\([^)]*\)。/, '连接方式和已知限制见[手机连接指南](../../docs/phone-link-status.md)。');
    text = text.replace(/^## dev\.2：[\s\S]*$/m,
      '## LAN HTTPS\n\n预览壳会区分证书未信任、地址不符、日期无效和连接失败；所有 SSL 错误仍直接取消。开发启动器支持显式 IPv4 和 TLS，证书 CLI 支持单独导出 DER 公钥。LAN 与 USB 的开发 home 独立，不自动迁移账号或同步已安装 App。构建成功、USB 连接或网络可达均不等于真实手机通过同 Wi-Fi 联调。\n');
  }
  if (name === 'docs/upgrading.md') text = text.replace(/^## 本机最新安装[^\n]*\n[\s\S]*?(?=^## 先核对实际构建)/m, '');
  if (name === 'docs/quickstart.md') text = text.replace(/从\[发布清单\]\([^)]*\)登记的本地目录选择实际安装包或源码归档，并核对校验值。/, '从[GitHub Releases](https://github.com/Harzva/bot-studio/releases)选择已公开的安装包，并核对对应版本的校验值；尚无对应安装包时可从源码启动。');
  text = text.replace(/私有 runtime/g, '随附 runtime');
  text = text.replace('；0.9.1已在wave-aliyun真实Linux双浏览器验收', '');
  let fenced = false;
  const blocks = text.split(/\n\s*\n/).filter(block => {
    const before = fenced; const fences = block.match(/^```/gm) || []; if (fences.length % 2) fenced = !fenced;
    if (before || fences.length) return true;
    // A historical feature list may end with a private receipt link. Keep its
    // substantive history; link cleanup below removes the unavailable target.
    if (name === 'CHANGELOG.md') return !/(?:OPENBOT-CURRENT|WORKBUDDY|WorkBuddy|原始证据|私有证据|[a-f0-9]{40,})/.test(block);
    return !/(?:OPENBOT-CURRENT|WORKBUDDY|WorkBuddy|原始证据|私有证据|验收回执|交付回执|实际安装来源|当前安装[0-9]|独立私人底座|本机 Mac App 已卸载|本机App.*卸载|只读核查|当前ADB|^验收命令|^状态：0\.9\.1已部署|[a-f0-9]{40,})/.test(block);
  });
  let next = blocks.join('\n\n').replace(/\/Users\/(?:mac|harzva)\/Applications\/OpenBot\.app/g, '~/Applications/OpenBot.app');
  // The public website is authoritative for guide pages omitted from this focused root-doc set.
  next = next.replace(/(!?)\[([^\]]*)\]\(([^)]+)\)/g, (all, image, label, url) => {
    if (/^(?:https?:|mailto:|#)/.test(url)) return all;
    const raw = url.split(/[?#]/)[0];
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(name), raw));
    if (files.has(target)) return all;
    return image ? label : label;
  });
  // Internal operational locations are never publication examples.
  next = next.split('\n').filter(line => !/(?:native-mainline-evidence|\/Users\/(?:mac|harzva)\/(?:Documents\/Codex|WorkBuddy|MiniWorkspace\/Documents\/ChatGPT))/.test(line)).join('\n');
  // Operational paragraphs can be the entire body of a historical version.
  // Preserve every section with substance, and omit headings left empty.
  if (name === 'CHANGELOG.md') next = next.split(/(?=^## )/m).filter(section =>
    !section.startsWith('## ') || section.replace(/^## [^\n]*(?:\n|$)/, '').trim()).join('');
  if (next !== original) changes.push({ path: name, kind: 'product-guide-without-internal-receipt-links' });
  return next;
}
function runtimeFingerprint(files, kind, hashes, pkg, tracked) {
  const { paths, skipExternalizedCua } = fingerprintInputs(kind, pkg, name => tracked.has(name), name => files.has(name));
  const result = {};
  function visit(prefix) {
    if (skipExternalizedCua && prefix === 'vendor/cua-driver/cua-driver') return;
    if (files.has(prefix)) { result[prefix] = hashes.get(prefix); return; }
    const nested = [...files].filter(name => name.startsWith(prefix + '/'));
    if (!nested.length) stop('MISSING_RUNTIME_INPUT', { path: prefix });
    const children = [...new Set(nested.map(name => name.slice(prefix.length + 1).split('/')[0]))].sort();
    for (const child of children) visit(prefix + '/' + child);
  }
  for (const name of paths) visit(name);
  return { scope: `${kind}-source-v1`, inputs: Object.keys(result).length, sha256: sha(JSON.stringify(result)) };
}
function scan(name, data) {
  if (!TEXT.test(name)) return [];
  const findings = [], lines = data.toString('utf8').split('\n');
  const rules = [
    ['private-key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
    ['github-token', /\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{50,}\b/],
    ['model-token', /\bsk-[a-fA-F0-9]{32}\b|\bsk-(?:proj-|svcacct-|ant-|sp-|or-v1-)[A-Za-z0-9_.-]{35,}/],
    ['node-owner-token', /\bobn_[A-Za-z0-9_-]{32}\b/],
    ['internal-project-path', /\/Users\/(?:mac|harzva)\/(?:Documents\/Codex|WorkBuddy|MiniWorkspace\/Documents\/ChatGPT)\//]
  ];
  lines.forEach((line, i) => { for (const [kind, rule] of rules) if (rule.test(line)) findings.push({ path: name, line: i + 1, kind }); });
  return findings;
}
function localLinks(name, data, files) {
  if (!/\.md$/.test(name)) return [];
  const findings = [], text = data.toString('utf8');
  for (const match of text.matchAll(/(?:\]\(|src=")([^)"]+)(?:\)|")/g)) {
    const url = match[1]; if (/^(?:https?:|mailto:|#|data:)/.test(url)) continue;
    let raw; try { raw = decodeURIComponent(url.split(/[?#]/)[0]); } catch { findings.push({ path: name, kind: 'invalid-link' }); continue; }
    // VitePress root-relative links are routes, validated by the site's artifact check.
    if (name.startsWith('website/') && raw.startsWith('/')) continue;
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(name), raw));
    // VitePress copies public/ to the site's root. A relative link may
    // target one of these exact, tracked files instead of a Markdown page.
    if (name.startsWith('website/') && target.startsWith('website/') &&
        files.has('website/public/' + target.slice('website/'.length))) continue;
    if (!files.has(target) && !files.has(target + '.md') && ![...files].some(f => f.startsWith(target + '/'))) findings.push({ path: name, target, kind: 'missing-local-link' });
  }
  return findings;
}

let created = false, out;
try {
  const args = process.argv.slice(2), options = {};
  if (args.includes('--help')) { console.log('Usage: node scripts/export-public-source.mjs --source TRACKED_REPO --out NEW_EXTERNAL_DIRECTORY [--expect-node-sha256 SHA256]'); process.exit(0); }
  for (let i = 0; i < args.length; i += 2) { if (!['--source','--out','--expect-node-sha256'].includes(args[i]) || !args[i+1] || args[i+1].startsWith('--') || options[args[i]]) stop('INVALID_ARGUMENTS'); options[args[i]] = args[i+1]; }
  if (!options['--source'] || !options['--out']) stop('INVALID_ARGUMENTS');
  const source = path.resolve(options['--source']); out = path.resolve(options['--out']);
  if (fs.realpathSync(source) !== source || path.resolve(git(source, ['rev-parse','--show-toplevel']).trim()) !== source) stop('SOURCE_MUST_BE_WORKTREE_ROOT');
  assertPlainParents(source, path.parse(source).root);
  if (inside(source, out) || fs.existsSync(out)) stop('OUTPUT_MUST_BE_NEW_EXTERNAL_DIRECTORY');
  assertPlainParents(path.dirname(out), path.parse(out).root);
  const sourceHead = git(source, ['rev-parse','HEAD']).trim();
  const index = git(source, ['ls-files','--stage','-z']).split('\0').filter(Boolean).map(line => {
    const match = /^(\d+) ([a-f0-9]+) (\d)\t(.+)$/.exec(line); if (!match || match[3] !== '0') stop('UNMERGED_OR_INVALID_INDEX');
    return { name: match[4], mode: match[1] };
  });
  const entries = index.filter(entry => selected(entry.name));
  const tracked = new Set(index.map(entry => entry.name));
  for (const entry of index) tracked.add(entry.name.split('/')[0]);
  const files = new Set(entries.map(e => e.name)), sourceHashes = new Map(), exportedHashes = new Map(), changes = [], buffers = new Map();
  for (const {name, mode} of entries) {
    if (path.isAbsolute(name) || name.split('/').includes('..') || name.includes('\\') || !['100644','100755'].includes(mode)) stop('UNSUPPORTED_TRACKED_FILE', { path: name });
    const full = path.join(source,name); assertPlainParents(full,source); const sourceStat = fs.lstatSync(full); if (!sourceStat.isFile()) stop('SOURCE_NOT_REGULAR', { path: name }); if (sourceStat.nlink !== 1) stop('SOURCE_HARDLINK', { path: name });
    const raw = fs.readFileSync(full); sourceHashes.set(name,sha(raw));
    let data = raw;
    if (TEXT.test(name)) data = Buffer.from(sanitizeGuide(name,portableTest(name,raw.toString('utf8'),changes),files,changes));
    buffers.set(name,data); exportedHashes.set(name,sha(data));
  }
  if (!files.has('package.json')) stop('MISSING_RUNTIME_INPUT', { path: 'package.json' });
  const pkg = JSON.parse(buffers.get('package.json'));
  for (const name of Object.values(typeof pkg.bin === 'string' ? [pkg.bin] : pkg.bin || {})) {
    const entry = path.posix.normalize(name);
    if (!files.has(entry)) stop('MISSING_PACKAGE_BIN', { path: entry });
  }
  const runtime = Object.fromEntries(['desktop','node'].map(kind => {
    const original = runtimeFingerprint(files,kind,sourceHashes,pkg,tracked), exported = runtimeFingerprint(files,kind,exportedHashes,pkg,tracked);
    if (original.sha256 !== exported.sha256) stop('RUNTIME_CHANGED_BY_EXPORT', { kind }); return [kind,exported];
  }));
  if (options['--expect-node-sha256'] && runtime.node.sha256 !== options['--expect-node-sha256']) stop('UNEXPECTED_NODE_FINGERPRINT', { actual: runtime.node.sha256 });
  const findings = [...buffers].flatMap(([name,data]) => [...scan(name,data), ...localLinks(name,data,files)]);
  if (findings.length) stop('PUBLICATION_REVIEW_REQUIRED', { findings });
  const dirtySelected = git(source, ['diff', '--name-only', '-z', 'HEAD']).split('\0').filter(name => name && selected(name));
  if (dirtySelected.length) stop('SELECTED_SOURCE_NOT_COMMITTED', { paths: dirtySelected });
  if (git(source,['rev-parse','HEAD']).trim() !== sourceHead) stop('SOURCE_CHANGED_DURING_EXPORT');
  for (const {name} of entries) { assertPlainParents(path.join(source,name),source); if (sha(fs.readFileSync(path.join(source,name))) !== sourceHashes.get(name)) stop('SOURCE_CHANGED_DURING_EXPORT', { path: name }); }
  fs.mkdirSync(out,{mode:0o700}); created=true;
  for (const {name,mode} of entries) { const target=path.join(out,name); fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});fs.writeFileSync(target,buffers.get(name),{flag:'wx',mode:mode==='100755'?0o755:0o644}); }
  const manifest={schema:1,sourceHead,sourceVersion:JSON.parse(buffers.get('package.json')).version,files:Object.fromEntries([...exportedHashes].sort(([a],[b])=>a.localeCompare(b))),runtime,transformations:changes,secretPatternFindings:0,localLinkFindings:0,
    integrationInputs:{scope:'integration-source-v1',inputs:[...INTEGRATION_FILES].filter(name=>files.has(name)).length,
      sha256:sha(JSON.stringify(Object.fromEntries([...INTEGRATION_FILES].filter(name=>files.has(name)).sort().map(name=>[name,exportedHashes.get(name)])))),
      files:Object.fromEntries([...INTEGRATION_FILES].filter(name=>files.has(name)).sort().map(name=>[name,{sourceSha256:sourceHashes.get(name),exportedSha256:exportedHashes.get(name),byteIdentical:sourceHashes.get(name)===exportedHashes.get(name)}]))},
    desktopRuntimeInputs:{scope:'desktop-runtime-source-v1',inputs:[...files].filter(name=>name.startsWith('desktop-runtime/')).length,
      files:Object.fromEntries([...files].filter(name=>name.startsWith('desktop-runtime/')).sort().map(name=>[name,{sourceSha256:sourceHashes.get(name),exportedSha256:exportedHashes.get(name),byteIdentical:sourceHashes.get(name)===exportedHashes.get(name)}]))},
    managedPrefixes:PREFIXES,localOnly:[...LOCAL_ONLY],managedRootFiles:[...ROOT_FILES],managedIntegrationFiles:[...INTEGRATION_FILES],rootProductDocs:[...PRODUCT_DOCS],approvedScreenshots:[...APPROVED_SCREENSHOTS],preserveExisting:['AGENTS.md','.github/workflows/runtime-core.yml','published history and tags','public-only files outside managed paths'],
    limitations:['Pattern scanning is not a proof of absence of secrets.','Archives and binary assets are copied byte-identically; their provenance and licenses require separate review.','Website root routes need the website artifact checks.','The exporter does not apply, commit, push or publish the snapshot.']};
  fs.writeFileSync(path.join(out,'public-export-manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({ok:true,files:entries.length,runtime,transformations:changes,manifest:'public-export-manifest.json'}));
} catch (error) {
  if (created) fs.rmSync(out,{recursive:true,force:true});
  console.error(JSON.stringify({ok:false,code:error.code||'EXPORT_FAILED',...(error.details?error.details:{})}));process.exitCode=1;
}
