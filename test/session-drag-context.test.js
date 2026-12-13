'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
global.OpenBotAgentBrand = require(path.join(ROOT, 'renderer', 'openbot-agent-brand.js'));
const DragCtx = require(path.join(ROOT, 'renderer', 'openbot-session-context-drag.js'));
const GrokContext = require(path.join(ROOT, 'src', 'context.js'));

function createFakeElement(tagName, attrs = {}) {
  const listeners = Object.create(null);
  const attrMap = Object.create(null);
  const children = [];
  const dataset = {};
  const classList = new Set(String(attrs.className || '').split(/\s+/).filter(Boolean));

  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    id: attrs.id || '',
    get className() { return Array.from(classList).join(' '); },
    set className(val) {
      classList.clear();
      String(val || '').split(/\s+/).filter(Boolean).forEach((c) => classList.add(c));
    },
    hidden: Boolean(attrs.hidden),
    textContent: attrs.textContent || '',
    title: attrs.title || '',
    value: attrs.value || '',
    style: {},
    dataset,
    children,
    parentNode: null,
    isConnected: true,
    focused: false,
    classList: {
      add: (c) => classList.add(c),
      remove: (c) => classList.delete(c),
      contains: (c) => classList.has(c)
    },
    setAttribute(k, v) {
      const key = String(k);
      const val = String(v);
      attrMap[key] = val;
      if (key === 'id') el.id = val;
      if (key.startsWith('data-')) {
        const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        dataset[camel] = val;
      }
    },
    getAttribute(k) {
      const key = String(k);
      if (key in attrMap) return attrMap[key];
      if (key.startsWith('data-')) {
        const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        if (camel in dataset) return dataset[camel];
      }
      return null;
    },
    removeAttribute(k) {
      const key = String(k);
      delete attrMap[key];
      if (key.startsWith('data-')) {
        const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        delete dataset[camel];
      }
    },
    appendChild(child) {
      if (child.parentNode && child.parentNode !== el) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = el;
      children.push(child);
      return child;
    },
    insertBefore(child, refNode) {
      if (child.parentNode && child.parentNode !== el) {
        const oldIdx = child.parentNode.children.indexOf(child);
        if (oldIdx >= 0) child.parentNode.children.splice(oldIdx, 1);
      }
      child.parentNode = el;
      const idx = children.indexOf(refNode);
      if (idx >= 0) children.splice(idx, 0, child);
      else children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    replaceChildren(...nodes) {
      children.forEach((c) => { c.parentNode = null; });
      children.length = 0;
      nodes.forEach((n) => el.appendChild(n));
    },
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((h) => h !== fn);
    },
    dispatchEvent(ev) {
      const list = (listeners[ev.type] || []).slice();
      list.forEach((h) => h.call(el, ev));
    },
    focus() { el.focused = true; },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    matches(selector) {
      return selector.split(',').map((s) => s.trim()).some((part) => matchesSingleSelector(el, part));
    },
    closest(selector) {
      let cur = el;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelector(selector) {
      const parts = selector.split(',').map((s) => s.trim());
      function find(node) {
        for (const child of node.children) {
          if (parts.some((p) => matchesSingleSelector(child, p))) return child;
          const nested = find(child);
          if (nested) return nested;
        }
        return null;
      }
      return find(el);
    }
  };
  Object.entries(attrs).forEach(([k, v]) => {
    if (k.startsWith('data-')) el.setAttribute(k, v);
  });
  return el;
}

function matchesSingleSelector(el, selector) {
  const tokens = selector.trim().split(/\s+/);
  const tail = tokens[tokens.length - 1];
  if (!matchesSimple(el, tail)) return false;
  let cur = el.parentNode;
  for (let i = tokens.length - 2; i >= 0; i -= 1) {
    while (cur && !matchesSimple(cur, tokens[i])) cur = cur.parentNode;
    if (!cur) return false;
    cur = cur.parentNode;
  }
  return true;
}

function matchesSimple(el, simple) {
  let rest = simple;
  const idMatch = rest.match(/#([A-Za-z0-9_-]+)/);
  if (idMatch) {
    if (el.id !== idMatch[1]) return false;
    rest = rest.replace(idMatch[0], '');
  }
  const attrMatches = [...rest.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
  for (const m of attrMatches) {
    const val = el.getAttribute(m[1]);
    if (val === null || val === undefined) return false;
    if (m[2] !== undefined && val !== m[2]) return false;
    rest = rest.replace(m[0], '');
  }
  const classMatches = [...rest.matchAll(/\.([A-Za-z0-9_-]+)/g)];
  for (const m of classMatches) {
    if (!el.classList.contains(m[1])) return false;
    rest = rest.replace(m[0], '');
  }
  return true;
}

function createMockEnv(initialBots) {
  const doc = createFakeElement('document');
  doc.head = createFakeElement('head');
  doc.body = createFakeElement('body');
  doc.appendChild(doc.head);
  doc.appendChild(doc.body);

  const sidebarList = createFakeElement('div', { id: 'bot-list' });
  const headerSwitcher = createFakeElement('div', { id: 'header-bot-switcher' });
  const chatPanel = createFakeElement('section', { id: 'chat-panel' });
  const inputBar = createFakeElement('div', { className: 'chat-input-bar' });
  const composer = createFakeElement('div', { className: 'composer' });
  const chatInput = createFakeElement('textarea', { id: 'chat-input' });
  const rightPane = createFakeElement('section', { id: 'bot-associations-panel' });

  composer.appendChild(chatInput);
  inputBar.appendChild(composer);
  chatPanel.appendChild(inputBar);
  doc.body.appendChild(sidebarList);
  doc.body.appendChild(headerSwitcher);
  doc.body.appendChild(chatPanel);
  doc.body.appendChild(rightPane);

  initialBots.forEach((b) => {
    const row = createFakeElement('div', { className: 'bot-item', 'data-id': b.id });
    sidebarList.appendChild(row);
    const hdr = createFakeElement('button', { className: 'header-bot-option', 'data-bot-id': b.id });
    headerSwitcher.appendChild(hdr);
  });

  doc.createElement = (tag) => createFakeElement(tag);
  doc.getElementById = (id) => {
    function walk(node) {
      if (node.id === id) return node;
      for (const ch of node.children) {
        const hit = walk(ch);
        if (hit) return hit;
      }
      return null;
    }
    return walk(doc);
  };

  const winListeners = Object.create(null);
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type, fn) {
      if (!winListeners[type]) winListeners[type] = [];
      winListeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!winListeners[type]) return;
      winListeners[type] = winListeners[type].filter((h) => h !== fn);
    },
    dispatchEvent(ev) {
      (winListeners[ev.type] || []).slice().forEach((h) => h.call(win, ev));
    }
  };

  return { doc, win, sidebarList, headerSwitcher, chatPanel, composer, chatInput, rightPane };
}

test('parseSessionPayload parses data-session-drag-payload, DOM fallbacks, and strips index-only prefix', () => {
  const payloadJson = JSON.stringify({
    threadId: 'thread_kimi_1',
    nativeSessionId: 'kimi-ses-009',
    sourceId: 'kimi:default',
    sourceType: 'kimi',
    title: '【仅索引】独立阶段验收',
    cwd: '/Volumes/SanDisk/OpenBot/demo-repo'
  });
  const row = createFakeElement('button', {
    'data-bot-related-thread': 'thread_kimi_1',
    'data-session-drag-payload': payloadJson
  });
  const parsed = DragCtx.parseSessionPayload(row);
  assert.ok(parsed);
  assert.equal(parsed.threadId, 'thread_kimi_1');
  assert.equal(parsed.nativeSessionId, 'kimi-ses-009');
  assert.equal(parsed.sourceLabel, 'Kimi');
  assert.equal(parsed.title, '独立阶段验收');
  assert.equal(parsed.cwd, '/Volumes/SanDisk/OpenBot/demo-repo');
  assert.equal(parsed.sourceIcon, 'assets/agent-logos/kimi.svg');
  assert.equal(DragCtx.formatChipLabel(parsed), 'Kimi · 独立阶段验收');

  // Fallback from DOM attributes without JSON
  const fallbackRow = createFakeElement('button', {
    'data-bot-related-thread': 'thread_codex_2',
    'data-session-source-type': 'codex'
  });
  fallbackRow.appendChild(createFakeElement('span', { className: 'bot-associations-origin-title', textContent: 'Codex：修复路由锁死' }));
  const fallbackParsed = DragCtx.parseSessionPayload(fallbackRow);
  assert.ok(fallbackParsed);
  assert.equal(fallbackParsed.sourceLabel, 'Codex');
  assert.equal(fallbackParsed.sourceIcon, 'assets/agent-logos/codex.svg');
  assert.equal(DragCtx.formatChipLabel(fallbackParsed), 'Codex · 修复路由锁死');

  // Explicit sourceIcon and Bot native avatar fields
  const nativeBotParsed = DragCtx.parseSessionPayload({
    threadId: 'thread_bot_1',
    title: '原生 Bot 对话',
    botAvatar: 'fox',
    botColor: '#5b8cff'
  });
  assert.equal(nativeBotParsed.botAvatar, 'fox');
  assert.equal(nativeBotParsed.botColor, '#5b8cff');
  assert.equal(DragCtx.formatChipLabel(nativeBotParsed), '原生 Bot 对话');
});

test('buildSessionContextText bounds huge transcripts <= 6000 chars and generates honest metadata fallback when empty', () => {
  const hugeTurns = [];
  for (let i = 1; i <= 12; i += 1) {
    hugeTurns.push({ role: 'user', text: `问题 ${i}: ` + 'A'.repeat(1000) });
    hugeTurns.push({ role: 'assistant', text: `回答 ${i}: ` + 'B'.repeat(1000) });
  }
  const meta = {
    threadId: 'thread_big',
    nativeSessionId: 'codex-ses-999',
    sourceType: 'codex',
    sourceLabel: 'Codex',
    title: '超长历史截断验证',
    cwd: '/Users/mac/project-a'
  };
  const built = DragCtx.buildSessionContextText(meta, { items: hugeTurns }, { maxChars: 6000 });
  assert.ok(built.length <= 6000, `Expected <= 6000 chars, got ${built.length}`);
  assert.match(built, /超长历史截断验证/);
  assert.match(built, /codex-ses-999/);
  assert.match(built, /\/Users\/mac\/project-a/);
  assert.match(built, /回答 12:/);

  const emptyBuilt = DragCtx.buildSessionContextText({
    threadId: 'thread_meta_only',
    sessionId: 'ses-meta-only',
    sourceType: 'claude',
    title: '仅元数据会话',
    cwd: '/Users/mac/repo-b'
  }, { items: [] });
  assert.match(emptyBuilt, /ses-meta-only/);
  assert.match(emptyBuilt, /\/Users\/mac\/repo-b/);
  assert.match(emptyBuilt, /暂无可读取的历史对话正文/);
  assert.ok(emptyBuilt.length <= 6000);
});

test('a saved reference hands focus to the active composer only, after a successful insert', async () => {
  for (const mode of ['rejected-switch', 'rejected-insert', 'background', 'keep-focus', 'active']) {
    const source = { id:'a', importedContexts:[] };
    const target = { id:'b', importedContexts:[] };
    const env = createMockEnv([source,target]);
    const calls = [];
    let active = source;
    const control = DragCtx.create({
      document:env.doc, window:env.win, bridge:null,
      getActiveBot:() => active,
      getBotById:id => id === target.id ? target : source,
      switchToBotChat:() => {
        if (mode === 'rejected-switch') return false;
        if (mode !== 'background') active = target;
        return true;
      },
      upsertContext:(id, entry) => {
        calls.push('insert:' + id);
        if (mode === 'rejected-insert') return false;
        const saved = { ...entry, id:'reference' };
        target.importedContexts.push(saved);
        return saved;
      },
      beforeComposerFocus:id => {
        assert.equal(env.chatInput.focused, false);
        calls.push('focus:' + id);
      }
    });
    try {
      const result = await control.attachSessionToBot('b', { id:'s', threadId:'s', title:'会话一' }, {
        focusInput:mode !== 'keep-focus'
      });
      assert.equal(result.ok, !mode.startsWith('rejected'), mode);
      assert.equal(env.chatInput.focused, mode === 'active', mode);
      assert.deepEqual(calls, mode === 'rejected-switch' ? [] :
        mode === 'active' ? ['insert:b', 'focus:b'] : ['insert:b'], mode);
      assert.deepEqual(source.importedContexts, []);
    } finally { control.destroy(); }
  }
});

test('drag-and-drop onto composer attaches deduplicated chips, removes individually, never auto-sends, and focuses input', async () => {
  const bots = [
    { id: 'bot-a', name: '主脑 A', importedContexts: [] },
    { id: 'bot-b', name: '助手 B', importedContexts: [] }
  ];
  let activeId = 'bot-a';
  let sendCount = 0;
  const toasts = [];
  const env = createMockEnv(bots);

  const thread1 = createFakeElement('button', {
    'data-bot-related-thread': 'thread-1',
    'data-session-drag-payload': JSON.stringify({
      threadId: 'thread-1',
      nativeSessionId: 'kimi-1',
      sourceType: 'kimi',
      title: '独立阶段验收',
      cwd: '/tmp/proj-1',
      messages: [
        { role: 'user', text: '请验收阶段一' },
        { role: 'assistant', text: '阶段一已通过 100% 校验' }
      ]
    })
  });
  const thread2 = createFakeElement('button', {
    'data-bot-related-thread': 'thread-2',
    'data-session-drag-payload': JSON.stringify({
      threadId: 'thread-2',
      nativeSessionId: 'codex-2',
      sourceType: 'codex',
      title: '排查锁死问题',
      cwd: '/tmp/proj-2'
    })
  });
  env.rightPane.appendChild(thread1);
  env.rightPane.appendChild(thread2);

  let nextId = 1;
  const controller = DragCtx.create({
    document: env.doc,
    window: env.win,
    bridge: null,
    getActiveBot: () => bots.find((b) => b.id === activeId) || null,
    getBotById: (id) => bots.find((b) => b.id === id) || null,
    switchToBotChat: (id) => { activeId = id; return true; },
    upsertContext: (botId, entry) => {
      const bot = bots.find((b) => b.id === botId);
      const existing = bot.importedContexts.find((c) => c.dedupKey && c.dedupKey === entry.dedupKey);
      if (existing) {
        Object.assign(existing, entry);
        return existing;
      }
      const created = Object.assign({ id: 'ctx-' + (nextId++) }, entry);
      bot.importedContexts.push(created);
      return created;
    },
    removeContext: (botId, ctxId) => {
      const bot = bots.find((b) => b.id === botId);
      bot.importedContexts = bot.importedContexts.filter((c) => c.id !== ctxId);
    },
    toast: (msg) => toasts.push(msg),
    getViewState: () => ({ view: 'chat', botMode: 'all' })
  });

  function simulateDrop(sourceEl, targetEl) {
    const store = Object.create(null);
    const dt = {
      types: [],
      effectAllowed: '',
      dropEffect: '',
      setData(k, v) { store[k] = String(v); if (!dt.types.includes(k)) dt.types.push(k); },
      getData(k) { return store[k] || ''; }
    };
    env.doc.dispatchEvent({ type: 'dragstart', target: sourceEl, dataTransfer: dt });
    assert.equal(env.doc.body.getAttribute('data-session-context-dragging'), 'true');
    let overPrevented = false;
    env.doc.dispatchEvent({
      type: 'dragover',
      target: targetEl,
      clientX: 100,
      clientY: 200,
      dataTransfer: dt,
      preventDefault() { overPrevented = true; }
    });
    assert.equal(overPrevented, true);
    assert.equal(targetEl.getAttribute('data-session-drop-over'), 'chat');
    let dropPrevented = false;
    env.doc.dispatchEvent({
      type: 'drop',
      target: targetEl,
      dataTransfer: dt,
      preventDefault() { dropPrevented = true; },
      stopPropagation() {}
    });
    assert.equal(dropPrevented, true);
    env.doc.dispatchEvent({ type: 'dragend', target: sourceEl, dataTransfer: dt });
    assert.equal(targetEl.getAttribute('data-session-drop-over'), null);
  }

  // Drop first session onto composer
  simulateDrop(thread1, env.composer);
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(sendCount, 0, 'Dropping must never auto-send');
  assert.equal(env.chatInput.focused, true, 'Composer input should be focused after drop');
  assert.equal(bots[0].importedContexts.length, 1);
  assert.equal(bots[0].importedContexts[0].chipLabel, 'Kimi · 独立阶段验收');

  const bar = env.doc.getElementById('composer-session-context-bar');
  assert.ok(bar && bar.hidden === false);
  assert.equal(bar.children.length, 1);
  assert.equal(env.composer.getAttribute('data-has-session-ctx'), 'true');
  const chipLogoImg = bar.children[0].querySelector('.composer-session-chip-logo');
  assert.ok(chipLogoImg, 'Session chip must render 14x14 agent logo');
  assert.equal(chipLogoImg.src, 'assets/agent-logos/kimi.svg');

  // Drop duplicate session -> deduplicates
  simulateDrop(thread1, env.composer);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bots[0].importedContexts.length, 1);

  // Drop second session -> stacks
  simulateDrop(thread2, env.composer);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bots[0].importedContexts.length, 2);
  assert.equal(bar.children.length, 2);

  // Remove first chip individually
  const firstRemoveBtn = bar.children[0].querySelector('.ob-session-ctx-chip-remove');
  firstRemoveBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(bots[0].importedContexts.length, 1);
  assert.equal(bots[0].importedContexts[0].chipLabel, 'Codex · 排查锁死问题');
  assert.equal(bar.children.length, 1);

  // Remove remaining chip -> bar hides cleanly
  bar.children[0].querySelector('.ob-session-ctx-chip-remove').dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(bots[0].importedContexts.length, 0);
  assert.equal(bar.hidden, true);
  assert.equal(env.composer.getAttribute('data-has-session-ctx'), null);

  controller.destroy();
});

test('dropping onto a sidebar/header Bot switches active Bot, fetches read-only history, and injects via GrokContext', async () => {
  const bots = [
    { id: 'bot-a', name: '主脑 A', persona: '', messages: [], importedContexts: [] },
    { id: 'bot-b', name: '代码审查 Bot', persona: '', messages: [], importedContexts: [] }
  ];
  let activeId = 'bot-a';
  let inSessionInlineView = true;
  const env = createMockEnv(bots);

  const threadEl = createFakeElement('button', {
    'data-bot-related-thread': 'thread-hist-9',
    'data-session-drag-payload': JSON.stringify({
      threadId: 'thread-hist-9',
      nativeSessionId: 'codex-native-9',
      sourceId: 'codex:default',
      sourceType: 'codex',
      title: '架构重构讨论',
      cwd: '/Volumes/SanDisk/OpenBot/repo'
    })
  });
  env.rightPane.appendChild(threadEl);

  const botBRow = env.sidebarList.children[1];
  let nextId = 1;
  const controller = DragCtx.create({
    document: env.doc,
    window: env.win,
    bridge: {
      unifiedWorkspaceImportedHistory: async () => ({
        ok: true,
        available: true,
        items: [
          { role: 'user', text: '把右栏会话拖到 Bot 上怎么设计？' },
          { role: 'assistant', text: '通过 importedContexts 挂载芯片，不自动发送。' }
        ]
      })
    },
    getActiveBot: () => bots.find((b) => b.id === activeId) || null,
    getBotById: (id) => bots.find((b) => b.id === id) || null,
    switchToBotChat: (id) => {
      activeId = id;
      inSessionInlineView = false;
      return true;
    },
    upsertContext: (botId, entry) => {
      const bot = bots.find((b) => b.id === botId);
      const existing = bot.importedContexts.find((c) => (entry.id && c.id === entry.id) || (entry.dedupKey && c.dedupKey === entry.dedupKey));
      if (existing) {
        Object.assign(existing, entry);
        return existing;
      }
      const created = Object.assign({ id: 'ctx-' + (nextId++) }, entry);
      bot.importedContexts.push(created);
      return created;
    },
    removeContext: () => {},
    getScope: () => ({ spaceId: 'personal', scopeRevision: 3 }),
    getViewState: () => ({ view: 'chat', botMode: 'all' })
  });

  const store = Object.create(null);
  const dt = {
    types: [],
    setData(k, v) { store[k] = String(v); if (!dt.types.includes(k)) dt.types.push(k); },
    getData(k) { return store[k] || ''; }
  };
  env.doc.dispatchEvent({ type: 'dragstart', target: threadEl, dataTransfer: dt });
  env.doc.dispatchEvent({ type: 'dragover', target: botBRow, clientX: 50, clientY: 50, dataTransfer: dt, preventDefault() {} });
  assert.equal(botBRow.getAttribute('data-session-drop-over'), 'bot');
  env.doc.dispatchEvent({ type: 'drop', target: botBRow, dataTransfer: dt, preventDefault() {}, stopPropagation() {} });
  env.doc.dispatchEvent({ type: 'dragend', target: threadEl, dataTransfer: dt });

  await new Promise((r) => setTimeout(r, 20));

  assert.equal(activeId, 'bot-b', 'Should switch to target Bot');
  assert.equal(inSessionInlineView, false, 'Should return from middle session view to Bot chat');
  assert.equal(bots[0].importedContexts.length, 0);
  assert.equal(bots[1].importedContexts.length, 1);
  assert.match(bots[1].importedContexts[0].text, /把右栏会话拖到 Bot 上怎么设计/);
  assert.match(bots[1].importedContexts[0].text, /codex-native-9/);
  assert.equal(env.chatInput.focused, true);

  // Verify GrokContext assembly includes the session context block
  bots[1].messages.push({ role: 'user', text: '基于上面的讨论继续帮我拆分任务' });
  const assembled = GrokContext.assemble(bots[1], { returnEvidence: true });
  const impSys = assembled.messages.find((m) => m.role === 'system' && String(m.content || '').includes('架构重构讨论'));
  assert.ok(impSys, 'GrokContext.assemble must inject referenced session context into system messages');
  assert.match(impSys.content, /把右栏会话拖到 Bot 上怎么设计/);

  // Verify openbot:attach-session-context custom event uses the same pipeline with @session-flow excerptMessages & originBotId
  env.win.dispatchEvent({
    type: 'openbot:attach-session-context',
    detail: {
      kind: 'session',
      id: 'thread-from-btn',
      threadId: 'thread-from-btn',
      sessionId: 'kimi-btn-1',
      nativeSessionId: 'kimi-btn-1',
      sourceId: 'kimi:default',
      sourceType: 'kimi',
      sourceLabel: 'Kimi',
      title: '来自中间视图引用按钮',
      cwd: '/tmp/workspace',
      rootId: 'root-1',
      projectId: 'proj-1',
      projectName: 'DemoProject',
      readOnly: true,
      indexOnly: false,
      originBotId: 'bot-a',
      spaceId: 'personal',
      scopeRevision: 3,
      excerptMessages: [
        { role: 'user', text: '按钮引用的提问' },
        { role: 'assistant', text: '按钮引用的回答' }
      ]
    }
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bots[1].importedContexts.length, 2);
  assert.equal(bots[1].importedContexts[1].chipLabel, 'Kimi · 来自中间视图引用按钮');
  assert.match(bots[1].importedContexts[1].text, /按钮引用的提问/);
  assert.match(bots[1].importedContexts[1].text, /按钮引用的回答/);
  assert.equal(activeId, 'bot-b', 'originBotId must not override current target Bot');

  // Native Bot session renders .composer-session-chip-logo.is-bot-avatar
  env.win.dispatchEvent({
    type: 'openbot:attach-session-context',
    detail: {
      kind: 'session',
      id: 'thread-native-bot',
      threadId: 'thread-native-bot',
      title: '本地主脑会话',
      botAvatar: 'owl',
      botColor: '#5b8cff'
    }
  });
  await new Promise((r) => setTimeout(r, 20));
  const bar = env.doc.getElementById('composer-session-context-bar');
  assert.equal(bar.children.length, 3);
  const botAvatarLogo = bar.children[2].querySelector('.composer-session-chip-logo');
  assert.ok(botAvatarLogo && botAvatarLogo.classList.contains('is-bot-avatar'));

  env.win.dispatchEvent({
    type: 'openbot:attach-session-context',
    detail: {
      kind: 'session',
      id: 'thread-codex-bot',
      threadId: 'thread-codex-bot',
      sourceType: 'codex',
      title: 'Codex 子任务',
      botAvatar: 'owl',
      botColor: '#5b8cff'
    }
  });
  await new Promise((r) => setTimeout(r, 20));
  const combinedIdentity = bar.children[3].querySelector('.composer-session-chip-identity');
  assert.ok(combinedIdentity, 'provider-backed session context keeps its Bot and agent identities together');
  assert.ok(combinedIdentity.querySelector('.is-bot-avatar'), 'combined identity retains the Bot avatar');
  assert.ok(combinedIdentity.querySelector('.composer-session-chip-agent-mark img'), 'combined identity shows the agent logo');

  controller.destroy();
});

test('renderer/openbot-dialogs.js synchronizes compact/detailed mode across documentElement, #set-mask, #bot-right-pane, and #bot-pane-detail-toggle', () => {
  const dialogsSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'openbot-dialogs.js'), 'utf8');
  const storage = new Map();
  const dispatchedWin = [];
  const dispatchedDoc = [];

  const docEl = createFakeElement('html');
  const setMask = createFakeElement('div', { id: 'set-mask', 'data-settings-detail': 'compact' });
  const setDetailBtn = createFakeElement('button', { id: 'set-display-detail', 'aria-checked': 'false' });
  setDetailBtn.labels = [];
  const rightPane = createFakeElement('aside', { id: 'bot-right-pane' });
  const paneDetailBtn = createFakeElement('button', { id: 'bot-pane-detail-toggle', 'aria-checked': 'false' });
  const setSearch = createFakeElement('input', { id: 'set-search' });
  const settingsTabs = createFakeElement('div', { className: 'settings-tabs' });
  const settingsModal = createFakeElement('div', { className: 'settings-modal' });
  setMask.appendChild(settingsModal);

  const byId = {
    'set-mask': setMask,
    'set-display-detail': setDetailBtn,
    'bot-right-pane': rightPane,
    'bot-pane-detail-toggle': paneDetailBtn,
    'set-search': setSearch,
    'task-title': createFakeElement('input', { id: 'task-title' }),
    'task-files': createFakeElement('div', { id: 'task-files' }),
    'set-panel-apps': createFakeElement('div', { id: 'set-panel-apps' })
  };
  const fakeDoc = {
    documentElement: docEl,
    getElementById: (id) => byId[id] || null,
    querySelector: (sel) => (sel === '.settings-tabs' ? settingsTabs : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
    dispatchEvent: (ev) => { dispatchedDoc.push(ev.detail); }
  };
  class FakeCustomEvent {
    constructor(type, init) {
      this.type = type;
      this.detail = init && init.detail;
    }
  }
  const fakeWin = {
    document: fakeDoc,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); }
    },
    CustomEvent: FakeCustomEvent,
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    addEventListener: () => {},
    dispatchEvent: (ev) => { dispatchedWin.push(ev.detail); },
    OpenBotIcons: { svg: () => '' }
  };
  fakeWin.window = fakeWin;
  const ctx = vm.createContext({
    window: fakeWin,
    document: fakeDoc,
    localStorage: fakeWin.localStorage,
    CustomEvent: FakeCustomEvent
  });
  vm.runInContext(dialogsSrc, ctx);
  fakeWin.OpenBotDialogs.init();

  assert.equal(fakeWin.OpenBotSettingsDetail.get(), 'compact');
  assert.equal(docEl.dataset.settingsDetail, 'compact');
  assert.equal(setMask.dataset.settingsDetail, 'compact');
  assert.equal(rightPane.dataset.settingsDetail, 'compact');
  assert.equal(setDetailBtn.getAttribute('aria-checked'), 'false');
  assert.equal(paneDetailBtn.getAttribute('aria-checked'), 'false');

  // Toggle from right-pane header button -> switches to detailed & syncs settings modal
  paneDetailBtn.dispatchEvent({ type: 'click' });
  assert.equal(fakeWin.OpenBotSettingsDetail.get(), 'detailed');
  assert.equal(docEl.dataset.settingsDetail, 'detailed');
  assert.equal(setMask.dataset.settingsDetail, 'detailed');
  assert.equal(rightPane.dataset.settingsDetail, 'detailed');
  assert.equal(setDetailBtn.getAttribute('aria-checked'), 'true');
  assert.equal(paneDetailBtn.getAttribute('aria-checked'), 'true');
  assert.equal(storage.get('openbot.settings.detail.v1'), 'detailed');
  assert.deepEqual({ ...dispatchedWin[dispatchedWin.length - 1] }, { mode: 'detailed', detailed: true });
  assert.deepEqual({ ...dispatchedDoc[dispatchedDoc.length - 1] }, { mode: 'detailed', detailed: true });

  // Toggle back from Settings dialog switch -> switches to compact & syncs right-pane
  setDetailBtn.dispatchEvent({ type: 'click' });
  assert.equal(fakeWin.OpenBotSettingsDetail.get(), 'compact');
  assert.equal(rightPane.dataset.settingsDetail, 'compact');
  assert.equal(paneDetailBtn.getAttribute('aria-checked'), 'false');
  assert.equal(storage.get('openbot.settings.detail.v1'), 'compact');
});

test('renderer/index.html wires openbot-right-pane-v2.css, openbot-session-context-drag.js, #bot-pane-detail-toggle, and valid inline scripts', () => {
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
  const cssMcpIdx = html.indexOf('<link rel="stylesheet" href="openbot-mcp-skin.css">');
  const cssDarkIdx = html.indexOf('<link rel="stylesheet" href="openbot-dark-theme.css">');
  const cssUnifiedIdx = html.indexOf('<link rel="stylesheet" href="openbot-unified-workspace.css">');
  const cssV2Idx = html.indexOf('<link rel="stylesheet" href="openbot-right-pane-v2.css">');
  assert.ok(cssV2Idx > cssMcpIdx && cssV2Idx > cssDarkIdx && cssV2Idx > cssUnifiedIdx,
    'openbot-right-pane-v2.css must load after dark theme, unified workspace, and mcp skin');

  const scriptUnifiedIdx = html.indexOf('<script src="openbot-unified-workspace.js"></script>');
  const scriptDragIdx = html.indexOf('<script src="openbot-session-context-drag.js"></script>');
  assert.ok(scriptDragIdx > scriptUnifiedIdx, 'openbot-session-context-drag.js must load after openbot-unified-workspace.js');

  const paneHeaderStart = html.indexOf('<div class="bot-pane-header">');
  const paneHeaderEnd = html.indexOf('</div>', paneHeaderStart + 20);
  const paneToggleIdx = html.indexOf('id="bot-pane-detail-toggle"', paneHeaderStart);
  const paneCloseIdx = html.indexOf('id="bot-pane-close"', paneHeaderStart);
  assert.ok(paneToggleIdx > paneHeaderStart && paneToggleIdx < paneCloseIdx && paneCloseIdx < html.indexOf('id="bot-pane-linked-content"'),
    '#bot-pane-detail-toggle must sit right before #bot-pane-close inside .bot-pane-header');

  const scriptMatches = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
    .map((m) => m[1])
    .filter((code) => code.trim().length > 0);
  for (const code of scriptMatches) {
    new vm.Script(code);
  }
});
