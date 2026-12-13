(function (global) {
  'use strict';
  function mount({root, bridge, tr, getScope, commitNavigation, openMarketplace}) {
    let activeKey = '', visible = false, kind = 'knowledge', library = 'shared', query = '', view = 0;
    let dialog = null, serial = 0, reloadBindings = null;
    let pendingImport = null, lastImport = null, renderImport = null, refreshImportedEntries = null;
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
      const raw = error && typeof error === 'object' && error.message != null
        ? String(error.message)
        : (typeof error === 'string' ? error : '');
      const cleaned = raw.replace(/^Error invoking remote method\s+['"][^'"]+['"]\s*:\s*/i, '').replace(/^Error:\s*/i, '').trim();
      node.textContent = cleaned || tr('操作未完成。', 'Action did not complete.');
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
      if (key !== activeKey) {
        kind = 'knowledge'; library = 'shared'; query = ''; lastImport = null;
      }
      visible = Boolean(show && scope); activeKey = key; root.hidden = !visible;
      if (!visible) {
        view++; reloadBindings = null; renderImport = null; refreshImportedEntries = null; root.replaceChildren();
        return;
      }
      draw(scope);
    }
    function draw(scope) {
      const ticket = ++view;
      reloadBindings = null;
      renderImport = null;
      refreshImportedEntries = null;
      root.replaceChildren();
      const topBar = el('div', undefined, 'ob-knowledge-top');
      const header = el('div', undefined, 'ob-knowledge-segments ob-knowledge-line-tabs');
      header.setAttribute('role', 'group');
      header.setAttribute('aria-label', tr('条目类型', 'Entry type'));
      header.append(
        toggle(tr('知识', 'Knowledge'), kind === 'knowledge', () => { kind = 'knowledge'; draw(scope); root.querySelector('[data-knowledge-view="knowledge"]')?.focus(); }, 'knowledgeView', 'knowledge'),
        toggle(tr('话术', 'Scripts'), kind === 'script', () => { kind = 'script'; draw(scope); root.querySelector('[data-knowledge-view="script"]')?.focus(); }, 'knowledgeView', 'script')
      );
      const addButton = button(tr('+ 新增', '+ New'), e => edit(scope, null, e.currentTarget), 'knowledgeAction', 'new');
      addButton.classList.add('ob-knowledge-new');
      topBar.append(header, addButton);
      root.append(topBar);
      const scopeRow = el('div', undefined, 'ob-knowledge-scope-row');
      const libraries = el('div', undefined, 'ob-knowledge-actions ob-knowledge-scopes');
      libraries.setAttribute('role', 'group');
      libraries.setAttribute('aria-label', tr('可见范围', 'Scope'));
      libraries.append(
        toggle(tr('共享', 'Shared'), library === 'shared', () => { library = 'shared'; draw(scope); root.querySelector('[data-knowledge-library="shared"]')?.focus(); }, 'knowledgeLibrary', 'shared'),
        toggle(tr('此 Bot 专属', 'This Bot'), library === 'bot', () => { library = 'bot'; draw(scope); root.querySelector('[data-knowledge-library="bot"]')?.focus(); }, 'knowledgeLibrary', 'bot')
      );
      const countLabel = el('span', tr('全部 0 条', '0 items'), 'ob-knowledge-count');
      countLabel.setAttribute('aria-live', 'polite');
      scopeRow.append(libraries, countLabel);
      root.append(scopeRow);
      if (kind === 'knowledge' && library === 'bot' && bridge.knowledgeMarket && openMarketplace) {
        drawBindings(scope, ticket);
      }
      if (kind === 'knowledge' && library === 'bot' && typeof bridge.botKnowledgeImport === 'function') {
        drawImport(scope, ticket);
      }
      const search = el('search');
      const form = el('form'); form.className = 'ob-knowledge-search-form'; search.append(form); root.append(search);
      const searchBtn = el('button', undefined, 'ob-knowledge-search-icon-btn');
      searchBtn.type = 'submit';
      searchBtn.dataset.knowledgeAction = 'search';
      searchBtn.setAttribute('aria-label', tr('搜索', 'Search'));
      searchBtn.title = tr('搜索', 'Search');
      searchBtn.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/></svg>';
      const term = document.createElement('input');
      term.type = 'search'; term.name = 'query'; term.value = query; term.maxLength = 200;
      term.placeholder = tr('搜索标题或正文，回车筛选…', 'Search titles or content…');
      term.setAttribute('aria-label', tr('搜索标题或内容', 'Search titles or content'));
      form.append(searchBtn, term);
      const messages = status(root);
      let searchTimer = null;
      const runSearch = async () => {
        if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
        query = term.value.trim();
        await load(scope, ticket, items, messages, countLabel);
      };
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (searchBtn.disabled || !form.reportValidity()) return;
        searchBtn.disabled = true;
        try { await runSearch(); }
        catch (error) { setError(messages, error); }
        finally { searchBtn.disabled = false; }
      });
      const items = el('ul', undefined, 'ob-knowledge-list'); root.append(items);
      term.addEventListener('input', () => {
        if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
        const nextQuery = term.value.trim();
        if (!nextQuery && !query) return;
        if (!nextQuery) {
          query = '';
          void load(scope, ticket, items, messages, countLabel);
          return;
        }
        searchTimer = setTimeout(() => {
          searchTimer = null;
          if (view !== ticket || !current(scope)) return;
          query = term.value.trim();
          void load(scope, ticket, items, messages, countLabel);
        }, 140);
      });
      if (renderImport) refreshImportedEntries = () => load(scope, ticket, items, messages, countLabel);
      void load(scope, ticket, items, messages, countLabel);
    }

    function importReason(reason) {
      const labels = {
        unsupported: ['格式不支持', 'Unsupported format'],
        hidden: ['隐藏项', 'Hidden item'],
        secret: ['可能含凭据', 'Possible credentials'],
        symlink: ['符号链接', 'Symbolic link'],
        'not-file': ['文件类型不匹配', 'Unexpected file type'],
        'size-limit': ['超过大小限制', 'Size limit exceeded'],
        'parse-limit': ['超过文档解析上限', 'Document parsing limit reached'],
        'parse-failed': ['无法提取正文', 'Could not extract text'],
        'chunk-limit': ['正文过长，请拆分文件', 'Split this long document before importing'],
        'selection-limit': ['达到导入上限', 'Import limit reached'],
        changed: ['读取期间已变化', 'Changed while reading'],
        empty: ['没有可提取的文字', 'No extractable text'],
        encoding: ['无法识别编码', 'Unsupported encoding'],
        unreadable: ['无法读取', 'Could not read']
      };
      const pair = Object.hasOwn(labels, reason) ? labels[reason] : labels.unreadable;
      return tr(...pair);
    }

    function drawImport(scope, ticket) {
      const key = scopeKey(scope);
      const section = el('section', undefined, 'ob-knowledge-import');
      const actions = el('div', undefined, 'ob-knowledge-actions');
      const files = button(tr('导入文件…', 'Import files…'), event => void importLocal('files', event.currentTarget), 'knowledgeImport', 'files');
      const folder = button(tr('导入文件夹…', 'Import folder…'), event => void importLocal('folder', event.currentTarget), 'knowledgeImport', 'folder');
      actions.append(files, folder);
      section.append(actions);
      const messages = status(section);
      const details = el('div', undefined, 'ob-knowledge-import-details');
      section.append(details);
      root.append(section);

      function renderLocal() {
        files.disabled = folder.disabled = Boolean(pendingImport);
        section.setAttribute('aria-busy', String(pendingImport?.key === key));
        details.replaceChildren();
        if (pendingImport?.key === key) {
          messages.textContent = tr('正在等待选择或读取本机资料…', 'Waiting for your selection or reading local documents…');
          return;
        }
        messages.textContent = lastImport?.key === key ? lastImport.message : '';
        const skipped = lastImport?.key === key ? lastImport.skipped : null;
        if (!skipped?.length) return;
        const list = el('ul');
        list.hidden = true;
        const toggleBtn = button(tr('查看跳过的项目', 'See skipped items') + ' · ' + skipped.length, () => {
          const opening = list.hidden;
          list.hidden = !opening;
          toggleBtn.setAttribute('aria-expanded', String(opening));
        }, 'knowledgeImport', 'skipped-toggle');
        toggleBtn.className = 'ob-knowledge-text-link';
        toggleBtn.setAttribute('aria-expanded', 'false');
        for (const item of skipped) {
          list.append(el('li', (item.file ? item.file + ' · ' : '') + importReason(item.reason)));
        }
        details.append(toggleBtn, list);
      }

      async function importLocal(selectionKind, trigger) {
        if (pendingImport || !current(scope) || view !== ticket) return;
        const operation = {key};
        pendingImport = operation;
        lastImport = null;
        renderLocal();
        try {
          await commitNavigation?.();
          if (!current(scope) || view !== ticket) return;
          const result = await bridge.botKnowledgeImport({ ...scope, kind: selectionKind });
          if (!result?.ok) throw new Error(result?.message || tr('导入资料未完成。', 'Could not import the documents.'));
          if (!current(scope) || pendingImport !== operation || result.canceled) return;
          const filesRead = Number.isSafeInteger(result.files) ? result.files : 0;
          const entries = Number.isSafeInteger(result.entries) ? result.entries : 0;
          const unchanged = Number.isSafeInteger(result.unchanged) ? result.unchanged : 0;
          const updatedFiles = Number.isSafeInteger(result.updatedFiles) ? result.updatedFiles : 0;
          const protectedFiles = Number.isSafeInteger(result.protectedFiles) ? result.protectedFiles : 0;
          const skipped = Array.isArray(result.skipped) ? result.skipped : [];
          let message = updatedFiles ? tr('已更新 ' + updatedFiles + ' 个文件，写入 ' + entries + ' 条专属知识。',
            'Updated ' + updatedFiles + ' files and saved ' + entries + ' entries to this Bot.') : entries ? tr(
            '已读取 ' + filesRead + ' 个文件，新增 ' + entries + ' 条专属知识。',
            'Read ' + filesRead + ' files and added ' + entries + ' entries to this Bot.'
          ) : tr('没有新增知识条目。', 'No new knowledge entries.');
          if (unchanged) message += tr('已有 ' + unchanged + ' 条。', ' ' + unchanged + ' already present.');
          if (protectedFiles) message += tr('已保留 ' + protectedFiles + ' 个未完整读取文件的上一版。',
            ' Kept the previous version of ' + protectedFiles + ' partially read files.');
          lastImport = {key, message, skipped};
          if (entries) void refreshImportedEntries?.();
        } catch (error) {
          if (current(scope)) lastImport = {key, message: error.message};
        } finally {
          if (pendingImport === operation) pendingImport = null;
          renderImport?.();
          if (trigger.isConnected && document.activeElement === document.body) trigger.focus();
        }
      }

      renderImport = renderLocal;
      renderLocal();
    }
    function drawBindings(scope, ticket) {
      const section = el('section', undefined, 'ob-knowledge-bound');
      const top = el('div', undefined, 'ob-knowledge-top');
      const label = el('h3', tr('市场知识包', 'Marketplace knowledge packs'));
      const browse = button(tr('浏览市场', 'Browse market'), event => openMarketplace(scope, event.currentTarget), 'knowledgePackAction', 'browse');
      top.append(label, browse);
      const messages = status(section);
      const items = el('ul', undefined, 'ob-knowledge-list');
      section.prepend(top);
      section.append(items);
      root.append(section);
      let read = 0, busy = false;
      const still = () => view === ticket && section.isConnected && current(scope);

      async function perform(action, refreshOnSuccess = false) {
        if (busy || !still()) return;
        busy = true;
        const focus = document.activeElement;
        const controls = [...section.querySelectorAll('button:not(:disabled)')];
        controls.forEach(control => { control.disabled = true; });
        try {
          messages.textContent = '';
          await commitNavigation?.();
          if (!still()) return;
          await action();
          if (refreshOnSuccess && still()) await loadPacks();
        } catch (error) { if (still()) setError(messages, error); }
        finally {
          busy = false;
          for (const control of controls) control.disabled = false;
          if (still() && document.activeElement === document.body) {
            (section.contains(focus) ? focus : browse).focus();
          }
        }
      }

      async function loadPacks() {
        const request = ++read;
        try {
          const {bindings} = await call(scope, 'knowledgeMarket', 'bindings');
          if (!still() || read !== request) return;
          const rows = Array.isArray(bindings) ? bindings : [];
          items.replaceChildren();
          messages.textContent = rows.length ? '' : tr('还没有绑定市场知识包。', 'No marketplace packs attached.');
          for (const pack of rows) {
            const row = el('li', undefined, 'ob-knowledge-bound-row');
            const name = el('span', undefined, 'ob-knowledge-bound-name');
            name.append(el('strong', pack.title || pack.id), el('small', pack.version));
            const actions = el('div', undefined, 'ob-knowledge-actions');
            const update = button(tr('检查更新', 'Check for update'), event => {
              const trigger = event.currentTarget;
              void perform(async () => {
                messages.textContent = tr('正在检查版本…', 'Checking for an update…');
                const {pack: next} = await call(scope, 'knowledgeMarket', 'prepare', {id: pack.id, refresh: true});
                if (!still()) return;
                if (next?.id !== pack.id || !next.version || !next.digest) {
                  throw new Error(tr('知识库未返回已验证版本。', 'The pack did not return a verified version.'));
                }
                if (next.digest === pack.digest && next.version === pack.version) {
                  messages.textContent = tr('已是最新版本。', 'Already on the latest version.');
                  return;
                }
                messages.textContent = '';
                const modal = shell('ob-knowledge-pack-update', tr('更新知识库', 'Update knowledge pack'), trigger, scope);
                const form = el('form');
                const formStatus = status(form);
                form.prepend(
                  el('strong', next.title || pack.title || pack.id),
                  el('p', tr('当前版本 ' + pack.version + ' → ' + next.version, 'Current version ' + pack.version + ' → ' + next.version), 'ob-knowledge-hint')
                );
                if (next.license) form.insertBefore(el('p', tr('许可 ', 'License ') + next.license,'ob-knowledge-hint'), formStatus);
                submit(form, tr('确认更新', 'Update pack'), async () => {
                  if (!still() || !modal.open) return;
                  await call(scope, 'knowledgeMarket', 'bind', {pack: {id: next.id, version: next.version, digest: next.digest}});
                  if (!still() || !modal.open) return;
                  modal.close();
                  await loadPacks();
                  if (still() && !trigger.isConnected) browse.focus();
                }, 'knowledgePackAction', 'update-confirm', formStatus);
                modal.append(form);
                modal.showModal();
              });
            }, 'knowledgePackAction', 'update');
            const remove = button(tr('解除绑定', 'Detach'), () => {
              void perform(() => call(scope, 'knowledgeMarket', 'unbind', {id: pack.id}), true);
            }, 'knowledgePackAction', 'unbind');
            row.dataset.knowledgePackId = pack.id;
            actions.append(update, remove);
            row.append(name, actions);
            items.append(row);
          }
        } catch (error) { if (still() && read === request) setError(messages, error); }
      }
      reloadBindings = loadPacks;
      void loadPacks();
    }
    let searchTicket = 0;
    async function load(scope, ticket, items, messages, countLabel) {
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
        const scopeLabel = library === 'shared' ? tr('共享', 'Shared') : tr('此 Bot 专属', 'This Bot');
        const kindLabel = kind === 'knowledge' ? tr('知识', 'Knowledge') : tr('话术', 'Scripts');
        if (countLabel) {
          countLabel.textContent = query
            ? tr('匹配 ' + result.entries.length + ' 条', result.entries.length + ' matched')
            : tr('全部 ' + result.entries.length + ' 条', result.entries.length + ' items');
        }
        messages.textContent = '';
        items.replaceChildren();
        if (!result.entries.length) {
          const emptyRow = el('li');
          const card = el('div', undefined, 'ob-knowledge-empty-card');
          const icon = el('div', undefined, 'ob-knowledge-empty-icon');
          icon.setAttribute('aria-hidden', 'true');
          icon.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.5A1.5 1.5 0 0 1 4 2h3.5v11H4a1.5 1.5 0 0 0-1.5 1.5z"/><path d="M13.5 3.5A1.5 1.5 0 0 0 12 2H8.5v11H12a1.5 1.5 0 0 1 1.5 1.5z"/></svg>';
          const head = el('div', undefined, 'ob-knowledge-empty-card__head');
          head.textContent = query
            ? tr('没有匹配的' + scopeLabel + kindLabel, 'No matching ' + scopeLabel.toLowerCase() + ' ' + kindLabel.toLowerCase())
            : tr('暂无' + scopeLabel + kindLabel + '条目', 'No ' + scopeLabel.toLowerCase() + ' ' + kindLabel.toLowerCase() + ' yet');
          const desc = el('p', undefined, 'ob-knowledge-empty-card__desc');
          desc.dataset.uiDetailNote = 'true';
          desc.textContent = query
            ? tr('试试更换关键词，或清空搜索框查看全部条目。', 'Try a different keyword or clear the search box.')
            : tr('沉淀常见排查 SOP、规范或标准话术，对话时自动检索复用。', 'Save troubleshooting SOPs, guidelines, or reusable scripts for automatic recall in chat.');
          card.append(icon, head, desc);
          const emptyActions = el('div', undefined, 'ob-knowledge-empty-actions');
          const createLink = button(tr('+ 创建第一条', '+ Create first'), e => edit(scope, null, e.currentTarget), 'knowledgeEmptyAction', 'create');
          createLink.className = 'ob-knowledge-text-link is-primary';
          emptyActions.append(createLink);
          if (typeof bridge.botKnowledgeImport === 'function') {
            const importLink = button(tr('从本机导入…', 'Import from Mac…'), () => {
              if (library !== 'bot' || kind !== 'knowledge') {
                kind = 'knowledge';
                library = 'bot';
                draw(scope);
                root.querySelector('[data-knowledge-import="files"]')?.focus();
              } else {
                root.querySelector('[data-knowledge-import="files"]')?.click();
              }
            }, 'knowledgeEmptyAction', 'import');
            importLink.className = 'ob-knowledge-text-link';
            emptyActions.append(importLink);
          }
          emptyRow.append(card, emptyActions);
          items.append(emptyRow);
        }
        for (const entry of result.entries) {
          const row = el('li');
          const open = button('', event => edit(scope, entry, event.currentTarget), 'knowledgeEntry', entry.id);
          open.className = 'ob-knowledge-entry-row';
          open.append(el('span', entry.wikiBlocked ? tr('出处待核对', 'References need review') : entry.title, 'ob-knowledge-entry-title'));
          const badges = el('span', undefined, 'ob-knowledge-entry-badges');
          const statePill = el('span', entry.status === 'published' ? tr('已发布', 'Published') : tr('草稿', 'Draft'), 'ob-knowledge-pill');
          statePill.dataset.state = entry.status === 'published' ? 'published' : 'draft';
          badges.append(statePill);
          if (entry.external && entry.status === 'published') {
            const extPill = el('span', tr('可对外', 'External'), 'ob-knowledge-pill');
            extPill.dataset.external = 'true';
            badges.append(extPill);
          }
          open.append(badges);
          row.append(open);
          items.append(row);
        }
      } catch (error) { if (ticket === view && loadTicket === searchTicket && current(scope)) setError(messages, error); }
    }
    function wikiReferences(form, modal, scope, entry, library, body, opener) {
      const disclosure = el('div', undefined, 'ob-knowledge-import-details');
      const wikiBody = el('div');
      const needsReview = Boolean(entry?.wikiReferences?.some(ref => ref.needsReview));
      wikiBody.hidden = !needsReview;
      let loadedTargets = false;
      const references = el('ul');
      const messages = status(wikiBody);
      const receipt = el('section', undefined, 'ob-knowledge-import-details');
      const receiptLabel = 'ob-wiki-receipt-' + (++serial);
      receipt.hidden = true;
      receipt.setAttribute('aria-labelledby', receiptLabel);
      receipt.tabIndex = -1;
      wikiBody.append(references, receipt);
      const ensureTargets = async () => {
        if (loadedTargets || choices.size) return;
        loadedTargets = true;
        try {
          const { pages, tasks } = await call(scope, 'botKnowledge', 'wiki-targets', { library, id: entry?.id });
          if (!modal.open || !current(scope) || choices.size) return;
          for (const [type, targets, name] of [['page', pages, tr('页面', 'Pages')], ['task', tasks, tr('原任务', 'Original tasks')]]) {
            if (!targets.length) continue;
            const group = el('optgroup'); group.label = name;
            for (const target of targets) {
              const value = type + '/' + target.id;
              choices.set(value, { ...target, type });
              const option = el('option', type === 'task' ? (target.title || target.id) + ' · ' + target.id : target.title);
              option.value = value; group.append(option);
            }
            select.append(group);
          }
        } catch (error) { if (modal.open && current(scope)) setError(messages, error); }
      };
      const wikiToggle = button(tr('关联页面与任务', 'Related pages and tasks'), () => {
        const opening = wikiBody.hidden;
        wikiBody.hidden = !opening;
        wikiToggle.setAttribute('aria-expanded', String(opening));
        if (opening) void ensureTargets();
      }, 'wikiAction', 'toggle');
      wikiToggle.className = 'ob-knowledge-text-link';
      wikiToggle.setAttribute('aria-expanded', String(needsReview));
      disclosure.append(wikiToggle, wikiBody);
      let changed = false;
      let wikiOpenSeq = 0;
      form.addEventListener('input', event => { if (event.target.name !== 'wiki-reference') changed = true; });
      for (const ref of entry?.wikiReferences || []) {
        const row = el('li');
        const label = ref.title || ref.id;
        const control = button(label, async () => {
          if (ref.type === 'page' && changed) {
            messages.textContent = tr('请先保存当前更改，再打开关联页。', 'Save your changes before opening the related page.');
            return;
          }
          const req = ++wikiOpenSeq;
          try {
            const request = ref.type === 'page' ? { id: ref.id } : { id: entry.id, taskId: ref.id };
            receipt.hidden = true;
            receipt.replaceChildren();
            messages.textContent = '';
            const result = await call(scope, 'botKnowledge', 'wiki-open', request);
            if (!modal.open || !current(scope) || req !== wikiOpenSeq) return;
            if (result.entry) {
              edit(scope, result.entry, opener);
              return;
            }
            receipt.replaceChildren();
            const heading = el('h3', tr('原任务回执', 'Original task receipt'));
            heading.id = receiptLabel;
            receipt.append(heading, el('p', result.task.title
              ? result.task.title + ' · ' + (result.task.statusText || result.task.status)
              : result.task.statusText || result.task.status), el('code', result.task.id));
            if (result.task.preview) receipt.append(el('blockquote', result.task.preview));
            receipt.append(button(tr('收起回执', 'Hide receipt'), () => {
              receipt.hidden = true;
              receipt.replaceChildren();
              control.focus();
            }, 'wikiAction', 'close-receipt'));
            receipt.hidden = false;
            receipt.focus();
          } catch (error) { if (modal.open && current(scope) && req === wikiOpenSeq) setError(messages, error); }
        }, 'wikiOpen', ref.id);
        row.append(control);
        if (ref.needsReview) row.append(el('span', tr(' 回执已更新，请核对后重新保存。', ' The receipt changed. Review it before saving again.')));
        references.append(row);
      }
      const choices = new Map();
      const select = field(wikiBody, tr('插入引用', 'Insert reference'), 'wiki-reference', 'select', '', {
        options: [['', tr('选择页面或原任务…', 'Choose a page or original task…')]]
      });
      const insert = button(tr('插入链接', 'Insert link'), () => {
        const target = choices.get(select.value);
        if (!target) return;
        const label = (target.title || target.id).replaceAll('[', '［').replaceAll(']', '］').replace(/[\r\n]+/g, ' ');
        const markdown = '[' + label + '](botstudio://wiki/' + target.type + '/' + target.id + ')';
        body.setRangeText(markdown, body.selectionStart, body.selectionEnd, 'end');
        changed = true;
        body.focus();
      }, 'wikiAction', 'insert');
      insert.disabled = true;
      select.addEventListener('change', () => { insert.disabled = !choices.has(select.value); });
      wikiBody.append(insert);
      form.append(disclosure);
      if (needsReview) void ensureTargets();
    }
    function edit(scope, entry, opener) {
      const itemKind = entry?.kind || kind, itemLibrary = entry?.library || library;
      const modal = shell('ob-knowledge-edit', entry ? tr('编辑条目', 'Edit entry') : tr('新增条目', 'New entry'), opener, scope);
      const form = el('form'); modal.append(form);
      const title = field(form, tr('标题', 'Title'), 'title', 'text', entry?.title, {required: true, max: 200});
      const body = field(form, tr('内容（Markdown）', 'Content (Markdown)'), 'body', 'textarea', entry?.body, {required: true, max: 100000});
      body.rows = 7;
      const source = field(form, tr('来源', 'Source'), 'source', 'text', entry?.source, {max: 2000});
      const state = field(form, tr('状态', 'Status'), 'status', 'select', entry?.status || 'draft', {options: [
        ['draft',tr('草稿','Draft')],['published',tr('发布','Publish')]
      ]});
      let external = null;
      if (entry?.imported) {
        form.append(el('p', tr('导入资料仅供此 Bot 使用。', 'Imported documents stay private to this Bot.'), 'ob-knowledge-hint'));
      } else {
        external = field(form, tr('允许客服引用（发布后生效）', 'Allow customer support use after publishing'),
          'external', 'checkbox', entry?.external);
      }
      const msg = status(form);
      if (!entry?.wikiBlocked && itemKind === 'knowledge') wikiReferences(form, modal, scope, entry, itemLibrary, body, opener);
      if (entry?.wikiBlocked) msg.textContent = tr('任务出处当前不可用。核对原任务后可重写或撤回此页。', 'The original receipt is unavailable. Review the original task before rewriting or withdrawing this page.');
      let pending = false;
      modal.addEventListener('cancel', event => { if (pending) event.preventDefault(); });
      async function mutate(action, fields) {
        if (pending || !modal.open) return;
        pending = true;
        const controls = [...modal.querySelectorAll('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled)')];
        controls.forEach(control => { control.disabled = true; });
        msg.textContent = action === 'save' ? tr('正在保存条目…', 'Saving entry…') : tr('正在撤回条目…', 'Withdrawing entry…');
        try {
          await call(scope, 'botKnowledge', action, fields);
          if (!modal.open) return;
          modal.close();
          if (visible && current(scope)) {
            if (!entry) query = '';
            draw(scope);
            root.querySelector(entry ? '[name="query"]' : '[data-knowledge-action="new"]')?.focus();
          }
        } catch (error) {
          if (modal.open) setError(msg, error);
        } finally {
          pending = false;
          controls.forEach(control => { control.disabled = false; });
        }
      }
      submit(form, tr('保存条目', 'Save entry'), () => mutate('save', {
        ...(entry ? {id: entry.id} : {}), expectedRevision: entry?.revision || 0,
        library: itemLibrary, kind: itemKind, title: title.value.trim(), body: body.value.trim(), source: source.value.trim(),
        status: state.value, external: external?.checked === true
      }), 'knowledgeAction', 'save', msg);
      if (entry) form.append(button(tr('撤回', 'Withdraw'), () => void mutate('withdraw', {
        id: entry.id, expectedRevision: entry.revision
      }), 'knowledgeAction', 'withdraw'));
      modal.showModal(); title.focus();
    }
    async function openStyle(opener) {
      const scope = getScope();
      if (!scope) return;
      const modal = shell('ob-bot-reply-style', tr('回复风格', 'Reply style'), opener, scope);
      const msg = status(modal);
      const content = el('div');
      const retry = button(tr('重试', 'Retry'), () => { void loadStyle(); }, 'knowledgeAction', 'style-retry');
      retry.hidden = true;
      modal.append(content, retry);
      modal.showModal();
      let loadSeq = 0;
      async function loadStyle() {
        const req = ++loadSeq;
        retry.hidden = true;
        retry.disabled = true;
        msg.textContent = tr('正在读取回复风格…', 'Loading reply style…');
        content.replaceChildren();
        try {
          let result;
          try {
            result = await call(scope,'botKnowledge','list',{kind:'script'});
          } catch (error) {
            if (error.code !== 'KNOWLEDGE_SCOPE_DENIED' || !commitNavigation || !modal.open || !current(scope) || req !== loadSeq) throw error;
            await commitNavigation();
            if (!modal.open || !current(scope) || req !== loadSeq) return;
            result = await call(scope,'botKnowledge','list',{kind:'script'});
          }
          if (!modal.open || !current(scope) || req !== loadSeq) return;
          const {style} = result;
          msg.textContent = '';
          const form = el('form'); content.append(form);
          const text = field(form, tr('表达方式', 'How this Bot should write'), 'style', 'textarea', style.value,{max:4000});
          text.rows = 5;
          form.append(el('p',tr('例如：简洁、亲切，先给结论。风格不改变已发布的话术和业务规则。','For example: concise and friendly, lead with the answer. Style does not change published scripts or policies.'),'ob-knowledge-hint'));
          submit(form,tr('保存风格','Save style'),async () => {
            await call(scope,'botKnowledge','style-save',{value:text.value,expectedRevision:style.revision});
            modal.close();
          },'knowledgeAction','style-save',msg);
          text.focus();
        } catch (error) {
          if (!modal.open || !current(scope) || req !== loadSeq) return;
          setError(msg,error);
          retry.hidden = false;
          retry.disabled = false;
        }
      }
      await loadStyle();
    }
    function openCustomer() {
      const scope = getScope();
      if (!scope) return;
      const modal = shell('ob-customer-pilot', tr('飞书客服', 'Feishu customer service'), document.activeElement, scope);
      const head = modal.querySelector('header');
      const identity = el('div',undefined,'ob-feishu-identity');
      const mark = el('img',undefined,'ob-feishu-mark'); mark.src = 'assets/app-logos/feishu.png'; mark.alt = '';
      mark.width = 32; mark.height = 32;
      const words = el('div');
      const info = el('p','','ob-feishu-mode');
      words.append(head.querySelector('h2'),info); identity.append(mark,words); head.prepend(identity);
      const body = el('div',undefined,'ob-feishu-body'); modal.append(body);
      const threads = el('div',undefined,'ob-customer-threads'); body.append(threads);
      const conversation = el('section',undefined,'ob-customer-conversation'); body.append(conversation);
      const msg = status(body);
      let threadId = '', sequence = 0, busy = false, mode = '';
      const refresh = button(tr('刷新会话','Refresh conversation'),()=>action(async()=>{
        await call(scope,'customerPilot','sync'); await listing();
      }),'customerAction','sync');
      refresh.classList.add('ob-feishu-refresh');
      const timeline = el('div',undefined,'ob-feishu-timeline'); body.prepend(timeline);
      const conversationHead = el('div',undefined,'ob-feishu-conversation-head');
      const heading = el('h3',tr('飞书会话','Feishu conversation'));
      conversationHead.append(heading, refresh);
      timeline.append(conversationHead,threads,conversation);
      function still() { return modal.open && current(scope); }
      async function action(fn) {
        if (busy || !still()) return;
        busy = true; msg.textContent = '';
        modal.setAttribute('aria-busy','true');
        const controls = Array.from(body.querySelectorAll('button:not(:disabled)'));
        controls.forEach(control => { control.disabled = true; });
        try { await fn(); }
        catch(error) { if (still()) setError(msg,error); }
        finally { controls.forEach(control => { control.disabled = false; }); busy = false; modal.removeAttribute('aria-busy'); }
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
        info.textContent = mode === 'live' ? tr('已绑定飞书测试会话 · 人工审核发送','Feishu test conversation · Human approval required') :
          tr('隔离预览 · 不向飞书发送','Isolated preview · No messages sent to Feishu');
        modal.dataset.customerMode = mode;
        heading.textContent = mode === 'live' ? tr('飞书会话','Feishu conversation') : tr('客服会话','Customer conversation');
        threads.replaceChildren();
        for (const entry of data.threads) {
          const tab = button(entry.label, () => action(() => detail(entry.id)),'customerThread',entry.id);
          tab.hidden = data.threads.length === 1;
          threads.append(tab);
        }
        const found = data.threads.find(row=>row.id===threadId) || data.threads[0];
        if (found) await detail(found.id);
        else conversation.replaceChildren(el('p',tr('没有会话。刷新后会显示当前绑定会话。','No conversation. Refresh to load the bound conversation.')));
      }
      function renderDetail(data) {
        conversation.replaceChildren();
        conversation.dataset.customerConversation = data.thread.id;
        const log = el('ol',undefined,'ob-customer-log');
        if (!data.messages.length) {
          const empty = el('li',tr('还没有消息。刷新会话以读取已授权的消息。','No messages yet. Refresh to read authorized messages.'),'ob-feishu-empty');
          log.append(empty);
        }
        for (const entry of data.messages) {
          const row = el('li'); row.dataset.customerActor = entry.actor; row.dataset.customerState = entry.state;
          const actor = {customer:tr('客户','Customer'),human:tr('人工客服','Human agent'),bot:'Bot',system:tr('系统','System')}[entry.actor] || '';
          const accepted = mode === 'live' ? tr('飞书已受理','Accepted by Feishu') : tr('模拟发送已受理 · 未发到飞书','Preview send accepted · Not sent to Feishu');
          const states = {accepted,sent:accepted,
            unknown:tr('结果待核对','Needs verification'),sending:tr('发送中','Sending'),failed:tr('发送失败','Send failed'),
            'confirmed-sent':tr('人工确认已发送','Manually confirmed sent'),'not-sent':tr('已确认未发出','Confirmed not sent'),
            retracted:tr('已撤回','Retracted')};
          const author = entry.author === 'Bot (approved by human)' ? tr('经人工确认','Human approved') :
            entry.author === 'Human (edited)' ? tr('人工编辑','Edited by human') :
            entry.author === 'Human (template)' ? tr('人工确认模板','Template approved by human') : entry.author;
          const meta = el('div',undefined,'ob-feishu-message-meta');
          meta.append(el('strong',actor,'ob-feishu-role'));
          if (author) meta.append(el('span',author,'ob-feishu-byline'));
          if (Number.isFinite(entry.at)) {
            const time = el('time',new Intl.DateTimeFormat(document.documentElement.lang || undefined,{dateStyle:'short',timeStyle:'short'}).format(entry.at));
            time.dateTime = new Date(entry.at).toISOString(); meta.append(time);
          }
          row.append(meta,el('p',entry.state === 'retracted' ? tr('消息已撤回','Message retracted') : entry.text));
          if (states[entry.state]) row.append(el('small',states[entry.state],'ob-feishu-receipt'));
          if (entry.state === 'unknown' && data.thread.sendBlocked === 'unknown') {
            const verify = el('div',undefined,'ob-feishu-reconcile');
            verify.append(el('p',tr('请先查看飞书原会话，再记录结果。','Check the original Feishu conversation, then record the outcome.')));
            for (const [outcome, label] of [['sent',tr('已核对：发出','Verified: sent')],['not-sent',tr('已核对：未发出','Verified: not sent')]]) {
              verify.append(button(label,()=>action(async()=>{
                const result = await call(scope,'customerPilot','resolve-send',{threadId:data.thread.id,messageId:entry.id,expectedRevision:data.thread.revision,outcome});
                if (!result.canceled) await detail(data.thread.id);
              })));
            }
            row.append(verify);
          }
          log.append(row);
        }
        conversation.append(log);
        const actions = el('div',undefined,'ob-knowledge-actions ob-feishu-actions');
        if (data.thread.sendBlocked) {
          actions.append(el('p',data.thread.sendBlockNeedsOriginalBinding ?
            tr('此会话有未核对的旧回复。请用原来的飞书连接打开并记录结果。','This conversation has an unverified reply. Open it with the original Feishu connection to record the outcome.') :
            data.thread.sendBlocked === 'unknown' ? tr('上一条回复需要核对，暂不能继续拟稿或发送。','Verify the previous reply before drafting or sending again.') :
            tr('正在确认发送结果。','Waiting for the send result.')));
        } else if (data.thread.status === 'taken_over') {
          actions.append(el('p',tr('人工已接管，Bot 不再拟稿。','A human has taken over; Bot drafts are paused.')));
        } else {
          actions.append(button(data.draft ? tr('重新拟稿','Regenerate draft') : tr('让 Bot 拟稿','Ask Bot for a draft'),()=>action(async () => {
            await call(scope,'customerPilot','draft',{threadId:data.thread.id}); await detail(data.thread.id);
            conversation.querySelector('textarea')?.focus();
          }),'customerAction','draft'),button(tr('人工接管','Take over'),()=>action(async () => {
            await call(scope,'customerPilot','takeover',{threadId:data.thread.id,expectedRevision:data.thread.revision}); await detail(data.thread.id);
          }),'customerAction','takeover'));
        }
        conversation.append(actions);
        if (data.draft && data.thread.status !== 'taken_over' && !data.thread.sendBlocked) {
          const form = el('form',undefined,'ob-customer-draft'); form.dataset.customerActor = 'bot';
          const draftHead = el('div',undefined,'ob-feishu-draft-head');
          draftHead.append(el('strong',data.draft.origin === 'template' ? tr('人工回复模板','Manual reply template') : tr('Bot 草稿','Bot draft')),
            el('span',tr('待审核 · 未发送','Awaiting review · Not sent'),'ob-feishu-draft-state'));
          form.append(draftHead);
          if (data.draft.origin === 'template') form.append(el('p',tr('没有配置可用于客服拟稿的本地模型。请人工补全回复。','No local model is configured for drafting. Complete the reply manually.'),'ob-knowledge-hint'));
          if (data.draft.sources?.length) {
            const sources = el('details',undefined,'ob-feishu-sources');
            sources.append(el('summary',tr('拟稿参考','Draft sources') + ' · ' + data.draft.sources.length));
            const list = el('ul');
            for (const source of data.draft.sources) list.append(el('li',source.title + ' · v' + source.revision));
            sources.append(list); form.append(sources);
          }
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
      modal.showModal();
      void action(listing);
    }
    function refreshPacks() {
      if (visible) void reloadBindings?.();
    }
    return {render,openStyle,openCustomer,refreshPacks};
  }
  global.OpenBotKnowledge = Object.freeze({mount});
})(window);
