#!/usr/bin/env node
/**
 * OpenBot Node · 命令行入口
 *
 *   node node/index.js serve [--port 4718] [--host 127.0.0.1] [--home DIR] [--no-channels] [--with-browser] [--with-desktop --desktop-config FILE] [--with-integrations]
 *   node node/index.js token
 *   node node/index.js export --out fleet.json [--mode full]
 *   node node/index.js import --in fleet.json [--strategy merge|replace|skip]
 *
 * 服务器不需要 Electron；浏览器执行使用 Playwright Core 和显式指定的 Chromium。
 * 凭据网关的主口令走环境变量 OPENBOT_KEYS_PASSPHRASE（systemd 的 Environment 或 env-file）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const { createNodeServer } = require('./server');
const { NodeRuntime, DEFAULT_PORT, DEFAULT_HOST } = require('./runtime');
const { Store } = require('../src/store');
const { Config } = require('../src/config');
const { Secrets } = require('../src/secrets');
const metaProfile = require('../src/meta-profile');
const { commitProfile, recoverProfileTransaction } = require('../src/meta-profile-transaction');
const { readProfileFile, reservedBotIds, retainedRecords, assertDshProfilesExportable, assertOrgWorkspaceCompatibility } = require('../src/meta-profile-host');
const { acquireNodeInstanceLock } = require('../src/node-instance-lock');
const fleet = require('../src/fleet');
const tailscale = require('../src/tailscale');

const APP_VERSION = readVersion();

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    return String(pkg.version || '');
  } catch (e) { return ''; }
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--version' || a === '-v') out.version = true;
    else if (a === '--no-channels') out.channels = false;
    else if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i += 1; }
    } else out._.push(a);
  }
  return out;
}

function log(line) {
  const t = new Date();
  const hh = String(t.getHours()).padStart(2, '0');
  const mm = String(t.getMinutes()).padStart(2, '0');
  const ss = String(t.getSeconds()).padStart(2, '0');
  process.stdout.write('[' + hh + ':' + mm + ':' + ss + '] ' + line + '\n');
}

function homeDir(args) {
  return path.resolve(args.home || process.env.BOTSTUDIO_HOME || process.env.OPENBOT_HOME || path.join(os.homedir(), '.openbot'));
}

function banner(urls, token, runtime) {
  const lines = [
    '',
    '  Bot Studio Node ' + (APP_VERSION || '') + '  ·  ' + runtime.name,
    '  ' + '─'.repeat(46),
    '  数据目录  ' + runtime.home,
    '  机器人    ' + runtime.state.bots.length + ' 个',
    '  地址      ' + urls.join('\n            '),
    '  访问令牌  已保存（运行 node node/index.js token 查看）',
    '',
    '  在桌面端「设置 → 云上节点」里填入地址与令牌即可接入。',
    '  令牌不写入启动日志；请在节点本机使用 token 命令读取。',
    ''
  ];
  process.stdout.write(lines.join('\n') + '\n');
}

async function cmdServe(args) {
  const home = homeDir(args);
  const port = Number(args.port || process.env.BOTSTUDIO_NODE_PORT || process.env.OPENBOT_NODE_PORT || DEFAULT_PORT);
  // 默认只听本机；Tailscale 场景显式传 --host 0.0.0.0
  const host = String(args.host || process.env.BOTSTUDIO_NODE_HOST || process.env.OPENBOT_NODE_HOST || DEFAULT_HOST);
  const lock = await acquireNodeInstanceLock(home);
  const lifecycle = cliLifecycle(lock, args['with-desktop'] === true || args['with-cua'] === true ? 30000 : 5000);
  try {
    const runtime = lifecycle.runtime = new NodeRuntime({
      home: lock.home,
      log,
      startChannels: args.channels !== false,
      device: args.device || os.hostname(),
      keysPassphrase: process.env.BOTSTUDIO_KEYS_PASSPHRASE || process.env.OPENBOT_KEYS_PASSPHRASE || '',
      integrations: args['with-integrations'] === true,
      execution: args['with-browser'] === true || args['with-desktop'] === true || args['with-cua'] === true ? {
        ...(args['with-cua'] === true ? { cuaConfigPath: String(args['cua-config'] || ''), browserEnabled: args['with-browser'] === true } : {}),
        executablePath: String(args.browser || process.env.BOTSTUDIO_BROWSER_EXECUTABLE || process.env.OPENBOT_BROWSER_EXECUTABLE || ''), headless: true,
        ...(args['with-desktop'] === true ? { desktopConfigPath: String(args['desktop-config'] || process.env.BOTSTUDIO_DESKTOP_CONFIG || process.env.OPENBOT_DESKTOP_CONFIG || '') } : {}) } : false
    });
    const started = runtime.start();
    let node = lifecycle.node = createNodeServer({ runtime, log, token: runtime.token, appVersion: APP_VERSION });
    const useTls=args['tls-config']!==undefined;
    if(useTls){const {readOwnedFile}=require('../src/node-route-manager');const c=JSON.parse(readOwnedFile(String(args['tls-config'])).toString('utf8'));if(!c||Object.keys(c).sort().join(',')!=='certFile,keyFile')throw new Error('Invalid TLS configuration');const wrapper=require('../src/optional-node-tls').createOptionalTlsNode(node,{key:readOwnedFile(c.keyFile,true),cert:readOwnedFile(c.certFile)});node=lifecycle.node={...node,listen:wrapper.listenTls,close:wrapper.close};}

    let bound;
    try {
      bound = await node.listen(port, host);
    } catch (e) {
      throw new Error('监听失败：' + e.message);
    }
    const urls = [(useTls?'https://':'http://') + (host === '0.0.0.0' ? '127.0.0.1' : host) + ':' + bound.port];
    const ts = tailscale.detect();
    if (ts.running && !useTls) {
      const extra = tailscale.suggestedUrl(ts, bound.port);
      if (extra) urls.push(extra + '   （Tailscale · ' + (ts.dnsName || ts.ipv4) + '）');
    }
    banner(urls, runtime.token, runtime);
    log('已启动 · 渠道 ' + started.channels.length + ' 个 · 按 Ctrl+C 停止');
  } catch (e) {
    await lifecycle.close();
    throw e;
  }
}

function cliLifecycle(lock, stopTimeoutMs = 5000) {
  let closing;
  const lifecycle = {
    runtime: null, node: null,
    close() {
      if (closing) return closing;
      // A stuck runtime must die before releasing writer ownership.
      const deadline = setTimeout(() => {
        log('停止超时，退出进程；锁将在确认旧进程已结束后安全恢复。');
        process.exit(1);
      }, stopTimeoutMs);
      closing = (async () => {
        if (lifecycle.node) await lifecycle.node.close();
        else if (lifecycle.runtime) await lifecycle.runtime.stop();
        await lock.release();
        clearTimeout(deadline);
        process.removeListener('SIGINT', onInt);
        process.removeListener('SIGTERM', onTerm);
      })();
      return closing;
    }
  };
  const shutdown = sig => {
    log('收到 ' + sig + '，正在停止…');
    lifecycle.close().then(() => process.exit(0), e => { log('停止失败：' + e.message); process.exit(1); });
  };
  const onInt = () => shutdown('SIGINT');
  const onTerm = () => shutdown('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  return lifecycle;
}

async function cmdToken(args) {
  const file = path.join(homeDir(args), 'node.json');
  let identity;
  try { identity = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { throw new Error('无法读取现有节点身份 ' + file + '；请先运行 serve 创建节点（' + e.message + '）'); }
  if (!identity || typeof identity.token !== 'string' || !identity.token.trim()) {
    throw new Error('现有节点身份缺少有效访问令牌：' + file);
  }
  process.stdout.write(identity.token + '\n');
}

async function cmdExport(args) {
  const store = new Store(homeDir(args));
  const state = store.load();
  if (!state) throw new Error('无法读取现有机器人配置：' + store.file + (store.lastError ? '（' + store.lastError + '）' : ''));
  const mode = args.mode === 'full' ? 'full' : 'config';
  const bundle = fleet.exportBundle(state, { mode, device: String(args.device || os.hostname()).slice(0, 40), appVersion: APP_VERSION });
  const out = path.resolve(String(args.out || ('openbot-fleet-' + Date.now() + '.json')));
  const canonicalHome = fs.realpathSync(homeDir(args));
  const destination = resolveExportDestination(out);
  if (destination === canonicalHome || destination.startsWith(canonicalHome + path.sep)) {
    throw new Error('export 只读节点数据目录；请用 --out 指定 home 目录以外的文件。');
  }
  try {
    if (fs.statSync(destination).nlink > 1) throw new Error('export 不覆盖硬链接文件；请用 --out 指定新的输出文件。');
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  fs.writeFileSync(out, JSON.stringify(bundle, null, 2) + '\n', { mode: 0o600 });
  log('已导出 ' + bundle.bots.length + ' 个机器人的配置（' + mode + '）→ ' + out);
}

function resolveExportDestination(file, depth = 0) {
  if (depth > 40) throw new Error('export 输出路径的符号链接层数过多。');
  try { return fs.realpathSync(file); }
  catch (e) {
    if (e.code !== 'ENOENT') throw e;
    // Resolve even a dangling output symlink before deciding whether it enters home.
    try {
      if (fs.lstatSync(file).isSymbolicLink()) {
        return resolveExportDestination(path.resolve(path.dirname(file), fs.readlinkSync(file)), depth + 1);
      }
    } catch (missing) { if (missing.code !== 'ENOENT') throw missing; }
    const parent = path.dirname(file);
    if (parent === file) throw e;
    return path.join(resolveExportDestination(parent, depth + 1), path.basename(file));
  }
}

async function cmdImport(args) {
  const file = path.resolve(String(args.in || ''));
  if (!args.in || !fs.existsSync(file)) throw Object.assign(new Error('找不到配置文件：' + (args.in || '(未指定 --in)')), { exitCode: 2 });
  const bundle = JSON.parse(fs.readFileSync(file, 'utf8'));
  const lock = await acquireNodeInstanceLock(homeDir(args));
  const lifecycle = cliLifecycle(lock);
  try {
    const runtime = lifecycle.runtime = new NodeRuntime({ home: lock.home, log, startChannels: false });
    const result = fleet.importBundle(bundle, runtime.state, { strategy: args.strategy });
    if (!result.ok) throw Object.assign(new Error('导入失败：' + result.message), { exitCode: 3 });
    const saved = runtime.replaceState(result.state);
    if (!saved.ok) throw Object.assign(new Error('保存失败：' + saved.message), { exitCode: 4 });
    log('导入完成：新增 ' + result.report.added.length + '，覆盖 ' + result.report.replaced.length +
      '，重命名 ' + result.report.renamed.length + '，跳过 ' + result.report.skipped.length +
      '；现在共 ' + result.report.totalBots + ' 个机器人');
  } finally { await lifecycle.close(); }
}

// Offline configuration migration: no Node identity, channel or browser starts.
async function cmdMetaProfile(args, importing) {
  const bundle = importing ? readProfileFile(path.resolve(String(args.in || ''))) : null;
  const lock = await acquireNodeInstanceLock(homeDir(args));
  const lifecycle = cliLifecycle(lock);
  try {
    recoverProfileTransaction(lock.home);
    const store = new Store(lock.home), config = new Config(lock.home);
    const state = store.load() || { bots: [], shared: { files: [], skills: [] } };
    if (store.lastError || config.lastError) throw new Error('现有配置读取异常，请先修复数据目录再迁移。');
    if (importing) {
      const secrets = new Secrets(lock.home);
      if (secrets.lastError) throw new Error('无法安全检查现有渠道凭据，请先修复数据目录。');
      const records = retainedRecords(lock.home), tasks = records.tasks;
      const planned = metaProfile.planImport(bundle, state, config.data, { useImportedPrimary: args['keep-primary'] !== true,
        applyPreferences: true, reservedBotIds: [...reservedBotIds(lock.home, secrets.data, tasks), ...records.botIds] });
      if (!planned.ok) throw new Error(planned.message);
      assertOrgWorkspaceCompatibility(lock.home, planned.state);
      const report = planned.report;
      log('导入预览：新增 ' + report.counts.bots + ' 个 Bot、' + report.counts.profiles + ' 个模型连接；屏幕权限 ' + report.counts.screenEnabled +
        ' 个、容器权限 ' + report.counts.containerEnabled + ' 个；' + (report.primaryChanged ? '切换主 Bot。' : '保留当前主 Bot。'));
      if (tasks.some(t => ['queued', 'running'].includes(t.status) || t.remoteCancelPending || ['sending', 'unknown'].includes(t.remoteSubmission))) {
        throw new Error('现有任务尚未结束，请先启动节点停止或核查任务后再导入。');
      }
      if (args.yes !== true) { log('尚未写入。核对配置来源与权限后加 --yes 确认；--keep-primary 可保留当前主 Bot。'); return; }
      assertOrgWorkspaceCompatibility(lock.home, planned.state);
      commitProfile(lock.home, { state: planned.state, configData: planned.configData });
      log('Meta Profile 已导入。请重新配置模型密钥、本机智能体及渠道，原机器绑定未启用。');
    } else {
      if (!state.bots.length) throw new Error('没有可导出的 Bot 配置。');
      assertDshProfilesExportable(lock.home, state.bots.map(bot => bot.id));
      const effective = config.effective();
      const profile = metaProfile.exportProfile(state, config.data, { appVersion: APP_VERSION, platform: process.platform, arch: process.arch,
        defaultHarness: require('../src/agent-driver').describeAgentDriver().id,
        device: String(args.device || os.hostname()).slice(0, 40), defaultProvider: { baseUrl: effective.baseUrl, model: config.view().model } });
      const out = path.resolve(String(args.out || ('BotStudio-Meta-Profile-' + Date.now() + '.json')));
      const destination = resolveExportDestination(out);
      if (destination === lock.home || destination.startsWith(lock.home + path.sep)) throw new Error('请将 Meta Profile 导出到 home 目录以外的新文件。');
      fs.writeFileSync(out, JSON.stringify(profile, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      log('已导出 ' + profile.bots.length + ' 个 Bot → ' + out);
    }
  } finally { await lifecycle.close(); }
}

async function main() {
  if (process.argv[2] === 'team') {
    process.exitCode = await require('./team-cli').main(process.argv.slice(3));
    return;
  }
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'serve';
  // Information flags must win before resolving home, taking the writer lock
  // or dispatching a command with side effects (including the default serve).
  if (args.help || cmd === 'help') {
    process.stdout.write([
      'OpenBot Node',
      '',
      '  serve   启动节点（默认 127.0.0.1:4718，--host 0.0.0.0 供 Tailscale 访问）',
      '          --with-browser --browser /usr/bin/chromium 启用节点浏览器任务',
      '          --with-cua --cua-config /path/to/cua.json 启用明确授权的 macOS 原生按钮派单',
      '          --with-desktop --desktop-config /path/to/desktop.json 启用独立容器桌面（逐 Bot 授权）',
      '  team    团队空间 CLI（team --help 查看可选能力）',
      '  token   打印这台节点的访问令牌',
      '  export  只读导出 Fleet 配置包（--out home 目录外的文件，--mode full|config）',
      '  import  导入 Fleet 配置包（--in 文件，--strategy merge|replace|skip）',
      '  export-profile  导出 Meta Profile（停止节点后，--out home 外的新 JSON 文件）',
      '  import-profile  预览 Meta Profile（--in 文件；--yes 确认，--keep-primary 保留主 Bot）',
      '  --help, -h     显示帮助，不启动节点',
      '  --version, -v  显示软件版本，不启动节点',
      '',
      '环境变量：BOTSTUDIO_HOME/OPENBOT_HOME、BOTSTUDIO_NODE_PORT/OPENBOT_NODE_PORT、BOTSTUDIO_NODE_HOST/OPENBOT_NODE_HOST、BOTSTUDIO_KEYS_PASSPHRASE/OPENBOT_KEYS_PASSPHRASE、BOTSTUDIO_BROWSER_EXECUTABLE/OPENBOT_BROWSER_EXECUTABLE',
      ''
    ].join('\n'));
    return;
  }
  if (args.version) {
    process.stdout.write((APP_VERSION || '版本未报告') + '\n');
    return;
  }
  if (cmd === 'serve' || cmd === 'start') return cmdServe(args);
  if (cmd === 'token') return cmdToken(args);
  if (cmd === 'export') return cmdExport(args);
  if (cmd === 'import') return cmdImport(args);
  if (cmd === 'export-profile') return cmdMetaProfile(args, false);
  if (cmd === 'import-profile') return cmdMetaProfile(args, true);
  log('不认识的命令：' + cmd + '（用 help 看用法）');
  process.exit(2);
}

main().catch((e) => {
  log('出错了：' + (e && e.stack || e));
  process.exit(e && e.exitCode || 1);
});
