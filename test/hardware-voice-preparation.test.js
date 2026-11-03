'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { checkPreparation } = require('../scripts/prepare-hardware-voice-runtime');
const { synthesize } = require('../src/hardware-audio');
const { prepare } = require('../scripts/prepare-hardware-audio-models');

test('preparation rejects unknown options and active model preparation on archival storage before any download', async () => {
  assert.throws(() => checkPreparation({ provider: 'other' }), { code: 'HARDWARE_PREPARATION_OPTIONS_INVALID' });
  await assert.rejects(synthesize('fixture', { tempDir: '/Volumes/酷狼/fixture' }), { code: 'AUDIO_TEMP_INVALID' });
  await assert.rejects(prepare({ evidenceDir: '/Volumes/酷狼/fixture', modelDir: '/private/tmp/fixture' }), /Active model preparation requires/);
});

test('Qwen prerequisite check is read-only and separates manifest presence from worker integrity and provider authority', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-preparation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => checkPreparation({ provider: 'qwen', modelDir: dir }), { code: 'AUDIO_MODELS_NOT_PREPARED' });
  const bytes = JSON.stringify({ schema: 'openbot.hardware-audio-models/1', files: Array(8).fill({ path: 'fixture' }) });
  fs.writeFileSync(path.join(dir, 'manifest.json'), bytes);
  t.mock.method(globalThis, 'fetch', () => { throw Error('read-only check must never request a provider'); });
  const result = checkPreparation({ provider: 'qwen', modelDir: dir });
  assert.equal(result.asr.workerIntegrityCheck, 'required-at-start');
  assert.equal(result.tts.paidRequestMade, false);
  assert.equal(result.tts.profileConfiguration, 'verify-in-app');
  assert.equal(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'), bytes);
  assert.deepEqual(fs.readdirSync(dir), ['manifest.json']);
  assert.throws(() => checkPreparation({ provider: 'local', modelDir: dir, python: '/nonexistent/openbot/bin/python' }), { code: 'LOCAL_TTS_RUNTIME_MISSING' });
});
