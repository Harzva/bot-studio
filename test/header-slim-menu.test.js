'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const htmlSource = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');

function extractFn(source, name) {
  const start = source.indexOf('function ' + name + '(');
  assert(start >= 0, 'production function missing: ' + name);
  for (let end = source.indexOf('}', start); end >= 0; end = source.indexOf('}', end + 1)) {
    const candidate = source.slice(start, end + 1);
    try { new vm.Script('(' + candidate + ')'); return candidate; } catch (_) {}
  }
  assert.fail('production function incomplete: ' + name);
}

const VOID_TAGS = new Set(['IMG', 'INPUT', 'BR', 'HR', 'PATH', 'CIRCLE', 'RECT', 'LINE', 'POLYGON', 'POLYLINE', 'ELLIPSE']);

function decodeHtmlAttr(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function makeFakeElement(tag, ownerDoc) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    _doc: ownerDoc,
    children: [],
    parentNode: null,
    dataset: {},
    attrs: {},
    events: {},
    style: {},
    hidden: false,
    disabled: false,
    _text: '',
    _html: '',
    _classList: new Set(),
    get className() { return Array.from(el._classList).join(' '); },
    set className(val) { el._classList = new Set(String(val || '').trim().split(/\s+/).filter(Boolean)); },
    classList: {
      add: (...names) => names.forEach((n) => el._classList.add(n)),
      remove: (...names) => names.forEach((n) => el._classList.delete(n)),
      toggle: (name, force) => {
        const next = force === undefined ? !el._classList.has(name) : !!force;
        if (next) el._classList.add(name);
        else el._classList.delete(name);
      },
      contains: (name) => el._classList.has(name)
    },
    setAttribute(name, value) {
      const str = String(value);
      el.attrs[name] = str;
      if (name === 'id') el.id = str;
      if (name === 'class') el.className = str;
      if (name === 'disabled') el.disabled = true;
      if (name === 'hidden') el.hidden = true;
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        el.dataset[key] = str;
      }
    },
    getAttribute(name) {
      if (name === 'id') return el.id || null;
      if (name === 'class') return el.className || null;
      return Object.prototype.hasOwnProperty.call(el.attrs, name) ? el.attrs[name] : null;
    },
    appendChild(child) { child.parentNode = el; el.children.push(child); return child; },
    append(...nodes) { nodes.forEach((n) => el.appendChild(n)); },
    replaceChildren(...nodes) { el.children = []; el._text = ''; nodes.forEach((n) => el.appendChild(n)); },
    contains(target) { return target === el || el.children.some((c) => c.contains(target)); },
    addEventListener(type, fn) { (el.events[type] ||= []).push(fn); },
    dispatchEvent(ev) {
      for (const fn of (el.events[ev.type] || [])) fn.call(el, ev);
      return true;
    },
    click() {
      el.dispatchEvent({ type: 'click', target: el, preventDefault() {}, stopPropagation() {} });
    },
    focus() { if (el._doc) el._doc.activeElement = el; },
    getClientRects() { return el.hidden ? [] : [{ width: 20, height: 20 }]; },
    scrollIntoView() {},
    closest(sel) {
      if (sel.startsWith('#')) {
        const targetId = sel.slice(1);
        for (let n = el; n; n = n.parentNode) if (n.id === targetId) return n;
      }
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        for (let n = el; n; n = n.parentNode) if (n._classList.has(cls)) return n;
      }
      return null;
    },
    querySelectorAll(sel) {
      const results = [];
      const selectors = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
      const matchesOne = (node, part) => {
        if (part.startsWith('#')) return node.id === part.slice(1);
        if (part.startsWith('.')) return node._classList.has(part.slice(1));
        const attr = part.match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/);
        if (attr) {
          const val = node.getAttribute(attr[1]);
          return val !== null && (attr[2] === undefined || val === attr[2]);
        }
        return /^[a-z]+$/i.test(part) && node.tagName === part.toUpperCase();
      };
      const visit = (node) => {
        for (const child of node.children) {
          if (selectors.some((part) => matchesOne(child, part))) results.push(child);
          visit(child);
        }
      };
      visit(el);
      return results;
    },
    querySelector(sel) { return el.querySelectorAll(sel)[0] || null; }
  };
  Object.defineProperty(el, 'textContent', {
    get() { return el._text + el.children.map((c) => c.textContent).join(''); },
    set(v) { el._text = String(v ?? ''); el.children = []; }
  });
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._html; },
    set(markup) {
      el._html = String(markup || '');
      el.children = [];
      el._text = '';
      const stack = [el];
      const tokenRe = /<\/?([a-zA-Z0-9-]+)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>/g;
      let lastIdx = 0;
      let match;
      while ((match = tokenRe.exec(el._html)) !== null) {
        const textBetween = el._html.slice(lastIdx, match.index);
        if (textBetween && stack.length > 0) stack[stack.length - 1]._text += decodeHtmlAttr(textBetween);
        lastIdx = tokenRe.lastIndex;
        const full = match[0];
        const tagName = match[1];
        const attrsStr = match[2] || '';
        const selfClose = match[3] === '/' || VOID_TAGS.has(tagName.toUpperCase());
        if (full.startsWith('</')) {
          while (stack.length > 1) {
            const top = stack.pop();
            if (top.tagName === tagName.toUpperCase()) break;
          }
          continue;
        }
        const child = makeFakeElement(tagName, ownerDoc);
        const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
        let attrMatch;
        while ((attrMatch = attrRe.exec(attrsStr)) !== null) {
          const name = attrMatch[1];
          const val = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
          child.setAttribute(name, decodeHtmlAttr(val));
        }
        stack[stack.length - 1].appendChild(child);
        if (!selfClose) stack.push(child);
      }
      const tail = el._html.slice(lastIdx);
      if (tail && stack.length > 0) stack[stack.length - 1]._text += decodeHtmlAttr(tail);
    }
  });
  return el;
}

function createHeaderFixture(opts = {}) {
  const doc = {
    body: null,
    activeElement: null,
    createElement(tag) { return makeFakeElement(tag, doc); },
    getElementById(id) { return doc.body.querySelector('#' + id); },
    querySelector(sel) { return doc.body.querySelector(sel); },
    querySelectorAll(sel) { return doc.body.querySelectorAll(sel); }
  };
  doc.body = doc.createElement('body');
  doc.body.dataset.ouwView = opts.ouwView || 'bots';
  doc.activeElement = doc.body;
  const headerEl = doc.createElement('header');
  headerEl.id = 'bot-header';
  const rightPaneEl = doc.createElement('aside');
  rightPaneEl.id = 'bot-right-pane';
  rightPaneEl.hidden = true;
  doc.body.append(headerEl, rightPaneEl);

  const healthOpenCalls = [];
  const settingsOpenCalls = [];
  const bot = opts.bot || { id: 'main', name: 'HarvisBrain', avatar: 'orbit', color: '#3b82f6', agent: null };
  const bots = opts.bots || [bot];
  const state = Object.assign({
    bots,
    activeId: bot.id,
    primaryBotId: 'main',
    botMode: 'jarvis',
    view: 'chat',
    configOpen: false,
    workspacePerspectiveExperiment: 'on'
  }, opts.state || {});

  const context = vm.createContext({
    document: doc,
    window: {
      OpenBotHealthCenter: opts.healthCenter === false ? null : { open: (arg) => healthOpenCalls.push(arg) },
      OpenBotOrgWorkspaces: { open: () => {} },
      OpenBotAvatars: { markup: () => '<svg></svg>' }
    },
    $: (sel) => doc.querySelector(sel),
    state,
    botNameEdit: null,
    hiddenChange: null,
    moreMenuOpen: false,
    recentProjectsMenuOpen: false,
    recentProjectsCache: { projects: [] },
    sidebarIdentityById: new Map(),
    bridge: opts.bridge || { dispatchTask: async () => ({ ok: true }) },
    activeBot: () => bot,
    tgStatus: () => ({ on: false, text: '未绑定' }),
    remoteBotStatusFor: () => opts.remoteStatus || null,
    botLive: () => (opts.live !== undefined ? opts.live : true),
    isDirectPlanBot: () => opts.plan === true,
    modelConfigState: opts.modelConfigState || 'ready',
    taskCache: opts.tasks || [],
    taskActive: (task) => ['queued','running'].includes(task.status),
    openExecutorPickerForBot: (target) => settingsOpenCalls.push('executor:'+target.id),
    readModelConfig: () => settingsOpenCalls.push('reload'),
    describeBotCodexHome: () => opts.codexInfo || null,
    runtimeHealthState: () => opts.rtHealth || { status: 'unknown' },
    isAguiBot: (b) => !!(b && b.agui),
    botHasAgent: (b) => !!(b && b.agent),
    agentTransportLabel: (b) => (b && b.agent && b.agent.transport === 'appserver' ? 'App Server' : 'ACP'),
    providerModelForBot: () => 'deepseek-flash',
    modelLabel: () => 'DeepSeek Flash',
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    tr: (zh, en) => (opts.lang === 'en' ? en : zh),
    safeColor: (c) => c || '#3b82f6',
    initial: (n) => (n || 'B').slice(0, 1),
    avatarOptsForBot: () => ({}),
    botAvatarStack: (_b, fallback) => fallback || '<div class="avatar">B</div>',
    spaceLabel: () => '默认空间',
    spaceModeOptionsHtml: () => '',
    normalizeWorkspacePerspectiveExperiment: () => true,
    isBotHidden: () => false,
    recentProjectsButtonDescriptor: () => ({ isGlobalScope: true, boundCount: 2, text: '工程 (2)', title: '工程' }),
    botNameMarkup: (b) => '<span class="bot-name">' + (b.name || b.id) + '</span>',
    primaryMarkHtml: () => '<span class="primary-mark">主 BOT</span>',
    headerBotSwitcher: () => '',
    unifiedWorkspaceController: opts.uwCtrl || { openRelationships: () => {} },
    captureSpaceModePicker: () => null,
    captureMoreMenu: () => null,
    captureRecentProjectsMenu: () => null,
    restoreMoreMenu: () => {},
    restoreSpaceModePicker: () => {},
    restoreRecentProjectsMenu: () => {},
    setMoreMenu: () => {},
    setRecentProjectsMenu: () => {},
    visibleMoreItems: () => [],
    bindBotNames: () => {},
    bindSpaceModeMenuKeyboard: () => {},
    openSpaceModeMenu: () => {},
    closeSpaceModeMenu: () => {},
    setBotMode: () => {},
    openBotAppearance: () => {},
    openBotRightPane: () => {},
    closeBotRightPane: () => {},
    openOrgDrawer: () => {},
    openOrgTaskOverview: () => {},
    closeOrgDrawer: () => {},
    openContext: () => {},
    openTaskModal: () => {},
    copyBotConversationThread: () => {},
    toggleBotHidden: () => {},
    leaveSidebarChat: () => {},
    openSettings: (sec) => settingsOpenCalls.push(sec),
    renderAll: () => {},
    renderSpaceModeEmptyHeader: () => {},
    renderSessionModeEmptyHeader: () => {},
    toast: () => {}
  });
  for(const name of ['jarvisCanDispatch','jarvisGuidance','openJarvisPersonalChat','modelHeaderStatus','paintHeaderConnection','renderHeader']) vm.runInContext(extractFn(htmlSource, name), context);
  context.renderHeader();
  return { doc, headerEl, healthOpenCalls, settingsOpenCalls, context };
}

test('top header and Jarvis chrome drop redundant Harness 健康 and 工程全景 buttons', () => {
  const { headerEl } = createHeaderFixture({
    bot: { id: 'main', name: 'HarvisBrain' },
    bots: [{ id: 'main', name: 'HarvisBrain' }, { id: 'w1', name: 'Codex' }],
    state: { botMode: 'jarvis' }
  });
  assert.equal(headerEl.querySelector('#jarvis-open-health'), null, 'top bar must not render duplicate #jarvis-open-health');
  assert.equal(headerEl.querySelector('#jarvis-open-panorama'), null, 'top bar must not render duplicate #jarvis-open-panorama');
  assert.ok(headerEl.querySelector('#btn-workspace-associations'));
  assert.ok(headerEl.querySelector('#btn-recent-projects'));
  assert.ok(headerEl.querySelector('#btn-organize'));
  assert.ok(headerEl.querySelector('#btn-more'));

  const sidebarSrc = extractFn(htmlSource, 'renderSidebar');
  assert(!sidebarSrc.includes('jarvis-sidebar-health-btn'), 'sidebar jarvis note must not render duplicate Harness 健康 button');
  assert(!sidebarSrc.includes('jarvis-sidebar-panorama-btn'), 'sidebar jarvis note must not render duplicate 工程全景 button');

  const composerSyncSrc = extractFn(htmlSource, 'syncComposerTaskTargets');
  assert(composerSyncSrc.includes('if(jarvisLinks)jarvisLinks.hidden=true;'), 'composer must keep #jarvis-panorama-links hidden');
});

test('#more-menu has bounded height with scroll and shows lean ordered core actions', () => {
  // Single bot + Main Bot: #btn-task and #menu-hide-bot are omitted; 4 items total
  const singleMain = createHeaderFixture({
    bot: { id: 'main', name: 'HarvisBrain' },
    bots: [{ id: 'main', name: 'HarvisBrain' }],
    state: { botMode: 'all', primaryBotId: 'main' }
  });
  const moreMenu = singleMain.headerEl.querySelector('#more-menu');
  assert.ok(moreMenu);
  const style = moreMenu.getAttribute('style') || '';
  assert.match(style, /max-height:/);
  assert.match(style, /overflow-y:\s*auto/);
  const singleIds = Array.from(moreMenu.querySelectorAll('.more-item')).map((el) => el.id);
  assert.deepEqual(singleIds, ['toggle-config', 'btn-bot-health', 'btn-ctx', 'menu-input-size', 'menu-chat-focus', 'btn-copy-thread']);

  // Multi-bot / non-primary bot: includes #btn-task and #menu-hide-bot at end
  const subBot = { id: 'worker-1', name: 'Codex Bot' };
  const multiSub = createHeaderFixture({
    bot: subBot,
    bots: [{ id: 'main', name: 'HarvisBrain' }, subBot],
    state: { botMode: 'all', activeId: 'worker-1', primaryBotId: 'main' }
  });
  const multiIds = Array.from(multiSub.headerEl.querySelectorAll('.more-item')).map((el) => el.id);
  assert.deepEqual(multiIds, ['toggle-config', 'btn-bot-health', 'btn-ctx', 'menu-input-size', 'menu-chat-focus', 'btn-copy-thread', 'btn-task', 'menu-hide-bot']);

  // Verify clicking 执行器诊断 opens HealthCenter for active bot
  multiSub.headerEl.querySelector('#btn-bot-health').click();
  assert.equal(multiSub.healthOpenCalls.length, 1);
  assert.equal(multiSub.healthOpenCalls[0].botId, 'worker-1');

  // Removed bloated/duplicate entries must be absent
  const removedIds = [
    'menu-bot-sessions', 'menu-bot-files', 'btn-jarvis-toggle', 'btn-space-mode',
    'btn-clone-role', 'btn-share-thread', 'btn-transcript-share', 'btn-guest-rooms',
    'btn-org-chart', 'btn-team-mode', 'btn-game-space', 'btn-platform-account',
    'btn-bot-dashboard', 'btn-meetings', 'menu-tencent-meeting', 'menu-native-computer',
    'btn-market', 'menu-app-use', 'menu-app-rpa'
  ];
  for (const id of removedIds) {
    assert.equal(multiSub.headerEl.querySelector('#' + id), null, '#' + id + ' should be removed from #more-menu');
  }
});

test('#llm-badge distinguishes setup and actual runtime failures and opens the specific remedy', () => {
  const okFx = createHeaderFixture({ live: true, rtHealth: { status: 'healthy' } });
  const okBadge = okFx.headerEl.querySelector('#llm-badge');
  assert.equal(okBadge.tagName, 'BUTTON');
  assert.equal(okBadge.getAttribute('data-health-state'), 'ok');
  okBadge.click();
  assert.equal(okFx.healthOpenCalls.length, 1);

  const codexAuthErrFx = createHeaderFixture({
    bot: { id: 'main', name: 'Codex', agent: { id: 'codex', name: 'Codex', transport: 'appserver' } },
    live: true,
    codexInfo: { pillState: 'unauthenticated', pillText: 'Harvis · 未登录', headerSuffix: ' · Harvis · 未登录', tooltip: '未登录' }
  });
  const errBadge = codexAuthErrFx.headerEl.querySelector('#llm-badge');
  assert.equal(errBadge.getAttribute('data-health-state'), 'setup');
  assert.equal(errBadge.textContent,'登录 Codex');
  assert.doesNotMatch(errBadge.getAttribute('style') || '', /color:/);
  errBadge.click();
  assert.deepEqual(codexAuthErrFx.settingsOpenCalls,['executor:main']);

  const unavailFx = createHeaderFixture({
    bot: { id: 'main', name: 'Kimi', agent: { id: 'kimi', name: 'Kimi', transport: 'acp' } },
    live: true,
    rtHealth: { status: 'unavailable' }
  });
  const unavailBadge = unavailFx.headerEl.querySelector('#llm-badge');
  assert.equal(unavailBadge.getAttribute('data-health-state'), 'error');
  assert.match(unavailBadge.textContent, /Kimi · 暂不可用/);
  unavailBadge.click();
  assert.equal(unavailFx.healthOpenCalls[0].tab,'harness');

  const warnFx = createHeaderFixture({
    live: true,
    rtHealth: { status: 'stale' }
  });
  assert.equal(warnFx.headerEl.querySelector('#llm-badge').getAttribute('data-health-state'), 'warn');

  const noHealthFallbackFx = createHeaderFixture({
    live: false,
    healthCenter: false
  });
  const disconnectedBadge = noHealthFallbackFx.headerEl.querySelector('#llm-badge');
  assert.equal(disconnectedBadge.getAttribute('data-health-state'), 'setup');
  assert.equal(disconnectedBadge.textContent,'选择模型');
  disconnectedBadge.click();
  assert.deepEqual(noHealthFallbackFx.settingsOpenCalls, ['model']);
});

test('setup, loading, project isolation, current assignments and subscriptions never trigger the generic diagnostic banner',()=>{
  for(const [opts,label,action] of [
    [{live:false},'选择模型','model'],
    [{live:false,lang:'en'},'Choose model','model'],
    [{live:false,modelConfigState:'loading'},'读取模型中…','model'],
    [{live:false,modelConfigState:'failed'},'重新读取模型','reload'],
    [{live:false,tasks:[{status:'running',botId:'a',dispatchSource:'bot',delegatorBotId:'main'}]},'任务协作中','model'],
    [{live:false,tasks:[{status:'running',botId:'a',dispatchSource:'bot',delegatorBotId:'main',spaceId:'other'}]},'选择模型','model'],
    [{live:false,bot:{id:'main',name:'助手',providerId:'deleted'}},'选择连接','model'],
    [{live:true,plan:true,bot:{id:'main',name:'助手',model:'gpt'}},'ChatGPT · DeepSeek Flash','apps']
  ]){
    const fx=createHeaderFixture(opts);
    const badge=fx.headerEl.querySelector('#llm-badge');
    assert.equal(badge.textContent,label);
    assert.notEqual(badge.getAttribute('data-health-state'),'error');
    badge.click();
    assert.deepEqual(fx.settingsOpenCalls,[action]);
    assert.equal(fx.healthOpenCalls.length,0);
  }
  assert.doesNotMatch(htmlSource,/未接入\s*·\s*点击诊断|Not connected\s*·\s*Diagnose/i);
});

test('relocated entries exist in 工程 (n), 全局总控 footer, and Bot 设置', () => {
  // 1. 工程全景 inside renderRecentProjectsMenu footer
  const recentMenuSrc = extractFn(htmlSource, 'renderRecentProjectsMenu');
  assert(recentMenuSrc.includes('btn-recent-projects-panorama'), 'renderRecentProjectsMenu must provide #btn-recent-projects-panorama');
  const renderHdrSrc = extractFn(htmlSource, 'renderHeader');
  assert(renderHdrSrc.includes('#btn-recent-projects-panorama'), 'renderHeader must handle #btn-recent-projects-panorama click');

  // 2. 组织架构 & 数据面板 inside #org-drawer footer
  assert.match(htmlSource, /id="org-open-graph"[^>]*>组织架构<\/button>/);
  assert.match(htmlSource, /id="org-open-dashboard"[^>]*>数据面板<\/button>/);
  assert.match(htmlSource, /\$\('#org-open-graph'\)\?\.addEventListener/);
  assert.match(htmlSource, /\$\('#org-open-dashboard'\)\?\.addEventListener/);

  // 3. 绑定应用, 应用专精 (App Use), and 复制 Bot inside Bot 设置 (renderConfig)
  const renderCfgSrc = extractFn(htmlSource, 'renderConfig');
  assert(renderCfgSrc.includes('id="cfg-open-app-use"'));
  assert(renderCfgSrc.includes('id="cfg-open-app-rpa"'));
  assert(renderCfgSrc.includes('id="cfg-clone-bot"'));
  assert(!renderCfgSrc.includes('复制角色（换身体）'), 'Bot settings should use clean 复制 Bot wording');
});
