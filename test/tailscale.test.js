/**
 * Tailscale 探路测试：只读解析，不真的连网。
 * 用一个假的 tailscale 可执行文件喂 JSON，验证解析与地址建议。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { detect, parseStatus, suggestedUrl, pickIPv4 } = require('../src/tailscale');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push('ok ' + name); } catch (e) { results.push('FAIL ' + name + ' :: ' + e.message); }
}

function fakeBin(payload, exitCode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-ts-'));
  const file = path.join(dir, 'tailscale');
  fs.writeFileSync(file, '#!/bin/sh\ncat <<\'JSON\'\n' + payload + '\nJSON\nexit ' + (exitCode || 0) + '\n', { mode: 0o755 });
  return file;
}

const STATUS = JSON.stringify({
  BackendState: 'Running',
  Self: { DNSName: 'mac-studio.tailnet-1234.ts.net.', HostName: 'mac-studio', TailscaleIPs: ['100.101.102.103', 'fd7a::1'], Online: true },
  Peer: {
    a: { DNSName: 'aliyun-hk.tailnet-1234.ts.net.', HostName: 'aliyun-hk', TailscaleIPs: ['100.64.0.5'], Online: true, OS: 'linux' },
    b: { DNSName: 'phone.tailnet-1234.ts.net.', HostName: 'phone', TailscaleIPs: ['100.64.0.9'], Online: false, OS: 'iOS' }
  }
});

async function run() {
  await check('解析自己：去掉末尾点，取 100.x 地址', async () => {
    const info = parseStatus(STATUS);
    assert.strictEqual(info.installed, true);
    assert.strictEqual(info.running, true);
    assert.strictEqual(info.dnsName, 'mac-studio.tailnet-1234.ts.net');
    assert.strictEqual(info.ipv4, '100.101.102.103');
  });

  await check('解析对端：在线的排前面，带系统名', async () => {
    const info = parseStatus(STATUS);
    assert.strictEqual(info.peers.length, 2);
    assert.strictEqual(info.peers[0].host, 'aliyun-hk.tailnet-1234.ts.net');
    assert.strictEqual(info.peers[0].online, true);
    assert.strictEqual(info.peers[1].online, false);
  });

  await check('地址建议：优先 100.x 的 IPv4 + 端口', async () => {
    const info = parseStatus(STATUS);
    assert.strictEqual(suggestedUrl(info, 4718), 'http://100.101.102.103:4718');
  });

  await check('没在运行就不给建议（别让用户填一个连不上的地址）', async () => {
    const info = parseStatus(JSON.stringify({ BackendState: 'Stopped' }));
    assert.strictEqual(info.running, false);
    assert.strictEqual(suggestedUrl(info, 4718), '');
  });

  await check('只有 IPv6 时退回 MagicDNS 名', async () => {
    const info = parseStatus(JSON.stringify({
      BackendState: 'Running',
      Self: { DNSName: 'box.ts.net.', TailscaleIPs: ['fd7a::5'] }
    }));
    assert.strictEqual(info.ipv4, '');
    assert.strictEqual(suggestedUrl(info, 4718), 'http://box.ts.net:4718');
  });

  await check('真的去执行一个假的 tailscale 命令：解析结果一致', async () => {
    const bin = fakeBin(STATUS);
    const info = detect({ bin });
    assert.strictEqual(info.running, true, JSON.stringify(info));
    assert.strictEqual(info.ipv4, '100.101.102.103');
  });

  await check('没装 Tailscale：installed=false，不抛异常', async () => {
    const info = detect({ bin: path.join(os.tmpdir(), 'definitely-not-tailscale-' + Date.now()) });
    assert.strictEqual(info.installed, false);
    assert.strictEqual(info.running, false);
    assert.ok(/没有装/.test(info.message));
  });

  await check('命令失败：如实说没在运行，不是崩溃', async () => {
    const bin = fakeBin(JSON.stringify({ error: 'not logged in' }), 1);
    const info = detect({ bin });
    assert.strictEqual(info.installed, true);
    assert.strictEqual(info.running, false);
    assert.ok(/没在运行/.test(info.message), JSON.stringify(info));
  });

  await check('非 JSON 输出不会把界面搞崩', async () => {
    const info = parseStatus('not json at all');
    assert.strictEqual(info.running, false);
    assert.ok(info.message);
  });

  await check('pickIPv4 只认 100.x 的 IPv4', async () => {
    assert.strictEqual(pickIPv4(['fd7a::1', '192.168.1.4', '100.64.1.2']), '100.64.1.2');
    assert.strictEqual(pickIPv4([]), '');
    assert.strictEqual(pickIPv4(undefined), '');
  });

  return results;
}

module.exports = { run };
