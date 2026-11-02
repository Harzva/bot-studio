'use strict';
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function proxyFields(text) {
  const fields = {};
  for (const line of String(text || '').split('\n')) {
    const match = /^\s*(HTTPSEnable|HTTPSProxy|HTTPSPort|HTTPEnable|HTTPProxy|HTTPPort)\s*:\s*(\S+)\s*$/.exec(line);
    if (match) fields[match[1]] = match[2];
  }
  return fields;
}

function desktopEnvironment(env = process.env, options = {}) {
  const out = { ...env };
  const user = options.home || os.homedir();
  const extra = ['.local/bin', '.grok/bin', '.kimi-code/bin', '.opencode/bin', '.bun/bin', '.cargo/bin', '.npm-global/bin'].map((p) => path.join(user, p));
  out.PATH = [...new Set([...(out.PATH || '').split(path.delimiter).filter(Boolean), ...extra, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'])].join(path.delimiter);
  if ((options.platform || process.platform) === 'darwin') {
    let fields = {};
    try {
      const text = options.proxyOutput !== undefined ? options.proxyOutput : execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 2000 });
      fields = proxyFields(text);
    } catch (e) { /* Existing environment remains authoritative if unavailable. */ }
    for (const [prefix, key] of [['HTTPS', 'HTTPS_PROXY'], ['HTTP', 'HTTP_PROXY']]) {
      if (out[key] || out[key.toLowerCase()] || fields[prefix + 'Enable'] !== '1') continue;
      const host = fields[prefix + 'Proxy'];
      const port = Number(fields[prefix + 'Port']);
      if (host && /^[A-Za-z0-9._-]+$/.test(host) && port > 0 && port <= 65535) out[key] = 'http://' + host + ':' + port;
    }
    if ((out.HTTPS_PROXY || out.HTTP_PROXY) && !out.NO_PROXY && !out.no_proxy) {
      out.NO_PROXY = 'localhost,127.0.0.1,::1';
    }
  }
  return out;
}

module.exports = { desktopEnvironment, proxyFields };
