'use strict';
// Explicit composition only. Constructing this service starts no listener/model;
// the owning desktop manager must supply the existing Bot runtime and arbiter.
const { createNativeMobileVoiceAuth } = require('./native-mobile-voice-auth');
const { createNativeMobileVoiceHost } = require('./native-mobile-voice-host');
const { createNativeMobileVoiceServer } = require('./native-mobile-voice-server');
const { validBotId } = require('./persistence');
const failure = (code, status = 400) => Object.assign(new Error('原生语音服务不可用。'), { code, status });
function createNativeMobileVoiceService({ home, mobileAuth, mobileHost, inputArbiter, recognize, speech, getState, host = '127.0.0.1', port = 0, tls } = {}) {
  if (!mobileHost || typeof mobileHost.createVoiceConversation !== 'function' || typeof getState !== 'function' ||
      typeof recognize !== 'function' || typeof speech?.stream !== 'function') throw failure('NATIVE_SERVICE_INVALID');
  const auth = createNativeMobileVoiceAuth({ home, mobileAuth });
  let server, closed = false, closing;
  try {
    const adapter = createNativeMobileVoiceHost({ inputArbiter, recognize, speech, conversation: mobileHost.createVoiceConversation() });
    adapter.listBots = principal => mobileHost.listBots(principal);
    server = createNativeMobileVoiceServer({ auth, adapter, host, port, tls });
  } catch (cause) { auth.close(); throw cause; }
  const ready = () => { if (closed) throw failure('NATIVE_SERVICE_CLOSED', 503); };
  return {
    async start() { ready(); return server.start(); },
    status() { return { ...server.status(), closed, devices: closed ? [] : auth.listDevices() }; },
    listDevices() { ready(); return auth.listDevices(); },
    createPairing(input = {}) {
      ready();
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['botIds', 'name'].includes(key)) ||
          !Array.isArray(input.botIds) || !input.botIds.length || input.botIds.length > 100 || input.botIds.some(id => !validBotId(id)) || new Set(input.botIds).size !== input.botIds.length) throw failure('NATIVE_SERVICE_INVALID');
      const bots = getState()?.bots;
      if (!Array.isArray(bots)) throw failure('NATIVE_SERVICE_STATE_UNAVAILABLE', 503);
      for (const botId of input.botIds) {
        const matching = bots.filter(bot => bot?.id === botId);
        if (matching.length !== 1) throw failure('NATIVE_SERVICE_BOT_UNAVAILABLE', 404);
        if (matching[0].executionLocation === 'node') throw failure('NATIVE_SERVICE_REMOTE_UNSUPPORTED', 409);
      }
      // ESP control has no native endpoint adapter yet and cannot be granted.
      return auth.createPairing({ botIds: [...input.botIds], name: input.name, modes: ['phone-audio'] });
    },
    clearPairing() { return auth.clearPairing(); },
    revoke(id) { ready(); return auth.revoke(id); },
    close() {
      if (closing) return closing;
      closed = true;
      // Fence active connections in this stack before any asynchronous drain.
      // The supplied browser authority, mobile host and shared arbiter are owned
      // by the caller and remain live for their other consumers.
      auth.close(); closing = server.close(); return closing;
    }
  };
}
module.exports = { createNativeMobileVoiceService };
