'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  makeErr,
  redactText,
  scrubDeep,
  skillCenter,
  botHealthViews,
  slotHostMod,
  slotBridgeMod,
} = require('../runtime-facade');
const { BUILTIN_PACK_META, renderBuiltinSlotHtml } = require('../builtin-slot-pack');
const { StudioVaults } = require('../../../src/studio-vaults');
const cliBridgeClient = require('../../../src/cli-bridge-client');
const { sendRouteError } = require('./bots');

function safeConfigView(cfg, uiPrefs) {
  const view = cfg.view();
  const safe = {
    hasKey: Boolean(view.hasKey),
    apiKeyMasked: String(view.apiKeyMasked || ''),
    baseUrl: String(view.baseUrl || ''),
    model: String(view.model || ''),
    source: String(view.source || 'none'),
    activeProfileId: String(view.activeProfileId || ''),
    profiles: Array.isArray(view.profiles)
      ? view.profiles.map((p) => ({
          id: p.id,
          name: p.name,
          baseUrl: p.baseUrl,
          model: p.model,
          hasKey: Boolean(p.hasKey),
          apiKeyMasked: String(p.apiKeyMasked || ''),
        }))
      : [],
    summaryModel: String(view.summaryModel || ''),
    preferLan: Boolean(view.preferLan),
    node: view.node ? scrubDeep(view.node) : { nodes: [] },
    ui: uiPrefs,
  };
  return safe;
}

function projectControlPlaneReceipt(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const resObj = entry.result && typeof entry.result === 'object' ? entry.result : null;
  return {
    schema: String(entry.schema || 'openbot.settings-receipt/1'),
    receiptId: String(entry.receiptId || ''),
    requestId: String(entry.requestId || ''),
    channel: String(entry.channel || 'cli-bridge-control-plane'),
    presentation: String(entry.presentation || 'headless-receipt'),
    operation: String(entry.operation || ''),
    actionId: String(entry.actionId || ''),
    target: String(entry.target || ''),
    botId: typeof entry.botId === 'string' && entry.botId ? entry.botId : null,
    spaceId: typeof entry.spaceId === 'string' && entry.spaceId ? entry.spaceId : null,
    approvalMode: String(entry.approvalMode || 'owner-direct'),
    status: String(entry.status || 'unknown'),
    errorCode: typeof entry.errorCode === 'string' ? entry.errorCode : null,
    errorMessage: typeof entry.errorMessage === 'string' ? redactText(entry.errorMessage) : null,
    beforeRevision: Number.isSafeInteger(entry.beforeRevision) ? entry.beforeRevision : null,
    afterRevision: Number.isSafeInteger(entry.afterRevision) ? entry.afterRevision : null,
    payloadSha256: typeof entry.payloadSha256 === 'string' ? entry.payloadSha256 : '',
    resultSha256: typeof entry.resultSha256 === 'string' ? entry.resultSha256 : '',
    auditRecorded: Boolean(entry.auditRecorded),
    committedAt: Number.isFinite(entry.committedAt) ? entry.committedAt : null,
    durationMs: Number.isFinite(entry.durationMs) ? entry.durationMs : null,
    idempotentReplay: Boolean(entry.idempotentReplay),
    resultName: resObj && typeof resObj.name === 'string' ? redactText(resObj.name) : null,
    resultFields: resObj && Array.isArray(resObj.fields) ? resObj.fields.slice(0, 24).map((f) => String(f)) : [],
  };
}

function registerSkillsHealthCasRoutes({ router, facade, governor, sseHub, security, contract }) {
  const ENDPOINTS = contract.ENDPOINTS;

  router.on('GET', ENDPOINTS.SKILLS, async ({ res }) => {
    try {
      const { state } = facade.readBotsDocWithHash();
      const catalog = await skillCenter.buildSkillCenterCatalog({
        bots: state.bots,
        listBotSkills: async (botId) => {
          const bot = state.bots.find((b) => b.id === botId);
          const skills = Array.isArray(bot?.skills) ? bot.skills : [];
          return {
            layers: {
              enabled: skills.filter((s) => s && s.enabled !== false).map((s) => ({
                ...s,
                slug: s.slug || s.id || s.name,
                attached: true,
              })),
              pool: Array.isArray(state.shared?.skills)
                ? state.shared.skills.map((s) => ({
                    ...s,
                    slug: s.slug || s.id || s.name,
                    sourceKind: 'pool',
                  }))
                : [],
              agentNative: [],
            },
            disabled: skills.filter((s) => s && s.enabled === false).map((s) => ({
              ...s,
              slug: s.slug || s.id || s.name,
            })),
            shadowed: [],
            syncReport: { bindings: [] },
          };
        },
      });

      let links = [];
      try {
        links = skillCenter.readSkillLinks(facade.dataDir);
      } catch (_) {}

      const skills = (catalog.skills || []).map((s) => ({
        ...s,
        name: redactText(s.name),
        summary: redactText(s.summary),
      }));

      return security.sendJson(res, 200, {
        ok: true,
        skills,
        links,
        coverage: catalog.coverage,
        total: skills.length,
      });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('GET', ENDPOINTS.HEALTH_OVERVIEW, async ({ res }) => {
    try {
      const { state } = facade.readBotsDocWithHash();
      const cfg = facade.getConfig();
      const cfgView = cfg.view();

      const describe = (bot) => {
        const providerId = String(bot.providerId || cfgView.activeProfileId || '');
        const prof = cfgView.profiles.find((p) => p.id === providerId) || null;
        return {
          providerId,
          model: bot.model || prof?.model || cfgView.model || '',
          external: String(bot.harness || '').startsWith('agent:'),
          identity: {
            providerId,
            baseUrl: prof?.baseUrl || cfgView.baseUrl || '',
            model: bot.model || prof?.model || cfgView.model || '',
            hasKey: prof ? prof.hasKey : cfgView.hasKey,
          },
          binding: { ok: true, executorId: bot.harness || 'dsh', transport: 'http' },
          wiring: { ok: true, harness: bot.harness || 'dsh', evidence: 'static' },
        };
      };

      const rows = facade.healthCenter.rows(state.bots, describe, {});
      const providers = botHealthViews.providerViews({
        profiles: cfgView.profiles,
        bots: state.bots,
        describe,
        inspect: (id) => facade.healthCenter.inspect(id),
      });
      const harnesses = botHealthViews.harnessViews(rows);

      const summary = {
        totalBots: rows.length,
        healthy: rows.filter((r) => r.status === 'healthy' || r.status === 'ok').length,
        degraded: rows.filter((r) => r.status === 'degraded' || r.status === 'stale').length,
        unhealthy: rows.filter((r) => r.status === 'unhealthy' || r.status === 'bad').length,
        unchecked: rows.filter((r) => !['healthy', 'ok', 'degraded', 'stale', 'unhealthy', 'bad'].includes(r.status)).length,
      };

      return security.sendJson(res, 200, {
        ok: true,
        providers: scrubDeep(providers),
        harnesses: scrubDeep(harnesses),
        bots: scrubDeep(rows),
        summary,
        governor: governor.status(),
        sse: sseHub?.stats?.() || {},
      });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('GET', ENDPOINTS.VAULTS, async ({ res }) => {
    try {
      const vaults = [];
      const seen = new Set();

      // List isolated web profiles under <runtimeRoot>/profiles/
      const profilesRoot = path.join(facade.runtimeRoot, 'profiles');
      if (fs.existsSync(profilesRoot)) {
        try {
          for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
            const pDir = path.resolve(profilesRoot, entry.name);
            const id = `profile:${entry.name}`;
            seen.add(id);
            vaults.push({
              id,
              vaultId: id,
              name: entry.name,
              vaultName: `Web 配置 · ${entry.name}`,
              kind: 'web-profile',
              current: pDir === facade.dataDir,
            });
          }
        } catch (_) {}
      }

      // List Desktop StudioVaults read-only
      try {
        const sv = new StudioVaults({
          dataDir: facade.dataDir,
          launch: async () => {},
          focusCurrent: async () => {},
        });
        const listed = sv.list();
        for (const item of listed.items || []) {
          const id = String(item.vaultId || '');
          if (!id || seen.has(id)) continue;
          seen.add(id);
          vaults.push({
            id,
            vaultId: id,
            name: String(item.vaultName || id),
            vaultName: String(item.vaultName || id),
            kind: 'studio-vault',
            current: Boolean(item.current) && !vaults.some((v) => v.current),
          });
        }
      } catch (_) {}

      if (!vaults.some((v) => v.current)) {
        vaults.unshift({
          id: '@current',
          vaultId: '@current',
          name: '当前资料库',
          vaultName: '当前资料库',
          kind: governor.isolated ? 'web-profile' : 'studio-vault',
          current: true,
        });
      }

      return security.sendJson(res, 200, {
        ok: true,
        vaults,
        items: vaults,
        canCreate: false,
      });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('GET', ENDPOINTS.CONFIG, async ({ res }) => {
    try {
      const cfg = facade.getConfig();
      const ui = facade.getUiPrefs();
      const safe = safeConfigView(cfg, ui);
      return security.sendJson(res, 200, { ok: true, ...safe, config: safe });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('PATCH', ENDPOINTS.CONFIG, async ({ res, body }) => {
    try {
      governor.assertWritable();
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw makeErr(400, 'INVALID_ARGUMENT', '请求体必须是对象');
      }

      const cfg = facade.getConfig();
      const disk = governor.readFileWithHash(cfg.file);
      const nextData = structuredClone(cfg.data && typeof cfg.data === 'object' ? cfg.data : {});

      if (Object.hasOwn(body, 'activeProfileId')) {
        const pid = String(body.activeProfileId || '');
        if (pid !== '' && !cfg._profiles().some((p) => p.id === pid)) {
          throw makeErr(404, 'PROFILE_NOT_FOUND', `找不到 API 配置：${pid}`);
        }
        nextData.activeProfileId = pid;
      }
      if (typeof body.baseUrl === 'string') {
        const v = body.baseUrl.trim();
        if (v) {
          let u;
          try { u = new URL(v); } catch (_) { throw makeErr(400, 'INVALID_BASE_URL', 'Base URL 格式无效'); }
          if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) {
            throw makeErr(400, 'INVALID_BASE_URL', 'Base URL 需为 http/https 地址');
          }
          nextData.baseUrl = v;
        } else {
          delete nextData.baseUrl;
        }
      }
      if (typeof body.apiKey === 'string') {
        const v = body.apiKey.trim();
        if (v) nextData.apiKey = v;
        else delete nextData.apiKey;
      }
      if (typeof body.model === 'string') {
        const v = body.model.trim().slice(0, 160);
        if (v) nextData.defaultApiModel = v;
      }
      if (typeof body.summaryModel === 'string' && body.summaryModel.trim()) {
        nextData.summaryModel = body.summaryModel.trim().slice(0, 160);
      }
      if (Object.hasOwn(body, 'preferLan')) {
        nextData.preferLan = Boolean(body.preferLan);
      }

      const uiInput = body.ui && typeof body.ui === 'object' ? body.ui : body;
      const curUi = nextData.webUi && typeof nextData.webUi === 'object' ? { ...nextData.webUi } : {};
      if (uiInput.theme === 'light' || uiInput.theme === 'dark') curUi.theme = uiInput.theme;
      if (['studio', 'kimi', 'rail', 'terminal'].includes(uiInput.mcpUiSkin)) curUi.mcpUiSkin = uiInput.mcpUiSkin;
      if (Object.hasOwn(uiInput, 'showProgress')) curUi.showProgress = Boolean(uiInput.showProgress);
      if (Object.hasOwn(uiInput, 'showToolDetails')) curUi.showToolDetails = Boolean(uiInput.showToolDetails);
      if (['quiet', 'natural', 'lively'].includes(uiInput.companionMode)) curUi.companionMode = uiInput.companionMode;
      if (uiInput.chatHistorySide === 'left' || uiInput.chatHistorySide === 'right') curUi.chatHistorySide = uiInput.chatHistorySide;
      nextData.webUi = curUi;

      await governor.writeJsonAtomic(cfg.file, nextData, {
        expectedSha256: disk.exists ? disk.sha256 : null,
        mode: 0o600,
      });

      const refreshed = facade.getConfig();
      const ui = facade.getUiPrefs();
      const safe = safeConfigView(refreshed, ui);
      return security.sendJson(res, 200, { ok: true, ...safe, config: safe });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('GET', ENDPOINTS.CAS_PACKS, async ({ res }) => {
    try {
      const packs = [
        {
          ...BUILTIN_PACK_META,
          active: true,
        },
      ];
      const resolverState = facade.mcpUiResolver.getState();
      return security.sendJson(res, 200, {
        ok: true,
        packs,
        resolverState,
      });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('GET', ENDPOINTS.CAS_SLOTS, async ({ res }) => {
    try {
      const validatedSandbox = slotHostMod.validateSandboxAttribute(BUILTIN_PACK_META.sandbox);
      const l3Slots = [
        {
          slotId: BUILTIN_PACK_META.slotId,
          packId: BUILTIN_PACK_META.packId,
          title: BUILTIN_PACK_META.title,
          description: BUILTIN_PACK_META.description,
          targetSlot: BUILTIN_PACK_META.targetSlot,
          sandbox: validatedSandbox,
          protocol: BUILTIN_PACK_META.protocol,
          permissions: [...BUILTIN_PACK_META.permissions],
          skins: [...BUILTIN_PACK_META.skins],
          frameUrl: BUILTIN_PACK_META.framePath,
          verified: true,
        },
      ];

      const [healthCards, rightPaneCards] = await Promise.all([
        facade.slotBus.collectSlotCards('health-center').catch(() => ({ cards: [] })),
        facade.slotBus.collectSlotCards('right-pane').catch(() => ({ cards: [] })),
      ]);

      return security.sendJson(res, 200, {
        ok: true,
        slots: l3Slots,
        l3Slots,
        l2Slots: {
          healthCenter: healthCards.cards || [],
          rightPane: rightPaneCards.cards || [],
        },
      });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('GET', ENDPOINTS.CAS_PACK_FRAME, async ({ res, params, query }) => {
    try {
      const packId = String(params?.packId || '').trim();
      let rawHtml = null;

      if (packId === BUILTIN_PACK_META.packId) {
        rawHtml = renderBuiltinSlotHtml({
          theme: query?.theme,
          skin: query?.skin,
        });
      } else {
        const resolved = facade.casSubstrate.resolveActive('sandboxed-ui', packId);
        if (!resolved?.active || !resolved.packDir) {
          throw makeErr(404, 'CAS_PACK_NOT_FOUND', `找不到沙箱插槽包：${packId}`);
        }
        const entry = path.join(resolved.packDir, 'index.html');
        if (!fs.existsSync(entry)) {
          throw makeErr(404, 'CAS_ENTRY_NOT_FOUND', `插槽入口缺失：${packId}`);
        }
        rawHtml = fs.readFileSync(entry, 'utf8');
      }

      const audit = slotBridgeMod.auditSandboxedBundleHtml(rawHtml, `${packId}.html`);
      if (!audit.ok) {
        throw makeErr(403, 'SANDBOX_HTML_AUDIT_FAILED', audit.violations?.[0]?.message || '沙箱安全扫描未通过');
      }

      const metaCsp = contract.SLOT_STRICT_CSP.replace(/;\s*frame-ancestors\s+[^;]+/i, '');
      const injected = slotHostMod.injectStrictCsp(rawHtml, metaCsp);
      // HTTP header uses frame-ancestors 'self' so the same-origin parent page can frame the sandboxed iframe
      const httpCsp = contract.SLOT_STRICT_CSP.replace(/frame-ancestors\s+'none'/i, "frame-ancestors 'self'");

      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': httpCsp,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'SAMEORIGIN',
      });
      res.end(injected.html);
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('GET', ENDPOINTS.CONTROL_PLANE_OVERVIEW, async ({ res, url }) => {
    const rawLimit = Number.parseInt(url?.searchParams?.get('limit') || '20', 10);
    const limit = Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 50) : 20;
    try {
      const client = cliBridgeClient.resolveClient();
      const [statusRes, firstDescribeRes, receiptsRes] = await Promise.all([
        client.call('GET', '/v1/status', undefined, { timeoutMs: 1500 }),
        client.call('GET', '/v1/settings/describe?offset=0', undefined, { timeoutMs: 2000 }).catch(() => null),
        client.call('GET', `/v1/settings/receipts?limit=${limit}`, undefined, { timeoutMs: 2000 }).catch(() => null),
      ]);

      const firstItems = Array.isArray(firstDescribeRes?.items) ? firstDescribeRes.items : [];
      const totalDeclared = Number.isInteger(firstDescribeRes?.total) ? firstDescribeRes.total : firstItems.length;
      const pageSize = firstItems.length || 20;
      const extraOffsets = [];
      for (let off = firstItems.length; off < Math.min(totalDeclared, 500); off += pageSize) {
        extraOffsets.push(off);
      }
      const extraPages = extraOffsets.length
        ? await Promise.all(
            extraOffsets.map((off) =>
              client.call('GET', `/v1/settings/describe?offset=${off}`, undefined, { timeoutMs: 2000 }).catch(() => null)
            )
          )
        : [];
      const rawItems = [
        ...firstItems,
        ...extraPages.flatMap((page) => (Array.isArray(page?.items) ? page.items : [])),
      ];
      const tiers = {
        readOnly: rawItems.filter((i) => i?.bridgeTier === 'read-only').map((i) => String(i.id || '')).filter(Boolean),
        ownerDirect: rawItems.filter((i) => i?.bridgeTier === 'owner-direct').map((i) => String(i.id || '')).filter(Boolean),
        desktopConfirm: rawItems.filter((i) => i?.bridgeTier === 'desktop-confirm').map((i) => String(i.id || '')).filter(Boolean),
      };

      const receipts = Array.isArray(receiptsRes?.receipts)
        ? receiptsRes.receipts.map(projectControlPlaneReceipt).filter(Boolean)
        : [];

      return security.sendJson(res, 200, {
        ok: true,
        connected: Boolean(statusRes && statusRes.running !== false),
        reason: null,
        desktop: {
          version: String(statusRes?.appVersion || statusRes?.version || ''),
          port: Number.isInteger(statusRes?.port) ? statusRes.port : null,
          bridgeUrl: String(client.baseUrl || ''),
          authKind: String(statusRes?.authKind || 'owner'),
          activeTasks: Number.isInteger(statusRes?.active) ? statusRes.active : 0,
          totalTasks: Number.isInteger(statusRes?.total) ? statusRes.total : 0,
        },
        capabilities: {
          total: rawItems.length,
          readOnlyCount: tiers.readOnly.length,
          ownerDirectCount: tiers.ownerDirect.length,
          desktopConfirmCount: tiers.desktopConfirm.length,
          samples: {
            readOnly: tiers.readOnly.slice(0, 6),
            ownerDirect: tiers.ownerDirect.slice(0, 8),
            desktopConfirm: tiers.desktopConfirm.slice(0, 6),
          },
        },
        receipts: scrubDeep(receipts),
        fetchedAt: Date.now(),
      });
    } catch (err) {
      return security.sendJson(res, 200, {
        ok: true,
        connected: false,
        reason: redactText(err?.message || '桌面端 CLI Bridge 当前未连接'),
        desktop: null,
        capabilities: {
          total: 0,
          readOnlyCount: 0,
          ownerDirectCount: 0,
          desktopConfirmCount: 0,
          samples: { readOnly: [], ownerDirect: [], desktopConfirm: [] },
        },
        receipts: [],
        fetchedAt: Date.now(),
      });
    }
  });
}

module.exports = { registerSkillsHealthCasRoutes };
