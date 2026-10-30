'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { getWorkBuddyStartup, bootstrapFile, guardFile } = require('./workbuddy-bootstrap');

const ACP_SERVER = ['--acp', '--serve', '--host', '127.0.0.1', '--port', '0', '--auth', 'password'];
function json(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function real(file) { try { return fs.realpathSync(file); } catch { return null; } }
function file(file, executable = false) { try { const s = fs.statSync(file); if (!s.isFile()) return false; fs.accessSync(file, executable ? fs.constants.X_OK : fs.constants.R_OK); return true; } catch { return false; } }
function cleanEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^(ACC_PRODUCT|CODEBUDDY_|WORKBUDDY_|GENIE_)/i.test(k) && !/^(NODE_OPTIONS|ELECTRON_RUN_AS_NODE)$/i.test(k) && !/(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET)$/i.test(k)));
}
function standalone(candidate, env, pathEnv) {
  if (!file(candidate, true)) return null;
  const target = real(candidate); if (!target) return null;
  // Reject text launchers pointing into a different product, even when the path is a symlink.
  let launcherText;
  try { const fd = fs.openSync(target, 'r'); const buf = Buffer.alloc(65536); const n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd); const text = buf.subarray(0, n).toString('utf8'); launcherText = text; if (/^#![^\n]*\b(?:ba|z|da|k)?sh\b/.test(text) && /workbuddy|lite-wb/i.test(text)) return null; } catch { return null; }
  let dir = path.dirname(target), pkgPath, pkg;
  for (let i = 0; i < 8; i++) {
    const p = path.join(dir, 'package.json'), data = json(p);
    if (data && ['@tencent-ai/codebuddy-code', '@genie/agent-cli'].includes(data.name)) { pkgPath = p; pkg = data; break; }
    const next = path.dirname(dir); if (next === dir) break; dir = next;
  }
  const productPath = path.join(dir, 'product.json'), product = json(productPath);
  if (!pkg || /workbuddy/i.test(product?.productName || '') || /workbuddy/i.test(product?.authentication?.platform || '')) return null;
  const out = cleanEnv(env);
  if (env.CODEBUDDY_CONFIG_DIR) { if (!path.isAbsolute(env.CODEBUDDY_CONFIG_DIR)) return null; out.CODEBUDDY_CONFIG_DIR = env.CODEBUDDY_CONFIG_DIR; }
  let command = target, args = [];
  if (/^#![^\n]*\bnode(?:\s|$)/.test(launcherText)) {
    const node = (pathEnv || '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, process.platform === 'win32' ? 'node.exe' : 'node')).find(p => file(p, true));
    if (!node || !(command = real(node))) return null;
    args = [target];
  }
  const bundles = ['dist/codebuddy.js', 'dist/codebuddy-headless.js'].map(p => path.join(dir, p)).filter(p => file(p));
  return { path: target, command, args, acpArgs: ['--acp'], env: out, version: pkg.version || null, identityPaths: [...new Set([candidate, target, ...(args.length ? [command] : []), pkgPath, ...(product ? [productPath] : []), ...bundles])], product: 'codebuddy' };
}
function workbuddy(app, env, home) {
  const base = path.join(app, 'Contents');
  const cli = path.join(base, 'Resources/app.asar.unpacked/cli');
  const script = path.join(cli, 'bin/codebuddy'), runtime = path.join(base, 'MacOS/Electron');
  const productPath = path.join(cli, 'product.json'), pkgPath = path.join(cli, 'package.json');
  const product = json(productPath), pkg = json(pkgPath);
  if (!file(script) || !file(runtime, true) || !product || !pkg || pkg.name !== '@genie/agent-cli' || !/^workbuddy(?: ai)?$/i.test(product.productName || '') || !/^\.[a-z0-9_-]+$/i.test(product.dataFolderName || '')) return null;
  // Reject links escaping the selected bundle, including links to another installation.
  const root = real(app); if (!root || ![script, runtime, productPath, pkgPath].every(p => { const r = real(p); return r && r.startsWith(root + path.sep); })) return null;
  const out = cleanEnv(env), config = env.WORKBUDDY_CONFIG_DIR || path.join(home, '.openbot-native', 'workbuddy');
  if (!path.isAbsolute(config)) return null;
  out.CODEBUDDY_GATEWAY_PASSWORD = crypto.randomBytes(32).toString('hex');
  out.WORKBUDDY_CONFIG_DIR = config; out.CODEBUDDY_CONFIG_DIR = config; out.ELECTRON_RUN_AS_NODE = '1';
  const lite = path.join(cli, 'dist/codebuddy-lite-wb.mjs');
  if (file(lite)) out.CODEBUDDY_FORCE_LITE_WB_BUNDLE = '1';
  return { path: script, command: runtime, args: ['--eval', getWorkBuddyStartup(), script], scriptArgIndex: 2, acpArgs: [...ACP_SERVER], env: out, version: pkg.version || null, identityPaths: [runtime, script, productPath, pkgPath, guardFile, bootstrapFile, ...(file(lite) ? [lite] : [])], product: 'workbuddy' };
}
function resolveBuddyLaunch(id, options = {}) {
  const env = options.env || process.env, home = options.home || env.HOME || os.homedir(), platform = options.platform || process.platform;
  if (id === 'workbuddy') {
    if (platform !== 'darwin') return null;
    const apps = env.OPENBOT_WORKBUDDY_APP ? [env.OPENBOT_WORKBUDDY_APP] : (options.workbuddyApps || ['/Applications/WorkBuddy.app', '/Applications/WorkBuddy AI.app', path.join(home, 'Applications/WorkBuddy.app'), path.join(home, 'Applications/WorkBuddy AI.app')]);
    for (const app of apps) { const found = workbuddy(app, env, home); if (found) return found; }
    return null;
  }
  if (id !== 'codebuddy') return null;
  const pathEnv = options.pathEnv ?? env.PATH ?? '';
  if (env.OPENBOT_CODEBUDDY_BIN) return standalone(env.OPENBOT_CODEBUDDY_BIN, env, pathEnv);
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const found = standalone(path.join(dir, platform === 'win32' ? 'codebuddy.cmd' : 'codebuddy'), env, pathEnv); if (found) return found;
  }
  return null;
}
module.exports = { resolveBuddyLaunch };
