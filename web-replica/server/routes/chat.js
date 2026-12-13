'use strict';

const crypto = require('node:crypto');
const { validBotId, makeErr, redactText, llm } = require('../runtime-facade');
const { serviceFor, mediaId } = require('./bot-services');
const { sendRouteError } = require('./bots');

function delay(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve(false);
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function buildMessagesForLlm(bot, latestUserText) {
  const msgs = [];
  if (typeof bot.persona === 'string' && bot.persona.trim()) {
    msgs.push({ role: 'system', content: bot.persona.trim() });
  }
  const history = Array.isArray(bot.messages) ? bot.messages.slice(-16) : [];
  for (const m of history) {
    const content = String(m?.text ?? m?.content ?? '').trim();
    if (!content) continue;
    msgs.push({ role: m?.role === 'user' ? 'user' : 'assistant', content });
  }
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user' || msgs[msgs.length - 1].content !== latestUserText) {
    msgs.push({ role: 'user', content: latestUserText });
  }
  return msgs;
}

function resolveEffectiveConnection(facade, bot, body) {
  const cfg = facade.getConfig();
  // A missing binding must never send this conversation to the default account.
  const eff = cfg.effective(bot.providerId || undefined);
  if (eff.source === 'chatgpt-plan') throw makeErr(409, 'DESKTOP_PLAN_REQUIRED', '请在关联的桌面会话中使用订阅账号');
  const model = (typeof body?.model === 'string' && body.model.trim())
    ? body.model.trim().slice(0, 160)
    : (bot.model || eff.model || llm.DEFAULT_MODEL);
  return { ...eff, model };
}

function registerChatRoutes({ router, facade, governor, sseHub, security, contract, trackBackgroundWrite }) {
  const ENDPOINTS = contract.ENDPOINTS;
  const TOPICS = contract.SSE_TOPICS;

  async function persistAssistantReply(botId, userMessageId, assistantMsg) {
    // A deleted/replaced Bot must not receive a previous instance's reply.
    // A fenced write is a failed receipt, never a completed conversation.
    await facade.mutateBotsState((draft) => {
      const target = draft.bots.find((b) => b.id === botId);
      if (!target?.messages?.some(m => m.id === userMessageId && m.role === 'user')) {
        throw makeErr(409, 'CHAT_CONTEXT_CHANGED', '会话已更改，回复未写入，请先核对原任务。');
      }
      target.messages.push(assistantMsg);
      return draft;
    });
  }

  function finalizeAborted(entry, runId) {
    if (!entry || entry.abortedEmitted) return;
    entry.abortedEmitted = true;
    entry.finished = true;
    sseHub?.unregisterRun?.(runId);
    sseHub?.publish({
      topic: TOPICS.CHAT_ABORTED,
      runId,
      botId: entry.botId,
      payload: {
        messageId: entry.messageId,
        accumulated: entry.accumulated || '',
        reason: 'user_abort',
      },
    });
    sseHub?.publish({
      topic: TOPICS.RUN_STATUS,
      runId,
      botId: entry.botId,
      payload: { status: 'aborted', messageId: entry.messageId },
    });
  }

  router.on('POST', ENDPOINTS.BOT_CHAT, async ({ res, params, body }) => {
    try {
      governor.assertWritable();
      const botId = String(params?.id || '').trim();
      if (!validBotId(botId)) throw makeErr(400, 'INVALID_BOT_ID', '机器人 ID 无效');
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw makeErr(400, 'INVALID_ARGUMENT', '请求体必须是对象');
      }

      const rawText = typeof body.text === 'string' ? body.text.trim() : '';
      if (!rawText || rawText.length > 16000 || rawText.includes('\0')) {
        throw makeErr(400, 'INVALID_MESSAGE', '消息内容需为 1 到 16000 个字符');
      }

      const requestId = typeof body.requestId === 'string' && body.requestId.trim()
        ? body.requestId.trim().slice(0, 128)
        : undefined;
      const useEcho = Boolean(facade.testEchoLlm);
      const service = !useEcho && serviceFor(botId, governor);
      if (!useEcho && botId === mediaId && !service) {
        throw makeErr(409, 'BOT_SERVICE_DISABLED', '当前工作台未启用媒体服务，消息没有发送。');
      }
      const runId = 'run_' + crypto.randomUUID();
      const userMessageId = 'msg_' + crypto.randomUUID();
      const assistantMessageId = 'msg_' + crypto.randomUUID();

      let botSnapshot = null;
      let conn;
      await facade.mutateBotsState((draft) => {
        const bot = draft.bots.find((b) => b.id === botId);
        if (!bot) throw makeErr(404, 'BOT_NOT_FOUND', '找不到该机器人');
        if (requestId && bot.messages?.some(m => m.role === 'user' && m.requestId === requestId)) {
          throw makeErr(409, 'CHAT_ALREADY_ACCEPTED', '此请求已受理，请查看原会话。');
        }
        conn = service || useEcho ? { model: null } : resolveEffectiveConnection(facade, bot, body);
        const userMsg = {
          id: userMessageId,
          role: 'user',
          text: rawText,
          ts: Date.now(),
          ...(requestId ? { requestId } : {}),
        };
        bot.messages = [...(Array.isArray(bot.messages) ? bot.messages : []), userMsg];
        draft.activeId = botId;
        botSnapshot = structuredClone(bot);
        return draft;
      });

      const controller = new AbortController();
      const runEntry = {
        runId,
        botId,
        messageId: assistantMessageId,
        controller,
        accumulated: '',
        aborted: false,
        abortedEmitted: false,
        finished: false,
      };
      facade.activeRuns.set(runId, runEntry);
      sseHub?.registerRun(runId, controller, { botId, messageId: assistantMessageId });

      sseHub?.publish({
        topic: TOPICS.RUN_STATUS,
        runId,
        botId,
        payload: { status: 'running', messageId: assistantMessageId },
      });

      security.sendJson(res, 202, {
        ok: true,
        runId,
        botId,
        userMessageId,
        messageId: assistantMessageId,
      });

      // Stream asynchronously without blocking HTTP response
      const releaseWrite = trackBackgroundWrite?.();
      setImmediate(async () => {
        try {
          governor.assertWritable();
          if (service) {
            const reply = await service.chat({ requestId: requestId || runId, text: rawText, signal: controller.signal });
            runEntry.accumulated = reply.text;
            runEntry.jobId = reply.jobId;
            conn.model = reply.model;
          } else if (useEcho) {
            const snippet = rawText.replace(/\s+/g, ' ').slice(0, 36);
            const chunks = [
              `[${botSnapshot.name || botId}] `,
              '收到消息：',
              `「${snippet}」`,
              '。',
              '正在通过',
              '单一全局 SSE ',
              '流式返回响应',
              '，支持并发多卡片',
              '与实时中断',
              '控制。',
            ];
            for (const piece of chunks) {
              const ok = await delay(70, controller.signal);
              if (!ok || controller.signal.aborted || runEntry.aborted) {
                finalizeAborted(runEntry, runId);
                return;
              }
              runEntry.accumulated += piece;
              sseHub?.publish({
                topic: TOPICS.CHAT_DELTA,
                runId,
                botId,
                payload: {
                  delta: piece,
                  messageId: assistantMessageId,
                  accumulated: runEntry.accumulated,
                },
              });
            }
          } else {
            const messages = buildMessagesForLlm(botSnapshot, rawText);
            const result = await llm.streamChat({
              baseUrl: conn.baseUrl,
              apiKey: conn.apiKey,
              model: conn.model,
              temperature: Number.isFinite(botSnapshot.temperature) ? botSnapshot.temperature : 0.7,
              messages,
              signal: controller.signal,
              onDelta: (delta) => {
                if (controller.signal.aborted || runEntry.aborted) return;
                runEntry.accumulated += delta;
                sseHub?.publish({
                  topic: TOPICS.CHAT_DELTA,
                  runId,
                  botId,
                  payload: {
                    delta,
                    messageId: assistantMessageId,
                    accumulated: runEntry.accumulated,
                  },
                });
              },
            });
            if (!runEntry.accumulated && typeof result?.text === 'string') {
              runEntry.accumulated = result.text;
            }
          }

          if (controller.signal.aborted || runEntry.aborted) {
            finalizeAborted(runEntry, runId);
            return;
          }

          runEntry.finished = true;
          sseHub?.unregisterRun?.(runId);

          const finalText = runEntry.accumulated;
          await persistAssistantReply(botId, userMessageId, {
            id: assistantMessageId,
            role: 'assistant',
            text: finalText,
            ts: Date.now(),
            ...(runEntry.jobId ? { jobId: runEntry.jobId } : {}),
            model: conn.model,
            runId,
          });

          sseHub?.publish({
            topic: TOPICS.CHAT_DONE,
            runId,
            botId,
            payload: {
              messageId: assistantMessageId,
              ...(runEntry.jobId ? { jobId: runEntry.jobId } : {}),
              content: finalText,
              text: finalText,
              accumulated: finalText,
              model: conn.model,
            },
          });
          sseHub?.publish({
            topic: TOPICS.RUN_STATUS,
            runId,
            botId,
            payload: { status: 'done', messageId: assistantMessageId },
          });
        } catch (err) {
          if (controller.signal.aborted || runEntry.aborted || err?.code === 'ABORTED') {
            finalizeAborted(runEntry, runId);
            return;
          }
          runEntry.finished = true;
          sseHub?.unregisterRun?.(runId);
          const safeMsg = redactText(String(err?.message || '对话生成失败'), conn?.apiKey);
          sseHub?.publish({
            topic: TOPICS.CHAT_ERROR,
            runId,
            botId,
            payload: {
              code: err?.code || 'LLM_ERROR',
              message: safeMsg,
              messageId: assistantMessageId,
            },
          });
          sseHub?.publish({
            topic: TOPICS.RUN_STATUS,
            runId,
            botId,
            payload: { status: 'error', messageId: assistantMessageId, code: err?.code || 'LLM_ERROR' },
          });
        } finally {
          releaseWrite?.();
        }
      });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('POST', ENDPOINTS.RUN_ABORT, async ({ res, params }) => {
    try {
      governor.assertWritable();
      const runId = String(params?.runId || '').trim();
      if (!runId) throw makeErr(400, 'INVALID_RUN_ID', 'runId 无效');

      const entry = facade.activeRuns.get(runId);
      const hubAborted = sseHub?.abortRun?.(runId, 'user_abort') || false;

      if (!entry && !hubAborted) {
        throw makeErr(404, 'RUN_NOT_FOUND', '未找到正在进行的会话运行');
      }

      if (entry && entry.finished && !entry.aborted) {
        return security.sendJson(res, 200, { ok: true, runId, aborted: false, status: 'already_finished' });
      }

      if (entry) {
        entry.aborted = true;
        if (!entry.controller.signal.aborted) {
          try { entry.controller.abort('user_abort'); } catch (_) {}
        }
        finalizeAborted(entry, runId);
      }

      return security.sendJson(res, 200, { ok: true, runId, aborted: true });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });
}

module.exports = { registerChatRoutes };
