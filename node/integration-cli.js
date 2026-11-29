#!/usr/bin/env node
'use strict';

// Administration goes through the running Node. Never open a second writable
// runtime against live data just to add a binding or recover active jobs.
const fs = require('fs');
const path = require('path');

function argsFor(argv) {
  const args = { command: argv.shift(), users: [] };
  while (argv.length) {
    const flag = argv.shift();
    if (flag === '--allow-text-delegation') { args.allowTextDelegation = true; continue; }
    if (flag === '--allow-browser-delegation') { args.allowBrowserDelegation = true; continue; }
    if (!['--id', '--name', '--channel', '--user', '--bot', '--out', '--node-url'].includes(flag) || !argv.length || argv[0].startsWith('--')) throw new Error('命令参数无效');
    const value = argv.shift();
    if (flag === '--user') args.users.push(value);
    else args[flag.slice(2)] = value;
  }
  return args;
}
async function main(argv) {
  const args = argsFor(argv);
  if (!['create', 'list', 'revoke'].includes(args.command)) throw new Error('用法：node node/integration-cli.js create|list|revoke --id NAME [--channel mcp|feishu|weixin --user USER --out FILE --allow-text-delegation --allow-browser-delegation]');
  const url = args['node-url'] || process.env.BOTSTUDIO_NODE_URL || process.env.OPENBOT_NODE_URL || 'http://127.0.0.1:4718';
  const token = process.env.BOTSTUDIO_NODE_TOKEN || process.env.OPENBOT_NODE_TOKEN;
  if (typeof token !== 'string' || !token.trim() || /[\r\n]/.test(token)) throw new Error('请设置 BOTSTUDIO_NODE_TOKEN 或 OPENBOT_NODE_TOKEN（节点管理凭据）');
  // Reuse the thin client's URL/credential validation; no optional SDK import.
  const { createGatewayClient } = await import('../integrations/client.mjs');
  createGatewayClient({ url, token, userId: 'admin' });
  const base = new URL(url);
  let file, fd;
  if (args.command === 'create') {
    if (!args.id || !args.channel || !args.out) throw new Error('创建入口必须提供 --id、--channel、--out');
    if (!args.users.length && args.channel === 'mcp') args.users.push('owner');
    if (!args.users.length) throw new Error('请用 --user 显式指定允许的渠道用户 ID');
    file = path.resolve(args.out);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fd = fs.openSync(file, 'wx', 0o600);
  }
  try {
    let endpoint = '/api/v1/integrations/bindings', method = 'GET', body;
    if (args.command === 'create') {
      method = 'POST'; body = { id: args.id, channel: args.channel, allowedUsers: args.users,
        ...(args.name ? { name: args.name } : {}), ...(args.bot ? { botId: args.bot } : {}),
        allowTextDelegation: args.allowTextDelegation === true, allowBrowserDelegation: args.allowBrowserDelegation === true };
    } else if (args.command === 'revoke') {
      if (!args.id || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(args.id)) throw new Error('请指定有效的 --id');
      endpoint += '/' + encodeURIComponent(args.id) + '/revoke'; method = 'POST';
    }
    const response = await fetch(base.toString().replace(/\/+$/, '') + endpoint, { method, redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) throw new Error('节点管理请求失败（HTTP ' + response.status + '），请核对凭据、入口和权限');
    const result = await response.json();
    if (!result.ok) throw new Error('节点未接受本次管理请求');
    if (args.command === 'create') {
      if (typeof result.token !== 'string' || !result.token.startsWith('obi_')) throw new Error('节点未返回有效接入凭据');
      fs.writeFileSync(fd, JSON.stringify({ nodeUrl: base.toString().replace(/\/+$/, ''), integrationId: result.integration.id,
        userId: args.users[0], token: result.token }, null, 2) + '\n');
      fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      process.stdout.write('接入凭据已保存：' + file + '\n');
    } else process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } catch (error) {
    if (fd !== undefined) { fs.closeSync(fd); fs.unlinkSync(file); }
    throw error;
  }
}
if (require.main === module) main(process.argv.slice(2)).catch(error => {
  // Transport errors can contain URLs, but never interpolate headers/tokens.
  process.stderr.write('Bot Studio 接入配置失败：' + (/fetch|network|abort|timeout/i.test(error.message) ? '节点连接失败，请检查地址和连接状态' : error.message) + '\n');
  process.exitCode = 1;
});
module.exports = { main };
