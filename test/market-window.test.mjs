import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createWindowGate, CAPABILITY_HEADER } = require('../src/market-desktop-host');

test('loopback clients cannot exercise the window capability, even with their own logged-in account', async t => {
  const capability = crypto.randomBytes(32).toString('hex');
  let origin = '', calls = 0;
  const server = http.createServer(createWindowGate({ capability, getOrigin: () => origin,
    handle(req, res) {
      calls++;
      assert.equal(req.headers[CAPABILITY_HEADER], undefined);
      res.writeHead(200); res.end('owned-window');
    }
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  origin = 'http://127.0.0.1:' + server.address().port;
  // fetch normalizes Host itself. Use the actual HTTP transport when testing
  // hostile Host input so this assertion exercises the server's check.
  const post = headers => new Promise((resolve, reject) => {
    const req = http.request(origin + '/install', { method: 'POST', headers }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end('id=openbot/bookkeeper');
  });
  for (const headers of [
    {}, { origin: 'null' }, { cookie: 'openbot_market=some-other-local-login' },
    { [CAPABILITY_HEADER]: 'wrong' }, { [CAPABILITY_HEADER]: capability + 'x' },
    { [CAPABILITY_HEADER]: capability, origin: 'https://untrusted.example' },
    { [CAPABILITY_HEADER]: capability, host: 'untrusted.example' }
  ]) {
    const result = await post(headers);
    assert.equal(result.status, 403);
    assert(!result.body.includes(capability));
  }
  assert.equal(calls, 0);
  const accepted = await post({ [CAPABILITY_HEADER]: capability, origin });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body, 'owned-window');
  assert.equal(calls, 1);
  const form = await post({ [CAPABILITY_HEADER]: capability, origin: 'null' });
  assert.equal(form.status, 200);
  assert.equal(calls, 2);
});
