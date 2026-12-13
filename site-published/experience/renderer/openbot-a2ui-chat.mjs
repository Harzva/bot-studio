import { catalogId } from 'a2page/catalog';
import { mountPage } from 'a2page/renderer';
import viewGuardrails from '../src/view-guardrails.js';
import './openbot-pages.mjs';

if (typeof window !== 'undefined') {
  window.OpenBotViewGuardrails = Object.freeze({ ...viewGuardrails });
}

const block = /(?:^|\r?\n)```a2ui[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/;
const fence = /(?:^|\n)[ \t]*(?:```|~~~)/;
const maxReply = 128 * 1024;
const markdown = window.OpenBotMarkdown;

class InlineSurface extends HTMLElement {
  connectedCallback() {
    if (!this.surface || this.dispose) return;
    try {
      this.dispose = mountPage(this, { surface: this.surface });
      this.dataset.ready = 'true';
      this._guardDispose = viewGuardrails.bindInlineCardHeightGuard(this, {
        fallbackPx: 150,
        maxPx: 800,
        settleMs: 100,
      });
      this._contextDispose = viewGuardrails.bindSilentChecklistSync({
        container: this,
        send: payload => window.grokbot?.updateUiModelContext?.(payload),
        debounceMs: 80,
        getMeta: () => {
          if (!this.botId || !this.messageId || typeof window.grokbot?.updateUiModelContext !== 'function') return null;
          const titleNode = this.querySelector('.caption, h3, h4');
          const title = titleNode?.textContent?.trim()?.slice(0, 160) || 'A2UI 清单';
          return {
            botId: this.botId,
            viewId: 'a2ui:' + this.messageId,
            source: 'a2ui',
            title,
            summaryLabel: title,
            kind: 'a2ui-checklist',
            structured: { messageId: this.messageId },
          };
        },
      });
    } catch {
      this._contextDispose?.();
      this._contextDispose = undefined;
      this._guardDispose?.();
      this._guardDispose = undefined;
      this.removeAttribute('data-ready');
    }
  }

  disconnectedCallback() {
    queueMicrotask(() => {
      if (this.isConnected) return;
      this._contextDispose?.();
      this._contextDispose = undefined;
      this._guardDispose?.();
      this._guardDispose = undefined;
      this.dispose?.();
      this.dispose = undefined;
    });
  }
}

customElements.define('openbot-inline-a2ui', InlineSurface);

function previousViews(box, botId, messages) {
  const views = new Map();
  const ids = new Set(), duplicates = new Set();
  for (const message of messages) {
    if (!message?.id) continue;
    if (ids.has(message.id)) duplicates.add(message.id);
    ids.add(message.id);
  }
  for (const view of box.querySelectorAll('.msg-body > openbot-inline-a2ui[data-ready]')) {
    if (view.botId !== botId || !view.messageId || duplicates.has(view.messageId)) continue;
    if (views.has(view.messageId)) {
      views.delete(view.messageId);
      duplicates.add(view.messageId);
    } else views.set(view.messageId, view);
  }
  return views;
}

function renderReply(body, message, views) {
  const source = message?.text;
  if (!markdown || !['bot', 'assistant'].includes(message?.role) || message.error || message.stopped ||
      message.canceled || message.interrupted || typeof source !== 'string' || source.length > maxReply ||
      (message.completionStatus && !['confirmed', 'not-required'].includes(message.completionStatus))) return false;
  const raw = source.trimEnd();
  const match = block.exec(raw);
  if (!match) return false;
  const summary = raw.slice(0, match.index).trimEnd();
  if (fence.test(summary) || fence.test(match[1])) return false;
  const messageId = message.id;
  const botId = body.closest('.msg')?.dataset.chatBotId;
  const prior = messageId && views?.get(messageId);
  let view;
  if (prior && prior.botId === botId && prior.original === source) {
    view = prior;
    views.delete(messageId);
  } else {
    let surface;
    try {
      surface = JSON.parse(match[1]);
    } catch {
      return false;
    }
    view = body.ownerDocument.createElement('openbot-inline-a2ui');
    view.surface = surface;
    view.original = source;
    view.botId = botId;
    view.messageId = messageId;
  }
  const content = body.ownerDocument.createDocumentFragment();
  if (summary) content.append(markdown.render(summary, { links: true }));
  body.replaceChildren(content, view);
  if (view.dataset.ready !== 'true') {
    body.replaceChildren();
    return false;
  }
  return true;
}

function prepareDraft(text, translate) {
  const command = /^\/a2ui(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!command) return null;
  const request = command[1] || translate('把最近的会后行动项整理成可勾选的清单。', 'Turn the latest meeting action items into a checklist.');
  const label = translate('核对负责人', 'Review the owner');
  const example = {
    version: '1.0',
    createSurface: {
      surfaceId: 'page', catalogId,
      components: [
        { id: 'root', component: 'Column', children: ['check'] },
        { id: 'check', component: 'CheckBox', label, value: { '@path': '/reviewed' } },
      ],
      dataModel: { reviewed: false },
    },
  };
  const instructions = translate(
    '先用一句话说明结果，再在回复末尾输出唯一的 a2ui 代码块。根据实际事项组合 Column、Row、Text、Card、Divider、CheckBox；组件 ID 唯一，所有组件从 root 可达。不要编造缺失信息；勾选只表示预览，不执行任务。请按这个 A2UI 1.0 格式替换示例内容：',
    'Give a one-sentence summary, then finish with exactly one a2ui block. Compose Column, Row, Text, Card, Divider and CheckBox for the actual task, using unique IDs reachable from root. Do not invent missing details; checking a box does not execute a task. Replace the sample contents using this A2UI 1.0 format:'
  );
  return request + '\n\n' + instructions + '\n\n```a2ui\n' + JSON.stringify(example, null, 2) + '\n```';
}

const STRIP_SKIP_KEYS = new Set([
  '__proto__', 'constructor', 'prototype', 'toJSON',
  'a2uiSurface', 'actions', 'questions', 'schema', 'preview', 'truncated',
]);

function isPlainObj(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function formatReadOnlyValue(value) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value.slice(0, 600);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    const json = JSON.stringify(value);
    return json.length > 600 ? json.slice(0, 600) + '…' : json;
  } catch {
    return '[Object]';
  }
}

function mountActivityStrip(container, activityEvent, options = {}) {
  if (!container || typeof container.replaceChildren !== 'function' || !container.ownerDocument) {
    return () => {};
  }
  const doc = container.ownerDocument;
  const previousStrip = container.querySelector?.('.ob-activity-strip');
  const prevId = previousStrip?.dataset?.activityId || '';
  const prevOpen = Boolean(previousStrip?.open);
  if (typeof container._obActivityDispose === 'function') {
    container._obActivityDispose();
    container._obActivityDispose = undefined;
  }
  if (!isPlainObj(activityEvent)) {
    container.replaceChildren();
    return () => {};
  }

  const content = isPlainObj(activityEvent.content)
    ? activityEvent.content
    : (Array.isArray(activityEvent.patch) ? { patch: activityEvent.patch } : activityEvent);
  const activityId = String(
    activityEvent.messageId || content.cardId || content.activityId || activityEvent.subagentRunId || 'activity'
  ).slice(0, 160);
  const activityType = String(
    activityEvent.activityType || content.archetype || activityEvent.type || 'generic'
  ).slice(0, 80);
  const title = String(
    options?.title || content.title || content.boardTitle || content.toolName ||
    activityEvent.name || content.sourceType || activityType
  ).slice(0, 160);
  const metaText = String(
    content.risk || content.status || (activityEvent.subagentRunId ? `subagent:${activityEvent.subagentRunId}` : '') || ''
  ).slice(0, 80);

  const details = doc.createElement('details');
  details.className = 'ob-activity-strip';
  details.dataset.activityId = activityId;
  details.dataset.activityType = activityType;
  details.open = prevId === activityId
    ? prevOpen
    : (options?.collapsed === false || options?.open === true);

  const summary = doc.createElement('summary');
  summary.className = 'ob-activity-strip-summary';
  const badge = doc.createElement('span');
  badge.className = 'ob-activity-badge';
  badge.textContent = activityType;
  const titleEl = doc.createElement('span');
  titleEl.className = 'ob-activity-title';
  titleEl.textContent = title;
  summary.append(badge, titleEl);
  if (metaText) {
    const metaEl = doc.createElement('span');
    metaEl.className = 'ob-activity-meta';
    metaEl.textContent = metaText;
    summary.append(metaEl);
  }

  const body = doc.createElement('div');
  body.className = 'ob-activity-strip-body';

  let surfaceDispose = null;
  let heightGuardDispose = null;
  let checklistSyncDispose = null;
  let surfaceMounted = false;

  const surfaceCandidate = content.a2uiSurface || activityEvent.a2uiSurface;
  if (isPlainObj(surfaceCandidate)) {
    const surfaceHost = doc.createElement('div');
    surfaceHost.className = 'ob-activity-surface';
    try {
      surfaceDispose = mountPage(surfaceHost, { surface: surfaceCandidate });
      heightGuardDispose = viewGuardrails.bindInlineCardHeightGuard(surfaceHost, {
        fallbackPx: 120,
        maxPx: 600,
        settleMs: 100,
      });
      const targetBotId = options?.botId || content.botId;
      checklistSyncDispose = viewGuardrails.bindSilentChecklistSync({
        container: surfaceHost,
        send: payload => window.grokbot?.updateUiModelContext?.(payload),
        debounceMs: 80,
        getMeta: () => {
          if (!targetBotId || typeof window.grokbot?.updateUiModelContext !== 'function') return null;
          return {
            botId: targetBotId,
            viewId: 'a2ui-activity:' + activityId,
            source: 'a2ui',
            title,
            summaryLabel: title,
            kind: 'a2ui-activity-checklist',
            structured: { activityId, activityType },
          };
        },
      });
      body.append(surfaceHost);
      surfaceMounted = true;
    } catch {
      checklistSyncDispose?.();
      checklistSyncDispose = null;
      heightGuardDispose?.();
      heightGuardDispose = null;
      surfaceDispose?.();
      surfaceDispose = null;
      surfaceHost.remove();
    }
  }

  if (!surfaceMounted) {
    const dl = doc.createElement('dl');
    dl.className = 'ob-activity-fields';
    let count = 0;
    for (const key of Object.keys(content)) {
      if (STRIP_SKIP_KEYS.has(key)) continue;
      if (count >= 24) break;
      const row = doc.createElement('div');
      row.className = 'ob-activity-field-row';
      const dt = doc.createElement('dt');
      dt.textContent = String(key).slice(0, 80);
      const dd = doc.createElement('dd');
      dd.textContent = formatReadOnlyValue(content[key]);
      row.append(dt, dd);
      dl.append(row);
      count++;
    }
    if (count > 0) body.append(dl);
    if (content.truncated === true && typeof content.preview === 'string' && content.preview) {
      const pre = doc.createElement('pre');
      pre.className = 'ob-activity-preview';
      pre.textContent = content.preview.slice(0, 2000);
      body.append(pre);
    }
  }

  const onAction = typeof options?.onAction === 'function' ? options.onAction : null;
  const answerInputs = new Map();
  if (onAction && Array.isArray(content.questions) && content.questions.length) {
    const formFields = doc.createElement('div');
    formFields.className = 'ob-activity-questions';
    for (const q of content.questions.slice(0, 32)) {
      if (!isPlainObj(q) || typeof q.id !== 'string' || !q.id) continue;
      const fieldWrap = doc.createElement('div');
      fieldWrap.className = 'ob-activity-question';
      const label = doc.createElement('label');
      label.className = 'ob-activity-question-label';
      label.textContent = String(q.header || q.question || q.id).slice(0, 160);
      const inputId = 'ob-act-q-' + q.id.replace(/[^A-Za-z0-9_-]/g, '_');
      label.htmlFor = inputId;
      let control;
      if (Array.isArray(q.options) && q.options.length > 0 && !q.isOther) {
        control = doc.createElement('select');
        control.className = 'ob-activity-select';
        const emptyOpt = doc.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = '请选择';
        control.append(emptyOpt);
        for (const opt of q.options.slice(0, 32)) {
          const optEl = doc.createElement('option');
          const optLabel = isPlainObj(opt) ? String(opt.label || '') : String(opt);
          optEl.value = optLabel;
          optEl.textContent = optLabel;
          control.append(optEl);
        }
      } else {
        control = doc.createElement('input');
        control.className = 'ob-activity-input';
        control.type = q.isSecret ? 'password' : 'text';
        control.placeholder = String(q.question || '').slice(0, 160);
      }
      control.id = inputId;
      answerInputs.set(q.id, control);
      fieldWrap.append(label, control);
      formFields.append(fieldWrap);
    }
    if (formFields.childElementCount > 0) body.append(formFields);
  }

  if (onAction && Array.isArray(content.actions) && content.actions.length) {
    const actionsRow = doc.createElement('div');
    actionsRow.className = 'ob-activity-actions';
    for (const action of content.actions.slice(0, 8)) {
      if (!isPlainObj(action) || typeof action.actionId !== 'string' || !action.actionId) continue;
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'btn ob-activity-action-btn' + (action.style ? ' is-' + String(action.style).replace(/[^a-z0-9_-]/gi, '') : '');
      btn.textContent = String(action.label || action.actionId).slice(0, 80);
      btn.dataset.actionId = action.actionId;
      if (typeof action.operationId === 'string') btn.dataset.operationId = action.operationId;
      btn.addEventListener('click', () => {
        const answers = {};
        for (const [qId, control] of answerInputs.entries()) {
          const val = String(control.value || '');
          answers[qId] = { answers: val ? [val] : [] };
        }
        const payload = answerInputs.size > 0
          ? { answers }
          : (content.requestId ? { requestId: content.requestId } : {});
        onAction({
          cardId: String(content.cardId || activityId),
          actionId: action.actionId,
          operationId: String(action.operationId || `${activityId}:${action.actionId}`),
          messageId: activityId,
          activityType,
          payload,
        });
      });
      actionsRow.append(btn);
    }
    if (actionsRow.childElementCount > 0) body.append(actionsRow);
  }

  details.append(summary, body);
  details.dataset.ready = 'true';
  container.replaceChildren(details);

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    checklistSyncDispose?.();
    checklistSyncDispose = null;
    heightGuardDispose?.();
    heightGuardDispose = null;
    surfaceDispose?.();
    surfaceDispose = null;
    if (container._obActivityDispose === dispose) {
      container._obActivityDispose = undefined;
    }
    if (details.parentNode === container) {
      details.remove();
    }
  };
  container._obActivityDispose = dispose;
  return dispose;
}

window.OpenBotA2uiChat = Object.freeze({ renderReply, previousViews, prepareDraft, mountActivityStrip });
