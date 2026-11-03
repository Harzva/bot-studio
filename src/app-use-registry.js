'use strict';

const failure = code => Object.assign(new Error(code), { code });
const WECHAT_BUNDLE = 'com.tencent.xinWeChat';
const desktopAdapter = Object.freeze({
  id: 'desktop',
  describe: () => ({ id: 'desktop', capabilities: ['read_visible', 'observe', 'act', 'watch_visible'], messageSemantics: false, watch: { scopeKind: 'window' } }),
  readVisible(observation) {
    if (observation?.mode !== 'passive' || observation.inputEligible !== false) throw failure('APP_USE_PASSIVE_REQUIRED');
    return { schema: 1, adapterId: 'desktop', trust: 'untrusted-app-content', mode: 'passive',
      observationRef: observation.passiveObservationId, imageSha256: observation.imageSha256,
      fullHistory: false, lines: observation.ocr.lines.map(line => ({ ...line, bounds: { ...line.bounds } })),
      complete: observation.ocr.complete, truncated: observation.ocr.truncated };
  }
});

/** Only bundled/trusted host code registers adapters. No data manifest or model
 * argument can register executable code or mark an application compatible. */
function createAppUseAdapterRegistry({ adapters = [] } = {}) {
  const entries = new Map();
  const bundledWechat = require('./app-use-wechat').createWeChatAdapter();
  for (const adapter of [desktopAdapter, bundledWechat, ...adapters]) {
    if (!adapter || typeof adapter.id !== 'string' || !/^[a-z][a-z0-9_.:-]{0,127}$/.test(adapter.id) ||
        entries.has(adapter.id) || typeof adapter.describe !== 'function' || typeof adapter.readVisible !== 'function') {
      throw failure('APP_USE_ADAPTER_INVALID');
    }
    const info = adapter.describe();
    if (!info || !Array.isArray(info.capabilities) || info.capabilities.some(capability =>
      !['read_visible', 'observe', 'act', 'prepare_send_text', 'commit_send', 'watch_visible'].includes(capability))) {
      throw failure('APP_USE_ADAPTER_INVALID');
    }
    entries.set(adapter.id, Object.freeze({ ...adapter }));
  }
  function get(id) {
    if (!entries.has(id)) throw failure('APP_USE_ADAPTER_UNAVAILABLE');
    return entries.get(id);
  }
  function forApplication(application, requested) {
    // Selecting the generic adapter must not bypass the explicit WeChat hold.
    if (application.bundleId === WECHAT_BUNDLE) {
      if (requested && requested !== 'wechat') throw failure('WECHAT_COMPATIBILITY_UNVERIFIED');
      return get('wechat');
    }
    if (requested === 'wechat') throw failure('APP_USE_ADAPTER_APPLICATION_MISMATCH');
    return get(requested || 'desktop');
  }
  return Object.freeze({ get, forApplication,
    list: () => [...entries.values()].map(adapter => JSON.parse(JSON.stringify(adapter.describe()))) });
}

module.exports = { createAppUseAdapterRegistry, WECHAT_BUNDLE };
