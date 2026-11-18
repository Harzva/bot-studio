import { catalogId } from 'a2page/catalog';
import { mountPage } from 'a2page/renderer';
import replyFormat from '../src/bot-page-reply.js';

const { readPageReply } = replyFormat;

function promptFor(request, tr, page) {
  const example = {
    title: tr('会议跟进', 'Meeting follow-up'),
    surface: {
      version: '1.0',
      createSurface: {
        surfaceId: 'page', catalogId,
        components: [
          { id: 'root', component: 'Column', children: ['item'] },
          { id: 'item', component: 'CheckBox', label: tr('核对负责人', 'Review the owner'), value: { '@path': '/reviewed' } },
        ],
        dataModel: { reviewed: false },
      },
    },
  };
  const instructions = tr(
    '请给出一句简短说明，并在回复末尾附一个 a2page 代码块。块中只放 JSON，包含 title 和 surface 两项。布局可用 Column、Row、Text、Card、Divider、CheckBox。组件 ID 唯一，所有组件从 root 可达。保留原有的事实，缺失的信息留待确认。勾选仅改变预览。请按以下格式返回完整页面。',
    'Write one short sentence and finish with a single a2page block. Its JSON has exactly two fields: title and surface. Use Column, Row, Text, Card, Divider and CheckBox. Use unique IDs reachable from root. Preserve facts and mark missing information as unconfirmed. Checkboxes change the preview only. Return a complete page in the following format.'
  );
  return [
    request.trim(), instructions,
    '```a2page\n' + JSON.stringify(example) + '\n```',
    page && tr(
      '这是当前页面，请按需求修改此页，并保留其他相关内容。\n',
      'Revise this existing page and keep all other relevant content.\n'
    ) + JSON.stringify(page && { title: page.title, surface: page.surface }),
  ].filter(Boolean).join('\n\n');
}

function element(document, tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function mountConsole({ root, bridge, tr, openPane, submit, onReferences }) {
  const doc = root.ownerDocument;
  let botId, visible, requestScope, viewEpoch = 0, listEpoch = 0;
  let items = [], references = {}, activePage, loading = false, fetching = false;
  let createMode = false, shown = 8, draft = '', notice = '', dispose, listStatus, sent;

  function button(text, action, className = 'btn ob-page-button') {
    const node = element(doc, 'button', className, text);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }

  function heading(text) {
    const node = element(doc, 'h2', 'ob-page-heading', text);
    node.tabIndex = -1;
    return node;
  }

  function focusHeading() {
    const title = root.querySelector('.ob-page-heading');
    title?.focus({ preventScroll: true });
    root.scrollIntoView({ block: 'nearest' });
  }

  function draw() {
    root.hidden = !botId || !visible;
    if (root.hidden) return;
    dispose?.();
    dispose = null;
    root.replaceChildren();
    root.dataset.detail = String(Boolean(activePage || loading || createMode));

    const header = element(doc, 'div', 'ob-page-header');
    const title = heading(activePage?.title || (createMode ? tr('新建页面', 'New page') : tr('页面', 'Pages')));
    header.append(title);
    if (activePage || createMode || loading) {
      header.append(button(tr('返回列表', 'Back to pages'), () => {
        activePage = null;
        createMode = false;
        loading = false;
        draft = '';
        notice = '';
        viewEpoch++;
        draw();
        focusHeading();
      }));
    } else {
      header.append(button(tr('新建', 'New'), () => newPage('')));
    }
    root.append(header);
    const status = element(doc, 'p', 'ob-page-status', notice);
    status.setAttribute('role', 'status');
    status.hidden = !notice;
    root.append(status);
    if (loading) {
      root.append(element(doc, 'p', 'ob-page-status', tr('正在打开页面…', 'Opening page…')));
    } else if (createMode || activePage) {
      if (activePage) {
        root.append(element(doc, 'p', 'ob-page-status', tr('第 ', 'Revision ') + activePage.revision + tr(' 版', '')));
        const surface = element(doc, 'div', 'ob-page-surface');
        root.append(surface);
        try { dispose = mountPage(surface, activePage); }
        catch (_) { surface.textContent = tr('此页面无法显示。', 'This page cannot be displayed.'); }
      }
      const form = element(doc, 'form', 'ob-page-form');
      const label = element(doc, 'label', 'ob-page-label', activePage ? tr('想改哪里？', 'What should change?') : tr('想做什么页面？', 'What page should the Bot make?'));
      label.htmlFor = 'ob-page-request';
      const input = element(doc, 'textarea', 'ob-page-input');
      input.id = label.htmlFor;
      input.rows = 3;
      input.maxLength = 4000;
      input.required = true;
      input.value = draft;
      input.addEventListener('input', () => { draft = input.value; });
      const request = element(doc, 'button', 'btn ob-page-button', activePage ? tr('让 Bot 更新', 'Ask Bot to update') : tr('让 Bot 创建', 'Ask Bot to create'));
      request.type = 'submit';
      request.disabled = Boolean(sent);
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (sent || !draft.trim()) return;
        const operation = activePage ? { type: 'update', id: activePage.id, revision: activePage.revision } : { type: 'create' };
        if (!submit(botId, promptFor(draft, tr, activePage), operation, draft.trim())) return;
        sent = { text: draft, epoch: viewEpoch };
        request.disabled = true;
        draft = '';
        setNotice(tr('已发送页面请求。', 'Page request sent.'));
        input.value = '';
      });
      form.append(label, input, request);
      root.append(form);
    } else if (listStatus === 'failed') {
      setNotice(tr('页面列表未能读取。', 'Could not load the page list.'));
      root.append(button(tr('重新加载页面', 'Reload pages'), refresh));
    } else if (fetching && listStatus !== 'ready') {
      root.append(element(doc, 'p', 'ob-page-status', tr('正在加载页面…', 'Loading pages…')));
    } else if (!items.length) {
      root.append(element(doc, 'p', 'ob-page-status', tr('此 Bot 还没有保存的页面。', 'This Bot has no saved pages yet.')));
    } else {
      const list = element(doc, 'ul', 'ob-page-list');
      for (const page of items.slice(0, shown)) {
        const item = element(doc, 'li');
        const row = button(page.title, () => openPage(botId, page.id, true), 'ob-page-row');
        row.append(element(doc, 'span', 'ob-page-version', tr('第 ', 'Rev ') + page.revision + tr(' 版', '')));
        item.append(row);
        list.append(item);
      }
      root.append(list);
      if (shown < items.length) root.append(button(tr('显示更多', 'Show more'), () => { shown += 8; draw(); }));
    }
  }

  function setNotice(message) {
    notice = message;
    const status = root.querySelector('[role="status"]');
    if (status) {
      status.textContent = message;
      status.hidden = !message;
    }
  }

  async function refresh() {
    if (!botId) return;
    const requestedBot = botId, epoch = ++listEpoch;
    fetching = true;
    if (!activePage && !createMode && !loading) draw();
    try {
      const data = await bridge.listBotPages(requestedBot);
      if (epoch !== listEpoch) return;
      items = data.items;
      references = data.references;
      listStatus = 'ready';
    } catch (_) {
      if (epoch !== listEpoch) return;
      items = [];
      references = {};
      listStatus = 'failed';
    }
    fetching = false;
    if (!activePage && !createMode && !loading) draw();
    onReferences();
  }

  async function openPage(targetBot, id, focus = false) {
    if (!botId || targetBot !== botId) return;
    const epoch = ++viewEpoch;
    loading = true;
    activePage = null;
    createMode = false;
    draft = '';
    notice = '';
    if (focus && !visible) openPane();
    draw();
    if (focus) focusHeading();
    try {
      const page = await bridge.openBotPage(targetBot, id);
      if (epoch !== viewEpoch || targetBot !== botId) return;
      if (page.id !== id) throw new Error('Page identity changed.');
      loading = false;
      activePage = page;
    } catch (_) {
      if (epoch !== viewEpoch || targetBot !== botId) return;
      loading = false;
      notice = tr('页面未能打开。请从列表重试。', 'Could not open this page. Try from the list.');
    }
    draw();
    if (focus && visible) focusHeading();
  }

  function newPage(text) {
    if (!botId || (createMode && draft.trim() && text)) return false;
    viewEpoch++;
    activePage = null;
    loading = false;
    createMode = true;
    draft = text;
    notice = '';
    openPane();
    draw();
    root.querySelector('textarea')?.focus();
    root.scrollIntoView({ block: 'nearest' });
    return true;
  }

  function show(targetBot, showPane, scope) {
    const changed = targetBot !== botId || scope !== requestScope;
    if (changed) {
      viewEpoch++;
      listEpoch++;
      botId = targetBot;
      requestScope = scope;
      activePage = null;
      createMode = loading = fetching = false;
      listStatus = null;
      sent = undefined;
      items = [];
      references = {};
      shown = 8;
      draft = notice = '';
      dispose?.();
      dispose = null;
      root.replaceChildren();
      if (botId) refresh();
    }
    if (changed || visible !== showPane) {
      visible = showPane;
      draw();
    }
  }

  function finished(targetBot, reference, error) {
    if (targetBot !== botId) return;
    const completed = sent;
    sent = undefined;
    const submitButton = root.querySelector('button[type="submit"]');
    if (submitButton) submitButton.disabled = false;
    if (reference) {
      refresh();
      if (completed?.epoch === viewEpoch && (createMode || activePage?.id === reference.id)) {
        const nextDraft = draft;
        openPage(targetBot, reference.id).then(() => {
          if (!activePage || activePage.id !== reference.id || !nextDraft || draft) return;
          draft = nextDraft;
          const input = root.querySelector('textarea');
          if (input) input.value = draft;
        });
      }
    } else if (error) {
      if (completed?.epoch === viewEpoch && !draft) {
        draft = completed.text;
        const input = root.querySelector('textarea');
        if (input) input.value = draft;
      }
      const messages = {
        PAGE_CONFLICT: tr('页面已有新版本。请返回列表并重新打开。', 'There is a newer revision. Reopen the page from the list.'),
        PAGE_CANCELED: tr('页面请求已取消。', 'Page request canceled.'),
      };
      setNotice(messages[error] || tr('这次没有保存页面，请在聊天中查看本轮结果。', 'This page was not saved. Check the chat for this turn’s result.'));
    }
  }

  function renderCard(body, message, translate) {
    if (!botId || !['bot', 'assistant'].includes(message?.role) || !message.id ||
        message.error || message.stopped || message.canceled || message.interrupted ||
        !Object.hasOwn(references, message.id)) return false;
    const reference = references[message.id];
    const targetBot = body.closest('.msg')?.dataset.chatBotId;
    if (targetBot !== botId) return false;
    const reply = readPageReply(message.text);
    if (!reply) return false;
    const card = element(doc, 'div', 'ob-page-chat-card');
    card.append(element(doc, 'strong', 'ob-page-card-title', reference.title));
    const action = button(translate('打开页面', 'Open page'), () => openPage(targetBot, reference.id, true));
    card.append(action);
    if (reply.summary && window.OpenBotMarkdown) body.append(window.OpenBotMarkdown.render(reply.summary, { links: true }));
    body.append(card);
    return true;
  }

  return { show, finished, newPage, renderCard };
}

window.OpenBotPages = Object.freeze({ mountConsole });
