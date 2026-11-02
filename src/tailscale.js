/**
 * Tailscale 探路：不把自建节点暴露在公网，也能让手机 / 笔记本 / 云主机互相连上。
 *
 * 只做只读探测（`tailscale status --json`），不登录、不改配置、不开 funnel。
 * 拿到自己的 MagicDNS 名与 100.x 地址，就能给出「节点该用哪个地址」的建议。
 */
'use strict';

const { spawnSync } = require('child_process');

function binFrom(opts) {
  return (opts && opts.bin) || process.env.OPENBOT_TAILSCALE_BIN || 'tailscale';
}

function stripDot(name) {
  return String(name || '').replace(/\.+$/, '');
}

function pickIPv4(list) {
  const arr = Array.isArray(list) ? list : [];
  return arr.find((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip)) && String(ip).startsWith('100.')) || '';
}

function parseStatus(raw) {
  let j;
  try { j = JSON.parse(String(raw || '')); } catch (e) { return { installed: true, running: false, message: 'Tailscale 返回的内容无法解析' }; }
  const self = j.Self || {};
  const peers = Object.keys(j.Peer || {}).map((k) => {
    const p = j.Peer[k] || {};
    return {
      host: stripDot(p.DNSName) || p.HostName || k,
      os: String(p.OS || ''),
      online: !!p.Online,
      ipv4: pickIPv4(p.TailscaleIPs)
    };
  }).sort((a, b) => Number(b.online) - Number(a.online) || a.host.localeCompare(b.host));
  return {
    installed: true,
    running: String(j.BackendState || '') === 'Running',
    backendState: String(j.BackendState || ''),
    dnsName: stripDot(self.DNSName),
    hostName: String(self.HostName || ''),
    ipv4: pickIPv4(self.TailscaleIPs),
    online: !!self.Online,
    peers: peers.slice(0, 50)
  };
}

function detect(opts) {
  const bin = binFrom(opts);
  const r = spawnSync(bin, ['status', '--json'], { encoding: 'utf8', timeout: 4000 });
  if (r.error && r.error.code === 'ENOENT') {
    return { installed: false, running: false, message: '这台机器没有装 Tailscale' };
  }
  if (r.error) return { installed: true, running: false, message: 'Tailscale 探测失败：' + r.error.message };
  if (r.status !== 0) {
    const msg = String(r.stderr || '').trim().split('\n').filter(Boolean).slice(-1)[0] || ('退出码 ' + r.status);
    return { installed: true, running: false, message: 'Tailscale 没在运行：' + msg };
  }
  return parseStatus(r.stdout);
}

/** 节点地址建议：优先 100.x 的 IPv4，其次 MagicDNS 名 */
function suggestedUrl(info, port) {
  const p = Number(port) || 4718;
  if (!info || !info.running) return '';
  if (info.ipv4) return 'http://' + info.ipv4 + ':' + p;
  if (info.dnsName) return 'http://' + info.dnsName + ':' + p;
  return '';
}

module.exports = { detect, parseStatus, suggestedUrl, pickIPv4 };
