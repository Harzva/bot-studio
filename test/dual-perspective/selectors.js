'use strict';

const assert = require('node:assert/strict');

const SELECTORS = Object.freeze({
  appRail: '#app-rail',
  sidebar: '#sidebar',
  sidebarResizeHandle: '#sidebar-resize-handle',
  btnToggleSidebar: '#btn-toggle-sidebar',
  btnWorkspacePerspective: '#btn-workspace-perspective',
  perspectiveIcon: '#btn-workspace-perspective [data-perspective-icon]',
  botList: '#bot-list',
  botRow: id => `#bot-list [data-id="${id}"]`,
  botSelectBtn: id => `#bot-list [data-id="${id}"] .bot-select`,
  ouwSidebarHost: '[data-openbot-unified-workspace-sidebar]',
  ouwSwitcher: '.ouw-switcher',
  ouwSwitcherTab: view => `.ouw-switcher-tab[data-ouw-view="${view}"]`,
  ouwSwitcherTabById: view => `#ouw-view-${view}`,
  ouwSwitcherSelect: '.ouw-switcher-select',
  ouwListPanel: '#ouw-list-panel',
  ouwTaskSessionList: '[data-ouw-task-session-list]',
  ouwTaskThreadRow: threadId => `[data-ouw-experiment-task-thread="${threadId}"]`,
  ouwNativeTaskRow: sourceThreadId => `[data-ouw-experiment-native-task="${sourceThreadId}"]`,
  ouwSessionSort: 'select[data-ouw-session-sort]',
  ouwSessionProjectJump: 'select[data-ouw-session-project-jump]',

  // Center panes
  chatPanel: '#chat-panel',
  chatView: '#chat-view',
  messages: '#messages',
  chatInput: '#chat-input',
  btnSend: '#btn-send',
  btnSendStop: '#btn-send.stop',
  composerImportedContextBar: '#composer-imported-context-bar',
  composerCtxChip: '#composer-imported-context-bar .composer-ctx-chip',
  spaceView: '#space-view',
  boardView: '#board-view',
  ouwContentHost: '[data-openbot-unified-workspace-content]',
  ouwContent: 'section.ouw-content',
  ouwContentTitle: 'section.ouw-content [data-ouw-title]',
  ouwBackButton: 'section.ouw-content .ouw-back-button',
  ouwCloseButton: 'section.ouw-content .ouw-close-button',
  ouwPageHost: 'section.ouw-content .ouw-page-host',
  ouwVisiblePage: '.ouw-page:not([hidden])',
  ouwPageByRef: ref => `[data-ouw-page-ref="${ref}"]`,
  ouwComposerInput: '.ouw-composer-input',
  ouwFileContent: '.ouw-page:not([hidden]) .ouw-file-content',
  ouwCodexMessageList: '.ouw-page:not([hidden]) .ouw-codex-message-list',
  ouwCodexContinuation: '.ouw-page:not([hidden]) .ouw-codex-continuation',
  approvalAllow: '[data-approval-allow]',
  approvalDeny: '[data-approval-deny]',
  approvalStop: '[data-approval-stop]',

  // Right pane & tabs (R1 / PROJECT.md contract)
  botRightPane: '#bot-right-pane',
  botPaneClose: '#bot-pane-close',
  botPaneTablist: '#bot-right-pane .bot-pane-header > [role="tablist"]',
  botPaneTabs: '#bot-right-pane [role="tablist"] [role="tab"]',
  botPaneVisibleTabs: '#bot-right-pane [role="tablist"] [role="tab"]:not([hidden])',
  botPaneTabSessions: '#bot-pane-tab-sessions',
  botPaneTabFiles: '#bot-pane-tab-files',
  botPaneTabKnowledge: '#bot-pane-tab-knowledge',
  botPaneTabDsh: '#bot-pane-tab-dsh',
  botPaneTabProfile: '#bot-pane-tab-profile',
  botPaneTabSessionBots: '#bot-pane-tab-session-bots',
  botPaneTabSessionSettings: '#bot-pane-tab-session-settings',
  botAssociationsPanel: '#bot-associations-panel',
  botPagesPanel: '#bot-pages-panel',
  botKnowledgePanel: '#bot-knowledge-panel',
  botDshPanel: '#bot-dsh-capabilities-panel',
  configPanel: '#config-panel',
  btnBotSessions: '#btn-bot-sessions',
  btnBotFiles: '#btn-bot-files',
  btnWorkspaceAssociations: '#btn-workspace-associations',

  // File tree & worktree changes
  projectFolderGroup: projectId => `.ouw-project-folder-group[data-ouw-project-folder-group="${projectId}"], [data-ouw-project-folder-group="${projectId}"]`,
  projectFolderRoot: rootId => `.ouw-project-folder-root[data-ouw-root-id="${rootId}"]`,
  treeItem: '[data-ouw-tree-item-kind]',
  treeFileItem: '[data-ouw-tree-item-kind="file"]',
  treeUnsupportedItem: '[data-ouw-tree-item-kind="unsupported"]',
  treeStatusError: '.ouw-tree-status.is-error',
  subagentTaskCard: taskId => `[data-ouw-subagent-task="${taskId}"]`,
  anySubagentTaskCard: '[data-ouw-subagent-task]',

  // Settings & modals
  btnSettings: '#btn-settings',
  setMask: '#set-mask',
  setClose: '#set-close',
  setTheme: '#set-theme',
  setTabGeneral: '#set-tab-general',
  modalMask: '#modal-mask',
  ctxMask: '#ctx-mask',
  agentMask: '#agent-mask',
  orgWorkspacesComposerInput: '#org-workspaces-composer-input',
});

const BOT_MODE_RIGHT_TABS = Object.freeze([
  'bot-pane-tab-sessions',
  'bot-pane-tab-files',
  'bot-pane-tab-knowledge',
  'bot-pane-tab-dsh',
  'bot-pane-tab-profile',
]);

const SESSION_MODE_RIGHT_TABS = Object.freeze([
  'bot-pane-tab-files',
  'bot-pane-tab-session-bots',
  'bot-pane-tab-knowledge',
  'bot-pane-tab-session-settings',
]);

async function readPerspectiveState(page) {
  return page.evaluate(() => {
    const body = document.body;
    const chatView = document.querySelector('#chat-view');
    const ouwContent = document.querySelector('section.ouw-content');
    const botList = document.querySelector('#bot-list');
    const ouwList = document.querySelector('#ouw-list-panel');
    const rightPane = document.querySelector('#bot-right-pane');
    const isVisibleEl = el => {
      if (!el || el.hidden) return false;
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && el.getClientRects().length > 0;
    };
    const visibleTabs = Array.from(document.querySelectorAll('#bot-right-pane [role="tablist"] [role="tab"]'))
      .filter(el => !el.hidden && getComputedStyle(el).display !== 'none')
      .map(el => ({
        id: el.id,
        tab: el.dataset.botPaneTab || '',
        text: String(el.textContent || '').trim(),
        selected: el.getAttribute('aria-selected') === 'true',
      }));
    const railIcons = Array.from(document.querySelectorAll('#btn-workspace-perspective [data-perspective-icon]'))
      .filter(el => !el.hidden && el.getClientRects().length > 0)
      .map(el => el.dataset.perspectiveIcon);
    return {
      ouwView: body.dataset.ouwView || '',
      botMode: body.dataset.botMode || '',
      pageKind: body.dataset.ouwPageKind || '',
      detailOpen: body.classList.contains('ouw-detail-open'),
      experimentEnabled: body.dataset.workspacePerspectiveExperiment === 'true',
      botListVisible: isVisibleEl(botList),
      ouwListVisible: isVisibleEl(ouwList),
      chatViewVisible: isVisibleEl(chatView),
      ouwContentVisible: isVisibleEl(ouwContent),
      ouwTitle: String(document.querySelector('section.ouw-content [data-ouw-title]')?.textContent || '').trim(),
      rightPaneVisible: isVisibleEl(rightPane),
      rightPaneActiveTab: rightPane?.dataset?.activeTab || '',
      visibleTabs,
      railIcons,
    };
  });
}

async function readLayoutRects(page) {
  return page.evaluate(() => {
    const rectOf = sel => {
      const el = document.querySelector(sel);
      if (!el || el.hidden || getComputedStyle(el).display === 'none') return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      rail: rectOf('#app-rail'),
      sidebar: rectOf('#sidebar'),
      chatPanel: rectOf('#chat-panel'),
      rightPane: rectOf('#bot-right-pane'),
    };
  });
}

function assertNonOverlappingColumns(rects, { allowRightOverlayBelowWidth = 1000 } = {}) {
  assert.ok(rects.scrollWidth <= rects.innerWidth + 1,
    `Horizontal overflow detected: scrollWidth=${rects.scrollWidth} > innerWidth=${rects.innerWidth}`);
  if (rects.sidebar && rects.chatPanel) {
    assert.ok(rects.sidebar.right <= rects.chatPanel.left + 2,
      `Sidebar (${rects.sidebar.right}) overlaps chatPanel (${rects.chatPanel.left})`);
  }
  if (rects.chatPanel && rects.rightPane && rects.innerWidth > allowRightOverlayBelowWidth) {
    assert.ok(rects.chatPanel.right <= rects.rightPane.left + 2,
      `chatPanel (${rects.chatPanel.right}) overlaps rightPane (${rects.rightPane.left})`);
  }
}

async function locatePerspectiveToggle(page, targetMode) {
  // Resilient opaque-box locator: checks dedicated 2-state segmented buttons in #sidebar first,
  // then .ouw-switcher tabs/select, then #btn-workspace-perspective.
  const candidates = [
    `#sidebar [data-ouw-perspective-toggle="${targetMode}"]`,
    `#sidebar [data-ouw-view="${targetMode}"]`,
    `#sidebar #ouw-view-${targetMode}`,
    `.ouw-switcher-tab[data-ouw-view="${targetMode}"]`,
  ];
  for (const sel of candidates) {
    const loc = page.locator(sel).first();
    if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
      return { kind: 'button', locator: loc };
    }
  }
  const select = page.locator(SELECTORS.ouwSwitcherSelect).first();
  if (await select.count() > 0 && await select.isVisible().catch(() => false)) {
    return { kind: 'select', locator: select, value: targetMode };
  }
  const railBtn = page.locator(SELECTORS.btnWorkspacePerspective).first();
  if (await railBtn.count() > 0 && await railBtn.isVisible().catch(() => false)) {
    return { kind: 'cycle', locator: railBtn };
  }
  return null;
}

async function switchPerspectiveViaUI(page, targetMode) {
  const control = await locatePerspectiveToggle(page, targetMode);
  if (!control) {
    throw new Error(`No visible UI perspective toggle found for mode "${targetMode}"`);
  }
  if (control.kind === 'button') {
    await control.locator.click();
  } else if (control.kind === 'select') {
    await control.locator.selectOption(control.value);
  } else {
    for (let i = 0; i < 4; i++) {
      const state = await readPerspectiveState(page);
      if (state.ouwView === targetMode) return;
      await control.locator.click();
      await page.waitForTimeout(80);
    }
  }
}

async function pressPerspectiveShortcut(page) {
  const shortcut = process.platform === 'darwin' ? 'Meta+Shift+M' : 'Control+Shift+M';
  await page.keyboard.press(shortcut);
}

async function locateSessionEmptyState(page) {
  return page.evaluate(() => {
    const content = document.querySelector('section.ouw-content');
    if (!content || content.hidden || getComputedStyle(content).display === 'none') return null;
    const host = content.querySelector('.ouw-page-host');
    const empty = content.querySelector('[data-ouw-session-empty], .ouw-session-empty, .ouw-empty-state') || host;
    const text = String(empty?.innerText || content.innerText || '').trim();
    return {
      visible: content.getClientRects().length > 0,
      hasSessionItems: Boolean(content.querySelector('[data-ouw-experiment-task-thread], [data-ouw-experiment-native-task], [data-ouw-session-picker]')),
      text,
    };
  });
}

async function locateMcpToggleInSessionSettings(page) {
  const panel = page.locator('#bot-right-pane');
  const candidates = [
    '[data-ouw-session-mcp-toggle]',
    '[data-session-mcp-toggle]',
    'input[type="checkbox"][name*="mcp" i]',
    'input[role="switch"][id*="mcp" i]',
    'button[role="switch"][data-setting*="mcp" i]',
  ];
  for (const sel of candidates) {
    const loc = panel.locator(sel).first();
    if (await loc.count() > 0 && await loc.isVisible().catch(() => false)) {
      return loc;
    }
  }
  return null;
}

module.exports = {
  SELECTORS,
  BOT_MODE_RIGHT_TABS,
  SESSION_MODE_RIGHT_TABS,
  readPerspectiveState,
  readLayoutRects,
  assertNonOverlappingColumns,
  locatePerspectiveToggle,
  switchPerspectiveViaUI,
  pressPerspectiveShortcut,
  locateSessionEmptyState,
  locateMcpToggleInSessionSettings,
};
