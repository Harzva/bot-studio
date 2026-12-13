'use strict';

const crypto = require('node:crypto');
const { validBotId, makeErr, redactText } = require('../runtime-facade');

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function sendRouteError(security, res, err) {
  const status = Number.isInteger(err?.status)
    ? err.status
    : (Number.isInteger(err?.httpStatus) ? err.httpStatus : 500);
  const code = typeof err?.code === 'string' && err.code ? err.code : 'INTERNAL_ERROR';
  const message = status >= 500
    ? redactText(String(err?.message || 'Internal server error'))
    : String(err?.message || 'Request failed');
  return security.sendError(res, status, code, message);
}

function validateBotName(raw) {
  if (typeof raw !== 'string') throw makeErr(400, 'INVALID_BOT_NAME', '机器人名称必须是字符串');
  const trimmed = raw.trim();
  const len = [...trimmed].length;
  if (len < 1 || len > 20 || CONTROL_CHARS_RE.test(trimmed)) {
    throw makeErr(400, 'INVALID_BOT_NAME', '机器人名称需为 1 到 20 个字符');
  }
  return trimmed;
}

function registerBotsRoutes({ router, facade, governor, sseHub, security, contract }) {
  const ENDPOINTS = contract.ENDPOINTS;

  router.on('GET', ENDPOINTS.BOTS, async ({ res }) => {
    try {
      if (facade.isBridgeProxy()) {
        const client = facade.getBridgeClient();
        const remote = await client.call('GET', '/v1/bots');
        const list = Array.isArray(remote?.bots) ? remote.bots : [];
        const bots = list.map((b) => facade.projectBotSummary(b, { primaryBotId: b.isPrimary ? b.id : null }));
        return security.sendJson(res, 200, {
          ok: true,
          bots,
          activeId: bots[0]?.id || null,
          primaryBotId: bots.find((b) => b.isPrimary)?.id || bots[0]?.id || null,
          total: bots.length,
        });
      }

      const { state } = facade.readBotsDocWithHash();
      const bots = state.bots.map((bot) => facade.projectBotSummary(bot, state));
      return security.sendJson(res, 200, {
        ok: true,
        bots,
        activeId: state.activeId || bots[0]?.id || null,
        primaryBotId: state.primaryBotId || bots[0]?.id || null,
        total: bots.length,
      });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('GET', ENDPOINTS.BOT_DETAIL, async ({ res, params }) => {
    try {
      const botId = String(params?.id || '').trim();
      if (!validBotId(botId)) throw makeErr(400, 'INVALID_BOT_ID', '机器人 ID 无效');

      if (facade.isBridgeProxy()) {
        const client = facade.getBridgeClient();
        const remote = await client.call('GET', `/v1/bots/${encodeURIComponent(botId)}`);
        if (!remote?.bot) throw makeErr(404, 'BOT_NOT_FOUND', '找不到该机器人');
        return security.sendJson(res, 200, {
          ok: true,
          bot: facade.sanitizeBotDetail(remote.bot, { primaryBotId: remote.bot.isPrimary ? botId : null }),
        });
      }

      const { state } = facade.readBotsDocWithHash();
      const found = state.bots.find((b) => b.id === botId);
      if (!found) throw makeErr(404, 'BOT_NOT_FOUND', '找不到该机器人');
      return security.sendJson(res, 200, {
        ok: true,
        bot: facade.sanitizeBotDetail(found, state),
      });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('POST', ENDPOINTS.BOTS, async ({ res, body }) => {
    try {
      governor.assertWritable();
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw makeErr(400, 'INVALID_ARGUMENT', '请求体必须是对象');
      }
      const name = validateBotName(body.name);
      const id = 'bot_' + crypto.randomUUID();
      if (!validBotId(id)) throw makeErr(400, 'INVALID_BOT_ID', '无法生成有效的机器人 ID');

      let createdBot = null;
      const nextState = await facade.mutateBotsState((draft) => {
        const avatar = facade.pickNextAvatar(draft.bots, body.avatar);
        const color = typeof body.color === 'string' && /^#[0-9a-f]{6}$/i.test(body.color.trim())
          ? body.color.trim()
          : '#5b8cff';
        const persona = typeof body.persona === 'string' ? body.persona.slice(0, 8000) : '';
        const model = typeof body.model === 'string' ? body.model.trim().slice(0, 160) : '';
        const harness = typeof body.harness === 'string' && body.harness.trim()
          ? body.harness.trim().slice(0, 60)
          : 'dsh';
        const providerId = typeof body.providerId === 'string' ? body.providerId.trim().slice(0, 80) : '';

        createdBot = {
          id,
          name,
          color,
          avatar,
          ...(body.avatar ? { avatarChoice: 'manual' } : {}),
          persona,
          model,
          harness,
          agent: null,
          providerId,
          temperature: Number.isFinite(Number(body.temperature))
            ? Math.min(2, Math.max(0, Number(body.temperature)))
            : 0.7,
          supervisionEnabled: Boolean(body.supervisionEnabled),
          toolsEnabled: Boolean(body.toolsEnabled),
          containerEnabled: false,
          permissionRevision: 0,
          settingsRevision: 0,
          executionLocation: 'local',
          channels: { telegram: { connected: false, token: '' } },
          messages: [],
          files: [],
          skills: [],
          memory: { profile: '', journal: [] },
          summary: null,
          createdAt: Date.now(),
        };

        draft.bots = [...draft.bots, createdBot];
        if (!draft.primaryBotId) draft.primaryBotId = id;
        draft.activeId = id;
        return draft;
      });

      try {
        facade.store.ensureSpace(id);
      } catch (_) {}

      const savedBot = nextState.bots.find((b) => b.id === id) || createdBot;
      const summary = facade.projectBotSummary(savedBot, nextState);
      const detail = facade.sanitizeBotDetail(savedBot, nextState);

      sseHub?.publish({
        topic: contract.SSE_TOPICS.BOT_UPDATED,
        botId: id,
        payload: { action: 'created', bot: summary },
      });

      return security.sendJson(res, 201, { ok: true, bot: detail, summary });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('PATCH', ENDPOINTS.BOT_DETAIL, async ({ res, params, body }) => {
    try {
      governor.assertWritable();
      const botId = String(params?.id || '').trim();
      if (!validBotId(botId)) throw makeErr(400, 'INVALID_BOT_ID', '机器人 ID 无效');
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw makeErr(400, 'INVALID_ARGUMENT', '请求体必须是对象');
      }

      const nextState = await facade.mutateBotsState((draft) => {
        const idx = draft.bots.findIndex((b) => b.id === botId);
        if (idx < 0) throw makeErr(404, 'BOT_NOT_FOUND', '找不到该机器人');
        const bot = { ...draft.bots[idx] };

        if (Object.hasOwn(body, 'name')) {
          bot.name = validateBotName(body.name);
        }
        if (Object.hasOwn(body, 'avatar')) {
          if (typeof body.avatar !== 'string' || !/^[A-Za-z0-9_-]{1,48}$/.test(body.avatar.trim())) {
            throw makeErr(400, 'INVALID_AVATAR', '头像标识无效');
          }
          bot.avatar = body.avatar.trim();
          bot.avatarChoice = 'manual';
        }
        if (Object.hasOwn(body, 'color')) {
          if (typeof body.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(body.color.trim())) {
            throw makeErr(400, 'INVALID_COLOR', '颜色格式需为 #RRGGBB');
          }
          bot.color = body.color.trim();
        }
        if (Object.hasOwn(body, 'persona')) {
          if (typeof body.persona !== 'string' || body.persona.length > 8000) {
            throw makeErr(400, 'INVALID_PERSONA', '人设文本过长或无效');
          }
          bot.persona = body.persona;
        }
        if (Object.hasOwn(body, 'model')) {
          if (typeof body.model !== 'string' || body.model.length > 160) {
            throw makeErr(400, 'INVALID_MODEL', '模型名称无效');
          }
          bot.model = body.model.trim();
        }
        if (Object.hasOwn(body, 'providerId')) {
          if (typeof body.providerId !== 'string' || body.providerId.length > 80) {
            throw makeErr(400, 'INVALID_PROVIDER', '服务配置 ID 无效');
          }
          bot.providerId = body.providerId.trim();
        }
        if (Object.hasOwn(body, 'harness')) {
          if (typeof body.harness !== 'string' || !body.harness.trim() || body.harness.length > 80) {
            throw makeErr(400, 'INVALID_HARNESS', '执行器类型无效');
          }
          bot.harness = body.harness.trim();
        }
        if (Object.hasOwn(body, 'toolsEnabled')) {
          bot.toolsEnabled = Boolean(body.toolsEnabled);
        }
        if (Object.hasOwn(body, 'supervisionEnabled')) {
          bot.supervisionEnabled = Boolean(body.supervisionEnabled);
        }
        if (Object.hasOwn(body, 'temperature')) {
          const temp = Number(body.temperature);
          if (!Number.isFinite(temp) || temp < 0 || temp > 2) {
            throw makeErr(400, 'INVALID_TEMPERATURE', 'temperature 需在 0 到 2 之间');
          }
          bot.temperature = temp;
        }

        bot.settingsRevision = (Number.isSafeInteger(bot.settingsRevision) ? bot.settingsRevision : 0) + 1;
        draft.bots[idx] = bot;

        if (body.isPrimary === true) {
          draft.primaryBotId = botId;
        }
        if (body.active === true) {
          draft.activeId = botId;
        }
        if (Object.hasOwn(body, 'hidden')) {
          const hidden = new Set(Array.isArray(draft.hiddenBotIds) ? draft.hiddenBotIds : []);
          if (body.hidden) hidden.add(botId);
          else hidden.delete(botId);
          draft.hiddenBotIds = [...hidden];
        }
        return draft;
      });

      const updated = nextState.bots.find((b) => b.id === botId);
      const summary = facade.projectBotSummary(updated, nextState);
      const detail = facade.sanitizeBotDetail(updated, nextState);

      sseHub?.publish({
        topic: contract.SSE_TOPICS.BOT_UPDATED,
        botId,
        payload: { action: 'updated', bot: summary },
      });

      return security.sendJson(res, 200, { ok: true, bot: detail, summary });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('DELETE', ENDPOINTS.BOT_DETAIL, async ({ res, params }) => {
    try {
      governor.assertWritable();
      const botId = String(params?.id || '').trim();
      if (!validBotId(botId)) throw makeErr(400, 'INVALID_BOT_ID', '机器人 ID 无效');

      const { state: currentState } = facade.readBotsDocWithHash();
      if (!currentState.bots.some((b) => b.id === botId)) {
        throw makeErr(404, 'BOT_NOT_FOUND', '找不到该机器人');
      }
      if (currentState.bots.length <= 1) {
        throw makeErr(409, 'LAST_BOT_PROTECTED', '至少保留一个机器人，无法删除最后一个机器人');
      }

      const nextMin = Math.max(1, currentState.bots.length - 1);
      await facade.mutateBotsState((draft) => {
        draft.bots = draft.bots.filter((b) => b.id !== botId);
        if (draft.primaryBotId === botId) {
          draft.primaryBotId = draft.bots[0]?.id || null;
        }
        if (draft.activeId === botId) {
          draft.activeId = draft.bots[0]?.id || null;
        }
        draft.hiddenBotIds = (Array.isArray(draft.hiddenBotIds) ? draft.hiddenBotIds : []).filter((id) => id !== botId);
        return draft;
      }, { minBotCount: nextMin });

      sseHub?.publish({
        topic: contract.SSE_TOPICS.BOT_UPDATED,
        botId,
        payload: { action: 'deleted', deletedId: botId },
      });

      return security.sendJson(res, 200, { ok: true, deletedId: botId });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });
}

module.exports = { registerBotsRoutes, sendRouteError };
