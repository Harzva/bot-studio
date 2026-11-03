'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createGithubProvider } = require('../src/app-connection-github');

const CLIENT_ID = 'Iv1.openbot-public-fixture';
const SECRET = 'gho_SYNTHETIC_PUBLIC_ONLY_SECRET';
const DEVICE_CODE = 'synthetic_device_code';
const PROFILE = { id: 123, login: 'octocat', name: 'Mona' };
const REPO = { id: 456, name: 'Hello-World', full_name: 'octocat/Hello-World', private: false,
  owner: { id: 123, login: 'octocat' }, description: 'A public repository' };
const json = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
function fixture(responses, options = {}) {
  const calls = [];
  const provider = createGithubProvider({ clientId: CLIENT_ID, publicOnly: true, ...options,
    fetchImpl: async (url, input) => {
      calls.push({ url, input });
      assert.ok(responses.length, 'unexpected fetch');
      const response = responses.shift();
      return typeof response === 'function' ? response(url, input) : response;
    } });
  return { provider, calls };
}
function rejected(code, secrets = [SECRET, DEVICE_CODE]) {
  return error => {
    assert.equal(error.code, code);
    assert.equal(typeof error.message, 'string');
    assert.ok(error.message.length < 200);
    assert.deepEqual(Object.keys(error), ['code']);
    for (const secret of secrets) {
      assert.ok(!error.message.includes(secret), 'message leaked secret');
      assert.ok(!JSON.stringify(error).includes(secret), 'serialized error leaked secret');
      assert.ok(!error.stack.includes(secret), 'stack leaked secret');
    }
    return true;
  };
}
const repos = (provider, extra = {}) => provider.execute({ accessToken: SECRET, action: 'github.repos.list', ...extra });

test('publicOnly is a boolean opt-in and default/false preserve the legacy contract', async t => {
  for (const publicOnly of ['true', 1, null, {}, []]) {
    assert.throws(() => createGithubProvider({ publicOnly }), rejected('INVALID_PARAMS'));
  }
  for (const options of [{}, { publicOnly: false }]) await t.test(JSON.stringify(options), async () => {
    const { provider, calls } = fixture([
      json({ access_token: SECRET, token_type: 'bearer', scope: 'repo,read:user,read:user' }),
      json([{ ...REPO, private: true, owner: undefined }])
    ], { ...options, publicOnly: options.publicOnly === undefined ? false : options.publicOnly });
    assert.deepEqual((await provider.pollDevice({ deviceCode: DEVICE_CODE })).scopes, ['repo', 'read:user']);
    assert.equal((await repos(provider)).repositories[0].private, true);
    assert.equal(calls[1].url, 'https://api.github.com/user/repos?page=1&per_page=30');
  });
});

test('publicOnly accepts only the exact provider-confirmed read:user grant', async () => {
  const { provider, calls } = fixture([json({ access_token: SECRET, token_type: 'Bearer', scope: 'read:user' })]);
  assert.deepEqual(await provider.pollDevice({ deviceCode: DEVICE_CODE }), {
    status: 'authorized', accessToken: SECRET, tokenType: 'bearer', scopes: ['read:user']
  });
  assert.equal(calls[0].url, 'https://github.com/login/oauth/access_token');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0].input.body)), {
    client_id: CLIENT_ID, device_code: DEVICE_CODE, grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
  });
});

test('publicOnly rejects missing, unknown, wider and duplicate raw scopes before deduplication/redaction', async t => {
  for (const [label, scope] of [
    ['missing', undefined], ['null', null], ['empty', ''], ['object', {}], ['array', ['read:user']],
    ['wider', 'read:user,repo'], ['wider-reversed', 'repo read:user'], ['unknown', 'read:user,unknown:future'],
    ['wrong-case', 'READ:USER'], ['different', 'user'], ['duplicate-comma', 'read:user,read:user'],
    ['duplicate-space', 'read:user read:user'], ['secret-added', `read:user,${SECRET}`],
    ['secret-scope-added', `read:user,read:user:${SECRET}`], ['malformed', 'read:user/'], ['oversize', 'x'.repeat(8193)]
  ]) await t.test(label, async () => {
    const { provider, calls } = fixture([json({ access_token: SECRET, token_type: 'bearer', scope })]);
    await assert.rejects(provider.pollDevice({ deviceCode: DEVICE_CODE }), error => {
      assert.ok(error.message.includes('exactly read:user'));
      return rejected('PROVIDER_DENIED')(error);
    });
    assert.equal(calls.length, 1, 'scope rejection must not make additional provider calls');
  });
});

test('publicOnly still returns pending/denied OAuth states without accepting token material', async () => {
  const { provider } = fixture([json({ error: 'authorization_pending', error_description: SECRET }), json({ error: 'access_denied' })]);
  assert.deepEqual(await provider.pollDevice({ deviceCode: DEVICE_CODE }), { status: 'pending' });
  assert.deepEqual(await provider.pollDevice({ deviceCode: DEVICE_CODE }), { status: 'denied' });
});

test('publicOnly authenticates the same token before the fixed public-owner endpoint and filters output', async () => {
  const { provider, calls } = fixture([
    json({ ...PROFILE, repos_url: 'https://evil.test/' + SECRET, email: SECRET }),
    json([{ ...REPO, owner: { ...REPO.owner, email: SECRET }, description: `before ${SECRET} after`,
      html_url: 'https://evil.test/' + SECRET, clone_url: SECRET, permissions: { admin: true } }])
  ]);
  assert.deepEqual(await repos(provider, { params: { page: 2, perPage: 1 } }), {
    repositories: [{ id: '456', name: 'Hello-World', fullName: 'octocat/Hello-World', private: false,
      htmlUrl: 'https://github.com/octocat/Hello-World', description: 'before [REDACTED] after' }], page: 2, perPage: 1
  });
  assert.deepEqual(calls.map(c => c.url), ['https://api.github.com/user', 'https://api.github.com/users/octocat/repos?type=owner&page=2&per_page=1']);
  for (const { url, input } of calls) {
    assert.ok(!url.includes('visibility'));
    assert.equal(input.method, 'GET');
    assert.equal(input.body, undefined);
    assert.equal(input.headers.Authorization, `Bearer ${SECRET}`);
    assert.equal(input.headers['X-GitHub-Api-Version'], '2026-03-10');
    assert.equal(input.redirect, 'manual');
    assert.equal(input.credentials, 'omit');
    assert.equal(input.cache, 'no-store');
  }
});

test('publicOnly two-step request runs through a real loopback HTTP transport with synthetic credentials', async () => {
  const http = require('node:http');
  const received = [];
  const server = http.createServer((request, response) => {
    received.push({ url: request.url, headers: request.headers, method: request.method });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(request.url === '/user' ? PROFILE : [REPO]));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const originals = [];
  try {
    const provider = createGithubProvider({ publicOnly: true, timeoutMs: 1000, fetchImpl: async (url, input) => {
      originals.push(url);
      const target = new URL(url);
      assert.equal(target.origin, 'https://api.github.com');
      const response = await fetch(origin + target.pathname + target.search, input);
      // Preserve real streamed bytes/status/headers while presenting the fixed
      // production URL contract rather than the fixture's local transport URL.
      return new Response(response.body, { status: response.status, headers: response.headers });
    } });
    assert.equal((await repos(provider)).repositories[0].fullName, 'octocat/Hello-World');
    assert.deepEqual(originals, ['https://api.github.com/user', 'https://api.github.com/users/octocat/repos?type=owner&page=1&per_page=30']);
    assert.deepEqual(received.map(item => item.url), ['/user', '/users/octocat/repos?type=owner&page=1&per_page=30']);
    for (const item of received) {
      assert.equal(item.method, 'GET');
      assert.equal(item.headers.authorization, `Bearer ${SECRET}`);
      assert.equal(item.headers['x-github-api-version'], '2026-03-10');
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('publicOnly reauthenticates each operation and never caches an earlier identity or token', async () => {
  const { provider, calls } = fixture([
    json(PROFILE), json([REPO]), json({ ...PROFILE, id: 789, login: 'Second-User' }),
    json([{ ...REPO, full_name: 'Second-User/Hello-World', owner: { login: 'Second-User' } }])
  ]);
  await repos(provider);
  await repos(provider, { accessToken: 'gho_SECOND_SYNTHETIC_TOKEN' });
  assert.deepEqual(calls.map(c => c.url), ['https://api.github.com/user', 'https://api.github.com/users/octocat/repos?type=owner&page=1&per_page=30',
    'https://api.github.com/user', 'https://api.github.com/users/Second-User/repos?type=owner&page=1&per_page=30']);
  assert.equal(calls[2].input.headers.Authorization, 'Bearer gho_SECOND_SYNTHETIC_TOKEN');
  assert.equal(calls[3].input.headers.Authorization, 'Bearer gho_SECOND_SYNTHETIC_TOKEN');
});

test('publicOnly allows case-only owner spelling differences for a verified GitHub login', async () => {
  const { provider } = fixture([json({ ...PROFILE, login: 'OctoCat' }), json([{ ...REPO, full_name: 'OCTOCAT/Hello-World', owner: { login: 'octocat' } }])]);
  assert.equal((await repos(provider)).repositories[0].fullName, 'OCTOCAT/Hello-World');
});

test('publicOnly rejects private or unverified/mismatched owners without returning any partial rows', async t => {
  for (const [label, patch] of [
    ['private', { private: true }], ['missing-private', { private: undefined }], ['string-private', { private: 'false' }],
    ['cross-fullname', { full_name: 'another/Hello-World' }], ['cross-owner', { owner: { login: 'another' } }],
    ['missing-owner', { owner: undefined }], ['invalid-owner', { owner: { login: `https://evil.test/${SECRET}` } }],
    ['missing-owner-login', { owner: {} }]
  ]) await t.test(label, async () => {
    const { provider, calls } = fixture([json(PROFILE), json([REPO, { ...REPO, ...patch }])]);
    await assert.rejects(repos(provider), rejected('PROVIDER_UNAVAILABLE'));
    assert.equal(calls.length, 2);
  });
});

test('publicOnly invalid authenticated identity fails before the repository request', async t => {
  for (const patch of [{ login: 'https://evil.test' }, { id: 0 }, { login: SECRET }, { name: {} }]) await t.test(Object.keys(patch).join(','), async () => {
    const { provider, calls } = fixture([json({ ...PROFILE, ...patch })]);
    await assert.rejects(repos(provider), rejected('PROVIDER_UNAVAILABLE'));
    assert.equal(calls.length, 1);
  });
});

test('publicOnly rejects caller-selected identities, URLs, visibility and option overrides before fetching', async t => {
  for (const params of [{ username: 'another' }, { login: 'another' }, { url: 'https://evil.test' },
    { visibility: 'private' }, { type: 'all' }, { publicOnly: false }]) await t.test(Object.keys(params)[0], async () => {
    const { provider, calls } = fixture([]);
    await assert.rejects(repos(provider, { params }), rejected('INVALID_PARAMS'));
    assert.equal(calls.length, 0);
  });
});

test('publicOnly profile action keeps the original one-request sanitized contract', async () => {
  const { provider, calls } = fixture([json({ ...PROFILE, name: SECRET, email: SECRET })]);
  assert.deepEqual(await provider.execute({ accessToken: SECRET, action: 'github.profile.read' }), {
    id: '123', login: 'octocat', displayName: '[REDACTED]', htmlUrl: 'https://github.com/octocat'
  });
  assert.deepEqual(calls.map(c => c.url), ['https://api.github.com/user']);
});

test('publicOnly cancellation aborts identity or repository fetches even when transport ignores abort', async t => {
  for (const step of [1, 2]) await t.test(String(step), async () => {
    const controller = new AbortController();
    let calls = 0, providerSignal;
    const provider = createGithubProvider({ publicOnly: true, fetchImpl: async (_, { signal }) => {
      calls++;
      if (calls < step) return json(PROFILE);
      providerSignal = signal;
      setImmediate(() => controller.abort(new Error(SECRET)));
      return new Promise(() => {});
    } });
    await assert.rejects(repos(provider, { signal: controller.signal }), rejected('ABORT_ERR'));
    assert.equal(calls, step);
    assert.equal(providerSignal.aborted, true);
  });
});

test('publicOnly caller abort cancels streamed bodies in either request step', async t => {
  for (const step of [1, 2]) await t.test(String(step), async () => {
    const controller = new AbortController();
    let calls = 0, canceled = false;
    const provider = createGithubProvider({ publicOnly: true, fetchImpl: async () => {
      calls++;
      if (calls < step) return json(PROFILE);
      setImmediate(() => controller.abort(new Error(SECRET)));
      return new Response(new ReadableStream({ cancel() { canceled = true; } }), { headers: { 'Content-Type': 'application/json' } });
    } });
    await assert.rejects(repos(provider, { signal: controller.signal }), rejected('ABORT_ERR'));
    assert.equal(calls, step);
    assert.equal(canceled, true);
  });
});

test('publicOnly deadlines bound identity/repository fetch and streamed bodies, with transport cancellation', async t => {
  for (const step of [1, 2]) for (const body of [false, true]) await t.test(`${step}/${body ? 'body' : 'fetch'}`, async () => {
    let calls = 0, providerSignal, canceled = false;
    const provider = createGithubProvider({ publicOnly: true, timeoutMs: 20, fetchImpl: async (_, { signal }) => {
      calls++;
      if (calls < step) return json(PROFILE);
      providerSignal = signal;
      return body ? new Response(new ReadableStream({ cancel() { canceled = true; } }), { headers: { 'Content-Type': 'application/json' } }) : new Promise(() => {});
    } });
    await assert.rejects(repos(provider), rejected('PROVIDER_TIMEOUT'));
    assert.equal(calls, step);
    assert.equal(providerSignal.aborted, true);
    if (body) assert.equal(canceled, true);
  });
});

test('publicOnly applies one absolute operation deadline across identity and repository steps', async () => {
  let clock = 1000, calls = 0, providerSignal;
  const provider = createGithubProvider({ publicOnly: true, now: () => clock, timeoutMs: 50,
    fetchImpl: async (_, { signal }) => {
      calls++;
      if (calls === 1) { clock = 1040; return json(PROFILE); }
      providerSignal = signal;
      clock = 1050;
      return json([REPO]);
    } });
  await assert.rejects(repos(provider), rejected('PROVIDER_TIMEOUT'));
  assert.equal(calls, 2);
  assert.equal(providerSignal.aborted, true);
});

test('publicOnly abort between steps never starts the repository request', async () => {
  const controller = new AbortController();
  let calls = 0;
  const provider = createGithubProvider({ publicOnly: true, fetchImpl: async () => {
    calls++;
    const response = json(PROFILE);
    const original = response.body.getReader.bind(response.body);
    response.body.getReader = () => {
      const reader = original();
      return { read: async () => {
        const next = await reader.read();
        if (next.done) controller.abort(new Error(SECRET));
        return next;
      }, cancel: () => reader.cancel() };
    };
    return response;
  } });
  await assert.rejects(repos(provider, { signal: controller.signal }), rejected('ABORT_ERR'));
  assert.equal(calls, 1);
});

test('publicOnly output redaction and truncation never emit a secret from repository metadata', async () => {
  const longToken = 'gho_' + 'SYNTHETIC'.repeat(100);
  const { provider } = fixture([json(PROFILE), json([{ ...REPO, description: longToken + '\n' + 'd'.repeat(2000) }])]);
  const result = await repos(provider, { accessToken: longToken });
  assert.equal(result.repositories[0].description.length, 1024);
  assert.ok(result.repositories[0].description.startsWith('[REDACTED] '));
  assert.ok(!JSON.stringify(result).includes('SYNTHETIC'));
});
