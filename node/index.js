#!/usr/bin/env node
/**
 * OpenBot Node · 命令行入口
 *
 *   node node/index.js serve [--port 4718] [--host 127.0.0.1] [--home DIR] [--no-channels] [--with-browser] [--with-integrations]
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
    if (a === '--no-channels') out.channels = false;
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
  return path.resolve(args.home || process.env.OPENBOT_HOME || path.join(os.homedir(), '.openbot'));
}

function banner(urls, token, runtime) {
  const lines = [
    '',
    '  OpenBot Node ' + (APP_VERSION || '') + '  ·  ' + runtime.name,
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
  const port = Number(args.port || process.env.OPENBOT_NODE_PORT || DEFAULT_PORT);
  // 默认只听本机；Tailscale 场景显式传 --host 0.0.0.0
  const host = String(args.host || process.env.OPENBOT_NODE_HOST || DEFAULT_HOST);
  const runtime = new NodeRuntime({
    home,
    log,
    startChannels: args.channels !== false,
    device: args.device || os.hostname(),
    keysPassphrase: process.env.OPENBOT_KEYS_PASSPHRASE || '',
    integrations: args['with-integrations'] === true,
    execution: args['with-browser'] === true ? { executablePath: String(args.browser || process.env.OPENBOT_BROWSER_EXECUTABLE || ''), headless: true } : false
  });
  const started = runtime.start();
  const node = createNodeServer({ runtime, log, token: runtime.token, appVersion: APP_VERSION });
  let bound;
  try {
    bound = await node.listen(port, host);
  } catch (e) {
    log('监听失败：' + e.message);
    process.exit(1);
  }
  const urls = ['http://' + (host === '0.0.0.0' ? '127.0.0.1' : host) + ':' + bound.port];
  const ts = tailscale.detect();
  if (ts.running) {
    const extra = tailscale.suggestedUrl(ts, bound.port);
    if (extra) urls.push(extra + '   （Tailscale · ' + (ts.dnsName || ts.ipv4) + '）');
  }
  banner(urls, runtime.token, runtime);
  log('已启动 · 渠道 ' + started.channels.length + ' 个 · 按 Ctrl+C 停止');

  const shutdown = (sig) => {
    log('收到 ' + sig + '，正在停止…');
    node.close().then(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

async function cmdToken(args) {
  const runtime = new NodeRuntime({ home: homeDir(args), log, startChannels: false });
  process.stdout.write(runtime.token + '\n');
}

async function cmdExport(args) {
  const runtime = new NodeRuntime({ home: homeDir(args), log, startChannels: false });
  const mode = args.mode === 'full' ? 'full' : 'config';
  const bundle = fleet.exportBundle(runtime.state, { mode, device: runtime.device, appVersion: APP_VERSION });
  const out = path.resolve(String(args.out || ('openbot-fleet-' + Date.now() + '.json')));
  fs.writeFileSync(out, JSON.stringify(bundle, null, 2) + '\n', { mode: 0o600 });
  log('已导出 ' + bundle.bots.length + ' 个机器人的配置（' + mode + '）→ ' + out);
}

async function cmdImport(args) {
  const file = path.resolve(String(args.in || ''));
  if (!file || !fs.existsSync(file)) { log('找不到配置文件：' + (args.in || '(未指定 --in)')); process.exit(2); }
  const bundle = JSON.parse(fs.readFileSync(file, 'utf8'));
  const runtime = new NodeRuntime({ home: homeDir(args), log, startChannels: false });
  const result = fleet.importBundle(bundle, runtime.state, { strategy: args.strategy });
  if (!result.ok) { log('导入失败：' + result.message); process.exit(3); }
  const saved = runtime.replaceState(result.state);
  if (!saved.ok) { log('保存失败：' + saved.message); process.exit(4); }
  log('导入完成：新增 ' + result.report.added.length + '，覆盖 ' + result.report.replaced.length +
    '，重命名 ' + result.report.renamed.length + '，跳过 ' + result.report.skipped.length +
    '；现在共 ' + result.report.totalBots + ' 个机器人');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'serve';
  if (cmd === 'serve' || cmd === 'start') return cmdServe(args);
  if (cmd === 'token') return cmdToken(args);
  if (cmd === 'export') return cmdExport(args);
  if (cmd === 'import') return cmdImport(args);
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    process.stdout.write([
      'OpenBot Node',
      '',
      '  serve   启动节点（默认 127.0.0.1:4718，--host 0.0.0.0 供 Tailscale 访问）',
      '          --with-browser --browser /usr/bin/chromium 启用节点浏览器任务',
      '  token   打印这台节点的访问令牌',
      '  export  导出 Fleet 配置包（--out 文件，--mode full|config）',
      '  import  导入 Fleet 配置包（--in 文件，--strategy merge|replace|skip）',
      '',
      '环境变量：OPENBOT_HOME、OPENBOT_NODE_PORT、OPENBOT_NODE_HOST、OPENBOT_KEYS_PASSPHRASE、OPENBOT_BROWSER_EXECUTABLE',
      ''
    ].join('\n'));
    return;
  }
  log('不认识的命令：' + cmd + '（用 help 看用法）');
  process.exit(2);
}

main().catch((e) => {
  log('出错了：' + (e && e.stack || e));
  process.exit(1);
});
