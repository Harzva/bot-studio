'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createGithubProvider } = require('../src/app-connection-github');

const CLIENT_ID = 'Iv1.openbot-test';
const SECRET = 'gho_TEST_SECRET_DO_NOT_DISCLOSE';
const DEVICE_CODE = '3584d83530557fdd1f46af8289938c8ef79f9dc5';
const DEVICE = { device_code: DEVICE_CODE, user_code: 'WDJB-MJHT',
  verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 };
const PROFILE = { id: 123, login: 'octocat', name: 'Mona', html_url: 'https://github.com/octocat' };
const REPO = { id: 456, name: 'Hello-World', full_name: 'octocat/Hello-World', private: false, description: 'A repository' };
function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}
function fixture(...responses) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    assert.ok(responses.length, 'unexpected additional fetch');
    const response = responses.shift();
    return typeof response === 'function' ? response(url, options) : response;
  };
  return { calls, provider: createGithubProvider({ clientId: CLIENT_ID, fetchImpl }) };
}
function rejected(code, secrets = [SECRET, DEVICE_CODE]) {
  return error => {
    assert.equal(error.code, code);
    assert.equal(typeof error.message, 'string');
    assert.ok(error.message.length < 200);
    assert.deepEqual(Object.keys(error), ['code']);
    for (const secret of secrets) {
      assert.ok(!error.message.includes(secret), 'error message leaked a secret');
      assert.ok(!JSON.stringify(error).includes(secret), 'serialized error leaked a secret');
      assert.ok(!error.stack.includes(secret), 'error stack leaked a secret');
    }
    return true;
  };
}

test('only the fixed read-only contract is exposed; transport configuration cannot change hosts', () => {
  const { provider } = fixture();
  assert.equal(provider.id, 'github');
  assert.equal(provider.oauthConfigured, true);
  assert.deepEqual(provider.actions, ['github.profile.read', 'github.repos.list']);
  assert.ok(Object.isFrozen(provider));
  assert.ok(Object.isFrozen(provider.actions));
  assert.throws(() => createGithubProvider({ clientId: CLIENT_ID, baseURL: 'https://evil.test' }), rejected('INVALID_PARAMS'));
  assert.throws(() => createGithubProvider({ clientId: 'bad\r\nclient' }), rejected('INVALID_PARAMS'));
  assert.throws(() => createGithubProvider({ clientId: CLIENT_ID, timeoutMs: 0 }), rejected('INVALID_PARAMS'));
});

test('missing OAuth client ID is visible without making an authorization request', async () => {
  let called = false;
  const provider = createGithubProvider({ fetchImpl: () => { called = true; throw new Error('must not fetch'); } });
  assert.equal(provider.oauthConfigured, false);
  await assert.rejects(provider.beginDevice(), rejected('OAUTH_NOT_CONFIGURED'));
  await assert.rejects(provider.pollDevice({ deviceCode: DEVICE_CODE }), rejected('OAUTH_NOT_CONFIGURED'));
  assert.equal(called, false);
});

test('beginDevice requests read:user with form encoding and JSON, without a client secret', async () => {
  const { provider, calls } = fixture(json({ ...DEVICE, access_token: SECRET, error_description: SECRET }));
  assert.deepEqual(await provider.beginDevice(), { deviceCode: DEVICE_CODE, userCode: 'WDJB-MJHT',
    verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 5 });
  assert.equal(calls.length, 1);
  const { url, options } = calls[0];
  assert.equal(url, 'https://github.com/login/device/code');
  assert.equal(options.method, 'POST');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(options.body)), { client_id: CLIENT_ID, scope: 'read:user' });
  assert.deepEqual(options.headers, { Accept: 'application/json', 'User-Agent': 'OpenBot', 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.equal(options.redirect, 'manual');
  assert.equal(options.credentials, 'omit');
  assert.equal(options.cache, 'no-store');
  assert.ok(options.signal instanceof AbortSignal);
});

test('beginDevice requires the exact GitHub verification URI and validated device fields', async t => {
  for (const patch of [{ verification_uri: 'https://evil.test/login/device' },
    { verification_uri: 'https://github.com/login/device?token=' + SECRET },
    { verification_uri: 'https://github.com/login/device/' }, { user_code: SECRET },
    { device_code: '' }, { device_code: 'bad\ncode' }, { expires_in: 0 }, { interval: 0 },
    { interval: 1.5 }, { expires_in: '900' }]) {
    await t.test(JSON.stringify(Object.keys(patch)), async () => {
      const { provider } = fixture(json({ ...DEVICE, ...patch }));
      await assert.rejects(provider.beginDevice(), rejected('PROVIDER_UNAVAILABLE'));
    });
  }
});

test('pollDevice sends the standard grant and exposes token only after authorization', async () => {
  const { provider, calls } = fixture(json({ access_token: SECRET, token_type: 'bearer',
    scope: `read:user,repo,read:user,${SECRET},read:user:${SECRET}`, refresh_token: 'refresh-hidden' }));
  assert.deepEqual(await provider.pollDevice({ deviceCode: DEVICE_CODE }), {
    status: 'authorized', accessToken: SECRET, tokenType: 'bearer', scopes: ['read:user', 'repo']
  });
  assert.equal(calls[0].url, 'https://github.com/login/oauth/access_token');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0].options.body)), {
    client_id: CLIENT_ID, device_code: DEVICE_CODE, grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
  });
  assert.equal(calls[0].options.headers.Authorization, undefined);
  assert.equal(calls[0].options.redirect, 'manual');
});

test('device pending, slow_down, denied and expired map exactly without a retry or error-body echo', async t => {
  for (const [error, status] of Object.entries({ authorization_pending: 'pending', slow_down: 'slow_down', access_denied: 'denied', expired_token: 'expired' })) {
    for (const httpStatus of [200, 400]) await t.test(`${error}/${httpStatus}`, async () => {
      const { provider, calls } = fixture(json({ error, error_description: SECRET, error_uri: `https://evil.test/${SECRET}`, interval: 10 }, httpStatus));
      assert.deepEqual(await provider.pollDevice({ deviceCode: DEVICE_CODE }), { status });
      assert.equal(calls.length, 1);
    });
  }
});

test('unknown OAuth errors and ambiguous/malformed authorization responses fail closed', async t => {
  for (const response of [{ error: SECRET }, { error: { toString: SECRET } }, { error: 'incorrect_client_credentials' },
    { error: 'authorization_pending', access_token: SECRET }, { access_token: SECRET, token_type: 'mac', scope: 'read:user' },
    { access_token: SECRET + '\r\nsecret', token_type: 'bearer', scope: 'read:user' },
    { access_token: SECRET, token_type: 'bearer', scope: {} },
    { access_token: SECRET, token_type: 'bearer', scope: 'invalid/scope' }]) {
    await t.test(Object.keys(response).join(','), async () => {
      const { provider } = fixture(json(response));
      await assert.rejects(provider.pollDevice({ deviceCode: DEVICE_CODE }), error => {
        assert.ok(['PROVIDER_DENIED', 'PROVIDER_UNAVAILABLE'].includes(error.code));
        return rejected(error.code)(error);
      });
    });
  }
  const { provider } = fixture(json({ access_token: SECRET, token_type: 'bearer', scope: 'read:user' }, 400));
  await assert.rejects(provider.pollDevice({ deviceCode: DEVICE_CODE }), rejected('PROVIDER_UNAVAILABLE'));
});

test('identify and profile execute return the same minimal profile and fixed API headers', async () => {
  const body = { ...PROFILE, name: `Mona ${SECRET}`, email: 'private@example.test', access_token: SECRET,
    html_url: `https://evil.test/${SECRET}`, avatar_url: `https://evil.test/${SECRET}`, plan: { name: SECRET } };
  const { provider, calls } = fixture(json(body), json(body));
  const expected = { id: '123', login: 'octocat', displayName: 'Mona [REDACTED]', htmlUrl: 'https://github.com/octocat' };
  assert.deepEqual(await provider.identify({ accessToken: SECRET }), expected);
  assert.deepEqual(await provider.execute({ accessToken: SECRET, action: 'github.profile.read' }), expected);
  for (const { url, options } of calls) {
    assert.equal(url, 'https://api.github.com/user');
    assert.equal(options.method, 'GET');
    assert.equal(options.body, undefined);
    assert.deepEqual(options.headers, { Accept: 'application/vnd.github+json', 'User-Agent': 'OpenBot',
      Authorization: `Bearer ${SECRET}`, 'X-GitHub-Api-Version': '2026-03-10' });
    assert.equal(options.redirect, 'manual');
  }
});

test('profile optional names can be absent; invalid identity or field types are rejected', async t => {
  const { provider } = fixture(json({ id: 1, login: 'octocat', name: null }));
  assert.deepEqual(await provider.identify({ accessToken: SECRET }), { id: '1', login: 'octocat', htmlUrl: 'https://github.com/octocat' });
  for (const patch of [{ id: -1 }, { id: Number.MAX_SAFE_INTEGER + 1 }, { id: '123' }, { login: 'https://evil.test' }, { name: {} }]) {
    await t.test(Object.keys(patch).join(','), async () => {
      const { provider: invalid } = fixture(json({ ...PROFILE, ...patch }));
      await assert.rejects(invalid.identify({ accessToken: SECRET }), rejected('PROVIDER_UNAVAILABLE'));
    });
  }
});

test('repo list uses a fixed GET path, bounded pagination and whitelisted output', async () => {
  const body = { ...REPO, description: `hello ${SECRET}`, html_url: `https://github.com/octocat/Hello-World?token=${SECRET}`,
    temp_clone_token: SECRET, clone_url: `https://${SECRET}@evil.test`, owner: { email: 'private@example.test' }, permissions: { admin: true } };
  const { provider, calls } = fixture(json([body]), json([]));
  assert.deepEqual(await provider.execute({ accessToken: SECRET, action: 'github.repos.list', params: { page: 2, perPage: 1 } }), {
    repositories: [{ id: '456', name: 'Hello-World', fullName: 'octocat/Hello-World', private: false,
      htmlUrl: 'https://github.com/octocat/Hello-World', description: 'hello [REDACTED]' }], page: 2, perPage: 1
  });
  assert.equal(calls[0].url, 'https://api.github.com/user/repos?page=2&per_page=1');
  assert.equal(calls[0].options.method, 'GET');
  assert.deepEqual(await provider.execute({ accessToken: SECRET, action: 'github.repos.list' }), { repositories: [], page: 1, perPage: 30 });
  assert.equal(calls[1].url, 'https://api.github.com/user/repos?page=1&per_page=30');
});

test('malformed repositories or excess rows do not become business results', async t => {
  for (const value of [{ repositories: [] }, [null], [{ ...REPO, private: 'false' }],
    [{ ...REPO, full_name: '../Hello-World' }], [{ ...REPO, name: '..', full_name: 'octocat/..' }],
    [{ ...REPO, description: {} }], [REPO, REPO]]) {
    await t.test(Array.isArray(value) ? String(value.length) : 'not-array', async () => {
      const { provider } = fixture(json(value));
      await assert.rejects(provider.execute({ accessToken: SECRET, action: 'github.repos.list', params: { perPage: 1 } }), rejected('PROVIDER_UNAVAILABLE'));
    });
  }
});

test('output redacts a long token before truncation, removes controls and bounds strings', async () => {
  const longToken = 'gho_' + 'SECRET'.repeat(100);
  const { provider } = fixture(json({ ...PROFILE, name: `before ${longToken} after\n` + 'n'.repeat(400) }),
    json([{ ...REPO, description: `${longToken} ` + 'd'.repeat(2000) }]),
    json({ access_token: longToken, token_type: 'bearer', scope: `${longToken},read:user` }));
  const result = await provider.identify({ accessToken: longToken });
  assert.equal(result.displayName.length, 256);
  assert.ok(result.displayName.startsWith('before [REDACTED] after '));
  assert.ok(!result.displayName.includes('SECRET'));
  const repos = await provider.execute({ accessToken: longToken, action: 'github.repos.list' });
  assert.equal(repos.repositories[0].description.length, 1024);
  assert.ok(repos.repositories[0].description.startsWith('[REDACTED] '));
  assert.ok(!JSON.stringify(repos).includes('SECRET'));
  const authorized = await provider.pollDevice({ deviceCode: DEVICE_CODE });
  assert.deepEqual(authorized.scopes, ['read:user']);
});

test('final redaction also covers names, IDs and canonical URLs which echo the exact token', async () => {
  const { provider } = fixture(json({ ...PROFILE, login: 'secretvalue' }),
    json([{ ...REPO, name: 'secretvalue', full_name: 'octocat/secretvalue' }]));
  const result = await provider.identify({ accessToken: 'secretvalue' });
  assert.ok(!JSON.stringify(result).includes('secretvalue'));
  const repos = await provider.execute({ accessToken: 'secretvalue', action: 'github.repos.list' });
  assert.ok(!JSON.stringify(repos).includes('secretvalue'));
  const numeric = fixture(json(PROFILE)).provider;
  assert.equal((await numeric.identify({ accessToken: '123' })).id, '[REDACTED]');
  const short = fixture(json({ ...PROFILE, name: 'RREDED' })).provider;
  assert.ok(!JSON.stringify(await short.identify({ accessToken: 'RED' })).includes('RED'));
});

test('invalid actions and arbitrary paths/methods/headers/parameters never issue a request', async t => {
  const { provider, calls } = fixture();
  const inputs = [
    { action: 'github.repos.delete' }, { action: 'GET https://evil.test' },
    { action: 'github.profile.read', params: { page: 1 } },
    { action: 'github.repos.list', params: { url: 'https://evil.test' } },
    { action: 'github.repos.list', params: { method: 'POST' } },
    { action: 'github.repos.list', params: { headers: { Authorization: 'different' } } },
    { action: 'github.repos.list', params: { page: 0 } }, { action: 'github.repos.list', params: { page: 101 } },
    { action: 'github.repos.list', params: { page: '1' } }, { action: 'github.repos.list', params: { page: 1.5 } },
    { action: 'github.repos.list', params: { perPage: 0 } }, { action: 'github.repos.list', params: { perPage: 31 } },
    { action: 'github.repos.list', params: null }, { action: 'github.profile.read', headers: {} }
  ];
  for (const input of inputs) await t.test(input.action, async () => {
    await assert.rejects(provider.execute({ accessToken: SECRET, ...input }), rejected(input.action.startsWith('github.') && input.action !== 'github.repos.delete' ? 'INVALID_PARAMS' : 'INVALID_ACTION'));
  });
  let getterCalled = false;
  const params = Object.defineProperty({}, 'page', { enumerable: true, get() { getterCalled = true; return 1; } });
  await assert.rejects(provider.execute({ accessToken: SECRET, action: 'github.repos.list', params }), rejected('INVALID_PARAMS'));
  assert.equal(getterCalled, false);
  await assert.rejects(provider.identify({ accessToken: SECRET + '\n' }), rejected('INVALID_PARAMS'));
  await assert.rejects(provider.pollDevice({ deviceCode: '' }), rejected('INVALID_PARAMS'));
  await assert.rejects(provider.beginDevice({ signal: {} }), rejected('INVALID_PARAMS'));
  assert.equal(calls.length, 0);
});

test('401 requires reconnect; 403 remains permission/rate-limit denial; upstream bodies never escape', async t => {
  for (const [status, code] of [[401, 'AUTH_RECONNECT_REQUIRED'], [403, 'PROVIDER_DENIED'], [429, 'PROVIDER_UNAVAILABLE'], [500, 'PROVIDER_UNAVAILABLE']]) {
    await t.test(String(status), async () => {
      let canceled = false;
      const body = new ReadableStream({ cancel() { canceled = true; } });
      const { provider } = fixture(new Response(body, { status, headers: { 'Content-Type': 'text/html' } }));
      await assert.rejects(provider.identify({ accessToken: SECRET }), rejected(code));
      assert.equal(canceled, true);
    });
  }
});

test('redirects and a fetch implementation reporting a followed URL are rejected', async t => {
  for (const response of [new Response(SECRET, { status: 302, headers: { Location: `https://evil.test/${SECRET}` } }),
    { status: 200, redirected: true, url: 'https://evil.test', body: null },
    { status: 200, redirected: false, url: 'https://evil.test', body: null }]) {
    await t.test(String(response.status), async () => {
      const { provider, calls } = fixture(response);
      await assert.rejects(provider.identify({ accessToken: SECRET }), rejected('PROVIDER_UNAVAILABLE'));
      assert.equal(calls.length, 1);
      assert.equal(calls[0].options.redirect, 'manual');
    });
  }
});

test('JSON content type, UTF-8, shape, status and syntax are validated', async t => {
  const cases = [new Response(JSON.stringify(PROFILE), { headers: { 'Content-Type': 'text/html' } }),
    new Response(SECRET, { headers: { 'Content-Type': 'application/json' } }),
    new Response(new Uint8Array([0xff]), { headers: { 'Content-Type': 'application/json' } }),
    json(null), json([]), json(PROFILE, 201),
    json(PROFILE, 200, { 'Content-Length': '-1' }), { status: 200.1 }];
  for (const response of cases) await t.test(String(response.status), async () => {
    const { provider } = fixture(response);
    await assert.rejects(provider.identify({ accessToken: SECRET }), rejected('PROVIDER_UNAVAILABLE'));
  });
});

test('1 MiB cap checks both declared size and actual streamed bytes, canceling the stream', async t => {
  for (const declared of [true, false]) await t.test(declared ? 'content-length' : 'stream', async () => {
    let canceled = false;
    const stream = new ReadableStream({ start(controller) {
      if (!declared) { controller.enqueue(new Uint8Array(512 * 1024)); controller.enqueue(new Uint8Array(512 * 1024 + 1)); }
    }, cancel() { canceled = true; } });
    const { provider } = fixture(new Response(stream, { headers: { 'Content-Type': 'application/json',
      ...(declared ? { 'Content-Length': String(1024 * 1024 + 1) } : {}) } }));
    await assert.rejects(provider.identify({ accessToken: SECRET }), rejected('PROVIDER_UNAVAILABLE'));
    assert.equal(canceled, true);
  });
});

test('exactly 1 MiB of valid JSON can be read while output still excludes unrelated data', async () => {
  const value = { ...PROFILE, unused: '' };
  value.unused = 'x'.repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(value)));
  const response = json(value);
  const { provider } = fixture(response);
  assert.deepEqual(await provider.identify({ accessToken: SECRET }), { id: '123', login: 'octocat', displayName: 'Mona', htmlUrl: 'https://github.com/octocat' });
});

test('network and stream errors have fixed messages without original error/cause/body', async t => {
  for (const response of [() => { throw new Error(`fetch failed ${SECRET} ${DEVICE_CODE}`); },
    new Response(new ReadableStream({ start(controller) { controller.error(new Error(SECRET)); } }), { headers: { 'Content-Type': 'application/json' } })]) {
    await t.test(typeof response, async () => {
      const { provider } = fixture(response);
      await assert.rejects(provider.identify({ accessToken: SECRET }), rejected('PROVIDER_UNAVAILABLE'));
    });
  }
});

test('pre-canceled calls never fetch and do not expose the caller abort reason', async () => {
  const { provider, calls } = fixture();
  const controller = new AbortController();
  controller.abort(new Error(SECRET));
  await assert.rejects(provider.identify({ accessToken: SECRET, signal: controller.signal }), rejected('ABORT_ERR'));
  assert.equal(calls.length, 0);
});

test('caller cancellation stops even a fetch implementation that ignores abort', async () => {
  const controller = new AbortController();
  let providerSignal;
  const provider = createGithubProvider({ clientId: CLIENT_ID, fetchImpl: async (_, { signal }) => {
    providerSignal = signal;
    setImmediate(() => controller.abort(new Error(SECRET)));
    return new Promise(() => {});
  } });
  await assert.rejects(provider.identify({ accessToken: SECRET, signal: controller.signal }), rejected('ABORT_ERR'));
  assert.equal(providerSignal.aborted, true);
});

test('an ignored abort followed by a late response still releases that response body', async () => {
  const controller = new AbortController();
  let resolveFetch, canceled = false;
  const provider = createGithubProvider({ clientId: CLIENT_ID, fetchImpl: () => new Promise(resolve => { resolveFetch = resolve; }) });
  const result = provider.identify({ accessToken: SECRET, signal: controller.signal });
  controller.abort(new Error(SECRET));
  await assert.rejects(result, rejected('ABORT_ERR'));
  resolveFetch(new Response(new ReadableStream({ cancel() { canceled = true; } }), { headers: { 'Content-Type': 'application/json' } }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(canceled, true);
});

test('a deadline bounds an ignored fetch and stalled response body, aborting transport', async t => {
  for (const stalledBody of [false, true]) await t.test(stalledBody ? 'body' : 'fetch', async () => {
    let providerSignal, canceled = false;
    const provider = createGithubProvider({ clientId: CLIENT_ID, timeoutMs: 15, fetchImpl: async (_, { signal }) => {
      providerSignal = signal;
      return stalledBody ? new Response(new ReadableStream({ cancel() { canceled = true; } }),
        { headers: { 'Content-Type': 'application/json' } }) : new Promise(() => {});
    } });
    await assert.rejects(provider.identify({ accessToken: SECRET }), rejected('PROVIDER_TIMEOUT'));
    assert.equal(providerSignal.aborted, true);
    if (stalledBody) assert.equal(canceled, true);
  });
});

test('the injectable clock also rejects a response received after the absolute deadline', async () => {
  let clock = 1000, providerSignal;
  const provider = createGithubProvider({ clientId: CLIENT_ID, now: () => clock, timeoutMs: 50,
    fetchImpl: async (_, { signal }) => { providerSignal = signal; clock = 1050; return json(PROFILE); } });
  await assert.rejects(provider.identify({ accessToken: SECRET }), rejected('PROVIDER_TIMEOUT'));
  assert.equal(providerSignal.aborted, true);
});

// Strict broker contract is also covered by the existing app-authorizations test entry.
require('./app-connection-github-public.test');
