'use strict';

const crypto = require('node:crypto');
const { readJson, writeJson, validBotId } = require('./persistence');
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const live = status => ['queued', 'running', 'superseding', 'canceling'].includes(status);
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const safeError = error => ({ code: /^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code || '') ? error.code : 'MOBILE_EXECUTION_UNCONFIRMED', message: '本次交办未确认完成，请核查原任务；不会自动重发。' });

// An adapter over the sole desktop owner. It never constructs another runtime,
// reads the desktop home, grants execution rights, or replays a reserved turn.
function createMobileWebHost({ getState, saveState, prepareMessages, acceptChat, stopChat, snapshot, authorize,
  assertOpen = () => {}, receiptFile, onChange = () => {} } = {}) {
  for (const fn of [getState, saveState, prepareMessages, acceptChat, stopChat, snapshot, authorize]) if (typeof fn !== 'function') throw new Error('Mobile host dependencies required');
  if (typeof receiptFile !== 'string' || !require('node:path').isAbsolute(receiptFile)) throw new Error('Absolute mobile receiptFile required');
  const valid = value => value?.version === 1 && Array.isArray(value.requests) && value.requests.length <= 1000 && value.requests.every(row =>
    id(row.deviceId) && id(row.requestId) && validBotId(row.botId) && id(row.streamId) && /^[a-f0-9]{64}$/.test(row.hash || '') && typeof row.status === 'string');
  const loaded = readJson(receiptFile, { version: 1, requests: [] }, valid);
  let data = loaded.value, fault = !!loaded.warning, closed = false;
  const busy = new Set(), progress = new Map();
  function ready() { if (closed) fail('MOBILE_CLOSED', '手机连接已关闭', 503); assertOpen(); if (fault) fail('MOBILE_STORAGE_UNAVAILABLE', '手机交办回执需要恢复，未启动新任务', 503); }
  function persist() { try { writeJson(receiptFile, data); } catch (_) { fault = true; fail('MOBILE_STORAGE_UNAVAILABLE', '手机交办回执保存失败，请核查原任务', 503); } }
  function principalCheck(principal) { ready(); if (!principal || !id(principal.id) || !Array.isArray(principal.botIds)) fail('MOBILE_UNAUTHORIZED', '请重新配对', 401); authorize(principal); }
  function botFor(principal, botId) {
    principalCheck(principal);
    if (!validBotId(botId) || !principal.botIds.includes(botId)) fail('MOBILE_FORBIDDEN', '没有这个 Bot 的访问权限', 403);
    const bots = getState().bots.filter(bot => bot.id === botId);
    if (bots.length !== 1) fail('MOBILE_BOT_NOT_FOUND', 'Bot 不可用', 404);
    return bots[0];
  }
  const botView = bot => ({ id: bot.id, name: String(bot.name || '').slice(0, 200), canSend: bot.executionLocation !== 'node',
    ...(bot.executionLocation === 'node' ? { reason: '此版本手机文字交办仅支持本机 Bot，请在桌面连接节点。' } : {}) });
  const notify = row => { try { onChange({ botId: row.botId, requestId: row.requestId }); } catch (_) {} };
  function own(principal, input) {
    botFor(principal, input?.botId);
    if (!id(input?.requestId)) fail('MOBILE_INVALID', '交办编号无效');
    const row = data.requests.find(item => item.deviceId === principal.id && item.requestId === input.requestId);
    if (!row || row.botId !== input.botId) fail('MOBILE_REQUEST_NOT_FOUND', '没有这个设备的交办', 404);
    return row;
  }
  function view(row) {
    const bot = getState().bots.find(item => item.id === row.botId);
    const message = bot?.messages?.find(item => item.kind === 'executor-result' && item.runId === row.streamId);
    const record = snapshot()?.records?.find(item => item.streamId === row.streamId && item.botId === row.botId);
    let status = record?.status || (['reserved', 'accepted', 'queued', 'running'].includes(row.status) ? 'unconfirmed' : row.status);
    if (message) status = 'succeeded';
    else if (status === 'succeeded') status = 'unconfirmed';
    return { requestId: row.requestId, botId: row.botId, streamId: row.streamId, status, createdAt: row.createdAt,
      ...(message ? { text: String(message.text || '') } : {}),
      ...(progress.has(row.streamId) && !message ? { progress: progress.get(row.streamId) } : {}),
      ...(row.error ? { error: row.error } : {}) };
  }
  function listBots(principal) { principalCheck(principal); return { ok: true, bots: getState().bots.filter(bot => principal.botIds.includes(bot.id)).map(botView) }; }
  function history(principal, { botId } = {}) {
    const bot = botFor(principal, botId);
    return { ok: true, bot: botView(bot), messages: (bot.messages || []).filter(message => ['user', 'bot'].includes(message.role)).slice(-200).map(message => ({
      id: String(message.id || ''), role: message.role, text: String(message.text || ''), ts: Number(message.ts) || 0,
      ...(typeof message.runId === 'string' ? { runId: message.runId } : {}) })),
    requests: data.requests.filter(row => row.deviceId === principal.id && row.botId === botId).slice(-100).map(view) };
  }
  function request(principal, input) { return { ok: true, request: view(own(principal, input)) }; }
  async function submit(principal, input = {}) {
    const bot = botFor(principal, input.botId);
    if (!id(input.requestId) || typeof input.text !== 'string' || !input.text.trim() || input.text.length > 6000 || input.text.includes('\0')) fail('MOBILE_INVALID', '请输入 1–6000 字文字和有效交办编号');
    const hash = digest(JSON.stringify([input.botId, input.text]));
    const prior = data.requests.find(row => row.deviceId === principal.id && row.requestId === input.requestId);
    if (prior) { if (prior.hash !== hash || prior.botId !== input.botId) fail('MOBILE_REQUEST_CONFLICT', '同一交办编号不能更换内容或 Bot', 409); return { ok: true, duplicate: true, request: view(prior) }; }
    if (!botView(bot).canSend) fail('MOBILE_REMOTE_UNSUPPORTED', '此版本手机交办仅支持本机 Bot', 409);
    const snap = snapshot();
    if (busy.has(bot.id) || snap?.closed || snap?.fault || snap?.lanes?.some(lane => lane.botId === bot.id && (lane.activeStreamId || lane.pendingStreamId || lane.blocked)) || snap?.records?.some(row => row.botId === bot.id && live(row.status))) fail('MOBILE_BOT_BUSY', 'Bot 正在执行或等待核查，请先处理原任务', 409);
    if (data.requests.length >= 1000) fail('MOBILE_RECEIPT_LIMIT', '手机交办回执已满，请在桌面处理', 409);
    const row = { deviceId: principal.id, requestId: input.requestId, botId: bot.id, streamId: 'mobile_' + crypto.randomUUID(), hash, status: 'reserved', createdAt: Date.now() };
    busy.add(bot.id);
    try {
      data.requests.push(row); persist(); // Reserve before any chat side effect.
      const state = getState(), current = botFor(principal, bot.id);
      const message = { id: 'msg_' + row.streamId, role: 'user', text: input.text, ts: row.createdAt, kind: 'mobile-user', requestId: row.requestId };
      const next = { ...state, bots: state.bots.map(item => item.id === bot.id ? { ...item, messages: [...(item.messages || []), message] } : item) };
      const saved = await saveState(next);
      if (saved?.ok === false) fail('MOBILE_MESSAGE_SAVE_FAILED', '用户消息无法保存', 503);
      ready(); botFor(principal, bot.id); notify(row);
      const prepared = prepareMessages(getState().bots.find(item => item.id === current.id));
      const messages = Array.isArray(prepared) ? prepared : prepared?.messages;
      const event = { sender: { isDestroyed: () => closed, send(channel, payload) {
        if (closed || payload?.streamId !== row.streamId) return;
        if (channel === 'llm:delta') progress.set(row.streamId, (progress.get(row.streamId) || '').concat(String(payload.text || '')).slice(-32000));
        if (channel === 'llm:error') { row.error = safeError(payload); row.status = 'unconfirmed'; }
        // Never treat transport completion as a durable assistant result.
        notify(row);
      } } };
      const guard = () => botFor(principal, bot.id);
      guard();
      const accepted = await acceptChat(event, { botId: bot.id, streamId: row.streamId, requestId: row.streamId, sourceMessageId: message.id, messages }, guard);
      if (accepted?.ok === false) throw Object.assign(new Error('Desktop rejected mobile turn'), { code: accepted.code });
      row.status = accepted?.status || 'accepted'; persist(); notify(row);
      return { ok: true, request: view(row) };
    } catch (error) {
      row.status = 'unconfirmed'; row.error = safeError(error);
      if (!fault) persist(); notify(row);
      throw error;
    } finally { busy.delete(bot.id); }
  }
  async function cancel(principal, input) { const row = own(principal, input); const result = await stopChat(row.streamId); return { ok: result?.ok !== false, request: view(row), ...(result?.ok === false ? { error: safeError(result) } : {}) }; }
  function close() { closed = true; progress.clear(); }
  return { listBots, history, submit, request, cancel, close };
}
module.exports = { createMobileWebHost };
