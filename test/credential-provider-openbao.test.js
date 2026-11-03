'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { OpenBaoCredentialProvider } = require('../src/credential-provider-openbao');

const SECRET = 'synthetic-access-token-never-in-errors';
const BAO_TOKEN = 'synthetic-bao-token-never-in-errors';
const generation = 'a'.repeat(32), operationId = 'b'.repeat(32), connectionId = `ac_${'c'.repeat(32)}`;
const path = `owners/owner_1/connections/${connectionId}/${generation}`;
const credentialRef = { backend: 'openbao', path, version: 1, generation, operationId };
const input = { connectionId, generation, operationId, accessToken: SECRET };
const metadata = { version: 1, destroyed: false, deletion_time: '' };
const record = (data = {}, meta = {}) => ({ data: { data: { accessToken: SECRET, operationId, generation, ...data }, metadata: { ...metadata, ...meta } } });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const provider = (fetchImpl, options = {}) => new OpenBaoCredentialProvider({ address: 'https://bao.example.test', ownerId: 'owner_1', tokenProvider: async () => BAO_TOKEN, fetchImpl, ...options });
const safe = code => error => {
  assert.equal(error.code, code);
  for (const value of [SECRET, BAO_TOKEN, 'example.test', path, 'sensitive-response']) assert.equal(String(error.stack).includes(value), false);
  assert.deepEqual(Object.keys(error), ['code']);
  return true;
};

// Stateful KV v2 transport fixture: actual CAS/version/tombstone semantics,
// including server processing after the caller's fetch promise was aborted.
function vaultFixture() {
  const calls = [], versions = new Map(), destroyed = new Set();
  let current = 0;
  const fetchImpl = async (url, options) => {
    const route = new URL(url).pathname.split('/openbot/')[1];
    const data = options.body === undefined ? undefined : JSON.parse(options.body);
    calls.push({ url, options, route, data });
    if (options.method === 'GET' && route === `metadata/${path}`) {
      if (!current) return json({}, 404);
      return json({ data: { current_version: current, versions: Object.fromEntries(
        Array.from({ length: current }, (_, index) => [String(index + 1), { destroyed: destroyed.has(index + 1), deletion_time: '' }])) } });
    }
    if (options.method === 'GET' && route === `data/${path}`) {
      const version = Number(new URL(url).searchParams.get('version') || current);
      if (!versions.has(version) || destroyed.has(version)) return json({}, 404);
      return json({ data: { data: versions.get(version), metadata: { ...metadata, version } } });
    }
    if (options.method === 'POST' && route === `data/${path}`) {
      if (data.options.cas !== current) return json({ errors: ['synthetic CAS conflict'] }, 400);
      versions.set(++current, data.data);
      return json({ data: { ...metadata, version: current } });
    }
    if (options.method === 'POST' && route === `destroy/${path}`) {
      for (const version of data.versions) { destroyed.add(version); versions.delete(version); }
      return new Response(null, { status: 204 });
    }
    assert.fail('unexpected method or path (metadata DELETE is forbidden)');
  };
  return { fetchImpl, calls, versions, destroyed, get current() { return current; } };
}

test('candidate reference is validated, immutable and requires no token or transport', () => {
  let calls = 0;
  const p = provider(() => { calls++; }, { tokenProvider: () => { calls++; } });
  const ref = p.reference(input);
  assert.deepEqual(ref, credentialRef);
  assert.equal(Object.isFrozen(ref), true);
  assert.throws(() => { ref.path = '../other'; }, TypeError);
  for (const changed of [{ connectionId: '../bad' }, { generation: '../bad' }, { operationId: '../bad' }]) {
    assert.throws(() => p.reference({ ...input, ...changed }), safe('CREDENTIAL_INVALID'));
  }
  assert.equal(JSON.stringify(ref).includes(SECRET), false);
  assert.equal(calls, 0);
});

test('CAS create, versioned read and permanent tombstone cleanup use fresh service tokens', async () => {
  const vault = vaultFixture(); let tokens = 0;
  const p = provider(vault.fetchImpl, { tokenProvider: async () => `${BAO_TOKEN}-${++tokens}` });
  const ref = await p.put(input);
  assert.deepEqual(ref, credentialRef);
  assert.deepEqual(await p.read({ credentialRef: ref }), { accessToken: SECRET });
  assert.equal(await p.destroy({ credentialRef: ref }), undefined);
  assert.deepEqual(vault.calls.map(call => [call.options.method, call.url]), [
    ['POST', `https://bao.example.test/v1/openbot/data/${path}`],
    ['GET', `https://bao.example.test/v1/openbot/data/${path}?version=1`],
    ['GET', `https://bao.example.test/v1/openbot/metadata/${path}`],
    ['GET', `https://bao.example.test/v1/openbot/data/${path}?version=1`],
    ['POST', `https://bao.example.test/v1/openbot/data/${path}`],
    ['GET', `https://bao.example.test/v1/openbot/metadata/${path}`],
    ['GET', `https://bao.example.test/v1/openbot/data/${path}?version=2`],
    ['POST', `https://bao.example.test/v1/openbot/destroy/${path}`]
  ]);
  assert.deepEqual(vault.calls[0].data, { options: { cas: 0 }, data: { accessToken: SECRET, operationId, generation } });
  assert.deepEqual(vault.calls[4].data, { options: { cas: 1 }, data: { operationId, generation, revoked: true } });
  assert.deepEqual(vault.calls[7].data, { versions: [1] });
  assert.deepEqual(vault.versions.get(2), { operationId, generation, revoked: true });
  assert.equal(vault.destroyed.has(1), true);
  assert.equal(vault.versions.has(1), false);
  for (let i = 0; i < vault.calls.length; i++) {
    assert.equal(vault.calls[i].options.redirect, 'manual');
    assert.equal(vault.calls[i].options.headers['X-Vault-Token'], `${BAO_TOKEN}-${i + 1}`);
  }
  assert.equal(tokens, 8);
  assert.deepEqual(p.status(), { backend: 'openbao', configured:true, ready:false, verifiedAt:null, checkedAt:null, code:'CREDENTIAL_UNVERIFIED' });
  assert.equal(JSON.stringify({ p, ref, status: p.status() }).includes('token'), false);
});

test('lost acknowledgement reconciles exactly once without rewriting', async () => {
  const methods = [];
  const p = provider(async (_, options) => {
    methods.push(options.method);
    if (options.method === 'POST') throw new Error(`${SECRET} sensitive-response`);
    return json(record());
  });
  assert.deepEqual(await p.put(input), credentialRef);
  assert.deepEqual(methods, ['POST', 'GET']);
});

test('CAS conflict reconciles only identical operation, generation and token', async t => {
  for (const [name, data, meta] of [
    ['same', {}, {}], ['different token', { accessToken: 'other' }, {}],
    ['different operation', { operationId: 'd'.repeat(32) }, {}],
    ['different generation', { generation: 'e'.repeat(32) }, {}],
    ['different version', {}, { version: 2 }], ['deleted', {}, { deletion_time: '2026-01-01T00:00:00Z' }],
    ['destroyed', {}, { destroyed: true }]
  ]) await t.test(name, async () => {
    const methods = [];
    const p = provider(async (_, options) => {
      methods.push(options.method);
      return options.method === 'POST' ? json({ errors: [SECRET] }, 400) : json(record(data, meta));
    });
    if (name === 'same') assert.deepEqual(await p.put(input), credentialRef);
    else await assert.rejects(p.put(input), safe('CREDENTIAL_CONFLICT'));
    assert.deepEqual(methods, ['POST', 'GET']);
  });
});

test('malformed acknowledgement never becomes a credential reference', async () => {
  let calls = 0;
  const p = provider(async () => ++calls === 1 ? json({ data: { version: 2 } }) : json({}, 404));
  await assert.rejects(p.put(input), safe('CREDENTIAL_INVALID'));
  assert.equal(calls, 2);
});

test('read refuses deleted, destroyed, altered or missing records', async t => {
  const cases = [record({}, { destroyed: true }), record({}, { deletion_time: 'yesterday' }), record({}, { version: 2 }),
    record({ generation: 'f'.repeat(32) }), record({ operationId: 'f'.repeat(32) }), record({ accessToken: '' }),
    record({ unexpected: SECRET }), { data: { data: { accessToken: SECRET } } }];
  for (const body of cases) await t.test(JSON.stringify(body.data.metadata || {}), async () => {
    await assert.rejects(provider(async () => json(body)).read({ credentialRef }), safe('CREDENTIAL_INVALID'));
  });
  await assert.rejects(provider(async () => json({ errors: [SECRET] }, 404)).read({ credentialRef }), safe('CREDENTIAL_UNAVAILABLE'));
});

test('cross-owner, traversal, mismatched generation and malformed references never reach transport', async () => {
  let calls = 0; const p = provider(async () => { calls++; throw Error(); });
  const bad = [
    { ...credentialRef, path: path.replace('owner_1', 'other') },
    { ...credentialRef, path: `owners/owner_1/connections/../${generation}` },
    { ...credentialRef, path: `${path}/..` }, { ...credentialRef, path: path.replace('connections', '%63onnections') },
    { ...credentialRef, generation: 'd'.repeat(32) }, { ...credentialRef, version: 2 },
    { ...credentialRef, backend: 'local' }, { ...credentialRef, accessToken: SECRET }, null
  ];
  for (const ref of bad) {
    await assert.rejects(p.read({ credentialRef: ref }), safe('CREDENTIAL_INVALID'));
    await assert.rejects(p.destroy({ credentialRef: ref }), safe('CREDENTIAL_INVALID'));
  }
  for (const changed of [{ connectionId: '../bad' }, { generation: '../bad' }, { operationId: '../bad' }, { accessToken: '' }]) {
    await assert.rejects(p.put({ ...input, ...changed }), safe('CREDENTIAL_INVALID'));
  }
  assert.equal(calls, 0);
});

test('addresses have only an origin, HTTPS except explicit loopback, and no credentials', () => {
  for (const address of ['http://bao.example.test', 'https://u:p@bao.example.test', 'https://bao.example.test/x',
    'https://bao.example.test?x=1', 'https://bao.example.test#x', 'https://bao.example.test/a/..',
    'https://bao.example.test\\other', ' https://bao.example.test', 'file:///tmp/secret']) {
    assert.throws(() => provider(async () => {}, { address }), safe('CREDENTIAL_INVALID'));
  }
  for (const address of ['http://127.0.0.1:8200', 'http://[::1]:8200', 'http://localhost:8200/', 'https://bao.example.test:8200']) {
    assert.equal(provider(async () => {}, { address }).status().configured, true);
    assert.equal(provider(async () => {}, { address }).status().ready, false);
  }
  for (const options of [{ ownerId: '../x' }, { mount: 'openbot/data' }, { timeoutMs: 0 }, { tokenProvider: null }]) {
    assert.throws(() => provider(async () => {}, options), safe('CREDENTIAL_INVALID'));
  }
});

test('redirects and arbitrary transport/server errors are sanitized', async () => {
  for (const response of [new Response(null, { status: 307, headers: { location: `https://elsewhere/${SECRET}` } }),
    { status: 200, redirected: true }, json({ errors: [`sensitive-response ${SECRET}`] }, 403)]) {
    await assert.rejects(provider(async () => response).read({ credentialRef }), safe('CREDENTIAL_UNAVAILABLE'));
  }
  await assert.rejects(provider(async () => { throw new Error(`${SECRET} ${BAO_TOKEN}`); }).read({ credentialRef }), safe('CREDENTIAL_UNAVAILABLE'));
  await assert.rejects(provider(async () => {}, { tokenProvider: async () => { throw Error(SECRET); } }).read({ credentialRef }), safe('CREDENTIAL_UNAVAILABLE'));
});

test('response bodies have a hard bound before and during streaming', async () => {
  for (const response of [new Response('x', { headers: { 'content-length': '999999' } }), new Response('x'.repeat(65537)), new Response('{bad')]) {
    await assert.rejects(provider(async () => response).read({ credentialRef }), safe('CREDENTIAL_INVALID'));
  }
});

test('timeout stops a token provider that ignores cancellation without a late request', async () => {
  const gate = deferred(); let calls = 0;
  const p = provider(async () => { calls++; return json(record()); }, { tokenProvider: () => gate.promise, timeoutMs: 10 });
  await assert.rejects(p.read({ credentialRef }), safe('CREDENTIAL_UNAVAILABLE'));
  gate.resolve(BAO_TOKEN); await tick();
  assert.equal(calls, 0);
});

test('timeout and abort bound transport and late body reads even if abort is ignored', async t => {
  for (const stage of ['fetch', 'body']) await t.test(stage, async () => {
    const gate = deferred(); let cancelled = 0;
    const late = stage === 'fetch' ? json(record()) : { status: 200, headers: new Headers(), body: { getReader: () => ({ read: () => gate.promise, cancel: () => { cancelled++; } }) } };
    const p = provider(async () => stage === 'fetch' ? gate.promise : late, { timeoutMs: 10 });
    await assert.rejects(p.read({ credentialRef }), safe('CREDENTIAL_UNAVAILABLE'));
    gate.resolve(stage === 'fetch' ? late : { done: false, value: new TextEncoder().encode(JSON.stringify(record())) });
    await tick();
    if (stage === 'fetch') assert.equal(late.bodyUsed, true);
    else assert.ok(cancelled > 0);
  });
  const gate = deferred(), controller = new AbortController();
  const p = provider(async () => gate.promise, { timeoutMs: 1000 });
  const pending = p.read({ credentialRef, signal: controller.signal });
  controller.abort(); await assert.rejects(pending, safe('ABORT_ERR'));
  gate.resolve(json(record())); await tick();
});

test('aborted put never reconciles or starts late transport', async () => {
  const controller = new AbortController(); let calls = 0;
  controller.abort();
  const p = provider(async () => { calls++; return json(record()); });
  await assert.rejects(p.put({ ...input, signal: controller.signal }), safe('ABORT_ERR'));
  assert.equal(calls, 0);
});

test('a timed out CAS write may reconcile once but cannot write again after late completion', async () => {
  const gate = deferred(); const methods = [];
  const p = provider(async (_, options) => {
    methods.push(options.method);
    return options.method === 'POST' ? gate.promise : json(record());
  }, { timeoutMs: 10 });
  assert.deepEqual(await p.put(input), credentialRef);
  gate.resolve(json({ data: metadata })); await tick();
  assert.deepEqual(methods, ['POST', 'GET']);
});

test('absent generation receives a permanent tombstone and late CAS zero creation cannot reopen it', async () => {
  const vault = vaultFixture(), p = provider(vault.fetchImpl);
  await p.destroy({ credentialRef });
  assert.equal(vault.current, 1);
  assert.deepEqual(vault.versions.get(1), { operationId, generation, revoked: true });
  assert.equal(vault.calls.some(call => call.route.startsWith('destroy/')), false, 'no prior secret version exists');
  await assert.rejects(p.put(input), safe('CREDENTIAL_CONFLICT'));
  assert.equal(vault.current, 1);
  assert.equal(await p.destroy({ credentialRef }), undefined);
  assert.equal(vault.current, 1, 'idempotent cleanup cannot create more tombstone versions');
});

test('early aborted put may process late: tombstone wins CAS zero and permanently rejects that server write', async () => {
  const vault = vaultFixture(), entered = deferred(), release = deferred(), processed = deferred();
  const controller = new AbortController();
  let held = false, lateStatus;
  const fetchImpl = async (url, options) => {
    const data = options.body && JSON.parse(options.body);
    if (!held && options.method === 'POST' && data?.data?.accessToken) {
      held = true; entered.resolve(); await release.promise;
      const response = await vault.fetchImpl(url, options); lateStatus = response.status; processed.resolve(); return response;
    }
    return vault.fetchImpl(url, options);
  };
  const p = provider(fetchImpl);
  const put = p.put({ ...input, signal: controller.signal });
  const rejectedPut = assert.rejects(put, safe('ABORT_ERR'));
  await entered.promise; controller.abort(); await rejectedPut;
  await p.destroy({ credentialRef });
  assert.equal(vault.current, 1);
  release.resolve(); await processed.promise; await tick();
  assert.equal(lateStatus, 400, 'late original CAS zero is rejected by retained tombstone');
  assert.equal(vault.current, 1);
  assert.deepEqual(vault.versions.get(1), { operationId, generation, revoked: true });
  assert.equal(vault.calls.some(call => call.options.method === 'DELETE'), false);
});

test('early aborted put may process late: original wins after absent read, cleanup rereads conflict then destroys original', async () => {
  const vault = vaultFixture(), entered = deferred(), release = deferred(), processed = deferred();
  const controller = new AbortController(); let originalHeld = false, raced = false;
  const fetchImpl = async (url, options) => {
    const data = options.body && JSON.parse(options.body);
    if (!originalHeld && options.method === 'POST' && data?.data?.accessToken) {
      originalHeld = true; entered.resolve(); await release.promise;
      const response = await vault.fetchImpl(url, options); processed.resolve(); return response;
    }
    if (!raced && options.method === 'GET' && new URL(url).pathname.includes('/metadata/')) {
      raced = true;
      const missing = await vault.fetchImpl(url, options);
      release.resolve(); await processed.promise;
      return missing; // Cleanup holds a stale absent read while original CAS0 wins.
    }
    return vault.fetchImpl(url, options);
  };
  const p = provider(fetchImpl);
  const put = p.put({ ...input, signal: controller.signal });
  const rejectedPut = assert.rejects(put, safe('ABORT_ERR'));
  await entered.promise; controller.abort(); await rejectedPut;
  await p.destroy({ credentialRef });
  assert.equal(vault.current, 2);
  assert.equal(vault.versions.has(1), false);
  assert.equal(vault.destroyed.has(1), true);
  assert.deepEqual(vault.versions.get(2), { operationId, generation, revoked: true });
  assert.deepEqual(vault.calls.filter(call => call.options.method === 'POST' && call.route.startsWith('data/')).map(call => call.data.options.cas), [0, 0, 1]);
  await assert.rejects(p.put(input), safe('CREDENTIAL_CONFLICT'));
  assert.equal(vault.current, 2);
});

test('lost tombstone acknowledgement requires exact readback and never rewrites or deletes metadata', async () => {
  const vault = vaultFixture(); await provider(vault.fetchImpl).put(input);
  let lost = false;
  const p = provider(async (url, options) => {
    const response = await vault.fetchImpl(url, options);
    if (!lost && options.method === 'POST' && options.body && JSON.parse(options.body).data?.revoked === true) {
      lost = true; await response.body.cancel(); throw Error(`${SECRET} sensitive-response`);
    }
    return response;
  });
  await p.destroy({ credentialRef });
  assert.equal(lost, true);
  assert.equal(vault.current, 2);
  assert.equal(vault.calls.filter(call => call.data?.data?.revoked === true).length, 1);
  assert.equal(vault.destroyed.has(1), true);
  assert.equal(vault.calls.some(call => call.options.method === 'DELETE'), false);
});

test('concurrent identical tombstone wins CAS and cleanup confirms it before destroying the prior version', async () => {
  const vault = vaultFixture(); await provider(vault.fetchImpl).put(input);
  let conflict = false;
  const p = provider(async (url, options) => {
    if (!conflict && options.method === 'POST' && options.body && JSON.parse(options.body).data?.revoked === true) {
      conflict = true;
      const other = await vault.fetchImpl(url, options); await other.body.cancel();
      return json({ errors: [SECRET] }, 400);
    }
    return vault.fetchImpl(url, options);
  });
  await p.destroy({ credentialRef });
  assert.equal(conflict, true);
  assert.equal(vault.current, 2);
  assert.equal(vault.destroyed.has(1), true);
});

test('unknown or mismatched generation records and tombstones are never overwritten/destroyed', async t => {
  for (const [label, data] of [
    ['wrong operation', { accessToken: SECRET, operationId: 'd'.repeat(32), generation }],
    ['wrong generation', { accessToken: SECRET, operationId, generation: 'd'.repeat(32) }],
    ['unknown field', { accessToken: SECRET, operationId, generation, extra: true }],
    ['invalid token', { accessToken: '', operationId, generation }],
    ['wrong tombstone operation', { operationId: 'd'.repeat(32), generation, revoked: true }],
    ['unknown tombstone', { operationId, generation, revoked: true, extra: true }],
    ['false tombstone', { operationId, generation, revoked: false }]
  ]) await t.test(label, async () => {
    const vault = vaultFixture(); await provider(vault.fetchImpl).put(input);
    vault.versions.set(1, data); const before = vault.calls.length;
    await assert.rejects(provider(vault.fetchImpl).destroy({ credentialRef }), safe('CREDENTIAL_CONFLICT'));
    assert.deepEqual(vault.calls.slice(before).map(call => call.options.method), ['GET', 'GET']);
    assert.equal(vault.current, 1);
    assert.equal(vault.destroyed.size, 0);
  });
});

test('destroy failure stays an error and a later cleanup retries idempotent version destruction', async () => {
  const vault = vaultFixture(); await provider(vault.fetchImpl).put(input);
  let failDestroy = true;
  const p = provider(async (url, options) => {
    if (new URL(url).pathname.includes('/destroy/') && failDestroy) {
      failDestroy = false;
      const response = await vault.fetchImpl(url, options); await response.body?.cancel();
      throw Error(`${SECRET} sensitive-response`); // Server destroyed v1, acknowledgement is unknown.
    }
    return vault.fetchImpl(url, options);
  });
  await assert.rejects(p.destroy({ credentialRef }), safe('CREDENTIAL_UNAVAILABLE'));
  assert.deepEqual(vault.versions.get(2), { operationId, generation, revoked: true });
  assert.equal(vault.destroyed.has(1), true);
  const before = vault.calls.length;
  await p.destroy({ credentialRef });
  assert.deepEqual(vault.calls.slice(before).map(call => [call.options.method, call.route]), [
    ['GET', `metadata/${path}`], ['GET', `data/${path}`], ['POST', `destroy/${path}`]
  ]);
  assert.equal(vault.current, 2);
});

test('cleanup never treats auth/network failure as absent or retries an unconfirmed write', async t => {
  for (const stage of ['metadata-auth', 'metadata-network', 'data-missing', 'write-auth', 'write-network']) await t.test(stage, async () => {
    const vault = vaultFixture(); await provider(vault.fetchImpl).put(input);
    let failed = false, writes = 0;
    const p = provider(async (url, options) => {
      const route = new URL(url).pathname;
      if (options.method === 'POST') writes++;
      if (!failed && (stage.startsWith('metadata') && route.includes('/metadata/') ||
          stage === 'data-missing' && route.includes('/data/') || stage.startsWith('write') && options.method === 'POST')) {
        failed = true;
        if (stage.endsWith('network')) throw Error(SECRET);
        return json({}, stage === 'data-missing' ? 404 : 403);
      }
      return vault.fetchImpl(url, options);
    });
    await assert.rejects(p.destroy({ credentialRef }), safe('CREDENTIAL_UNAVAILABLE'));
    assert.equal(writes, stage.startsWith('write') ? 1 : 0);
    assert.equal(vault.current, 1);
    assert.equal(vault.destroyed.size, 0);
  });
});

test('cleanup CAS conflict rereads are bounded and cannot claim successful closure', async () => {
  const vault = vaultFixture(); await provider(vault.fetchImpl).put(input);
  let writes = 0;
  const p = provider(async (url, options) => {
    if (options.method === 'POST') { writes++; return json({}, 400); }
    return vault.fetchImpl(url, options);
  });
  await assert.rejects(p.destroy({ credentialRef }), safe('CREDENTIAL_CONFLICT'));
  assert.equal(writes, 3);
  assert.equal(vault.current, 1);
  assert.equal(vault.destroyed.size, 0);
});

test('cleanup cannot accept a forged successful acknowledgement without a matching durable tombstone', async () => {
  const vault = vaultFixture(); await provider(vault.fetchImpl).put(input);
  let writes = 0;
  const p = provider(async (url, options) => {
    if (options.method === 'POST') { writes++; return json({ data: { ...metadata, version: 2 } }); }
    return vault.fetchImpl(url, options);
  });
  await assert.rejects(p.destroy({ credentialRef }), safe('CREDENTIAL_UNAVAILABLE'));
  assert.equal(writes, 1);
  assert.equal(vault.current, 1);
  assert.equal(vault.destroyed.size, 0);
});

test('cleanup aborts every stage without claiming completion, and late server processing remains retryable', async t => {
  for (const stage of ['metadata', 'original-read', 'tombstone-write', 'destroy']) await t.test(stage, async () => {
    const vault = vaultFixture(); await provider(vault.fetchImpl).put(input);
    const entered = deferred(), release = deferred(), processed = deferred(), controller = new AbortController();
    let held = false;
    const p = provider(async (url, options) => {
      const route = new URL(url).pathname;
      const match = stage === 'metadata' && route.includes('/metadata/') ||
        stage === 'original-read' && options.method === 'GET' && route.includes('/data/') ||
        stage === 'tombstone-write' && options.method === 'POST' && route.includes('/data/') ||
        stage === 'destroy' && route.includes('/destroy/');
      if (!held && match) {
        held = true; entered.resolve(); await release.promise;
        const response = await vault.fetchImpl(url, options); processed.resolve(); return response;
      }
      return vault.fetchImpl(url, options);
    });
    const pending = p.destroy({ credentialRef, signal: controller.signal });
    const rejection = assert.rejects(pending, safe('ABORT_ERR'));
    await entered.promise; controller.abort(); await rejection;
    const before = vault.calls.length;
    release.resolve(); await processed.promise; await tick();
    assert.equal(vault.calls.length, before + 1, 'only the already-dispatched late request may execute');
    await provider(vault.fetchImpl).destroy({ credentialRef });
    assert.equal(vault.current, 2);
    assert.equal(vault.destroyed.has(1), true);
    assert.deepEqual(vault.versions.get(2), { operationId, generation, revoked: true });
  });
});

test('explicit scoped readiness probe distinguishes absent generation from forbidden/sealed/network and refreshes tokens', async () => {
  let mode=404,tokens=0;const requests=[];
  const p=provider(async (url,options)=>{requests.push({url,options});if(mode==='network')throw Error(SECRET);return json({},mode);},
    {tokenProvider:async()=>`${BAO_TOKEN}-${++tokens}`});
  assert.equal(p.status().ready,false);assert.equal(requests.length,0);
  const first=await p.probe();assert.equal(first.ready,true);assert(Number.isSafeInteger(first.verifiedAt));assert.equal(first.code,null);
  assert.equal(requests[0].url,`https://bao.example.test/v1/openbot/metadata/owners/owner_1/connections/ac_${'0'.repeat(32)}/${'0'.repeat(32)}`);
  assert.equal(requests[0].options.method,'GET');assert.equal(requests[0].options.body,undefined);
  for(const rejected of [403,503,'network']){mode=rejected;await assert.rejects(p.probe(),safe('CREDENTIAL_UNAVAILABLE'));assert.equal(p.status().ready,false);assert.equal(p.status().verifiedAt,first.verifiedAt);assert.equal(p.status().code,'CREDENTIAL_UNAVAILABLE');}
  mode=404;assert.equal((await p.probe()).ready,true);assert.equal(tokens,5);
  assert(!JSON.stringify(p.status()).includes('owners/'));assert(!JSON.stringify(p.status()).includes(BAO_TOKEN));
});

test('missing token and bounded hanging readiness transport cannot report ready',async()=>{
  let fetches=0;const missing=provider(async()=>{fetches++;return json({},404);},{tokenProvider:async()=>{throw Error(BAO_TOKEN);}});
  await assert.rejects(missing.probe(),safe('CREDENTIAL_UNAVAILABLE'));assert.equal(fetches,0);assert.equal(missing.status().ready,false);
  const hanging=provider(()=>new Promise(()=>{}),{timeoutMs:10});await assert.rejects(hanging.probe(),safe('CREDENTIAL_UNAVAILABLE'));assert.equal(hanging.status().ready,false);
});


test('a transport/auth failure after a successful probe suspends the cached backend observation',async()=>{
  let mode=404;const p=provider(async()=>json({},mode));await p.probe();assert.equal(p.status().ready,true);
  mode=403;await assert.rejects(p.read({credentialRef}),safe('CREDENTIAL_UNAVAILABLE'));assert.equal(p.status().ready,false);assert.equal(p.status().code,'CREDENTIAL_UNAVAILABLE');
});
