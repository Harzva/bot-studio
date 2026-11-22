import { catalogId } from 'a2page/catalog';
import { mountPage } from 'a2page/renderer';
import replyFormat from '../src/bot-page-reply.js';
import viewGuardrails from '../src/view-guardrails.js';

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

function mountConsole({ root, bridge, tr, openPane, submit, onReferences, reviewAvatar, submitReview }) {
  const doc = root.ownerDocument;
  let botId, visible, requestScope, viewEpoch = 0, listEpoch = 0;
  let items = [], references = {}, activePage, loading = false, fetching = false;
  let createMode = false, shown = 8, draft = '', notice = '', dispose, listStatus, sent;
  let review, reviewTimer;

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

  function revisionLabel(revision) {
    return tr('第 ', 'Revision ') + revision + tr(' 版', '');
  }

  function reviewIsVisible(state) {
    return Boolean(state && state === review && state.expanded && visible && !doc.hidden);
  }

  function resetReview() {
    clearTimeout(reviewTimer);
    review = null;
  }

  function reviewState(page, expanded = false) {
    return { ownerBotId: botId, scope: requestScope, page, expanded, selected: new Set(), comment: '', blockKey: '' };
  }

  function reviewInput(state, action, extra) {
    return { action, ownerBotId: state.ownerBotId, pageId: state.page.id, revision: state.page.revision, ...extra };
  }

  function reviewErrorCode(error) {
    return /^PAGE_/.test(error?.code) ? error.code : /\bPAGE_[A-Z_]+\b/.exec(error?.message || error || '')?.[0] ||
      (/已有新版本|版本已更新|revision (?:has changed|conflict)|newer revision/i.test(error?.message || '') ? 'PAGE_CONFLICT' : '');
  }

  function reviewerConfirmationChanged(error) {
    return /PAGE_REVIEW_(?:CHANGED|\w*CONFIRM\w*|REVIEWER_STALE)/.test(reviewErrorCode(error)) ||
      /模型配置已变化|重新确认审阅|送审确认|请重新确认|confirmation|reviewer.*(?:stale|changed)/i.test(error?.message || '');
  }

  function reviewErrorMessage(error, action) {
    const code = reviewErrorCode(error);
    if (code === 'PAGE_CONFLICT' || code === 'PAGE_REVIEW_STALE') {
      return action === 'adopt'
        ? tr('页面已有新版本，改版未保存。已保留勾选，请打开最新版核对。', 'A newer revision is available. Your selections are kept. Open the latest revision to review them. The update was not saved.')
        : tr('页面已有新版本。请打开最新版后重试。', 'A newer revision is available. Open it and try again.');
    }
    if (code === 'PAGE_REVIEW_UNSUPPORTED') return tr('此 Bot 的执行器暂不支持独立审阅。', 'This Bot’s executor cannot review pages independently.');
    if (code === 'PAGE_REVIEW_MODEL') return tr('此 Bot 需要配置固定的文本模型。', 'This Bot needs a fixed text model.');
    if (code === 'PAGE_REVIEW_SCOPE' || code === 'PAGE_REVIEW_CHANGED') return tr('此 Bot 目前无法审阅，请重新选择。', 'This Bot is unavailable for review. Select another Bot.');
    if (code === 'PAGE_CANCELED') return tr('改版已取消。已保留勾选。', 'Update canceled. Your selections are kept.');
    return {
      get: tr('审阅信息未能读取。请重新加载。', 'Could not load the review. Reload to try again.'),
      start: tr('未能确认送审结果。请先核对审阅请求。', 'Could not confirm that the review was sent. Check the review requests.'),
      comment: tr('批注未能保存。已保留你的草稿。', 'Could not save the comment. Your draft is kept.'),
      cancel: tr('未能确认取消结果。请核对请求状态。', 'Could not confirm cancellation. Check the request status.'),
      adopt: tr('这次未能更新页面。已保留勾选，请查看聊天或稍后重试。', 'Could not update the page. Your selections are kept. Check the chat or try again.'),
    }[action];
  }

  function isPending(request) {
    return ['pending', 'queued', 'running'].includes(request.status);
  }

  function scheduleReview(state) {
    clearTimeout(reviewTimer);
    if (reviewIsVisible(state) && !state.stale && !state.busy && state.data?.requests.some(isPending)) {
      reviewTimer = setTimeout(() => loadReview(state), 1500);
    }
  }

  async function loadReview(state, conflictAction = 'get') {
    if (!reviewIsVisible(state) || state.reading || state.busy || state.stale) return;
    const read = {};
    state.reading = read;
    let repaint = !state.data;
    if (!state.data) drawReview();
    try {
      const data = await bridge.reviewBotPage(reviewInput(state, 'get'));
      if (state !== review || state.reading !== read) return;
      if (data.pageId !== state.page.id) throw new Error('Review page identity changed.');
      repaint ||= Boolean(state.loadError);
      state.loadError = '';
      if (data.revision !== state.page.revision) {
        state.stale = true;
        state.notice = reviewErrorMessage('PAGE_CONFLICT', conflictAction);
        repaint = true;
      } else {
        repaint ||= state.refreshReviewer || JSON.stringify(state.data) !== JSON.stringify(data);
        state.data = data;
        state.refreshReviewer = false;
      }
    } catch (error) {
      if (state !== review || state.reading !== read) return;
      state.stale = ['PAGE_CONFLICT', 'PAGE_REVIEW_STALE'].includes(reviewErrorCode(error));
      if (state.stale) state.notice = reviewErrorMessage(error, conflictAction);
      state.loadError = reviewErrorMessage(error, 'get');
      repaint = true;
    } finally {
      if (state === review && state.reading === read) {
        state.reading = null;
        if (repaint) drawReview();
        scheduleReview(state);
      }
    }
  }

  function toggleReview() {
    review ||= reviewState(activePage);
    review.expanded = !review.expanded;
    const toggle = root.querySelector('#ob-page-review-toggle');
    toggle.setAttribute('aria-expanded', String(review.expanded));
    const section = root.querySelector('#ob-page-review');
    section.hidden = !review.expanded;
    clearTimeout(reviewTimer);
    if (review.expanded) {
      drawReview();
      section.querySelector('h3').focus();
      loadReview(review);
    }
  }

  async function reopenReviewedPage() {
    const state = review;
    if (!state || state.busy) return;
    state.busy = 'reopen';
    state.notice = tr('正在打开最新版…', 'Opening the latest revision…');
    drawReview();
    try {
      const page = await bridge.openBotPage(state.ownerBotId, state.page.id);
      if (state !== review) return;
      if (page.id !== state.page.id) throw new Error('Page identity changed.');
      activePage = page;
      const focus = root.contains(doc.activeElement);
      const expanded = state.expanded;
      resetReview();
      if (expanded) review = reviewState(page, true);
      draw();
      if (focus && visible) (root.querySelector('#ob-page-review-title') || root.querySelector('.ob-page-heading'))?.focus();
      if (reviewIsVisible(review)) loadReview(review);
    } catch (_) {
      if (state !== review) return;
      state.busy = null;
      state.notice = tr('最新版未能打开。请重试。', 'Could not open the latest revision. Try again.');
      drawReview();
      scheduleReview(state);
    }
  }

  async function changeReview(state, action, input) {
    if (!reviewIsVisible(state) || state.busy || (state.stale && action !== 'cancel')) return;
    if (action === 'adopt' && sent) return;
    clearTimeout(reviewTimer);
    state.reading = null;
    state.busy = action;
    state.notice = action === 'adopt' ? tr('正在发送所选批注…', 'Sending selected comments…') : '';
    const epoch = viewEpoch;
    const update = root.querySelector('#ob-page-request-submit');
    if (action === 'adopt' && update) update.disabled = true;
    drawReview();
    try {
      if (action === 'adopt') {
        const result = await submitReview(state.ownerBotId, state.page, input.commentIds);
        if (result === false) throw new Error('Page update unavailable.');
        if (state.ownerBotId === botId && !sent && requestScope === state.scope) {
          sent = { epoch, review: state };
          const currentUpdate = root.querySelector('#ob-page-request-submit');
          if (currentUpdate) currentUpdate.disabled = true;
          if (state !== review) drawReview();
        }
      } else {
        const result = await bridge.reviewBotPage(reviewInput(state, action, input));
        if (state === review && result?.request && state.data) {
          state.data = { ...state.data, requests: [result.request, ...state.data.requests.filter(row => row.id !== result.request.id)] };
        }
      }
      if (state !== review) return;
      if (action === 'comment') state.comment = '';
      if (action === 'start') state.reviewer = null;
      state.notice = {
        start: tr('已发起审阅。', 'Review requested.'),
        comment: tr('批注已保存。', 'Comment saved.'),
        cancel: tr('已请求取消审阅。', 'Review cancellation requested.'),
        adopt: tr('已请页面所属 Bot 更新此页。', 'The page’s Bot is updating this page.'),
      }[action];
    } catch (error) {
      if (state !== review) return;
      state.stale ||= ['PAGE_CONFLICT', 'PAGE_REVIEW_STALE'].includes(reviewErrorCode(error));
      if (action === 'start' && !state.stale && reviewerConfirmationChanged(error)) {
        state.reviewer = null;
        state.refreshReviewer = true;
        state.notice = tr('审阅 Bot 的确认信息已变化。请重新选择并确认送审。', 'The reviewer confirmation changed. Select the Bot and confirm again.');
      } else {
        state.notice = reviewErrorMessage(error, action);
      }
    } finally {
      if (state === review) {
        state.busy = null;
        const currentUpdate = root.querySelector('#ob-page-request-submit');
        if (action === 'adopt' && currentUpdate) currentUpdate.disabled = Boolean(sent);
        drawReview();
        if (action !== 'adopt' || !sent) loadReview(state, action === 'adopt' ? 'adopt' : 'get');
        else scheduleReview(state);
      }
    }
  }

  function reviewActor(actor) {
    const user = actor.kind === 'user';
    const name = user ? tr('你', 'You') : actor.name;
    const identity = element(doc, 'span', 'ob-review-actor');
    const avatar = element(doc, 'span', 'ob-review-avatar');
    avatar.setAttribute('aria-hidden', 'true');
    const fallback = element(doc, 'span', 'ob-review-avatar-fallback', Array.from(name || '?')[0]);
    let image;
    try { if (!user) image = reviewAvatar?.(actor); } catch (_) { /* Keep the initial if the avatar is unavailable. */ }
    avatar.append(image || fallback);
    avatar.addEventListener('error', () => avatar.replaceChildren(fallback), { capture: true, once: true });
    identity.append(avatar, element(doc, 'span', 'ob-review-name', name));
    if (!user && actor.disambiguator) identity.append(element(doc, 'span', 'ob-review-disambiguator', actor.disambiguator));
    return identity;
  }

  function reviewControl(form, text, field, id) {
    const label = element(doc, 'label', 'ob-page-label', text);
    label.htmlFor = field.id = id;
    field.dataset.reviewFocus = id;
    form.append(label, field);
  }

  function reviewSubmit(form, text, key, disabled) {
    const submit = element(doc, 'button', 'btn ob-page-button', text);
    submit.type = 'submit';
    submit.dataset.reviewFocus = key;
    submit.setAttribute('aria-disabled', String(Boolean(disabled)));
    form.append(submit);
    return submit;
  }

  function drawReviewerForm(container, state) {
    const { reviewers } = state.data;
    const eligible = reviewers.filter(row => row.eligible && typeof row.confirmation === 'string' && row.confirmation);
    const form = element(doc, 'form', 'ob-page-form ob-review-form');
    const select = element(doc, 'select', 'ob-review-select');
    select.required = true;
    const placeholder = element(doc, 'option', '', tr('选择审阅 Bot', 'Select a reviewer Bot'));
    placeholder.value = '';
    select.append(placeholder);
    for (const reviewer of reviewers) {
      const name = [reviewer.name, reviewer.disambiguator].filter(Boolean).join(' · ');
      const available = eligible.includes(reviewer);
      const option = element(doc, 'option', '', available ? name : name + tr('（不可用）', ' (unavailable)'));
      option.value = reviewer.id;
      option.disabled = !available;
      select.append(option);
    }
    const reviewer = state.reviewer;
    select.value = reviewer?.id || '';
    select.disabled = state.stale || state.refreshReviewer || !eligible.length;
    select.addEventListener('change', () => {
      // Keep the identity and token the user saw when selecting the reviewer.
      state.reviewer = eligible.find(row => row.id === select.value);
      drawReview();
    });
    reviewControl(form, tr('请其他 Bot 审阅', 'Ask another Bot to review'), select, 'ob-review-reviewer');
    if (reviewer) {
      const confirmation = element(doc, 'div', 'ob-review-confirm');
      confirmation.id = 'ob-review-confirm';
      confirmation.append(reviewActor({ ...reviewer, kind: 'bot', botId: reviewer.id }),
        element(doc, 'div', 'ob-review-meta', state.data.title + ' · ' + revisionLabel(state.data.revision)),
        element(doc, 'div', 'ob-review-meta', tr('仅发送此版本的标题和可审阅文字。', 'Only this revision’s title and reviewable text will be sent.')));
      form.append(confirmation);
    }
    const send = reviewSubmit(form, tr('确认送审', 'Confirm and send review'), 'start', !reviewer || state.stale || state.busy);
    if (reviewer) send.setAttribute('aria-describedby', 'ob-review-confirm');
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (reviewer && !state.stale && !state.busy) {
        changeReview(state, 'start', {
          reviewerId: reviewer.id, confirmation: reviewer.confirmation, requestId: doc.defaultView.crypto.randomUUID(),
        });
      }
    });
    if (!eligible.length) {
      form.append(element(doc, 'p', 'ob-review-meta', tr('目前没有可用的审阅 Bot。', 'No reviewer Bots are available.')));
    }
    container.append(form);
    const unavailable = reviewers.filter(row => !eligible.includes(row));
    if (unavailable.length) {
      const details = reviewDetails(state, 'unavailable', tr('查看不可用的 Bot', 'Show unavailable Bots'));
      const list = element(doc, 'ul', 'ob-review-list');
      for (const row of unavailable) {
        const item = element(doc, 'li');
        item.append(reviewActor({ ...row, kind: 'bot', botId: row.id }), element(doc, 'div', 'ob-review-meta',
          row.reason ? reviewErrorMessage(row.reason, 'start') : tr('此 Bot 目前无法审阅。', 'This Bot is unavailable for review.')));
        list.append(item);
      }
      details.append(list);
      container.append(details);
    }
  }

  function reviewDetails(state, key, text) {
    const details = element(doc, 'details', 'ob-review-details');
    details.open = Boolean(state[key]);
    const summary = element(doc, 'summary', '', text);
    summary.dataset.reviewFocus = key;
    details.append(summary);
    details.addEventListener('toggle', () => { if (details.isConnected) state[key] = details.open; });
    return details;
  }

  function drawCommentForm(container, state, blocks) {
    const form = element(doc, 'form', 'ob-page-form ob-review-form');
    const select = element(doc, 'select', 'ob-review-select');
    select.required = true;
    const placeholder = element(doc, 'option', '', tr('选择段落', 'Select a paragraph'));
    placeholder.value = '';
    select.append(placeholder);
    for (const block of blocks.values()) {
      const preview = block.text.replace(/\s+/g, ' ').trim();
      const label = block.label + ' · ' + (preview.length > 120 ? preview.slice(0, 120) + '…' : preview);
      const option = element(doc, 'option', '', label);
      option.value = block.blockKey;
      select.append(option);
    }
    const block = blocks.get(state.blockKey);
    select.value = block?.blockKey || '';
    select.disabled = state.stale || state.busy === 'comment' || !blocks.size;
    select.addEventListener('change', () => { state.blockKey = select.value; drawReview(); });
    reviewControl(form, tr('批注段落', 'Paragraph to comment on'), select, 'ob-review-block');
    if (block) {
      const quote = element(doc, 'blockquote', 'ob-review-quote', block.text);
      quote.id = 'ob-review-quote';
      select.setAttribute('aria-describedby', quote.id);
      form.append(quote);
    }
    const input = element(doc, 'textarea', 'ob-page-input');
    input.required = true;
    input.rows = 2;
    input.maxLength = 2000;
    input.value = state.comment;
    input.readOnly = state.stale || state.busy === 'comment';
    reviewControl(form, tr('你的批注', 'Your comment'), input, 'ob-review-comment');
    const cannotSend = () => !block || !state.comment.trim() || state.stale || state.busy;
    const send = reviewSubmit(form, tr('保存批注', 'Save comment'), 'comment', cannotSend());
    input.addEventListener('input', () => {
      state.comment = input.value;
      send.setAttribute('aria-disabled', String(Boolean(cannotSend())));
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!cannotSend()) changeReview(state, 'comment', { blockKey: block.blockKey, comment: state.comment.trim() });
    });
    container.append(form);
  }

  function drawReviewRequests(container, state) {
    if (!state.data.requests.length) return;
    container.append(element(doc, 'h4', '', tr('审阅请求', 'Review requests')));
    const list = element(doc, 'ul', 'ob-review-list');
    const statuses = {
      completed: tr('已完成', 'Completed'), failed: tr('失败', 'Failed'),
      canceled: tr('已取消', 'Canceled'), unknown: tr('结果未确认', 'Outcome unconfirmed'),
    };
    for (const request of state.data.requests) {
      const item = element(doc, 'li', 'ob-review-entry');
      const pending = isPending(request);
      item.append(reviewActor(request.actor), element(doc, 'div', 'ob-review-meta', revisionLabel(request.revision) + ' · ' +
        (pending ? tr('审阅中', 'In progress') : statuses[request.status] || statuses.unknown)));
      if (pending) {
        const cancel = button(tr('取消审阅', 'Cancel review'), () => {
          changeReview(state, 'cancel', { requestId: request.id, revision: request.revision });
        });
        cancel.dataset.reviewFocus = 'cancel-' + request.id;
        cancel.setAttribute('aria-disabled', String(Boolean(state.busy)));
        item.append(cancel);
      }
      list.append(item);
    }
    container.append(list);
  }

  function reviewComment(row, state, block) {
    const item = element(doc, 'li', 'ob-review-entry');
    item.append(reviewActor(row.actor), element(doc, 'div', 'ob-review-meta', revisionLabel(row.revision)),
      element(doc, 'blockquote', 'ob-review-quote', row.quote), element(doc, 'p', 'ob-review-comment', row.comment));
    if (typeof submitReview === 'function') {
      const label = element(doc, 'label', 'ob-review-check');
      const check = element(doc, 'input');
      check.type = 'checkbox';
      check.checked = state.selected.has(row.id);
      check.disabled = !block || state.stale || state.busy === 'adopt' || sent?.review === state;
      check.dataset.reviewFocus = 'adopt-' + row.id;
      const text = block ? tr('选择采纳', 'Select for adoption') : tr('历史批注不可采纳', 'Historical comment');
      const actorName = row.actor.kind === 'user' ? tr('你', 'You') : [row.actor.name, row.actor.disambiguator].filter(Boolean).join(' · ');
      check.setAttribute('aria-label', [text, actorName, block?.label, row.comment].filter(Boolean).join(' · '));
      check.addEventListener('change', () => {
        if (check.checked && state.selected.size < 50) state.selected.add(row.id);
        else state.selected.delete(row.id);
        if (check.checked && !state.selected.has(row.id)) {
          state.notice = tr('一次最多采纳 50 条批注。', 'Select up to 50 comments per update.');
        }
        drawReview();
      });
      label.append(check, text);
      item.append(label);
    }
    return item;
  }

  function drawReviewComments(container, state, blocks) {
    const { comments, revision } = state.data;
    const current = new Map();
    const historical = [];
    for (const row of comments) {
      if (row.revision === revision && blocks.has(row.blockKey)) {
        if (!current.has(row.blockKey)) current.set(row.blockKey, []);
        current.get(row.blockKey).push(row);
      } else historical.push(row);
    }
    const form = element(doc, 'form', 'ob-review-adoption');
    form.append(element(doc, 'h4', '', tr('本版批注', 'Comments on this revision')));
    if (!current.size) form.append(element(doc, 'p', 'ob-review-meta', tr('本版还没有批注。', 'No comments on this revision yet.')));
    for (const [key, block] of blocks) {
      if (!current.has(key)) continue;
      const list = element(doc, 'ul', 'ob-review-list');
      form.append(element(doc, 'h5', 'ob-review-block-title', block.label), list);
      for (const row of current.get(key)) list.append(reviewComment(row, state, block));
    }
    if (state.stale && state.selected.size) form.append(element(doc, 'p', 'ob-review-meta', tr('已保留勾选。', 'Selections kept.')));
    const selected = comments.filter(row => row.revision === revision && blocks.has(row.blockKey) && state.selected.has(row.id)).map(row => row.id);
    if (current.size && typeof submitReview === 'function') {
      reviewSubmit(form, tr('采纳并让原 Bot 更新', 'Apply selected comments and update') + (selected.length ? ' (' + selected.length + ')' : ''),
        'adopt', !selected.length || state.stale || state.busy || sent);
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (selected.length) changeReview(state, 'adopt', { commentIds: selected });
      });
    }
    container.append(form);
    if (historical.length) {
      const details = reviewDetails(state, 'history', tr('历史批注', 'Historical comments') + ' (' + historical.length + ')');
      const list = element(doc, 'ul', 'ob-review-list');
      for (const row of historical) list.append(reviewComment(row, state));
      details.append(list);
      container.append(details);
    }
  }

  function drawReview() {
    const state = review;
    const section = root.querySelector('#ob-page-review');
    if (!state?.expanded || !visible || !section) return;
    const status = section.querySelector('[role="status"]');
    const message = state.notice || state.loadError || (!state.data && state.reading ? tr('正在加载审阅…', 'Loading review…') : '');
    if (status.textContent !== message) status.textContent = message;
    const content = section.querySelector('.ob-review-content');
    const focused = content.contains(doc.activeElement) ? doc.activeElement : null;
    const selection = focused?.tagName === 'TEXTAREA' ? [focused.selectionStart, focused.selectionEnd, focused.selectionDirection] : null;
    const next = doc.createDocumentFragment();
    if (state.stale || state.loadError) {
      const action = state.stale ? button(tr('打开最新版', 'Open latest revision'), reopenReviewedPage)
        : button(tr('重新加载审阅', 'Reload review'), () => loadReview(state));
      action.dataset.reviewFocus = 'reload';
      next.append(action);
    }
    if (state.data) {
      const blocks = new Map(state.data.blocks.map((row, index) => [row.blockKey, {
        ...row, label: tr('段落 ', 'Paragraph ') + (index + 1),
      }]));
      drawReviewerForm(next, state);
      drawReviewRequests(next, state);
      if (blocks.size) drawCommentForm(next, state, blocks);
      else next.append(element(doc, 'p', 'ob-review-meta', tr('此版本没有可批注的段落。', 'This revision has no paragraphs to comment on.')));
      drawReviewComments(next, state, blocks);
    }
    content.replaceChildren(next);
    if (focused) {
      const match = [...content.querySelectorAll('[data-review-focus]')].find(node => node.dataset.reviewFocus === focused.dataset.reviewFocus && !node.disabled);
      (match || section.querySelector('h3')).focus({ preventScroll: true });
      if (match && selection) match.setSelectionRange(...selection);
    }
  }

  doc.addEventListener('visibilitychange', () => {
    clearTimeout(reviewTimer);
    if (reviewIsVisible(review)) loadReview(review);
  });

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
        resetReview();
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
        const meta = element(doc, 'div', 'ob-page-meta');
        meta.append(element(doc, 'p', 'ob-page-status', revisionLabel(activePage.revision)));
        if (typeof bridge.reviewBotPage === 'function') {
          const toggle = button(tr('审阅', 'Review'), toggleReview);
          toggle.id = 'ob-page-review-toggle';
          toggle.setAttribute('aria-controls', 'ob-page-review');
          toggle.setAttribute('aria-expanded', String(Boolean(review?.expanded)));
          meta.append(toggle);
        }
        root.append(meta);
        const surface = element(doc, 'div', 'ob-page-surface');
        root.append(surface);
        try {
          const unmount = mountPage(surface, activePage);
          const pageSnapshot = activePage;
          const targetBotId = botId;
          const syncer = viewGuardrails.createSilentContextSync({
            send: payload => window.grokbot?.updateUiModelContext?.(payload),
            debounceMs: 80,
          });
          const emitPageState = () => {
            if (!targetBotId || !pageSnapshot?.id || typeof window.grokbot?.updateUiModelContext !== 'function') return;
            syncer.schedule(() => {
              const items = viewGuardrails.collectA2uiCheckboxes(surface);
              if (!items.length) return null;
              const checked = items.filter(i => i.checked).map(i => i.label);
              const unchecked = items.filter(i => !i.checked).map(i => i.label);
              return {
                botId: targetBotId,
                viewId: 'a2page:' + pageSnapshot.id,
                source: 'a2page',
                title: String(pageSnapshot.title || 'Page').slice(0, 160),
                content: [{
                  type: 'text',
                  text: `${pageSnapshot.title}（第 ${pageSnapshot.revision} 版）：已勾选 ${checked.length}/${items.length}（${checked.join('、') || '无'}）`,
                }],
                structuredContent: {
                  kind: 'a2page-checklist',
                  pageId: pageSnapshot.id,
                  revision: pageSnapshot.revision,
                  total: items.length,
                  checked,
                  unchecked,
                },
              };
            });
          };
          const onPageChange = () => queueMicrotask(emitPageState);
          surface.addEventListener('change', onPageChange);
          dispose = () => {
            surface.removeEventListener('change', onPageChange);
            syncer.dispose();
            unmount();
          };
        }
        catch (_) { surface.textContent = tr('此页面无法显示。', 'This page cannot be displayed.'); }
        if (typeof bridge.reviewBotPage === 'function') {
          const section = element(doc, 'section', 'ob-page-review');
          section.id = 'ob-page-review';
          section.hidden = !review?.expanded;
          section.setAttribute('aria-labelledby', 'ob-page-review-title');
          const title = element(doc, 'h3', '', tr('页面审阅', 'Page review'));
          title.id = 'ob-page-review-title';
          title.tabIndex = -1;
          const status = element(doc, 'p', 'ob-page-status');
          status.setAttribute('role', 'status');
          const content = element(doc, 'div', 'ob-review-content');
          section.append(title, status, content);
          root.append(section);
          drawReview();
        }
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
      request.id = 'ob-page-request-submit';
      request.type = 'submit';
      request.disabled = Boolean(sent || review?.busy === 'adopt');
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (sent || review?.busy === 'adopt' || !draft.trim()) return;
        const operation = activePage ? { type: 'update', id: activePage.id, revision: activePage.revision } : { type: 'create' };
        if (!submit(botId, promptFor(draft, tr, activePage), operation, draft.trim())) return;
        sent = { text: draft, epoch: viewEpoch };
        request.disabled = true;
        drawReview();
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
    resetReview();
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
    resetReview();
    activePage = null;
    loading = false;
    createMode = true;
    draft = text;
    notice = '';
    openPane();
    draw();
    root.querySelector('#ob-page-request')?.focus();
    root.scrollIntoView({ block: 'nearest' });
    return true;
  }

  function show(targetBot, showPane, scope) {
    const changed = targetBot !== botId || scope !== requestScope;
    if (changed) {
      resetReview();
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
      clearTimeout(reviewTimer);
      draw();
      if (reviewIsVisible(review)) loadReview(review);
    }
  }

  function finished(targetBot, reference, error) {
    if (targetBot !== botId) return;
    const completed = sent;
    sent = undefined;
    const submitButton = root.querySelector('#ob-page-request-submit');
    if (submitButton) submitButton.disabled = false;
    if (completed?.review) {
      if (reference) refresh();
      if (completed.review !== review) return;
      if (reference?.id === activePage?.id) {
        reopenReviewedPage();
      } else {
        if (reviewErrorCode(error) === 'PAGE_CONFLICT') review.stale = true;
        review.notice = reviewErrorMessage(error, 'adopt');
        drawReview();
        loadReview(review, 'adopt');
      }
      return;
    }
    drawReview();
    if (reference) {
      refresh();
      if (completed?.epoch === viewEpoch && (createMode || activePage?.id === reference.id)) {
        const nextDraft = draft;
        openPage(targetBot, reference.id).then(() => {
          if (!activePage || activePage.id !== reference.id || !nextDraft || draft) return;
          draft = nextDraft;
          const input = root.querySelector('#ob-page-request');
          if (input) input.value = draft;
        });
      }
    } else if (error) {
      if (completed?.epoch === viewEpoch && !draft) {
        draft = completed.text;
        const input = root.querySelector('#ob-page-request');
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
