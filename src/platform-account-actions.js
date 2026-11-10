'use strict';
const INPUTS = Object.freeze({ status: [], start: ['deviceName'], startWechat: ['deviceName'], poll: ['flowId'], cancel: ['flowId'], openGitHub: ['flowId'], logout: ['accountId'], syncNow: [], devices: [], revokeDevice: ['deviceId'], records: ['kind', 'chatId'], publishLocal: ['kinds'], resolveConflict: ['id', 'choice'], savePreference: ['key', 'value'] });
function plain(value, keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).some(key => !keys.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))) throw Object.assign(new Error('Invalid account action'), { code: 'PLATFORM_INVALID_INPUT' });
}
function createPlatformAccountActions({ getClient, openExternal, defaultDeviceName = () => 'OpenBot device', assertOpen = () => {} }) {
  return async request => {
    try {
      assertOpen(); plain(request, ['action', 'input']);
      if (!Object.hasOwn(INPUTS, request.action)) throw Object.assign(new Error('Invalid action'), { code: 'PLATFORM_INVALID_INPUT' });
      const input = request.input === undefined ? {} : request.input; plain(input, INPUTS[request.action]);
      if (request.action === 'logout' && (typeof input.accountId !== 'string' || !input.accountId || input.accountId.length > 128)) return { ok: false, code: 'PLATFORM_INVALID_INPUT' };
      const client = getClient();
      if (['start', 'startWechat'].includes(request.action) && input.deviceName === undefined) input.deviceName = defaultDeviceName();
      if (request.action === 'openGitHub') {
        const state = await client.snapshot(); assertOpen();
        if (!state.flow || (state.flow.provider !== undefined && state.flow.provider !== 'github') || state.flow.id !== input.flowId || state.flow.status !== 'pending' || state.flow.expiresAt <= Date.now()) return { ok: false, code: 'PLATFORM_FLOW_EXPIRED' };
        await openExternal('https://github.com/login/device'); return { ok: true };
      }
      const result = await client[request.action === 'status' ? 'snapshot' : request.action](input); assertOpen();
      return ['records', 'devices'].includes(request.action) ? { ok: true, ...result } : { ok: true, status: result };
    } catch (error) { return { ok: false, code: /^PLATFORM_[A-Z_]+$/.test(error.code || '') ? error.code : error.code === 'SYNC_INVALID_RECORD' ? 'PLATFORM_INVALID_INPUT' : 'PLATFORM_UNAVAILABLE' }; }
  };
}
module.exports = { createPlatformAccountActions };
