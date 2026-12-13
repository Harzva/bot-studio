// Bot Studio Web Replica — Space View (Group Spaces + Bot Private Space, Pure DOM)

const STYLE_ID = 'bs-space-view-style';

function ensureStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = `
.space-shell{flex:1 1 auto;min-height:0;overflow-y:auto;background:var(--bg-canvas);padding:20px 24px 36px}
.space-col{max-width:var(--reading-max);margin:0 auto;display:flex;flex-direction:column;gap:28px}
.space-block{display:flex;flex-direction:column;gap:12px}
.space-block__head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:8px;border-bottom:1px solid var(--border-hairline)}
.space-block__title{margin:0;font-size:var(--text-md);font-weight:600;color:var(--ink-primary)}
.space-tabs{display:flex;flex-wrap:wrap;gap:6px}
.space-tab{border:0;background:var(--bg-surface);color:var(--ink-secondary);font-size:var(--text-sm);font-weight:500;padding:6px 12px;border-radius:var(--radius-pill);cursor:pointer;transition:background var(--dur-fast) var(--ease-out),color var(--dur-fast) var(--ease-out)}
.space-tab:hover{background:var(--bg-surface-hover);color:var(--ink-primary)}
.space-tab.is-active{background:var(--accent-soft);color:var(--accent)}
.space-meta{font-size:var(--text-xs);color:var(--ink-secondary);display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.space-timeline{display:flex;flex-direction:column;gap:10px;padding:4px 0}
.space-msg{display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border-radius:var(--radius-md);background:var(--bg-surface)}
.space-msg__body{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:4px}
.space-msg__head{display:flex;align-items:center;gap:8px;font-size:var(--text-xs);color:var(--ink-muted)}
.space-msg__author{font-weight:600;color:var(--ink-primary);font-size:var(--text-sm)}
.space-msg__text{font-size:var(--text-base);line-height:1.55;color:var(--ink-primary);white-space:pre-wrap;word-break:break-word}
.space-mention{display:inline-block;padding:0 6px;margin:0 1px;border-radius:var(--radius-pill);background:var(--accent-soft);color:var(--accent);font-weight:500;font-size:0.94em}
.space-list{display:flex;flex-direction:column;gap:0}
.space-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 4px;border-bottom:1px solid var(--border-hairline)}
.space-row__main{min-width:0;flex:1 1 auto;display:flex;flex-direction:column;gap:2px}
.space-row__title{font-size:var(--text-sm);font-weight:500;color:var(--ink-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.space-row__sub{font-size:var(--text-xs);color:var(--ink-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.space-inline-form{display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:var(--radius-md);background:var(--bg-surface)}
.space-inline-form__actions{display:flex;justify-content:flex-end;gap:8px}
@media(max-width:680px){.space-shell{padding:14px 14px 28px}}
`;
  document.head.appendChild(s);
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function appendTextWithMentions(target, raw) {
  const text = String(raw || '');
  const parts = text.split(/(@[\w\u4e00-\u9fa5.-]+)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith('@') && part.length > 1) {
      target.append(el('span', 'space-mention', part));
    } else {
      target.append(document.createTextNode(part));
    }
  }
}

function activeBot(state) {
  const bots = state?.bots || [];
  const id = state?.selectedBotId || state?.activeBotId;
  return bots.find((b) => b.id === id) || bots[0] || null;
}

function resolvePrivateSpace(state, bot) {
  if (!bot) return { files: [], skills: [], memories: [], shared: null };
  const detail = state?.activeBotDetail?.id === bot.id ? state.activeBotDetail : null;
  const ps = detail?.privateSpace || detail?.space || state?.botSpaces?.[bot.id] || bot.privateSpace || bot.space || {};
  const files = detail?.files || ps.files || bot.files || [];
  const skills = detail?.skills || ps.skills || bot.skills || [];
  let memories = detail?.memories || ps.memories || bot.memories || [];
  if (!memories.length && detail?.memory) {
    const journal = Array.isArray(detail.memory.journal) ? detail.memory.journal : [];
    const profile = detail.memory.profile;
    const out = [];
    if (profile && typeof profile === 'string' && profile.trim()) {
      out.push({ content: profile.trim(), tag: 'profile' });
    } else if (profile && typeof profile === 'object' && Object.keys(profile).length) {
      out.push({ content: profile.summary || profile.bio || JSON.stringify(profile), tag: 'profile' });
    }
    for (const j of journal) {
      out.push(typeof j === 'string' ? { content: j, tag: 'journal' } : j);
    }
    memories = out;
  }
  const shared = detail?.shared || ps.shared || null;
  return { files, skills, memories, shared };
}

export function mountSpaceView(container, { store, avatarBridge }) {
  ensureStyles();
  container.replaceChildren();

  const shell = el('div', 'space-shell');
  const col = el('div', 'space-col');
  shell.append(col);
  container.append(shell);

  let state = store.getState();
  let openForm = null; // 'file' | 'skill' | 'memory' | null
  let composerDraft = '';
  let composing = false;

  function renderGroupSection() {
    const sec = el('section', 'space-block');
    const head = el('div', 'space-block__head');
    const spaces = state?.spaces || [];
    head.append(el('h2', 'space-block__title', '群组空间'), el('span', 'badge', `${spaces.length} 个空间`));
    sec.append(head);

    if (!spaces.length) {
      sec.append(el('div', 'empty-state', '当前资料库暂无群组空间'));
      return sec;
    }

    const activeId = state?.selectedSpaceId || state?.activeSpaceId || spaces[0].id;
    const current = spaces.find((sp) => sp.id === activeId) || spaces[0];

    const tabs = el('div', 'space-tabs');
    tabs.setAttribute('role', 'tablist');
    for (const sp of spaces) {
      const btn = el('button', 'space-tab', sp.name || sp.title || sp.id);
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      const isCur = sp.id === current.id;
      btn.setAttribute('aria-selected', String(isCur));
      if (isCur) btn.classList.add('is-active');
      btn.addEventListener('click', () => store.selectSpace(sp.id));
      tabs.append(btn);
    }
    sec.append(tabs);

    const meta = el('div', 'space-meta');
    if (current.description) meta.append(el('span', '', current.description));
    if (Array.isArray(current.members) && current.members.length) {
      meta.append(el('span', 'badge', `${current.members.length} 名成员`));
    }
    if (meta.childNodes.length) sec.append(meta);

    const timeline = el('div', 'space-timeline');
    const msgs = Array.isArray(state?.activeSpaceMessages)
      ? state.activeSpaceMessages
      : (current.messages || []);
    if (!msgs.length) {
      timeline.append(el('div', 'empty-state', `在「${current.name || current.id}」发送第一条群组消息，可使用 @名称 提及成员`));
    } else {
      for (const m of msgs) {
        const row = el('article', 'space-msg');
        const author = m.authorName || m.senderName || m.author || m.sender || m.senderId || '成员';
        const av = avatarBridge.renderAvatarElement(m.avatar || 'nova', { size: 28, name: author });
        const body = el('div', 'space-msg__body');
        const mHead = el('div', 'space-msg__head');
        mHead.append(el('span', 'space-msg__author', author));
        if (m.createdAt || m.time || m.timestamp) mHead.append(el('span', '', String(m.time || m.createdAt || m.timestamp).slice(0, 19)));
        const txt = el('div', 'space-msg__text');
        appendTextWithMentions(txt, m.content ?? m.text ?? m.body ?? '');
        body.append(mHead, txt);
        row.append(av, body);
        timeline.append(row);
      }
    }
    sec.append(timeline);

    const pill = el('div', 'composer-pill');
    const inp = el('textarea', 'composer-pill__input');
    inp.rows = 1;
    inp.value = composerDraft;
    inp.placeholder = `在 ${current.name || current.id} 发言（支持 @Bot 提及）…`;
    const sendBtn = el('button', 'composer-pill__send', '↑');
    sendBtn.type = 'button';
    sendBtn.setAttribute('aria-label', '发送群组消息');

    const submitMsg = () => {
      const t = inp.value.trim();
      if (!t) return;
      composerDraft = '';
      inp.value = '';
      store.postSpaceMessage(current.id, t);
    };
    inp.addEventListener('compositionstart', () => { composing = true; });
    inp.addEventListener('compositionend', () => { composing = false; });
    inp.addEventListener('input', () => { composerDraft = inp.value; });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !composing) {
        e.preventDefault();
        submitMsg();
      }
    });
    sendBtn.addEventListener('click', submitMsg);
    pill.append(inp, sendBtn);
    sec.append(pill);

    return sec;
  }

  function renderPrivateBlock(title, actionLabel, formKey, items, renderRow, onSubmitForm) {
    const sec = el('section', 'space-block');
    const head = el('div', 'space-block__head');
    head.append(el('h3', 'space-block__title', title));
    if (actionLabel) {
      const btn = el('button', 'btn-text', openForm === formKey ? '收起表单' : actionLabel);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        openForm = openForm === formKey ? null : formKey;
        render();
      });
      head.append(btn);
    }
    sec.append(head);

    if (openForm === formKey && onSubmitForm) {
      sec.append(onSubmitForm());
    }

    const list = el('div', 'space-list');
    if (!items.length) {
      list.append(el('div', 'empty-state', `暂无${title}`));
    } else {
      for (const item of items) list.append(renderRow(item));
    }
    sec.append(list);
    return sec;
  }

  function makeInlineForm(fields, submitText, onSave) {
    const form = el('form', 'space-inline-form');
    const inputs = {};
    for (const f of fields) {
      const ctrl = f.multiline ? el('textarea', 'textarea') : el('input', 'input');
      if (!f.multiline) ctrl.type = 'text';
      ctrl.placeholder = f.placeholder;
      ctrl.required = Boolean(f.required);
      inputs[f.key] = ctrl;
      form.append(ctrl);
    }
    const actions = el('div', 'space-inline-form__actions');
    const cancel = el('button', 'btn-text', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', () => { openForm = null; render(); });
    const ok = el('button', 'btn-primary', submitText);
    ok.type = 'submit';
    actions.append(cancel, ok);
    form.append(actions);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const payload = {};
      for (const f of fields) payload[f.key] = inputs[f.key].value.trim();
      onSave(payload);
      openForm = null;
      render();
    });
    return form;
  }

  function render() {
    col.replaceChildren();
    col.append(renderGroupSection());

    const bot = activeBot(state);
    if (!bot) return;
    const ps = resolvePrivateSpace(state, bot);
    const spaces = state?.spaces || [];

    col.append(renderPrivateBlock(
      '私有文件',
      '添加文件',
      'file',
      ps.files,
      (f) => {
        const row = el('div', 'space-row');
        const main = el('div', 'space-row__main');
        main.append(el('div', 'space-row__title', f.name || f.title || f.path || '未命名文件'));
        if (f.path || f.summary || f.content) main.append(el('div', 'space-row__sub', f.path || f.summary || f.content));
        row.append(main);
        return row;
      },
      () => makeInlineForm(
        [
          { key: 'name', placeholder: '文件名（如 architecture-notes.md）', required: true },
          { key: 'path', placeholder: '路径或说明（可选）' },
        ],
        '保存文件',
        (p) => { if (p.name) store.addBotSpaceFile(bot.id, { name: p.name, path: p.path || p.name, content: p.path || '' }); },
      ),
    ));

    col.append(renderPrivateBlock(
      '私有技能',
      '添加技能',
      'skill',
      ps.skills,
      (sk) => {
        const row = el('div', 'space-row');
        const main = el('div', 'space-row__main');
        main.append(el('div', 'space-row__title', sk.name || sk.id || '未命名技能'));
        if (sk.description || sk.summary) main.append(el('div', 'space-row__sub', sk.description || sk.summary));
        row.append(main);
        return row;
      },
      () => makeInlineForm(
        [
          { key: 'name', placeholder: '技能名称（如 code-review-checklist）', required: true },
          { key: 'description', placeholder: '技能职责描述（可选）' },
        ],
        '保存技能',
        (p) => { if (p.name) store.addBotSpaceSkill(bot.id, { name: p.name, description: p.description }); },
      ),
    ));

    col.append(renderPrivateBlock(
      '记忆',
      '记录记忆',
      'memory',
      ps.memories,
      (mem) => {
        const row = el('div', 'space-row');
        const main = el('div', 'space-row__main');
        main.append(el('div', 'space-row__title', mem.content || mem.text || mem.summary || '空记忆'));
        if (mem.tag || mem.updatedAt) main.append(el('div', 'space-row__sub', [mem.tag, mem.updatedAt].filter(Boolean).join(' · ')));
        row.append(main);
        return row;
      },
      () => makeInlineForm(
        [
          { key: 'content', placeholder: '记录一条长期记忆或协作约定…', required: true, multiline: true },
          { key: 'tag', placeholder: '标签（如 preference / project，可选）' },
        ],
        '保存记忆',
        (p) => { if (p.content) store.addBotSpaceMemory(bot.id, { content: p.content, text: p.content, tag: p.tag || 'note' }); },
      ),
    ));

    const detailShared = Array.isArray(ps.shared) && ps.shared.length ? ps.shared : null;
    const shared = detailShared
      ? detailShared.map((item) => (typeof item === 'string' ? (spaces.find((sp) => sp.id === item) || { id: item, name: item }) : item))
      : spaces.filter((sp) => !Array.isArray(sp.members) || sp.members.includes(bot.id) || sp.members.includes(bot.name));
    col.append(renderPrivateBlock(
      '共享空间',
      null,
      null,
      shared.length ? shared : spaces,
      (sp) => {
        const row = el('div', 'space-row');
        const main = el('div', 'space-row__main');
        main.append(el('div', 'space-row__title', sp.name || sp.title || sp.id || '共享空间'));
        if (sp.description || sp.path) main.append(el('div', 'space-row__sub', sp.description || sp.path));
        const go = el('button', 'btn-text', '进入空间');
        go.type = 'button';
        go.addEventListener('click', () => {
          if (sp.id) store.selectSpace(sp.id);
          shell.scrollTo({ top: 0, behavior: 'smooth' });
        });
        row.append(main, go);
        return row;
      },
      null,
    ));
  }

  function update(nextState) {
    state = nextState || store.getState();
    render();
  }

  update(state);

  return {
    update,
    destroy() {
      container.replaceChildren();
    },
  };
}
