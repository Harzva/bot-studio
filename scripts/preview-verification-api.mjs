// Shared native verification client: normal TLS chain and hostname validation.
// It never installs trust, disables verification, or places secrets in a URL.
import fs from 'node:fs';
import net from 'node:net';
import https from 'node:https';
import { X509Certificate } from 'node:crypto';
import assert from 'node:assert/strict';

// A lost ADB connection can otherwise leave device discovery/cleanup waiting
// indefinitely. Preserve the known receipt before this verifier exits; never
// interpret its timeout as permission to submit a new task.
export function beginVerificationDeadline(filename, evidence, milliseconds = 120000) {
  assert(Number.isSafeInteger(milliseconds) && milliseconds >= 100 && milliseconds <= 300000);
  const timer = setTimeout(() => {
    evidence.completed = false;
    evidence.deadlineExpired = true;
    evidence.failure ||= { message: 'Verification timed out; inspect the existing receipt before retrying.' };
    evidence.recordedAt = new Date().toISOString();
    try { fs.writeFileSync(filename, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 }); }
    catch { console.error('FAIL | unable to save the timeout receipt'); }
    console.error('FAIL | verification deadline reached; existing tasks were not resubmitted');
    process.exit(1);
  }, milliseconds);
  return () => clearTimeout(timer);
}

export function createPreviewApi(receipt, caFile) {
  const url = new URL(receipt.hubUrl);
  assert.equal(receipt.mode, 'openbot-android-preview');
  assert.equal(receipt.existingAppShared, false);
  assert(!url.username && !url.password && !url.search && !url.hash && url.pathname === '/');
  const origin = url.origin;
  let ca;
  if (url.protocol === 'http:') {
    assert.equal(url.hostname, '127.0.0.1', 'HTTP verification is loopback-only');
    assert(!caFile, 'CA applies only to explicit HTTPS verification');
  } else {
    assert.equal(url.protocol, 'https:');
    assert.equal(net.isIP(url.hostname), 4, 'Preview HTTPS requires an explicit IPv4 address');
    assert(caFile && receipt.tls?.caFingerprint256, 'HTTPS requires explicit CA and preview TLS metadata');
    const stat = fs.lstatSync(caFile);
    assert(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 16384, 'CA must be a small regular certificate file');
    const bytes = fs.readFileSync(caFile), pem = bytes.toString();
    assert(!pem.includes('PRIVATE KEY'), 'Only a public root CA is accepted');
    if (pem.includes('-----BEGIN')) {
      assert((pem.match(/BEGIN CERTIFICATE/g) || []).length === 1 &&
        !pem.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/, '').trim(),
      'Only one public root CA is accepted');
    }
    const cert = new X509Certificate(bytes);
    if (!pem.includes('-----BEGIN')) assert(cert.raw.equals(bytes), 'DER must contain exactly one certificate');
    assert(cert.ca && cert.verify(cert.publicKey), 'A self-signed root CA is required');
    assert(Date.parse(cert.validFrom) <= Date.now() && Date.parse(cert.validTo) > Date.now(), 'CA is outside its validity period');
    const fingerprint = value => String(value).replaceAll(':', '').toLowerCase();
    assert.equal(fingerprint(cert.fingerprint256), fingerprint(receipt.tls.caFingerprint256), 'CA differs from this preview server');
    ca = cert.toString();
  }
  async function request(route, body, token) {
    assert(route.startsWith('/api/hub/') && !route.startsWith('//'), 'Only Hub API routes may be requested');
    const method = body === undefined ? 'GET' : 'POST';
    const headers = { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: origin }),
      ...(token ? { Authorization: 'Bearer ' + token } : {}) };
    const bytes = body === undefined ? undefined : JSON.stringify(body);
    if (!ca) {
      const response = await fetch(origin + route, { method, headers, body: bytes, signal: AbortSignal.timeout(10000), redirect: 'error' });
      return { status: response.status, body: await response.json() };
    }
    return new Promise((resolve, reject) => {
      const req = https.request(origin + route, { method, headers, ca, minVersion: 'TLSv1.2', signal: AbortSignal.timeout(10000) }, res => {
        const chunks = []; let size = 0;
        res.on('data', chunk => { size += chunk.length; if (size > 1024 * 1024) req.destroy(Error('Hub response exceeds verification limit')); else chunks.push(chunk); });
        res.on('error', reject);
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
          catch { reject(Error('Hub returned invalid JSON')); }
        });
      });
      req.on('error', reject);
      req.setTimeout(10000, () => req.destroy(Error('Hub verification request timed out')));
      req.end(bytes);
    });
  }
  return { origin, request, network: ca ? 'direct LAN HTTPS; USB ADB used only for device control' : 'USB adb reverse' };
}
