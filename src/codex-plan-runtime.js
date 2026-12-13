'use strict';

const { PROVIDER_ARGS, CLIENT_INFO } = require('./chatgpt-plan-homes');
const failure = code => Object.assign(new Error(code), { code });

// This object never crosses IPC. Only the app-owned authorization adapter may
// provide the bearer token; launch configuration is fixed by the host.
function planRuntime(value, home) {
  if (value == null || value.authKind === 'native-codex') return null;
  if (value.authKind !== 'chatgpt-plan' || !/^[a-f0-9]{12}$/.test(value.accountId || '') ||
      !/^[a-f0-9]{64}$/.test(value.authorizationIdentity || '') ||
      !Number.isFinite(value.expiresAt) || typeof value.guard !== 'function' || typeof value.markUsed !== 'function' ||
      !home || value.home?.id !== home.id || value.home.path !== home.path || value.home.identity !== home.identity ||
      home.credentialStore !== 'file' || value.home.credentialStore !== 'file' ||
      JSON.stringify(value.providerArgs) !== JSON.stringify(PROVIDER_ARGS) ||
      JSON.stringify(value.clientInfo) !== JSON.stringify(CLIENT_INFO) ||
      typeof value.env?.ACCESS_TOKEN !== 'string' || !value.env.ACCESS_TOKEN || value.env.ACCESS_TOKEN.length > 32768 ||
      /[\x00-\x20\x7f]/.test(value.env.ACCESS_TOKEN)) throw failure('CHATGPT_RUNTIME_INVALID');
  const guard = value.guard, markUsed = value.markUsed;
  const result = { authKind: 'chatgpt-plan', accountId: value.accountId, home: Object.freeze({ ...home }),
    authorizationIdentity: value.authorizationIdentity, expiresAt: value.expiresAt,
    providerArgs: PROVIDER_ARGS, clientInfo: CLIENT_INFO, guard: () => guard(), markUsed: () => markUsed() };
  Object.defineProperty(result, 'env', { value: Object.freeze({ ACCESS_TOKEN: value.env.ACCESS_TOKEN }), enumerable: false });
  return Object.freeze(result);
}

module.exports = { planRuntime };
