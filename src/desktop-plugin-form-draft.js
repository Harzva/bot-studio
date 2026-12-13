'use strict';

// Personal desktop forms also exist before the first Bot. This adapter can only
// run the two text transformations of the signed, capability-free plugin. The
// host owns the model call and attributes the confirmation to the live window.
const ID = 'form-draft';
const limits = {
  bot: { name: 20, persona: 1800 }, project: { name: 100, description: 1600 },
  task: { goal: 1000, acceptanceCriteria: 1600 }, delegation: { title: 60, instruction: 2400 }
};
function fail(code) { return { ok: false, code }; }
function requireState(condition, code = 'FORM_DRAFT_SCOPE') {
  if (!condition) throw Object.assign(new Error(code), { code });
}
function validText(value, max) {
  return typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\0') && value.isWellFormed();
}
function requestOf(raw) {
  requireState(raw && typeof raw === 'object' && !Array.isArray(raw) &&
    Object.keys(raw).every(k => ['kind','brief','language'].includes(k)) &&
    typeof raw.kind === 'string' && Object.hasOwn(limits, raw.kind) &&
    validText(raw.brief, 2000) && ['zh-CN','en'].includes(raw.language), 'FORM_DRAFT_INPUT');
  return { kind: raw.kind, brief: raw.brief.trim(), language: raw.language };
}

function createFormDraftHandler(ctx) {
  const active = new WeakSet();
  return async function suggest(event, raw) {
    const win = ctx.win, owner = event?.sender, frame = event?.senderFrame, config = ctx.config;
    const current = () => win && ctx.win === win && !win.isDestroyed() && owner && owner === win.webContents &&
      !owner.isDestroyed() && frame && frame === owner.mainFrame && config && config === ctx.config;
    if (!current()) return fail('FORM_DRAFT_SCOPE');
    if (active.has(owner)) return fail('FORM_DRAFT_BUSY');
    const controller = new AbortController(), signal = controller.signal;
    const cancel = () => controller.abort();
    const navigate = (_event, _url, _inPlace, mainFrame) => { if (mainFrame) cancel(); };
    active.add(owner);
    owner.once('destroyed', cancel);
    owner.on('did-start-navigation', navigate);
    try {
      ctx.assertExecutionOpen();
      const request = requestOf(raw), {kind, brief} = request;
      const api = { ...config.effective() };
      if (!api?.apiKey || !api.model || api.source === 'chatgpt-plan') return fail('FORM_DRAFT_MODEL_REQUIRED');
      const service = ctx.desktopPluginHost?.manager?.service;
      if (!service) return fail('FORM_DRAFT_PLUGIN_REQUIRED');
      const { epoch, releaseDigest, record } = service.binding(ID);
      const manifest = record.release.manifest;
      requireState(manifest.id === ID && manifest.capabilities.length === 0 &&
        ['prepare','preview'].every(method => manifest.contributions.actions.some(item =>
          item.id === ID + '.' + method && item.method === method && item.capabilities.length === 0 &&
          item.visibility.length === 1 && item.visibility[0] === 'app')), 'FORM_DRAFT_PLUGIN_REQUIRED');
      function guard() {
        ctx.assertExecutionOpen();
        requireState(!signal.aborted && current() && ctx.desktopPluginHost?.manager?.service === service);
        const live = service.binding(ID), latest = config.effective();
        requireState(live.epoch === epoch && live.releaseDigest === releaseDigest &&
          ['apiKey','baseUrl','profileId','model','source'].every(k => latest[k] === api[k]));
      }
      const t = ctx.uiText;
      const destination = new URL(api.baseUrl).origin;
      const detail = [
        t('默认 API 模型', 'Default API model') + ' · ' + api.model + ' · ' + destination,
        'Form Draft ' + manifest.version + ' · ' + kind,
        t('插件将整理简述并校验模型回复。仅回填下方简述对应的草稿，不提交表单。', 'The plugin prepares the brief and checks the response. Only the editable fields are filled. Nothing is submitted.'),
        brief
      ].join('\n\n');
      const result = await ctx.dialog.showMessageBox(win, {
        type: 'question', title: 'Bot Studio', message: t('发送简述并填写草稿？', 'Send the brief and fill this draft?'),
        detail, buttons: [t('取消', 'Cancel'), t('发送并填写', 'Send and fill')], defaultId: 0, cancelId: 0, signal
      });
      if (result?.response !== 1) return fail('FORM_DRAFT_CANCELLED');
      guard();
      const context = { scope: { surface: 'personal-form', kind }, capabilities: [], signal, guard };
      const prepared = await service.invoke(ID, ID + '.prepare', request, context);
      guard();
      const messages = prepared?.messages;
      requireState(prepared?.kind === kind && Array.isArray(messages) && messages.length === 2 &&
        messages[0]?.role === 'system' && validText(messages[0].content, 4000) &&
        messages[1]?.role === 'user' && messages[1].content === brief, 'FORM_DRAFT_INVALID');
      const answer = await ctx.trackExecution(ctx.llm.chatOnce({
        apiKey: api.apiKey, baseUrl: api.baseUrl, model: api.model, rejectRedirect: true,
        messages: [{role:'system', content:messages[0].content}, {role:'user', content:brief}],
        maxTokens: 1400, timeoutMs: 45000, signal
      }));
      guard();
      requireState(!answer?.tool_calls?.length && validText(answer?.text, 12000), 'FORM_DRAFT_INVALID');
      const preview = await service.invoke(ID, ID + '.preview', {kind, text:answer.text}, context);
      guard();
      const fields = preview?.fields, schema = limits[kind];
      requireState(preview?.kind === kind && preview.saved === false && fields && typeof fields === 'object' &&
        Object.keys(fields).length === Object.keys(schema).length &&
        Object.entries(schema).every(([name, max]) => Object.hasOwn(fields,name) && validText(fields[name],max)), 'FORM_DRAFT_INVALID');
      return { ok:true, fields:Object.fromEntries(Object.keys(schema).map(name => [name, fields[name]])) };
    } catch (e) {
      if (signal.aborted) return fail('FORM_DRAFT_SCOPE');
      if (['FORM_DRAFT_INPUT','FORM_DRAFT_PLUGIN_REQUIRED','FORM_DRAFT_INVALID','FORM_DRAFT_SCOPE','TIMEOUT'].includes(e?.code)) return fail(e.code);
      if (e?.code === 'DESKTOP_PLUGIN_DISABLED') return fail('FORM_DRAFT_PLUGIN_REQUIRED');
      if (e?.status === 401 || e?.status === 403) return fail('FORM_DRAFT_MODEL_REQUIRED');
      return fail(e?.status === 429 ? 'FORM_DRAFT_RATE_LIMIT' : 'FORM_DRAFT_FAILED');
    } finally {
      active.delete(owner);
      owner.removeListener('destroyed', cancel);
      owner.removeListener('did-start-navigation', navigate);
    }
  };
}
module.exports = { createFormDraftHandler };
