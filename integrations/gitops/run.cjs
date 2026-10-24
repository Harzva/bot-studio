'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createGitOpsServer } = require('./server.cjs');
const { repositoriesSet } = require('./events.cjs');
const { validateTarget, sendWebhookNotification } = require('./feishu-webhook.cjs');
const fail = code => { throw Object.assign(new Error(code), { code }); };
function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) fail('INVALID_CONFIG');
}
function privateEntry(file, directory) {
  let stat; try { stat = fs.lstatSync(file); } catch { fail('PRIVATE_CONFIG_REQUIRED'); }
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()) || (stat.mode & 0o777) !== (directory ? 0o700 : 0o600)) fail('PRIVATE_CONFIG_REQUIRED');
  return stat;
}
function readConfig(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) fail('ABSOLUTE_CONFIG_REQUIRED');
  privateEntry(path.dirname(file), true);
  if (privateEntry(file, false).size > 65536) fail('CONFIG_TOO_LARGE');
  let c; try { c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fail('INVALID_CONFIG'); }
  exact(c, ['version', 'port', 'repositories', 'githubSecret', 'relayToken', 'feishu', 'feishuWebhook', 'stateDir']);
  if (c.version !== 1 || !Number.isInteger(c.port) || c.port < 1 || c.port > 65535) fail('INVALID_CONFIG');
  try { repositoriesSet(c.repositories); } catch { fail('INVALID_CONFIG'); }
  const credential = value => value === undefined || typeof value === 'string' && /^[\x21-\x7e]{32,512}$/.test(value);
  if (!credential(c.githubSecret) || !credential(c.relayToken) || (!c.githubSecret && !c.relayToken) ||
      c.githubSecret && c.githubSecret === c.relayToken) fail('INVALID_WEBHOOK_CREDENTIALS');
  if (Boolean(c.feishu) === Boolean(c.feishuWebhook)) fail('INVALID_CONFIG');
  if (c.feishu) {
    exact(c.feishu, ['appId', 'appSecret', 'chatId']);
    if (!/^cli_[0-9a-fA-F]{16}$/.test(c.feishu.appId || '') || typeof c.feishu.appSecret !== 'string' ||
        !/^[\x21-\x7e]{1,512}$/.test(c.feishu.appSecret) || !/^oc_[A-Za-z0-9_-]{1,128}$/.test(c.feishu.chatId || '')) fail('INVALID_CONFIG');
  } else {
    exact(c.feishuWebhook, ['url', 'signingSecret']);
    try { validateTarget(c.feishuWebhook); } catch { fail('INVALID_CONFIG'); }
  }
  if (typeof c.stateDir !== 'string' || !path.isAbsolute(c.stateDir)) fail('INVALID_CONFIG');
  privateEntry(c.stateDir, true);
  return c;
}
function checkReceiptRecovery(config) {
  const dir = path.join(config.stateDir, config.feishu ? 'feishu-group' : 'feishu-webhook');
  const guard = path.join(dir, 'channel.lock.recovering');
  try { fs.lstatSync(guard); }
  catch (error) { if (error.code === 'ENOENT') return; fail('RECEIPT_LOCK_RECOVERY_REQUIRED'); }
  // Read metadata only. Existing guards, including unsafe files/symlinks, need an operator.
  try { privateEntry(dir, true); privateEntry(guard, false); }
  catch { fail('RECEIPT_LOCK_RECOVERY_REQUIRED'); }
  fail('RECEIPT_LOCK_RECOVERY_REQUIRED');
}
function dependencies(sdk) {
  try {
    const lark = sdk || require('@larksuiteoapi/node-sdk');
    if (typeof lark.Client !== 'function' || typeof lark.defaultHttpInstance?.request !== 'function' || !lark.Domain?.Feishu) fail('DEPENDENCY_UNAVAILABLE');
    if (!sdk && require('@larksuiteoapi/node-sdk/package.json').version !== '1.76.0') fail('DEPENDENCY_UNAVAILABLE');
    return lark;
  } catch { fail('DEPENDENCY_UNAVAILABLE'); }
}
async function startRuntime(config, { sdk, createServer = createGitOpsServer, sendGroup, fetchImpl } = {}) {
  checkReceiptRecovery(config);
  const lark = config.feishu ? dependencies(sdk) : null, shutdown = new AbortController();
  if (config.feishu) sendGroup ||= (await import(pathToFileURL(path.join(__dirname, '../channels/feishu-group.mjs')).href)).sendGroupNotification;
  const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
  let closing = false;
  const service = createServer({ secret: config.githubSecret || '', token: config.relayToken || '',
    repositories: config.repositories, host: '127.0.0.1', port: config.port, maxConcurrency: 1,
    deliver: async event => {
      const signal = event.signal ? AbortSignal.any([shutdown.signal, event.signal]) : shutdown.signal;
      const guard = () => { if (closing || signal.aborted) fail('SERVICE_STOPPED'); };
      guard();
      if (config.feishuWebhook) return sendWebhookNotification({ dir: path.join(config.stateDir, 'feishu-webhook'),
        target: config.feishuWebhook, input: { requestId: event.requestId, text: event.text }, guard, signal, fetchImpl });
      const request = cfg => lark.defaultHttpInstance.request({ ...cfg, timeout: 15000, maxRedirects: 0, signal });
      const httpInstance = { request };
      for (const method of ['get', 'delete', 'head', 'options']) httpInstance[method] = (url, cfg) => request({ ...cfg, method, url });
      for (const method of ['post', 'put', 'patch']) httpInstance[method] = (url, data, cfg) => request({ ...cfg, method, url, data });
      const client = new lark.Client({ appId: config.feishu.appId, appSecret: config.feishu.appSecret,
        domain: lark.Domain.Feishu, httpInstance, logger: quiet });
      return sendGroup({ dir: path.join(config.stateDir, 'feishu-group'), appId: config.feishu.appId, allowedGroups: [config.feishu.chatId], client, guard,
        input: { requestId: event.requestId, chatId: config.feishu.chatId, text: event.text } });
    } });
  try { await service.listen(); } catch { shutdown.abort(); await service.close().catch(() => {}); fail('LISTEN_FAILED'); }
  let closePromise;
  return { status: service.status, close: () => closePromise ||= (async () => {
    closing = true; shutdown.abort(); await service.close({ drain: true, timeoutMs: 16000 });
  })() };
}
async function main({ args = process.argv.slice(2), sdk, output = value => process.stdout.write(JSON.stringify(value) + '\n'),
  signals = process, createServer, sendGroup, fetchImpl } = {}) {
  if (!(args.length === 2 && args[0] === '--config') && !(args.length === 3 && args[0] === '--check' && args[1] === '--config')) fail('USAGE');
  const check = args[0] === '--check', config = readConfig(args.at(-1));
  checkReceiptRecovery(config);
  if (config.feishu) dependencies(sdk);
  // Check the message-sender dependency closure too, without opening a listener or contacting Feishu.
  await import(pathToFileURL(path.join(__dirname, config.feishu ? '../channels/feishu-group.mjs' : '../channels/delivery-store.mjs')).href);
  if (check) { output({ ok: true, checked: true, networkUsed: false }); return null; }
  const runtime = await startRuntime(config, { sdk, createServer, sendGroup, fetchImpl });
  const stop = () => runtime.close().catch(() => { process.exitCode = 1; });
  signals.once('SIGTERM', stop); signals.once('SIGINT', stop);
  const close = runtime.close;
  runtime.close = async () => { try { return await close(); } finally {
    signals.removeListener('SIGTERM', stop); signals.removeListener('SIGINT', stop);
  } };
  output({ ok: true, state: 'listening', host: '127.0.0.1', port: config.port, repositories: config.repositories });
  return runtime;
}
if (require.main === module) main().catch(error => {
  const safe = new Set(['USAGE', 'ABSOLUTE_CONFIG_REQUIRED', 'PRIVATE_CONFIG_REQUIRED', 'CONFIG_TOO_LARGE', 'INVALID_CONFIG',
    'INVALID_WEBHOOK_CREDENTIALS', 'DEPENDENCY_UNAVAILABLE', 'LISTEN_FAILED', 'RECEIPT_LOCK_RECOVERY_REQUIRED']);
  process.stderr.write(JSON.stringify({ ok: false, code: safe.has(error?.code) ? error.code : 'GITOPS_START_FAILED' }) + '\n');
  process.exitCode = 1;
});
module.exports = { readConfig, startRuntime, main };
