'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AppAuthorizationService } = require('../src/app-authorizations');

const TOKEN = 'owned_fault_canary_not_a_real_github_token';
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obaf-'));
  const gate = deferred(), entered = [], signals = [];
  const provider = {
    async identify() { return { id: '101', login: 'owned-user' }; },
    async execute({ signal }) { signals.push(signal); entered.shift()?.resolve(signal); return gate.promise; }
  };
  const make = () => new AppAuthorizationService({ dir, passphrase: 'synthetic-fault-passphrase',
    getBot: id => ['alpha', 'beta'].includes(id) ? { id } : null, providers: { github: provider } });
  const service = make();
  t.after(async () => { gate.resolve({ secret: TOKEN }); await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const cid = (await service.importConnection({ providerId: 'github', accessToken: TOKEN })).connection.id;
  for (const botId of ['alpha', 'beta']) service.grant({ connectionId: cid, botId, actions: ['github.profile.read'] });
  async function begin(botId) {
    const ready = deferred(); entered.push(ready);
    const result = service.call({ connectionId: cid, botId, action: 'github.profile.read' }).then(
      value => ({ value }), error => ({ error }));
    return { signal: await ready.promise, result };
  }
  return { service, make, cid, gate, signals, begin };
}
const fault = error => error.code === 'AUTH_STORE_UNAVAILABLE' && !error.message.includes(TOKEN);

for (const operation of ['revoke', 'disconnect']) for (const timing of ['before-commit', 'after-commit']) {
  test(`${operation} ${timing} failure immediately aborts every call and never returns success`, async t => {
    const f = await fixture(t), a = await f.begin('alpha'), b = await f.begin('beta');
    const commit = f.service.store.commit.bind(f.service.store);
    f.service.store.commit = next => {
      // The affected request must be stopped before persistence starts.
      assert.equal(a.signal.aborted, true);
      if (operation === 'disconnect') assert.equal(b.signal.aborted, true);
      if (timing === 'after-commit') commit(next);
      throw new Error(TOKEN);
    };
    assert.throws(() => operation === 'revoke'
      ? f.service.revokeGrant({ connectionId: f.cid, botId: 'alpha' })
      : f.service.disconnect({ connectionId: f.cid }), fault);
    assert.equal(b.signal.aborted, true);
    assert.equal(f.service.status().ready, false);
    await assert.rejects(f.service.call({ connectionId: f.cid, botId: 'beta', action: 'github.profile.read' }), fault);
    f.gate.resolve({ secret: TOKEN });
    for (const call of [a, b]) {
      const { error, value } = await call.result;
      assert.equal(value, undefined); assert.equal(error.code, 'ABORT_ERR'); assert(!error.message.includes(TOKEN));
    }
    assert.equal(f.signals.length, 2, 'failure must never replay an outbound call');
    f.service.store.commit = commit;
    if (timing === 'after-commit') {
      const next = f.make(); t.after(() => next.close());
      await assert.rejects(next.call({ connectionId: f.cid, botId: 'alpha', action: 'github.profile.read' }),
        error => error.code === 'APP_ACTION_DENIED');
    }
  });
}

test('abort listener cannot re-enter a grant while revocation is being persisted', async t => {
  const f = await fixture(t), a = await f.begin('alpha');
  let reentrant;
  a.signal.addEventListener('abort', () => {
    reentrant = f.service.call({ connectionId: f.cid, botId: 'alpha', action: 'github.profile.read' })
      .then(value => ({ value }), error => ({ error }));
  }, { once: true });
  assert.equal(f.service.revokeGrant({ connectionId: f.cid, botId: 'alpha' }).ok, true);
  assert.equal((await reentrant).error.code, 'APP_ACTION_DENIED');
  assert.equal(f.signals.length, 1);
  assert.equal(f.service.listForBot({ botId: 'alpha' }).connections.length, 0);
  assert.equal(f.service.listForBot({ botId: 'beta' }).connections.length, 1);
  f.gate.resolve({ secret: TOKEN });
  assert.equal((await a.result).error.code, 'ABORT_ERR');
});

test('newly observed store fault aborts existing provider requests before refusing new work', async t => {
  const f = await fixture(t), a = await f.begin('alpha');
  f.service.store.status = () => ({ ready: false, fault: true });
  assert.throws(() => f.service.listForBot({ botId: 'beta' }), fault);
  assert.equal(a.signal.aborted, true);
  f.gate.resolve({ secret: TOKEN });
  assert.equal((await a.result).error.code, 'ABORT_ERR');
});

for (const operation of ['revoke', 'disconnect']) test(`${operation} blocks a synchronous regrant from its abort listener`, async t => {
  const f = await fixture(t), a = await f.begin('alpha');
  let reentrant;
  a.signal.addEventListener('abort', () => {
    assert.throws(() => f.service.grant({ connectionId: f.cid, botId: 'alpha', actions: ['github.profile.read'] }),
      error => error.code === 'AUTH_MUTATION_BUSY');
    reentrant = f.service.call({ connectionId: f.cid, botId: 'alpha', action: 'github.profile.read' })
      .then(value => ({ value }), error => ({ error }));
  }, { once: true });
  const result = operation === 'revoke' ? f.service.revokeGrant({ connectionId: f.cid, botId: 'alpha' })
    : f.service.disconnect({ connectionId: f.cid });
  assert.equal(result.ok, true);
  assert.equal((await reentrant).error.code, 'APP_ACTION_DENIED');
  assert.equal(f.signals.length, 1, 'no outbound call may start during the revocation');
  f.gate.resolve({ secret: TOKEN });
  assert.equal((await a.result).error.code, 'ABORT_ERR');
});

test('status observation of store fault also cancels in-flight work', async t => {
  const f = await fixture(t), a = await f.begin('alpha');
  f.service.store.status = () => ({ ready: false, fault: true });
  assert.equal(f.service.status().ready, false);
  assert.equal(a.signal.aborted, true);
  f.gate.resolve({ secret: TOKEN });
  assert.equal((await a.result).error.code, 'ABORT_ERR');
});
