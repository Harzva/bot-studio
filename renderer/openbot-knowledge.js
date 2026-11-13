(function (global) {
  'use strict';
  function mount({root, bridge, tr, getScope, commitNavigation}) {
    let activeKey = '', visible = false, kind = 'knowledge', library = 'shared', query = '', view = 0;
    let dialog = null, serial = 0;
    const el = (tag, text, cls) => {
      const node = document.createElement(tag);
      if (text !== undefined) node.textContent = text;
      if (cls) node.className = cls;
      return node;
    };
    function button(text, fn, data, value) {
      const control = el('button', text, 'ob-knowledge-button');
      control.type = 'button';
      if (data) control.dataset[data] = value;
      control.addEventListener('click', fn);
      return control;
    }
    const scopeKey = (scope) => scope ? JSON.stringify([scope.spaceId, scope.botId]) : '';
    const current = (scope) => scopeKey(scope) === scopeKey(getScope());
    async function call(scope, method, action, fields = {}) {
      if (!scope || !current(scope)) throw new Error(tr('已切换 Bot，请重新打开。', 'The Bot changed. Reopen the panel.'));
      const result = await bridge[method]({...scope, action, ...fields});
      if (!result?.ok) throw Object.assign(new Error(result?.message || tr('操作未完成。', 'Action did not complete.')), {code:result?.code});
      return result;
    }
    function field(form, label, name, type, value = '', {required = false, max = 0, options = []} = {}) {
      const control = el(type === 'textarea' || type === 'select' ? type : 'input');
      if (!['textarea','select'].includes(type)) control.type = type;
      const id = 'ob-k-field-' + (++serial);
      control.id = id; control.name = name;
      if (required) control.required = true;
      if (max) control.maxLength = max;
      if (type === 'select') for (const [val, caption] of options) {
        const option = el('option', caption); option.value = val; control.append(option);
      }
      if (type === 'checkbox') control.checked = Boolean(value);
      else control.value = value;
      const labelNode = el('label', label);
      labelNode.htmlFor = id;
      const line = el('div', undefined, type === 'checkbox' ? 'ob-knowledge-check' : 'ob-knowledge-field');
      if (type === 'checkbox') line.append(control, labelNode); else line.append(labelNode, control);
      form.append(line); return control;
    }
    function status(parent) {
      const result = el('p', '', 'ob-knowledge-status');
      result.setAttribute('role', 'status');
      parent.append(result); return result;
    }
    function setError(node, error) {
      node.textContent = error?.message || tr('操作未完成。', 'Action did not complete.');
    }
    function submit(form, label, fn, marker, mark, errorHost = null) {
      const save = el('button', label, 'ob-knowledge-button ob-knowledge-primary');
      save.type = 'submit';
      if (marker) save.dataset[marker] = mark;
      form.append(save);
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (save.disabled || !form.reportValidity()) return;
        save.disabled = true;
        try { await fn(); }
        catch (error) { if (errorHost) setError(errorHost, error); }
        finally { save.disabled = false; }
      });
      return save;
    }
    function shell(id, title, opener, scope) {
      if (dialog?.open) dialog.close();
      const modal = el('dialog', undefined, 'ob-knowledge-dialog'); modal.id = id;
      modal.dataset.scope = scopeKey(scope);
      const head = el('header', undefined, 'ob-knowledge-dialog-head');
      const heading = el('h2', title); heading.id = id + '-title';
      modal.setAttribute('aria-labelledby', heading.id);
      head.append(heading, button(tr('关闭', 'Close'), () => modal.close()));
      modal.append(head);
      modal.addEventListener('close', () => {
        modal.remove();
        if (dialog === modal) dialog = null;
        if (opener?.isConnected && current(scope)) opener.focus({preventScroll: true});
      }, {once: true});
      document.body.append(modal); dialog = modal; return modal;
    }
    function toggle(text, selected, fn, marker, mark) {
      const control = button(text, fn, marker, mark);
      control.setAttribute('aria-pressed', String(selected));
      return control;
    }
    function render(show) {
      const scope = getScope(), key = scopeKey(scope);
      if (dialog?.open && dialog.dataset.scope !== key) dialog.close();
      if (visible === Boolean(show && scope) && key === activeKey) return;
      if (key !== activeKey) { kind = 'knowledge'; library = 'shared'; query = ''; }
      visible = Boolean(show && scope); activeKey = key; root.hidden = !visible;
      if (!visible) { view++; root.replaceChildren(); return; }
      draw(scope);
    }
    function draw(scope) {
      const ticket = ++view;
      root.replaceChildren();
      const header = el('div', undefined, 'ob-knowledge-actions');
      header.append(
        toggle(tr('知识', 'Knowledge'), kind === 'knowledge', () => { kind = 'knowledge'; draw(scope); root.querySelector('[data-knowledge-view="knowledge"]')?.focus(); }, 'knowledgeView', 'knowledge'),
        toggle(tr('话术', 'Scripts'), kind === 'script', () => { kind = 'script'; draw(scope); root.querySelector('[data-knowledge-view="script"]')?.focus(); }, 'knowledgeView', 'script')
      );
      root.append(header);
      const libraries = el('div', undefined, 'ob-knowledge-actions');
      libraries.append(
        toggle(tr('共享', 'Shared'), library === 'shared', () => { library = 'shared'; draw(scope); root.querySelector('[data-knowledge-library="shared"]')?.focus(); }, 'knowledgeLibrary', 'shared'),
        toggle(tr('此 Bot 专属', 'This Bot'), library === 'bot', () => { library = 'bot'; draw(scope); root.querySelector('[data-knowledge-library="bot"]')?.focus(); }, 'knowledgeLibrary', 'bot'),
        button(tr('新增', 'New'), e => edit(scope, null, e.currentTarget), 'knowledgeAction', 'new')
      ); root.append(libraries);
      const search = el('search');
      const form = el('form'); search.append(form); root.append(search);
      const term = field(form, tr('搜索标题或内容', 'Search titles or content'), 'query', 'search', query, {max: 200});
      const messages = status(root);
      submit(form, tr('搜索', 'Search'), async () => {
        query = term.value.trim();
        await load(scope, ticket, items, messages);
      }, 'knowledgeAction', 'search', messages);
      const items = el('ul', undefined, 'ob-knowledge-list'); root.append(items);
      void load(scope, ticket, items, messages);
    }
    let searchTicket = 0;
    async function load(scope, ticket, items, messages) {
      const loadTicket = ++searchTicket;
      try {
        let result;
        const selection = {kind, library, query};
        try { result = await call(scope, 'botKnowledge', 'list', selection); }
        catch (error) {
          if (error.code !== 'KNOWLEDGE_SCOPE_DENIED' || !commitNavigation || !current(scope) || ticket !== view || loadTicket !== searchTicket) throw error;
          await commitNavigation();
          if (!current(scope) || ticket !== view || loadTicket !== searchTicket) return;
          result = await call(scope, 'botKnowledge', 'list', selection);
        }
        if (ticket !== view || loadTicket !== searchTicket || !current(scope)) return;
        messages.textContent = result.entries.length ? '' : tr('暂无匹配条目。', 'No matching entries.');
        items.replaceChildren();
        for (const entry of result.entries) {
          const row = el('li');
          const open = button(entry.title, event => edit(scope, entry, event.currentTarget), 'knowledgeEntry', entry.id);
          const caption = entry.status === 'published' ? tr('已发布', 'Published') : tr('草稿', 'Draft');
          row.append(open, el('small', caption + (entry.external && entry.status === 'published' ? tr(' · 可对外', ' · External') : '')));
          items.append(row);
        }
      } catch (error) { if (ticket === view && loadTicket === searchTicket && current(scope)) setError(messages, error); }
    }
    function edit(scope, entry, opener) {
      const itemKind = kind, itemLibrary = library;
      const modal = shell('ob-knowledge-edit', entry ? tr('编辑条目', 'Edit entry') : tr('新增条目', 'New entry'), opener, scope);
      const form = el('form'); modal.append(form);
      const title = field(form, tr('标题', 'Title'), 'title', 'text', entry?.title, {required: true, max: 200});
      const body = field(form, tr('内容（Markdown）', 'Content (Markdown)'), 'body', 'textarea', entry?.body, {required: true, max: 100000});
      body.rows = 7;
      const source = field(form, tr('来源', 'Source'), 'source', 'text', entry?.source, {max: 2000});
      const state = field(form, tr('状态', 'Status'), 'status', 'select', entry?.status || 'draft', {options: [
        ['draft',tr('草稿','Draft')],['published',tr('发布','Publish')]
      ]});
      const external = field(form, tr('允许客服引用（发布后生效）', 'Allow customer support use after publishing'), 'external', 'checkbox', entry?.external);
      const msg = status(form);
      submit(form, tr('保存条目', 'Save entry'), async () => {
        await call(scope,'botKnowledge','save',{
          ...(entry ? {id: entry.id} : {}), expectedRevision: entry?.revision || 0,
          library: itemLibrary, kind: itemKind, title: title.value.trim(), body: body.value.trim(), source: source.value.trim(),
          status: state.value, external: external.checked
        });
        modal.close(); if (visible && current(scope)) { query = ''; draw(scope); root.querySelector('[data-knowledge-action="new"]')?.focus(); }
      },'knowledgeAction','save',msg);
      if (entry) form.append(button(tr('撤回', 'Withdraw'), async e => {
        const control = e.currentTarget;
        control.disabled = true;
        try {
          await call(scope,'botKnowledge','withdraw',{id:entry.id,expectedRevision:entry.revision});
          modal.close(); if (visible && current(scope)) draw(scope);
        } catch (error) { setError(msg,error); control.disabled = false; }
      },'knowledgeAction','withdraw'));
      modal.showModal(); title.focus();
    }
    async function openStyle(opener) {
      const scope = getScope();
      if (!scope) return;
      const modal = shell('ob-bot-reply-style', tr('回复风格', 'Reply style'), opener, scope);
      const msg = status(modal);
      modal.showModal();
      try {
        const {style} = await call(scope,'botKnowledge','list',{kind:'script'});
        if (!modal.open || !current(scope)) return;
        const form = el('form'); modal.append(form);
        const text = field(form, tr('表达方式', 'How this Bot should write'), 'style', 'textarea', style.value,{max:4000});
        text.rows = 5;
        form.append(el('p',tr('例如：简洁、亲切，先给结论。风格不改变已发布的话术和业务规则。','For example: concise and friendly, lead with the answer. Style does not change published scripts or policies.'),'ob-knowledge-hint'));
        submit(form,tr('保存风格','Save style'),async () => {
          await call(scope,'botKnowledge','style-save',{value:text.value,expectedRevision:style.revision});
          modal.close();
        },'knowledgeAction','style-save',msg);
        text.focus();
      } catch (error) { setError(msg,error); }
    }
    function openCustomer() {
      const scope = getScope();
      if (!scope) return;
      const modal = shell('ob-customer-pilot', tr('飞书客服', 'Feishu customer service'), document.activeElement, scope);
      const info = el('p','','ob-knowledge-hint');
      modal.append(info);
      const toolbar = el('div', undefined, 'ob-knowledge-actions'); modal.append(toolbar);
      const threads = el('div',undefined,'ob-customer-threads'); modal.append(threads);
      const conversation = el('section',undefined,'ob-customer-conversation'); modal.append(conversation);
      const msg = status(modal);
      let threadId = '', sequence = 0, busy = false, mode = '';
      function still() { return modal.open && current(scope); }
      async function action(fn) {
        if (busy || !still()) return;
        busy = true; msg.textContent = '';
        modal.setAttribute('aria-busy','true');
        try { await fn(); }
        catch(error) { if (still()) setError(msg,error); }
        finally { busy = false; modal.removeAttribute('aria-busy'); }
      }
      async function detail(id) {
        threadId = id; const t = ++sequence;
        const data = await call(scope,'customerPilot','detail',{threadId:id});
        if (!still() || t !== sequence) return;
        renderDetail(data);
      }
      async function listing() {
        const data = await call(scope,'customerPilot','list');
        if (!still()) return;
        mode = data.mode;
        info.textContent = mode === 'live' ? tr('测试会话 · 只有你确认后才会发到飞书。','Test conversation · Feishu sends require your confirmation.') :
          tr('隔离预览 · 模拟客服会话，不向飞书发送。','Isolated preview · simulated conversation, nothing is sent to Feishu.');
        threads.replaceChildren();
        for (const entry of data.threads) {
          threads.append(button(entry.label, () => action(() => detail(entry.id)),'customerThread',entry.id));
        }
        const found = data.threads.find(row=>row.id===threadId) || data.threads[0];
        if (found) await detail(found.id);
        else conversation.replaceChildren(el('p',tr('点「同步会话」载入测试消息。','Sync to load the test messages.')));
      }
      function renderDetail(data) {
        conversation.replaceChildren();
        const heading = el('h3',data.thread.label);
        conversation.append(heading);
        const log = el('ol',undefined,'ob-customer-log');
        for (const entry of data.messages) {
          const row = el('li'); row.dataset.customerActor = entry.actor;
          const actor = {customer:tr('客户','Customer'),human:tr('人工客服','Human agent'),bot:'Bot',system:tr('系统','System')}[entry.actor] || '';
          const accepted = mode === 'live' ? tr('飞书已受理','Accepted by Feishu') : tr('模拟发送已受理','Preview send accepted');
          const states = {accepted,sent:accepted,
            unknown:tr('结果未知','Unknown outcome'),sending:tr('发送中','Sending'),failed:tr('发送失败','Send failed')};
          const author = entry.author === 'Bot (approved by human)' ? tr('经人工确认','Human approved') :
            entry.author === 'Human (edited)' ? tr('人工编辑','Edited by human') : entry.author;
          row.append(el('strong',actor + (author ? ' · ' + author : '')),el('p',entry.text));
          if (states[entry.state]) row.append(el('small',states[entry.state]));
          log.append(row);
        }
        conversation.append(log);
        const actions = el('div',undefined,'ob-knowledge-actions');
        if (data.thread.status === 'taken_over') {
          actions.append(el('p',tr('人工已接管，Bot 不再拟稿。','A human has taken over; Bot drafts are paused.')));
        } else {
          actions.append(button(tr('让 Bot 拟稿','Ask Bot for a draft'),()=>action(async () => {
            await call(scope,'customerPilot','draft',{threadId:data.thread.id}); await detail(data.thread.id);
            conversation.querySelector('textarea')?.focus();
          }),'customerAction','draft'),button(tr('人工接管','Take over'),()=>action(async () => {
            await call(scope,'customerPilot','takeover',{threadId:data.thread.id,expectedRevision:data.thread.revision}); await detail(data.thread.id);
          }),'customerAction','takeover'));
        }
        conversation.append(actions);
        if (data.draft && data.thread.status !== 'taken_over') {
          const form = el('form',undefined,'ob-customer-draft'); form.dataset.customerActor = 'bot';
          form.append(el('strong',tr('Bot 草稿 · 未发送','Bot draft · not sent')));
          const reply = field(form,tr('待审核回复','Reply to review'),'reply','textarea',data.draft.text,{required:true,max:1800});
          reply.rows=4;
          submit(form,mode === 'live' ? tr('审核并发送…','Review and send…') : tr('审核并模拟发送…','Review and simulate send…'),async () => {
            await action(async () => {
              const result = await call(scope,'customerPilot','send',{threadId:data.thread.id,draftId:data.draft.id,
                expectedRevision:data.thread.revision,text:reply.value.trim()});
              if (!result.canceled) await detail(data.thread.id);
            });
          },'customerAction','send',msg);
          conversation.append(form);
        }
      }
      toolbar.append(button(tr('同步会话','Sync conversation'),()=>action(async()=>{
        await call(scope,'customerPilot','sync'); await listing();
      }),'customerAction','sync'));
      modal.showModal();
      void action(listing);
    }
    return {render,openStyle,openCustomer};
  }
  global.OpenBotKnowledge = Object.freeze({mount});
})(window);
