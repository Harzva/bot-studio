import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { createRequire } from 'node:module';
import { createPreviewApi } from '../scripts/preview-verification-api.mjs';
const { ensurePreviewCertificate } = createRequire(import.meta.url)('../src/preview-tls');

test('verification refuses remote HTTP, missing CA and credentials embedded in the URL', () => {
  const receipt = hubUrl => ({ mode: 'openbot-android-preview', existingAppShared: false, hubUrl });
  assert.throws(() => createPreviewApi(receipt('http://192.168.1.1:14829')));
  assert.throws(() => createPreviewApi(receipt('https://192.168.1.1:14829')));
  assert.throws(() => createPreviewApi(receipt('http://owner:password@127.0.0.1:14828')));
});

test('verification client uses real CA trust and hostname checks, never a TLS bypass', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-verification-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const good = ensurePreviewCertificate({ dir: path.join(root, 'good'), host: '127.0.0.1' });
  const wrongHost = ensurePreviewCertificate({ dir: path.join(root, 'wrong-host'), host: '127.0.0.2' });
  async function server(material) {
    const value = https.createServer(material.tls, async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ method: req.method, origin: req.headers.origin, authorization: req.headers.authorization,
        body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null }));
    });
    await new Promise(resolve => value.listen(0, '127.0.0.1', resolve));
    t.after(async () => { value.closeAllConnections(); await new Promise(resolve => value.close(resolve)); });
    return { mode: 'openbot-android-preview', existingAppShared: false,
      hubUrl: 'https://127.0.0.1:' + value.address().port, tls: material.metadata };
  }
  const receipt = await server(good), client = createPreviewApi(receipt, good.caCertFile);
  const result = await client.request('/api/hub/echo', { requestId: 'test-id' }, 'test-native-token');
  assert.equal(result.status, 200);
  assert.equal(result.body.method, 'POST');
  assert.equal(result.body.origin, receipt.hubUrl);
  assert.equal(result.body.authorization, 'Bearer test-native-token');
  assert.deepEqual(result.body.body, { requestId: 'test-id' });
  await assert.rejects(client.request('//another-host/api/hub/echo'));
  assert.throws(() => createPreviewApi(receipt, wrongHost.caCertFile), /CA differs/);
  const badChain = createPreviewApi({ ...receipt, tls: wrongHost.metadata }, wrongHost.caCertFile);
  await assert.rejects(badChain.request('/api/hub/echo'), error => /CERT|VERIFY|SELF_SIGNED/.test(error.code || ''));
  const mismatchReceipt = await server(wrongHost);
  const mismatch = createPreviewApi(mismatchReceipt, wrongHost.caCertFile);
  await assert.rejects(mismatch.request('/api/hub/echo'), error => error.code === 'ERR_TLS_CERT_ALTNAME_INVALID');
});
