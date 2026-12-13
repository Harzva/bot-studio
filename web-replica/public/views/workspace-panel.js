// Bot Studio Web Replica — Right Workspace Panel (5 tabs + L3 Slot Host)

const TABS = [
  ['bot', 'Bot设置'],
  ['tasks', '任务'],
  ['skills', '技能中心'],
  ['health', '健康与桥接'],
  ['slot', '插件槽位'],
];
const SKINS = ['studio', 'kimi', 'rail', 'terminal'];
const DEFAULT_PERMS = ['slot.read.theme', 'slot.read.workspaceSummary', 'slot.emit.toast', 'slot.storage.isolated'];
const ACTIVE_TASK_RE = /^(queued|pending|running|in_progress|working|active|dispatched)$/i;
const SECRET_KEY_RE = /secret|token|apikey|api_key|password|passwd|auth|cookie|credential/i;

function el(tag, props, ...children) {
  const n = document.createElement(tag);
  if (typeof props === 'string') n.className = props;
  else if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null) continue;
      if (k === 'cls') n.className = v;
      else if (k === 'css') n.style.cssText = v;
      else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
      else if (k.startsWith('aria') || k.startsWith('data') || k === 'role') n.setAttribute(k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase()), String(v));
      else n[k] = v;
    }
  }
  for (const c of children) {
    if (c === undefined || c === null || c === false) continue;
    n.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
  }
  return n;
}

const getActiveBot = (s) => {
  const d = s.activeBotDetail;
  if (d && (!s.activeBotId || d.id === s.activeBotId)) return d;
  return (s.bots || []).find((b) => b.id === s.activeBotId) || (s.bots || [])[0] || null;
};

const getPacks = (s) => (Array.isArray(s.casPacks) && s.casPacks.length
  ? s.casPacks
  : [{ id: 'studio-telemetry-card', name: 'Studio Telemetry Card', permissions: DEFAULT_PERMS }]);

export function mountWorkspacePanel(container, { store, avatarBridge, slotHostFactory } = {}) {
  let state = store ? store.getState() : {};
  let activeTab = state.activeTab || 'bot';
  const advancedOpenByBot = new Map();
  let avatarPickerOpen = false;
  let confirmDeleteBotId = null;
  let taskFilter = 'all';
  let taskDraft = {bot:'',text:'',workspace:''};
  let taskSubmitting = false;
  let taskOperation = null;
  let skillQuery = '';
  let selectedPackId = null;
  let mountedPackId = null;
  let slotHost = null;
  let lastTheme = null;
  let lastSkin = null;

  container.innerHTML = '';
  container.style.cssText = 'display:flex;flex-direction:column;height:100%;';

  // Header + Tab bar (.pane-tabs)
  const tabBtns = new Map();
  const tabBar = el('div', {
    cls: 'pane-tabs', role: 'tablist', ariaLabel: '工作区面板',
    onkeydown: (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const idx = TABS.findIndex(([id]) => id === activeTab);
      const nextId = TABS[(idx + (e.key === 'ArrowRight' ? 1 : -1) + TABS.length) % TABS.length][0];
      setTab(nextId);
      tabBtns.get(nextId)?.focus();
    },
  });
  for (const [id, label] of TABS) {
    const btn = el('button', { cls: 'pane-tab', type: 'button', role: 'tab', onclick: () => setTab(id) }, label);
    btn.dataset.tab = id;
    tabBtns.set(id, btn);
    tabBar.appendChild(btn);
  }
  tabBar.append(
    el('span', { css: 'flex:1 1 auto;' }),
    el('button', {
      cls: 'icon-btn', type: 'button', title: '关闭右侧面板', ariaLabel: '关闭右侧面板',
      css: 'margin-bottom:4px;', onclick: () => store?.toggleRightPane?.(false),
    }, '×'),
  );

  const dynamicBody = el('div');
  const slotControls = el('div');
  const slotFrameHost = el('div', {
    cls: 'slot-frame-host',
    css: 'height:360px;min-height:320px;margin-top:12px;border-radius:var(--radius-md);overflow:hidden;',
  });
  const slotSection = el('div', { hidden: true }, slotControls, slotFrameHost);
  const bodyEl = el('div', 'pane-body', dynamicBody, slotSection);
  container.append(tabBar, bodyEl);

  function syncTabBar() {
    for (const [id, btn] of tabBtns) {
      const on = id === activeTab;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
      btn.tabIndex = on ? 0 : -1;
    }
  }

  function renderBotTab() {
    const bot = getActiveBot(state);
    if (!bot) return dynamicBody.appendChild(el('div', 'empty-state', '当前未选中 Bot'));
    const ro = Boolean(state.governorStatus?.readonly);
    const id = bot.id;

    // 1. Name
    const nameIn = el('input', {
      cls: 'input', type: 'text', value: bot.name || '', disabled: ro, placeholder: '输入 Bot 名称',
      onblur: () => {
        const v = nameIn.value.trim();
        if (v && v !== bot.name) (store?.renameBot ? store.renameBot(id, v) : store?.updateBot?.(id, { name: v }));
      },
      onkeydown: (e) => { if (e.key === 'Enter') nameIn.blur(); },
    });
    dynamicBody.append(el('div', 'section-heading', '名称'), nameIn);

    // 2. Avatar selector + inline 32-character grid
    const avatarThumb = avatarBridge?.renderAvatarElement?.(bot.avatar || id, { size: 34, name: bot.name, pose: 'idle' });
    dynamicBody.append(
      el('div', 'section-heading', '形象'),
      el('div', 'setting-row',
        el('div', { css: 'display:flex;align-items:center;gap:10px;' }, avatarThumb, el('span', 'setting-row__title', bot.avatar || '默认形象')),
        el('button', {
          cls: 'btn-subtle', type: 'button', dataAction: 'pick-avatar', disabled: ro,
          onclick: () => { avatarPickerOpen = !avatarPickerOpen; renderBody(); },
        }, avatarPickerOpen ? '收起形象' : '更换形象'),
      ),
    );
    if (avatarPickerOpen) {
      const grid = el('div', { css: 'display:grid;grid-template-columns:repeat(4,1fr);gap:6px;padding:10px 0;border-bottom:1px solid var(--border-hairline);' });
      for (const ch of (avatarBridge?.listCharacters?.() || []).slice(0, 32)) {
        const cid = typeof ch === 'string' ? ch : (ch.id || ch.name);
        const cname = typeof ch === 'string' ? ch : (ch.label || ch.name || ch.id);
        const thumb = avatarBridge?.renderAvatarElement?.(cid, { size: 28, name: cname, pose: 'idle' });
        grid.appendChild(el('button', {
          cls: `avatar-picker-cell${cid === bot.avatar ? ' is-selected' : ''}`, type: 'button', title: cname,
          css: 'display:flex;flex-direction:column;align-items:center;padding:6px 4px;gap:4px;',
          onclick: () => { store?.updateBot?.(id, { avatar: cid }); avatarPickerOpen = false; renderBody(); },
        }, thumb, el('span', { css: 'font-size:11px;max-width:64px;overflow:hidden;text-overflow:ellipsis;' }, cname)));
      }
      dynamicBody.appendChild(grid);
    }

    // 3. Model
    const modelIn = el('input', {
      cls: 'input', type: 'text', value: bot.model || '', disabled: ro, placeholder: '例如 gemini-2.5-pro / claude-sonnet',
      onblur: () => { const v = modelIn.value.trim(); if (v !== (bot.model || '')) store?.updateBot?.(id, { model: v }); },
      onkeydown: (e) => { if (e.key === 'Enter') modelIn.blur(); },
    });
    dynamicBody.append(el('div', 'section-heading', '模型'), modelIn);

    // 4. Explicit named button "高级设置" (progressive disclosure without native foldouts)
    const advOpen = Boolean(advancedOpenByBot.get(id));
    dynamicBody.appendChild(el('div', { cls: 'setting-row', css: 'margin-top:12px;' },
      el('div', 'setting-row__info', el('div', 'setting-row__title', '高级设置'), el('div', 'setting-row__desc', '人设、工具开关、执行器与删除')),
      el('button', {
        cls: 'btn-subtle', type: 'button',
        onclick: () => { advancedOpenByBot.set(id, !advOpen); confirmDeleteBotId = null; renderBody(); },
      }, advOpen ? '隐藏高级设置' : '高级设置'),
    ));
    if (!advOpen) return;

    const personaVal = bot.persona || bot.systemPrompt || '';
    const persona = el('textarea', {
      cls: 'textarea', rows: 4, value: personaVal, disabled: ro, placeholder: '定义该 Bot 的角色、风格与边界…',
      onblur: () => { if (persona.value !== personaVal) store?.updateBot?.(id, { persona: persona.value }); },
    });
    const toolsToggle = el('input', {
      type: 'checkbox', checked: bot.toolsEnabled !== false, disabled: ro,
      onchange: () => store?.updateBot?.(id, { toolsEnabled: toolsToggle.checked }),
    });
    const delActions = confirmDeleteBotId === id
      ? el('div', { css: 'display:flex;gap:6px;' },
          el('button', { cls: 'btn-text', type: 'button', onclick: () => { confirmDeleteBotId = null; renderBody(); } }, '取消'),
          el('button', { cls: 'btn-danger', type: 'button', disabled: ro, onclick: () => { confirmDeleteBotId = null; store?.deleteBot?.(id); } }, '确认删除'))
      : el('button', { cls: 'btn-danger', type: 'button', disabled: ro, onclick: () => { confirmDeleteBotId = id; renderBody(); } }, '删除 Bot');

    dynamicBody.append(
      el('div', 'section-heading', '人设 Persona'), persona,
      el('div', 'setting-row',
        el('div', 'setting-row__info', el('div', 'setting-row__title', '启用工具调用'), el('div', 'setting-row__desc', '允许该 Bot 调用宿主授权工具')),
        toolsToggle),
      el('div', 'setting-row', el('div', 'setting-row__title', 'Harness / 执行器'), el('span', 'badge', bot.harness || bot.adapter || bot.provider || 'default')),
      el('div', { cls: 'setting-row', css: 'border-bottom:0;' }, el('div', 'setting-row__title', '危险操作'), delActions),
    );
  }

  function renderTasksTab() {
    const ro = Boolean(state.governorStatus?.readonly);
    const activeBot = getActiveBot(state);
    dynamicBody.appendChild(el('div', 'segmented',
      ...[['all', '全部'], ['active', '进行中'], ['done', '已结束']].map(([k, lbl]) =>
        el('button', { cls: `segmented__item${taskFilter === k ? ' is-active' : ''}`, type: 'button', onclick: () => { taskFilter = k; renderBody(); } }, lbl)),
    ));

    const fallbackBot = activeBot?.id || '';
    const selectedBot = (state.bots || []).some(b => b.id === taskDraft.bot) ? taskDraft.bot : fallbackBot;
    const botSel = el('select', {cls:'select', disabled:taskSubmitting, onchange: () => { taskDraft.bot = botSel.value; }}, ...(state.bots || []).map((b) =>
      el('option', { value:b.id, selected:b.id === selectedBot }, b.name || b.id)));
    const promptIn = el('textarea', { cls:'textarea', rows:2, value:taskDraft.text, disabled:taskSubmitting,
      placeholder:'输入要派发的任务指令…', oninput:() => { taskDraft.text = promptIn.value; } });
    const wsIn = el('input', { cls:'input', type:'text', value:taskDraft.workspace, disabled:taskSubmitting,
      placeholder:'工作目录（可选）', oninput:() => { taskDraft.workspace = wsIn.value; } });
    const preview = state.governorStatus?.mode === 'ISOLATED_PROFILE';
    const form = el('form', {
      css:'display:flex;flex-direction:column;gap:8px;margin-bottom:14px;',
      onsubmit:async(e)=>{
        e.preventDefault();
        const text = promptIn.value.trim();
        const bot = botSel.value || fallbackBot;
        const workspace = wsIn.value.trim();
        if (!text || !bot || ro || taskSubmitting || !store?.dispatchTask) return;
        const key = JSON.stringify([bot,text,workspace]);
        if (!taskOperation || taskOperation.key !== key) taskOperation = {key,id:crypto.randomUUID()};
        taskDraft = {bot,text,workspace};
        taskSubmitting = true;
        renderBody();
        try {
          const accepted = await store.dispatchTask({bot,text,workspace:workspace || undefined,requestId:taskOperation.id});
          if (accepted?.id) { taskDraft = {bot,text:'',workspace}; taskOperation = null; }
        } catch (_) {
          // The store reports failure; preserve the draft and id for a safe retry.
        } finally {
          taskSubmitting = false;
          renderBody();
        }
      },
    }, botSel,promptIn,wsIn,el('div',{css:'display:flex;justify-content:flex-end;'},
      el('button',{cls:'btn-primary',type:'submit',disabled:ro || taskSubmitting || !selectedBot},
        taskSubmitting ? '提交中…' : preview ? '保存任务预览' : '派发任务')));
    dynamicBody.append(el('div','section-heading','派发新任务'),form);

    const tasks = (state.tasks || []).filter((t) => {
      const act = t.deliveryMode !== 'preview-only' && ACTIVE_TASK_RE.test(t.status || '');
      return taskFilter === 'active' ? act : taskFilter === 'done' ? !act && !(t.deliveryMode === 'preview-only' && t.status === 'queued') : true;
    });
    dynamicBody.appendChild(el('div', 'section-heading', `任务列表 (${tasks.length})`));
    if (!tasks.length) return dynamicBody.appendChild(el('div', 'empty-state', '暂无匹配任务'));
    for (const t of tasks) {
      const act = t.deliveryMode !== 'preview-only' && ACTIVE_TASK_RE.test(t.status || '');
      const bCls = act ? 'badge badge--accent' : (/fail|error|cancel/i.test(t.status || '') ? 'badge badge--danger' : 'badge badge--ok');
      dynamicBody.appendChild(el('div', 'setting-row',
        el('div', 'setting-row__info',
          el('div', 'setting-row__title', t.title || t.promptPreview || t.text || t.prompt || t.id),
          el('div','setting-row__desc',[t.botName || t.botId || '—', t.instruction?.slice(0,100) || t.promptPreview || t.id].filter(Boolean).join(' · ')),
          t.result?.text && el('div','setting-row__desc',String(t.result.text).slice(0,240))),
        el('div', { css: 'display:flex;align-items:center;gap:6px;flex:0 0 auto;' },
          el('span', bCls, t.deliveryMode === 'preview-only' && t.status === 'queued' ? '预览 · 未执行' : (t.statusText || ({completed:'已完成',running:'执行中',queued:'排队中',canceled:'已取消',failed:'失败',unknown:'结果未知'})[t.status] || t.status || '未知')),
          act && !ro && el('button', { cls: 'btn-danger', type: 'button', onclick: () => store?.cancelTask?.(t.id) }, '取消')),
      ));
    }
  }

  function renderSkillsTab() {
    const search = el('input', {
      cls: 'input', type: 'search', placeholder: '搜索技能…', value: skillQuery,
      oninput: () => {
        skillQuery = search.value;
        const pos = search.selectionStart;
        renderBody();
        const next = dynamicBody.querySelector('input[type="search"]');
        if (next) { next.focus(); next.setSelectionRange(pos, pos); }
      },
    });
    dynamicBody.appendChild(search);
    const q = skillQuery.trim().toLowerCase();
    const list = (state.skills || []).filter((s) => !q || [s.name, s.slug, s.source, s.summary, s.description]
      .some((v) => String(v || '').toLowerCase().includes(q)));
    dynamicBody.appendChild(el('div', 'section-heading', `已发现技能 (${list.length})`));
    if (!list.length) return dynamicBody.appendChild(el('div', 'empty-state', '未找到匹配技能'));
    for (const s of list) {
      dynamicBody.appendChild(el('div', 'setting-row',
        el('div', 'setting-row__info',
          el('div', 'setting-row__title', s.name || s.slug || '未命名技能'),
          el('div', 'setting-row__desc', s.summary || s.description || s.slug || '')),
        el('div', { css: 'display:flex;align-items:center;gap:6px;flex:0 0 auto;' },
          s.source && el('span', 'badge', s.source),
          el('span', s.enabled === false ? 'badge badge--warn' : 'badge badge--ok', s.enabled === false ? '停用' : '启用')),
      ));
    }
  }

  function renderHealthTab() {
    const gov = state.governorStatus || {};
    dynamicBody.appendChild(el('div', 'setting-row',
      el('div', 'setting-row__title', 'DataGovernor 状态'),
      el('button', { cls: 'btn-text', type: 'button', onclick: () => store?.refreshAll?.() }, '刷新')));
    for (const [k, v, tone] of [
      ['运行模式', gov.mode || 'unknown', gov.mode === 'fenced' ? 'badge--warn' : 'badge--accent'],
      ['写入保护', gov.readonly ? '只读 (readonly)' : '可写', gov.readonly ? 'badge--warn' : 'badge--ok'],
      ['Profile Hash', gov.profileHash ? String(gov.profileHash).slice(0, 12) : '—', ''],
      ['SSE 实时通道', state.sseConnected ? '已连接' : '未连接', state.sseConnected ? 'badge--ok' : 'badge--danger'],
    ]) {
      dynamicBody.appendChild(el('div', 'setting-row', el('div', 'setting-row__title', k), el('span', `badge ${tone}`.trim(), v)));
    }

    dynamicBody.appendChild(el('div', 'setting-row',
      el('div', 'setting-row__title', '原生会话接续'),
      el('a', {cls:'btn-text',href:'/native-handoff.html'},'查看接续状态')));
    dynamicBody.appendChild(el('div', 'section-heading', 'Provider / Fleet 健康'));
    const h = state.health || {};
    const raw = Array.isArray(h.providers) ? h.providers : Array.isArray(h.fleet) ? h.fleet : Array.isArray(h.checks) ? h.checks
      : Object.entries(h).filter(([k, v]) => !SECRET_KEY_RE.test(k) && (typeof v === 'string' || typeof v === 'boolean' || (v && typeof v === 'object')))
          .map(([k, v]) => ({ name: k, status: typeof v === 'object' ? (v.status || (v.ok ? 'ok' : 'degraded')) : String(v) }));
    const items = raw.filter((it) => !SECRET_KEY_RE.test(it?.name || it?.id || ''));
    if (!items.length) return dynamicBody.appendChild(el('div', 'empty-state', '暂无健康检查明细'));
    for (const it of items) {
      const st = String(it.status || (it.ok === true ? 'ok' : it.ok === false ? 'error' : 'unknown'));
      const ok = /^(ok|healthy|ready|online|true|connected)$/i.test(st);
      dynamicBody.appendChild(el('div', 'setting-row', el('div', 'setting-row__title', it.name || it.id || 'service'), el('span', ok ? 'badge badge--ok' : 'badge badge--warn', st)));
    }
  }

  function renderSlotTab() {
    const packs = getPacks(state);
    if (!selectedPackId || !packs.some((p) => (p.id || p.packId) === selectedPackId)) {
      selectedPackId = packs[0].id || packs[0].packId || 'studio-telemetry-card';
    }
    const pack = packs.find((p) => (p.id || p.packId) === selectedPackId) || packs[0];
    const skin = state.mcpUiSkin || 'studio';
    const packSel = el('select', { cls: 'select', onchange: () => { selectedPackId = packSel.value; renderSlotTab(); } },
      ...packs.map((p) => { const pid = p.id || p.packId; return el('option', { value: pid, selected: pid === selectedPackId }, p.name || pid); }));

    slotControls.innerHTML = '';
    slotControls.append(
      el('div', 'section-heading', 'L3 沙箱皮肤'),
      el('div', 'segmented', ...SKINS.map((sk) => el('button', {
        cls: `segmented__item${skin === sk ? ' is-active' : ''}`, type: 'button',
        onclick: () => { store?.setSkin?.(sk); slotHost?.setSkin?.(sk); slotHost?.setTheme?.(state.theme || 'light'); },
      }, sk))),
      el('div', 'section-heading', '插件包 (CAS Pack)'),
      packSel,
    );
    syncSlotHost(pack);
  }

  function syncSlotHost(pack) {
    const packId = pack.id || pack.packId || 'studio-telemetry-card';
    const theme = state.theme || 'light';
    const skin = state.mcpUiSkin || 'studio';
    if (mountedPackId !== packId) {
      slotHost?.destroy?.();
      slotHost = null;
      slotFrameHost.innerHTML = '';
      mountedPackId = packId;
      if (typeof slotHostFactory === 'function') {
        const activeBot = getActiveBot(state);
        slotHost = slotHostFactory(slotFrameHost, {
          slotId: 'right-pane', packId,
          frameUrl: `/api/v1/cas/packs/${encodeURIComponent(packId)}/frame`,
          permissions: Array.isArray(pack.permissions) && pack.permissions.length ? pack.permissions : DEFAULT_PERMS,
          theme, skin,
          workspaceSummary: {
            botCount: (state.bots || []).length, spaceCount: (state.spaces || []).length,
            mode: state.governorStatus?.mode || 'unknown', activeBotName: activeBot?.name || '',
            readonly: Boolean(state.governorStatus?.readonly), activeView: state.activeView || 'chat',
          },
          onToast: (arg, tone) => {
            const msg = typeof arg === 'string' ? arg : (arg?.message || '');
            const t = typeof arg === 'object' ? (arg?.tone || tone || 'info') : (tone || 'info');
            if (msg) store?.toast?.(msg, t);
          },
        });
      } else {
        slotFrameHost.appendChild(el('div', 'empty-state', '未提供 L3 Slot Host'));
      }
      lastTheme = theme;
      lastSkin = skin;
      return;
    }
    if (theme !== lastTheme) { slotHost?.setTheme?.(theme); lastTheme = theme; }
    if (skin !== lastSkin) { slotHost?.setSkin?.(skin); lastSkin = skin; }
    slotHost?.resize?.();
  }

  function renderBody() {
    syncTabBar();
    if (activeTab === 'slot') { dynamicBody.hidden = true; slotSection.hidden = false; renderSlotTab(); return; }
    slotSection.hidden = true;
    dynamicBody.hidden = false;
    dynamicBody.innerHTML = '';
    if (activeTab === 'bot') renderBotTab();
    else if (activeTab === 'tasks') renderTasksTab();
    else if (activeTab === 'skills') renderSkillsTab();
    else if (activeTab === 'health') renderHealthTab();
  }

  function setTab(tab) {
    if (!TABS.some(([id]) => id === tab)) return;
    activeTab = tab;
    if (store?.setTab && store.getState()?.activeTab !== tab) store.setTab(tab);
    renderBody();
  }

  function update(nextState) {
    if (nextState) state = nextState;
    if (state.activeTab && TABS.some(([id]) => id === state.activeTab) && state.activeTab !== activeTab) activeTab = state.activeTab;
    if (slotHost) {
      const theme = state.theme || 'light';
      const skin = state.mcpUiSkin || 'studio';
      if (theme !== lastTheme) { slotHost.setTheme?.(theme); lastTheme = theme; }
      if (skin !== lastSkin) { slotHost.setSkin?.(skin); lastSkin = skin; }
    }
    renderBody();
  }

  function destroy() {
    slotHost?.destroy?.();
    slotHost = null;
    mountedPackId = null;
    container.innerHTML = '';
  }

  renderBody();
  return { update, setTab, destroy };
}
