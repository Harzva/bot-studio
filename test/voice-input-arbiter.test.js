'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { VoiceInputArbiter } = require('../src/voice-input-arbiter');
const scope = (botId = 'bot-a', endpointId = 'phone:a', ownerId = 'connection:a') => ({ botId, endpointId, ownerId });
const proof = { executor:'confirmed', hostQueues:'confirmed', endpoint:'host-drained' };

test('Bot and physical endpoint exclusion are atomic and independent', () => {
  const a = new VoiceInputArbiter(), first = a.reserve(scope());
  assert.throws(() => a.reserve(scope('bot-a','esp:one','esp-owner')), {code:'VOICE_INPUT_BUSY'});
  assert.throws(() => a.reserve(scope('bot-b','phone:a','other-connection')), {code:'VOICE_INPUT_BUSY'});
  const other = a.reserve(scope('bot-b','esp:one','esp-owner'));
  assert.equal(a.snapshot().count,2);
  assert.deepEqual(a.release(first,proof), {released:true,domain:'host',devicePlayback:'unknown',endpointReport:'host-drained'});
  a.release(other,proof); assert.equal(a.snapshot().count,0);
});

test('same owner ID, serialized or fabricated handles do not convey ownership', () => {
  const a = new VoiceInputArbiter(), handle = a.reserve(scope());
  assert.throws(() => a.reserve(scope()), {code:'VOICE_INPUT_BUSY'});
  for (const fake of [{}, JSON.parse(JSON.stringify(handle)), Object.freeze(Object.create(null))])
    assert.throws(() => a.release(fake,proof), {code:'VOICE_INPUT_NOT_OWNED'});
  a.release(handle,proof);
  const replacement = a.reserve(scope());
  assert.throws(() => a.release(handle,proof), {code:'VOICE_INPUT_NOT_OWNED'});
  assert.equal(a.snapshot().count,1); a.release(replacement,proof);
});

test('unknown cleanup stays blocked until the exact owner supplies complete host proof', () => {
  const a = new VoiceInputArbiter(), handle = a.reserve(scope());
  for (const value of [undefined, {...proof,executor:'unknown'}, {...proof,hostQueues:'unknown'}, {...proof,endpoint:'confirmed'}])
    assert.throws(() => a.release(handle,value), {code:'VOICE_INPUT_CLEANUP_UNCONFIRMED'});
  assert.equal(a.snapshot().reservations[0].state,'blocked');
  assert.throws(() => a.reserve(scope('bot-b')), {code:'VOICE_INPUT_BUSY'});
  a.markBlocked(handle,'PRIVATE token'); assert.equal(a.snapshot().reservations[0].code,'VOICE_INPUT_CLEANUP_UNCONFIRMED');
  a.release(handle,proof); assert.equal(a.snapshot().count,0);
});

test('snapshots are deep immutable copies without release handles or physical playback claims', () => {
  const a = new VoiceInputArbiter(), handle = a.reserve(scope()), snapshot = a.snapshot();
  assert(Object.isFrozen(snapshot)); assert(Object.isFrozen(snapshot.reservations)); assert(Object.isFrozen(snapshot.reservations[0]));
  assert.equal(snapshot.devicePlayback,'unknown'); assert(!JSON.stringify(snapshot).includes('handle'));assert(!JSON.stringify(snapshot).includes('connection:a'));
  assert.throws(() => { snapshot.reservations[0].botId = 'changed'; });
  a.markBlocked(handle,'TEST_UNKNOWN'); assert.equal(snapshot.reservations[0].state,'held');
  assert.deepEqual(a.release(handle,{...proof,endpoint:'playback-ended'}), {released:true,domain:'host',devicePlayback:'unknown',endpointReport:'playback-ended'});
});

test('bounded records and invalid scopes fail without partial reservations', () => {
  for (const maxRecords of [0,101,Infinity,1.5]) assert.throws(() => new VoiceInputArbiter({maxRecords}), {code:'VOICE_INPUT_LIMIT_INVALID'});
  const a = new VoiceInputArbiter({maxRecords:2});
  for (const bad of [scope(' bot-a'),scope('constructor'),scope('bot:a'),scope('bot-a',''),scope('bot-a','phone:a','x'.repeat(201))])
    assert.throws(() => a.reserve(bad), {code:'VOICE_INPUT_SCOPE_INVALID'});
  assert.equal(a.snapshot().count,0);
  a.reserve(scope());a.reserve(scope('bot-b','phone:b'));
  assert.throws(() => {a.maxRecords=1000;});
  assert.throws(() => a.reserve(scope('bot-c','phone:c')), {code:'VOICE_INPUT_LIMIT'});
  assert.equal(a.snapshot().count,2);
});
