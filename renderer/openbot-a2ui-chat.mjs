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
      const syncer = viewGuardrails.createSilentContextSync({
        send: payload => window.grokbot?.updateUiModelContext?.(payload),
        debounceMs: 80,
      });
      const emitState = () => {
        if (!this.botId || !this.messageId || typeof window.grokbot?.updateUiModelContext !== 'function') return;
        syncer.schedule(() => {
          const items = viewGuardrails.collectA2uiCheckboxes(this);
          if (!items.length) return null;
          const checked = items.filter(i => i.checked).map(i => i.label);
          const unchecked = items.filter(i => !i.checked).map(i => i.label);
          const titleNode = this.querySelector('.caption, h3, h4');
          const title = titleNode?.textContent?.trim()?.slice(0, 160) || 'A2UI 清单';
          return {
            botId: this.botId,
            viewId: 'a2ui:' + this.messageId,
            source: 'a2ui',
            title,
            content: [{
              type: 'text',
              text: `${title}：已勾选 ${checked.length}/${items.length}（${checked.join('、') || '无'}）`,
            }],
            structuredContent: {
              kind: 'a2ui-checklist',
              messageId: this.messageId,
              total: items.length,
              checked,
              unchecked,
            },
          };
        });
      };
      const onInteract = () => queueMicrotask(emitState);
      this.addEventListener('change', onInteract);
      this._contextDispose = () => {
        this.removeEventListener('change', onInteract);
        syncer.dispose();
      };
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

window.OpenBotA2uiChat = Object.freeze({ renderReply, previousViews, prepareDraft });
