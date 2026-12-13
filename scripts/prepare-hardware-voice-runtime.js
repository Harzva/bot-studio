#!/usr/bin/env node
'use strict';
// Read-only preparation check. No model load/download, service, device, profile
// read or provider request is performed by importing or invoking this script.
const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_MODEL_DIR } = require('../src/hardware-audio');
const { checkLocalPreparation } = require('../src/hardware-local-runtime');
const fail = code => Object.assign(new Error(code), { code });

function checkPreparation({ provider = 'qwen', modelDir = DEFAULT_MODEL_DIR, python } = {}) {
  if (!['qwen', 'local'].includes(provider) || !path.isAbsolute(modelDir)) throw fail('HARDWARE_PREPARATION_OPTIONS_INVALID');
  const dependencies = {};
  for (const [name, version] of Object.entries({ opusscript: '0.1.1', 'pinyin-pro': '3.29.5', 'sherpa-onnx-node': '1.13.8' })) {
    try {
      if (require(name + '/package.json').version !== version) throw fail('HARDWARE_PREPARATION_DEPENDENCY_VERSION');
      dependencies[name] = version;
    } catch (error) { throw fail(error.code === 'HARDWARE_PREPARATION_DEPENDENCY_VERSION' ? error.code : 'HARDWARE_PREPARATION_DEPENDENCY_MISSING'); }
  }
  let manifest;
  try {
    const stat = fs.lstatSync(path.join(modelDir, 'manifest.json'));
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error();
    manifest = JSON.parse(fs.readFileSync(path.join(modelDir, 'manifest.json'), 'utf8'));
    if (manifest.schema !== 'openbot.hardware-audio-models/1' || !Array.isArray(manifest.files) || manifest.files.length < 8) throw new Error();
  } catch (_) { throw fail('AUDIO_MODELS_NOT_PREPARED'); }
  // Full file hashes are checked by the real ASR worker before it becomes ready.
  return { ok: true, dependencies, asr: { manifestPresent: true, workerIntegrityCheck: 'required-at-start' },
    tts: provider === 'local' ? checkLocalPreparation(python) : { provider: 'qwen-token-plan', profileConfiguration: 'verify-in-app', paidRequestMade: false } };
}

module.exports = { checkPreparation };
if (require.main === module) {
  try {
    const options = {};
    for (const argument of process.argv.slice(2)) {
      const match = /^--(provider|models|python)=(.+)$/.exec(argument);
      if (!match) throw fail('HARDWARE_PREPARATION_OPTIONS_INVALID');
      options[{ provider: 'provider', models: 'modelDir', python: 'python' }[match[1]]] = match[2];
    }
    process.stdout.write(JSON.stringify(checkPreparation(options)) + '\n');
  } catch (error) {
    process.stderr.write((/^(?:HARDWARE_PREPARATION_|AUDIO_MODELS_|LOCAL_TTS_)[A-Z_]+$/.test(error.code || '') ? error.code : 'HARDWARE_PREPARATION_FAILED') + '\n');
    process.exitCode = 1;
  }
}
