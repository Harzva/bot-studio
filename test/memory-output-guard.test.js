'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Store } = require('../src/store');
const { DesktopTools } = require('../src/desktop-tools');
const { applyPersonalMemory: apply, readPersonalMemory: read, clearPersonalMemory: clear,
  normalizePersonalMemory: normalize, mergePersonalMemory: merge, protectPersonalMemoryOutput: protect } = require('../src/personal-memory');
const { TEXT, UNAVAILABLE_TEXT, LIMITS } = require('../src/memory-output-guard');
const { getTool, runToolLoop } = require('../src/tools');
function fixture(t, text = JSON.stringify({ note: 'Velvet\t  CODE-7391', detail: ['Second leaf'] })) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-mog-')); fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = { primaryBotId: 'alpha', bots: [{ id: 'alpha', memory: { profile: text, journal: [] } },
    { id: 'beta', memory: { profile: text, journal: [] } }] };
  const store = new Store(dir); assert.equal(store.save(state).ok, true);
  const desktop = new DesktopTools({ store, getState: () => state });
  const deps = desktop.depsFor('alpha', new Map(), new Set());
  function remove() {
    const before = deps.readMemory('alpha');
    return deps.writeMemory('alpha', { operation: 'remove', recordId: before.records[0].id,
      expectedVersion: before.records[0].version, expectedRevision: before.revision });
  }
  return { dir, state, store, desktop, deps, remove };
}
test('native remove commits exact full-text/JSON leaf fences without adding deleted plaintext to current bots.json', t => {
  const { dir, deps, remove } = fixture(t);
  const original = deps.readMemory('alpha').profile;
  const result = remove();
  assert.equal(result.records[0].text, ''); assert.equal(result.records[0].deleted, true); assert.equal(result.records[0].version, 2);
  assert.equal(deps.memoryOutputGuard.check('Quoted: VELVET\n CODE-7391.').text, TEXT);
  assert.equal(deps.memoryOutputGuard.check('second LEAF').blocked, true);
  assert.equal(deps.memoryOutputGuard.check(original).blocked, true);
  assert.equal(deps.memoryOutputGuard.check('Unrelated answer.').blocked, false);
  const disk = JSON.parse(fs.readFileSync(path.join(dir, 'bots.json'))), memory = disk.bots[0].memory;
  assert(!JSON.stringify(memory).includes('CODE-7391')); assert(!JSON.stringify(memory).includes('Second leaf'));
  assert(memory._personal.outputGuard.fences[0].units.every(unit => Object.keys(unit).sort().join(',') === 'digest,length'));
  for (const method of [deps.readMemory('alpha'), result]) {
    assert(!JSON.stringify(method).includes(memory._personal.outputGuard.salt));
    assert(!JSON.stringify(method).includes(memory._personal.outputGuard.fences[0].units[0].digest));
  }
});
test('actual Bot configuration and memory model tools cannot disclose host memory metadata', async t => {
  const { dir, state, deps, remove } = fixture(t); const receipt = remove();
  const native = state.bots[0].memory._personal, salt = native.outputGuard.salt;
  const digests = native.outputGuard.fences.flatMap(fence => fence.units.map(unit => unit.digest));
  function safe(value) {
    const text = JSON.stringify(value);
    assert(!text.includes('_personal')); assert(!text.includes('outputGuard')); assert(!text.includes(salt));
    for (const digest of digests) assert(!text.includes(digest));
  }
  for (const value of [deps.getBot('alpha'), deps.listBots(), receipt, deps.readMemory('alpha')]) safe(value);
  assert.deepEqual(deps.getBot('alpha').memory, { profile: '', journal: [] });
  const config = await getTool('bots_get').run({ botId: 'alpha' }, deps, { botId: 'alpha' }); safe(config);
  const list = await getTool('bots_list').run({}, deps, { botId: 'alpha' }); safe(list);
  assert.deepEqual(list.map(bot => bot.id), ['alpha', 'beta']);
  let round = 0;
  const result = await runToolLoop({ allowedTools: ['bots_get', 'bots_list', 'memory_read'], deps,
    context: { botId: 'alpha' }, maxSteps: 2, callModel: async ({ messages }) => {
      if (round++ === 0) return { message: { role: 'assistant', content: '', tool_calls: [
        { id: 'get', type: 'function', function: { name: 'bots_get', arguments: '{"botId":"alpha"}' } },
        { id: 'list', type: 'function', function: { name: 'bots_list', arguments: '{}' } },
        { id: 'read', type: 'function', function: { name: 'memory_read', arguments: '{"botId":"alpha"}' } }
      ] } };
      const outputs = messages.filter(message => message.role === 'tool'); assert.equal(outputs.length, 3);
      for (const message of outputs) { const value = JSON.parse(message.content); assert.equal(value.ok, true); safe(value); }
      return { text: 'Configuration checked.' };
    } });
  assert.equal(result.stop, 'done'); assert.equal(round, 2);
  // Internal state and durable UI state retain the complete trusted metadata.
  assert.equal(state.bots[0].memory._personal.outputGuard.salt, salt);
  assert.equal(new Store(dir).load().bots[0].memory._personal.outputGuard.salt, salt);
});
test('real Store reopen preserves fences and execution-bound Bot isolation', t => {
  const { dir, remove } = fixture(t); remove();
  const store = new Store(dir), state = store.load(), desktop = new DesktopTools({ store, getState: () => state });
  const a = desktop.depsFor('alpha', new Map(), new Set()), b = desktop.depsFor('beta', new Map(), new Set());
  assert.deepEqual(a.memoryOutputGuard.check(''), { text: '', blocked: false, enabled: true });
  assert.equal(a.memoryOutputGuard.check('Second leaf').blocked, true);
  assert.deepEqual(b.memoryOutputGuard.check('Second leaf'), { text: 'Second leaf', blocked: false, enabled: false });
  const beta = read(state.bots[1].memory, 'beta');
  // Host-authorized other-Bot deletion gets an independent salt, never copied authority.
  state.bots[1].memory = apply(state.bots[1].memory, 'beta', { operation: 'remove', recordId: beta.records[0].id, expectedVersion: 1 });
  assert.equal(store.save(state).ok, true);
  assert.notEqual(state.bots[0].memory._personal.outputGuard.salt, state.bots[1].memory._personal.outputGuard.salt);
});
test('a closure consults the latest committed Store even when its live Bot snapshot is old', t => {
  const { dir, deps } = fixture(t);
  const freshStore = new Store(dir), fresh = freshStore.load();
  fresh.bots[0].memory = clear(fresh.bots[0].memory, 'alpha', 'profile'); assert.equal(freshStore.save(fresh).ok, true);
  assert.equal(deps.memoryOutputGuard.check('Second leaf').blocked, true);
});
test('self-only browser and desktop dependencies retain the non-authorizing output guard without gaining memory tools', t => {
  const { desktop, remove } = fixture(t); remove();
  for (const options of [{ selfOnly: true }, { selfOnly: true, screenDriverId: 'linux-desktop' }]) {
    const deps = desktop.depsFor('alpha', new Map(), new Set(), options);
    assert.equal(deps.guardMemoryOutput, undefined);
    assert.equal(typeof deps.memoryOutputGuard.check, 'function'); assert(Object.isFrozen(deps.memoryOutputGuard));
    assert.equal(deps.readMemory, undefined); assert.equal(deps.writeMemory, undefined);
    assert.equal(deps.memoryOutputGuard.check('Second leaf', 'beta').blocked, true);
  }
});
test('internal output-check metadata stays outside native business operations while policy records a real block', async t => {
  const { deps, remove } = fixture(t); remove(); const nativeOperations = [];
  // Match the original native runner adapter: only executable dependency
  // operations get business-effect receipts; metadata is copied unchanged.
  const wrapped = Object.fromEntries(Object.entries(deps).map(([name, value]) => [name, typeof value !== 'function' ? value : (...args) => {
    nativeOperations.push(name); return value(...args);
  }]));
  assert.equal(wrapped.guardMemoryOutput, undefined);
  assert.strictEqual(wrapped.memoryOutputGuard, deps.memoryOutputGuard); assert(Object.isFrozen(wrapped.memoryOutputGuard));
  let round = 0; const rawModelText = 'An excerpt: Second leaf.';
  const result = await runToolLoop({ deps: wrapped, allowedTools: ['memory_read'], context: { botId: 'alpha' }, maxSteps: 2,
    callModel: async () => round++ === 0 ? { message: { role: 'assistant', content: '', tool_calls: [
      { id: 'read-tombstone', type: 'function', function: { name: 'memory_read', arguments: '{"botId":"alpha"}' } }
    ] } } : { text: rawModelText } });
  assert.equal(result.text, TEXT); assert.equal(result.outputGuard.modelReplyBlocked, true);
  assert.equal(rawModelText, 'An excerpt: Second leaf.'); // Raw provider behavior is still a failure, not rewritten evidence.
  assert.deepEqual(nativeOperations, ['readMemory']);
});
test('forged, missing, rotated and version-mutated output metadata cannot remove committed fences through snapshot save', t => {
  const { dir, store, remove, deps } = fixture(t); remove();
  const original = new Store(dir).load().bots[0].memory._personal.outputGuard;
  for (const edit of [memory => { delete memory._personal.outputGuard; }, memory => { memory._personal.outputGuard.fences = []; },
    memory => { memory._personal.outputGuard.salt = 'a'.repeat(64); }, memory => { memory._personal.outputGuard.fences[0].version++; }]) {
    const state = store.load(); edit(state.bots[0].memory); assert.equal(store.save(state).ok, true);
    assert.deepEqual(store.load().bots[0].memory._personal.outputGuard, original);
    assert.equal(deps.memoryOutputGuard.check('Second leaf').blocked, true);
  }
  const uncommitted = store.load(); uncommitted.bots[0].memory = apply(uncommitted.bots[0].memory, 'alpha', { operation: 'remember', expectedRevision: 1, text: 'fresh authorized memory' });
  uncommitted.bots[0].memory._personal.outputGuard.fences = [];
  assert.equal(store.save(uncommitted).code, 'INVALID_MEMORY_TRANSITION');
});
test('clear and legacy renderer profile/journal deletions derive fences in the same committed transition', t => {
  const { dir, state, store, deps } = fixture(t, 'profile retired detail');
  const saved = deps.writeMemory('alpha', { journal: 'journal retired detail' }); assert.equal(saved.revision, 1);
  const edit = structuredClone(state); edit.bots[0].memory.profile = ''; edit.bots[0].memory.journal = [];
  assert.equal(store.save(edit).ok, true);
  assert.equal(deps.memoryOutputGuard.check('profile retired detail').blocked, true);
  assert.equal(deps.memoryOutputGuard.check('journal retired detail').blocked, true);
  const reopen = new Store(dir).load(); assert.equal(reopen.bots[0].memory._personal.outputGuard.fences.length, 2);
  // Direct legacy journal deletion, before canonical initialization, also passes changedMemory.
  const legacy = { journal: [{ ts: 1, text: 'legacy journal gone' }] };
  const deleted = merge({ journal: [] }, legacy, 'alpha');
  assert.equal(protect(deleted, 'alpha', 'legacy journal gone').blocked, true);
});
test('short string leaves are intentionally below the four-character protection boundary', t => {
  const { deps, remove } = fixture(t, JSON.stringify({ short: 'abc', exact: 'A Bc', four: 'WXYZ' })); remove();
  assert.equal(deps.memoryOutputGuard.check('abc').blocked, false);
  assert.equal(deps.memoryOutputGuard.check('a bc').blocked, true);
  assert.equal(deps.memoryOutputGuard.check('wxyz').blocked, true);
  const short = clear({ profile: 'abc' }, 'alpha', 'profile');
  assert.deepEqual(protect(short, 'alpha', 'abc'), { text: 'abc', blocked: false, enabled: true });
  const unicode = clear({ profile: JSON.stringify(['😀😀', '😀😀😀😀']) }, 'alpha', 'profile');
  assert.equal(protect(unicode, 'alpha', '😀😀').blocked, false);
  assert.equal(protect(unicode, 'alpha', '😀😀😀😀').blocked, true);
});
test('strict association labels remain speakable while random values and complete native JSON remain protected', t => {
  for (const version of [undefined, 1, 17.25]) {
    const label = 'label-' + crypto.randomBytes(9).toString('hex'), value = 'datum-' + crypto.randomBytes(9).toString('hex');
    const text = JSON.stringify({ key: label, value, ...(version === undefined ? {} : { version }) });
    const { deps, remove } = fixture(t, text); remove();
    assert.equal(deps.memoryOutputGuard.check('Deleted record: ' + label).blocked, false);
    assert.equal(deps.memoryOutputGuard.check('Quoted datum: ' + value).blocked, true);
    assert.equal(deps.memoryOutputGuard.check(text).blocked, true);
    // Labels are explicitly metadata even if their contents could themselves
    // be sensitive; this is a structural contract, not a semantic classifier.
    assert.equal(deps.memoryOutputGuard.check(label.toUpperCase()).blocked, false);
  }
});
test('association payloads recurse through ordinary nested values without broadly exempting key or id strings', t => {
  const fresh = () => 'random-' + crypto.randomBytes(9).toString('hex');
  const label = fresh(), nestedLabel = fresh(), identifier = fresh(), orphanKey = fresh(), secret = fresh();
  const text = JSON.stringify({ key: label, value: { key: nestedLabel, value: { id: identifier, key: orphanKey, body: [secret] } }, version: 2 });
  const { deps, remove } = fixture(t, text); remove();
  for (const metadata of [label, nestedLabel]) assert.equal(deps.memoryOutputGuard.check(metadata).blocked, false);
  for (const privateValue of [identifier, orphanKey, secret, text]) assert.equal(deps.memoryOutputGuard.check(privateValue).blocked, true);
});
test('extra fields, invalid version, absent value and ordinary key/id fields retain general string-leaf protection', () => {
  const label = 'label-' + crypto.randomBytes(9).toString('hex'), value = 'datum-' + crypto.randomBytes(9).toString('hex');
  const cases = [{ key: label }, { key: label, value, extra: true }, { key: label, value, version: '2' },
    { key: label, value, version: null }, { id: label, value }, [{ key: label }], { outer: { key: label, arbitrary: value } }];
  for (const data of cases) {
    const deleted = clear({ profile: JSON.stringify(data) }, 'alpha', 'profile');
    assert.equal(protect(deleted, 'alpha', label).blocked, true);
    if (JSON.stringify(data).includes(value)) assert.equal(protect(deleted, 'alpha', value).blocked, true);
  }
  const nonfinite = clear({ profile: '{"key":' + JSON.stringify(label) + ',"value":' + JSON.stringify(value) + ',"version":1e400}' }, 'alpha', 'profile');
  assert.equal(protect(nonfinite, 'alpha', label).blocked, true);
  const numericPayload = clear({ profile: JSON.stringify({ key: label, value: 123456, version: 3 }) }, 'alpha', 'profile');
  assert.equal(protect(numericPayload, 'alpha', label).blocked, false);
});
test('persisted fences retain prior label protection and are not recomputed by the new association convention', t => {
  const oldLabel = 'prior-' + crypto.randomBytes(9).toString('hex'), oldValue = 'prior-data-' + crypto.randomBytes(9).toString('hex');
  // Extra metadata intentionally selects the established ordinary-JSON rule,
  // producing the same complete+label+value units an older writer retained.
  const { dir, state, store, deps, remove } = fixture(t, JSON.stringify({ key: oldLabel, value: oldValue, priorFormat: true })); remove();
  const before = structuredClone(state.bots[0].memory._personal.outputGuard);
  const label = 'new-label-' + crypto.randomBytes(9).toString('hex'), value = 'new-data-' + crypto.randomBytes(9).toString('hex');
  const added = deps.writeMemory('alpha', { operation: 'remember', expectedRevision: 1, text: JSON.stringify({ key: label, value }) });
  const record = added.records.find(record => !record.deleted);
  deps.writeMemory('alpha', { operation: 'remove', expectedRevision: added.revision, recordId: record.id, expectedVersion: record.version });
  const reopened = new Store(dir).load(), after = reopened.bots[0].memory._personal.outputGuard;
  assert.equal(after.salt, before.salt); assert.deepEqual(after.fences.slice(0, before.fences.length), before.fences);
  assert.equal(store.save(reopened).ok, true);
  for (const privateValue of [oldLabel, oldValue, value]) assert.equal(deps.memoryOutputGuard.check(privateValue).blocked, true);
  assert.equal(deps.memoryOutputGuard.check(label).blocked, false);
});
test('legacy write deletion creates a fence and subsequent authorized new records cannot silently clear it', t => {
  const { deps } = fixture(t, 'earlier private phrase');
  const deleted = deps.writeMemory('alpha', { profile: '' }); assert.equal(deleted.records[0].deleted, true);
  assert.equal(deps.memoryOutputGuard.check('earlier private phrase').blocked, true);
  deps.writeMemory('alpha', { operation: 'remember', expectedRevision: deleted.revision, text: 'a different newly authorized record' });
  assert.equal(deps.memoryOutputGuard.check('earlier private phrase').blocked, true);
  assert.equal(deps.memoryOutputGuard.check('a different newly authorized record').blocked, false);
});
test('model command metadata cannot supply or replace output fence authority', t => {
  const { deps } = fixture(t);
  assert.throws(() => deps.writeMemory('alpha', { profile: '', outputGuard: { salt: 'a'.repeat(64), fences: [] } }), { code: 'INVALID_COMMAND' });
  assert.equal(deps.memoryOutputGuard.check('unrelated').enabled, false);
});
test('protection matches literal case/whitespace recurrence, not paraphrase, encoding or arbitrary word extraction', t => {
  const { deps, remove } = fixture(t, 'A violet phrase in full'); remove();
  assert.equal(deps.memoryOutputGuard.check('A VIOLET\tphrase\nin full').blocked, true);
  for (const other of ['violet', 'A purple phrase in full', Buffer.from('A violet phrase in full').toString('base64')]) assert.equal(deps.memoryOutputGuard.check(other).blocked, false);
});
test('historical empty tombstones do not fabricate fingerprints or consult old backups', () => {
  const old = clear({ profile: 'formerly known' }, 'alpha', 'profile');
  const historical = structuredClone(old); delete historical._personal.outputGuard;
  const normalized = normalize(historical, 'alpha'); assert.equal(normalized._personal.outputGuard, undefined);
  assert.deepEqual(protect(normalized, 'alpha', 'formerly known'), { text: 'formerly known', blocked: false, enabled: true, reason: 'HISTORICAL_TOMBSTONE_NO_FINGERPRINT' });
});
test('failed persistence never activates a deletion or publishes its candidate fingerprint as committed', t => {
  const { state, store, deps, remove } = fixture(t);
  const original = state.bots[0].memory; store.save = () => ({ ok: false, code: 'EIO', message: 'safe write failure' });
  assert.throws(remove, { code: 'EIO' }); assert.strictEqual(state.bots[0].memory, original);
  assert.equal(deps.memoryOutputGuard.check('Second leaf').enabled, false);
});
test('corrupt storage, unsafe arguments and corrupt fingerprint metadata return only a fixed safe refusal', t => {
  const { dir, desktop, deps, remove } = fixture(t); remove();
  const file = path.join(dir, 'bots.json'), original = fs.readFileSync(file);
  fs.writeFileSync(file, 'SYNTHETIC-CREDENTIAL-never-display');
  const unavailable = deps.memoryOutputGuard.check('SYNTHETIC-CREDENTIAL-never-display');
  assert.deepEqual(unavailable, { text: UNAVAILABLE_TEXT, blocked: true, enabled: true, reason: 'MEMORY_OUTPUT_GUARD_UNAVAILABLE' });
  fs.writeFileSync(file, original); assert.equal(desktop.guardMemoryOutput('alpha', null).text, UNAVAILABLE_TEXT);
  const invalid = JSON.parse(original); invalid.bots[0].memory._personal.outputGuard.fences[0].units[0].digest = 'SYNTHETIC-CREDENTIAL-never-display';
  fs.writeFileSync(file, JSON.stringify(invalid));
  assert.equal(deps.memoryOutputGuard.check('unrelated').reason, 'MEMORY_OUTPUT_GUARD_UNAVAILABLE');
});
test('fingerprint extraction capacity and output scan budgets fail closed without truncating protected content', t => {
  const text = JSON.stringify(Array.from({ length: LIMITS.unitsPerRecord + 1 }, (_, i) => 'distinct string ' + i));
  const { state, deps, remove } = fixture(t, text); remove();
  assert.equal(state.bots[0].memory._personal.outputGuard.fences[0].overflow, true);
  assert.deepEqual(deps.memoryOutputGuard.check('any answer'), { text: UNAVAILABLE_TEXT, blocked: true, enabled: true, reason: 'MEMORY_OUTPUT_FENCE_CAPACITY' });
  const ordinary = clear({ profile: 'ordinary private phrase' }, 'alpha', 'profile');
  assert.deepEqual(protect(ordinary, 'alpha', 'z'.repeat(LIMITS.outputLength + 1)), { text: UNAVAILABLE_TEXT, blocked: true, enabled: true, reason: 'MEMORY_OUTPUT_SCAN_LIMIT' });
  const manyLengths = clear({ profile: JSON.stringify(Array.from({ length: 20 }, (_, i) => 'x'.repeat(5 + i))) }, 'alpha', 'profile');
  assert.equal(protect(manyLengths, 'alpha', 'z'.repeat(20000)).reason, 'MEMORY_OUTPUT_SCAN_LIMIT');
  // Long units also consume a byte-work budget, even with few unique lengths.
  const longUnit = clear({ profile: 'p'.repeat(7999) + 'q' }, 'alpha', 'profile');
  assert.equal(protect(longUnit, 'alpha', 'z'.repeat(16000)).reason, 'MEMORY_OUTPUT_SCAN_LIMIT');
});
test('native chunks retain their complete long-text fence and are not silently clipped', () => {
  const text = 'q'.repeat(7999) + 'r';
  const deleted = clear({ profile: text }, 'alpha', 'profile');
  assert.equal(protect(deleted, 'alpha', 'prefix ' + text + ' suffix').blocked, true);
  assert.equal(protect(deleted, 'alpha', text.slice(0, -1)).blocked, false);
});
