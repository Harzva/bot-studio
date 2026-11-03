'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ReplySpeech } = require('../src/reply-speech');

// This exercises the native synthesizer using file output, never the speakers.
// It proves process/stdin/file synthesis, not audible playback or voice quality.
test('Darwin native say synthesizes Chinese stdin to an owned temporary AIFF', {
  skip: process.platform !== 'darwin', timeout: 20000,
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-reply-speech-'));
  const output = `${dir}/speech.aiff`;
  let child;
  const service = new ReplySpeech({ maxDurationMs: 12000, spawn: (file, args, options) => {
    assert.equal(file, '/usr/bin/say'); assert.deepEqual(args, []);
    child = spawn(file, ['-o', output], options);
    return child;
  } });
  try {
    await service.speak({ text: '你好，这是一次本地回复朗读测试。', ownerId: 'synthetic-test', messageKey: 'synthetic:1' });
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => code === 0 && !signal ? resolve() : reject(new Error('native synthesis failed')));
    });
    assert.equal(service.getStatus().state, 'idle');
    const file = fs.readFileSync(output);
    assert.equal(file.toString('ascii', 0, 4), 'FORM');
    assert.match(file.toString('ascii', 8, 12), /^AIF[FC]$/);
    assert(file.length > 54, 'AIFF contains synthesized audio data');
  } finally {
    await service.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
