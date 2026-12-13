'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { handleNativeVoiceAction } = require('../src/native-mobile-voice-actions');
function fixture(closed = false) {
  const calls = [];
  const manager = Object.fromEntries(['startNative','stopNative','pairNative','clearNativePairing','revokeNative'].map(method => [method, input => { calls.push([method,input]); return { ok: true }; }]));
  manager.nativeStatus = () => ({ origin: 'https://192.168.1.2:42328' });
  manager.nativePublicCertificate = () => Buffer.from('native-ca');
  return { calls, manager, run: request => handleNativeVoiceAction(request, { getManager: () => manager,
    assertOpen() { if (closed) throw Object.assign(new Error('closed'), { code: 'APP_SHUTTING_DOWN' }); },
    exportCertificate: value => { calls.push(['export',value.toString()]); return { ok: true }; } }) };
}
test('native actions expose only bounded startup, explicit Bot grants and native CA', async () => {
  const f = fixture();
  await f.run({ action: 'start', input: { address: '192.168.1.2', port: 42328, voice: 'Ryan' } });
  const pair = await f.run({ action: 'pair', input: { botIds: ['a'], name: '手机' } });
  assert.equal(pair.origin, 'https://192.168.1.2:42328');
  await f.run({ action: 'export-certificate' }); assert.deepEqual(f.calls[2], ['export','native-ca']);
  for (const bad of [null, { action: '__proto__' }, { action:'start', input:{address:'localhost'} },
    { action:'start', input:{address:'192.168.1.2',port:80} }, {action:'start',input:{address:'192.168.1.2',provider:'remote'}},
    {action:'pair',input:{botIds:['a','a']}}, {action:'pair',input:{botIds:['../b']}},
    {action:'revoke',input:{deviceId:'native_'+'a'.repeat(32)}}, {action:'clear-pairing',input:{code:'np1-forged'}},
    {action:'clear-pairing',input:[]}, {action:'clear-pairing',input:null}, {action:'export-certificate',input:{path:'/tmp/x'}}]) {
    await assert.rejects(f.run(bad), { code:'NATIVE_INVALID' });
  }
  assert.equal(f.calls.length, 3);
});
test('shutdown permits stop/revoke/pairing cancellation while denying new admission and exports', async () => {
  const f = fixture(true); await f.run({action:'stop'});
  await f.run({action:'revoke',input:{deviceId:'nvdevice_'+'a'.repeat(32)}});
  assert.deepEqual(await f.run({action:'clear-pairing'}), {ok:true});
  assert.deepEqual(await f.run({action:'clear-pairing',input:{}}), {ok:true});
  await assert.rejects(f.run({action:'pair',input:{botIds:['a']}}),{code:'APP_SHUTTING_DOWN'});
  await assert.rejects(f.run({action:'export-certificate'}),{code:'APP_SHUTTING_DOWN'});
  assert.deepEqual(f.calls.map(row=>row[0]),['stopNative','revokeNative','clearNativePairing','clearNativePairing']);
});
test('only the exact startup log-directory failure receives a fresh safe native error', async () => {
  for (const asynchronous of [false, true]) {
    const f = fixture(), upstream = Object.assign(new Error('SECRET_UPSTREAM /private/voice/logs'), {
      code: 'LOCAL_TTS_LOG_DIR_UNAVAILABLE', path: '/private/voice/logs', cause: new Error('SECRET_CAUSE')
    });
    upstream.stack = 'SECRET_UPSTREAM_STACK';
    f.manager.startNative = () => { if (asynchronous) return Promise.reject(upstream); throw upstream; };
    await assert.rejects(f.run({ action: 'start', input: { address: '192.168.1.2' } }), error => {
      assert.notEqual(error, upstream);
      assert.equal(error.code, 'NATIVE_LOG_DIR_UNAVAILABLE');
      assert.equal(error.message, '无法准备本地语音日志目录，请检查目录位置和写入权限。');
      assert.equal(error.cause, undefined); assert.equal(error.path, undefined);
      assert(!error.stack.includes('SECRET_UPSTREAM'));
      assert(!error.message.includes('/private/'));
      return true;
    });
  }
});
test('adjacent and unknown startup errors retain their exact identity and are not admitted by the mapping', async () => {
  for (const code of ['LOCAL_TTS_LOG_DIR_UNAVAILABLE_EXTRA', 'LOCAL_TTS_LOG_DIR_UNAVAILABLE ', 'LOCAL_TTS_RUNTIME_MISSING', 'EACCES', undefined]) {
    const f = fixture(), upstream = Object.assign(new Error('LOCAL_TTS_LOG_DIR_UNAVAILABLE is only arbitrary text'), { code });
    f.manager.startNative = async () => { throw upstream; };
    await assert.rejects(f.run({ action: 'start', input: { address: '192.168.1.2' } }), error => error === upstream);
  }
});
test('the same code outside startNative is not remapped', async () => {
  const upstream = Object.assign(new Error('unmodified non-start failure'), { code: 'LOCAL_TTS_LOG_DIR_UNAVAILABLE' });
  const f = fixture(); f.manager.stopNative = () => { throw upstream; };
  await assert.rejects(f.run({ action: 'stop' }), error => error === upstream);
  for (const boundary of ['assertOpen', 'getManager']) {
    await assert.rejects(handleNativeVoiceAction({ action: 'start', input: { address: '192.168.1.2' } }, {
      assertOpen() { if (boundary === 'assertOpen') throw upstream; },
      getManager() { if (boundary === 'getManager') throw upstream; return f.manager; }
    }), error => error === upstream);
  }
});
