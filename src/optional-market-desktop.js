'use strict';
const { registerGrokBotSyncIpc } = require('./grokbot-sync-service');

function registerMarketMethods({ handle, prefix, methods, assertOpen, fallbackCode }) {
  for (const [method, invoke] of Object.entries(methods)) {
    handle(prefix + ':' + method, async (event, request) => {
      try {
        assertOpen();
        return { ok: true, data: await invoke(request, event) };
      } catch (error) {
        return { ok: false, code: error.code || fallbackCode, message: error.message };
      }
    });
  }
}

function registerMarketSourceIpc({ handle, assertOpen, market }) {
  const str = value => String(value || '');
  const ref = request => ({ entryId: str(request?.entryId), version: request?.version || undefined });
  registerMarketMethods({
    handle, assertOpen, prefix: 'market-source', fallbackCode: 'MARKET_SOURCE_ERROR',
    methods: {
      sources: () => market.status(),
      addSource: r => market.addAndVerify({ url: str(r?.url), label: r && r.label }),
      removeSource: r => market.remove(str(r?.id)),
      setSourceEnabled: r => market.setEnabled(str(r?.id), r?.enabled === true),
      refreshSource: r => market.refresh(str(r?.id)),
      templates: () => market.catalog(),
      templateDetail: r => market.entryManifest(ref(r)),
      planTemplate: r => market.planTemplate(ref(r)),
      installTemplate: r => market.installTemplate(ref(r)),
      installStatus: () => market.installStatus(),
      uninstallTemplate: r => market.uninstall({ entryId: str(r?.entryId) }),
    },
  });
  // The GrokBot source is exposed next to the existing market source IPC so
  // the renderer can use one host-owned permission and audit boundary. The
  // sync service only fetches on a timer or an explicit check, and confirm is
  // the only operation that crosses into the injected controlled apply path.
  if (market?.grokBotSync) registerGrokBotSyncIpc({ handle, assertOpen, sync: market.grokBotSync });
}

function registerGameMarketIpc({ handle, assertOpen, market, chooseFile }) {
  const methods = Object.fromEntries(
    ['list', 'install', 'uninstall', 'start', 'step', 'play', 'stop', 'view']
      .map(method => [method, request => market[method](request)]),
  );
  methods.import = async (request, event) => {
    const gameId = market.entry(request?.gameId).id;
    const sourcePath = await chooseFile(event, 'game');
    return sourcePath ? market.import({ gameId, sourcePath }) : { canceled: true };
  };
  registerMarketMethods({ handle, assertOpen, prefix: 'game-market', methods, fallbackCode: 'GAME_MARKET_ERROR' });
}

function registerSkinMaterialsIpc({ handle, ipcMain, assertOpen, materials, ownsRead, chooseFile, publish }) {
  function status(event) {
    if (!ownsRead(event)) return [];
    try { return materials.status(); }
    catch { return []; } // The renderer can always show the base avatar.
  }
  ipcMain.handle('skin-materials:status', status);

  function change(method, fn) {
    handle('skin-materials:' + method, async (event, request) => {
      try {
        assertOpen();
        const id = request?.id;
        if (!materials.status().some(pack => pack.id === id)) {
          return { ok: false, code: 'SKIN_MATERIAL_UNKNOWN' };
        }
        const packs = await fn(id, request, event);
        if (!packs) return { canceled: true };
        publish(packs);
        return { ok: true, packs };
      } catch (error) {
        return { ok: false, code: error.code || 'SKIN_MATERIAL_FAILED' };
      }
    });
  }
  change('install', async (id, request, event) => {
    if (request.local !== true) return materials.install(id);
    const sourcePath = await chooseFile(event, 'skin');
    return sourcePath ? materials.install(id, { sourcePath }) : null;
  });
  change('uninstall', id => materials.uninstall(id));
}

module.exports = { registerGameMarketIpc, registerMarketSourceIpc, registerSkinMaterialsIpc };
