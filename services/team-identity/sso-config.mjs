import fs from 'node:fs';
import path from 'node:path';

const invalid = () => new Error('Invalid private SSO configuration');
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

// Private addresses and split DNS are valid. Only exact loopback may omit TLS.
export function oidcURL(value, { issuer = false } = {}) {
  if (typeof value !== 'string' || value.length > 2048) throw invalid();
  let url;
  try { url = new URL(value); } catch { throw invalid(); }
  if (url.username || url.password || url.hash || !['https:', 'http:'].includes(url.protocol) ||
      (issuer && url.search) || (url.protocol === 'http:' &&
      (!LOOPBACK.has(url.hostname) || !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(value)))) throw invalid();
  return url;
}

export function validateSSOProviders(providers = []) {
  if (!Array.isArray(providers) || providers.length > 8) throw invalid();
  const ids = new Set();
  return providers.map(value => {
    if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
        Object.keys(value).some(key => !['id', 'name', 'issuer', 'clientId', 'clientSecret', 'allowedEmailDomains', 'tokenEndpointAuth'].includes(key))) throw invalid();
    const { id, name, issuer, clientId, clientSecret, allowedEmailDomains = [], tokenEndpointAuth = 'client_secret_basic' } = value;
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(id) || ids.has(id) ||
        typeof name !== 'string' || !name.trim() || name.length > 100 || /[\x00-\x1f\x7f]/.test(name) ||
        typeof clientId !== 'string' || !clientId || clientId.length > 512 || /\s/.test(clientId) ||
        typeof clientSecret !== 'string' || !clientSecret || clientSecret.length > 4096 || /[\r\n]/.test(clientSecret) ||
        !['client_secret_basic', 'client_secret_post'].includes(tokenEndpointAuth)) throw invalid();
    oidcURL(issuer, { issuer: true });
    if (!Array.isArray(allowedEmailDomains) || allowedEmailDomains.length > 32) throw invalid();
    const domains = allowedEmailDomains.map(domain => {
      if (typeof domain !== 'string' || domain.length > 253 ||
          !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(domain) || domain.includes('..') ||
          new URL('https://' + domain).hostname !== domain) throw invalid();
      return domain;
    });
    ids.add(id);
    return Object.freeze({ id, name: name.trim(), issuer, clientId, clientSecret,
      allowedEmailDomains: Object.freeze([...new Set(domains)]), tokenEndpointAuth });
  });
}

// Secrets never travel through client settings or the provider-list endpoint.
export function loadSSOConfig(file) {
  if (!file) return [];
  if (!path.isAbsolute(file)) throw invalid();
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.mode & 0o077 || st.size > 65536 ||
        (typeof process.getuid === 'function' && st.uid !== process.getuid())) throw invalid();
    const parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!parsed || Object.keys(parsed).length !== 1 || !Object.hasOwn(parsed, 'providers')) throw invalid();
    return validateSSOProviders(parsed.providers);
  } catch { throw invalid(); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
