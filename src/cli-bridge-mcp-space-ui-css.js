'use strict';

function spaceWorkspaceStylesPart1() {
  return `
.space-surface {
  position: relative;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface);
  min-width: 0;
  max-width: 100%;
}
.space-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.space-counts {
  font-size: 12px;
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.members-rail {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 10px 14px;
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
  background: var(--surface-alt);
  min-width: 0;
}
.space-surface.is-compact .members-rail {
  padding: 7px 14px;
  gap: 5px;
}
.member-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 30px;
  max-width: 100%;
  padding: 4px 9px 4px 5px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
  min-width: 0;
}
.member-pill:hover {
  background: var(--surface-hover);
  border-color: var(--border-strong);
}
.member-pill.is-targeted {
  border-color: rgba(var(--accent-rgb), 0.65);
  background: var(--accent-soft);
}
.member-pill.is-unavailable {
  opacity: 0.68;
}
.member-pill .avatar-stack {
  width: 24px;
  height: 24px;
  border-radius: 50%;
}
.member-pill .avatar-stack.is-running::before {
  inset: -2px;
  border-radius: 50%;
}
.member-pill .bot-avatar {
  border-radius: 50%;
}
.member-pill .executor-badge {
  width: 12px;
  height: 12px;
  padding: 1px;
  right: -2px;
  bottom: -2px;
}
.member-pill-name {
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 130px;
}
.member-role-badge {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
  white-space: nowrap;
}
.member-meta-note {
  font-size: 11px;
  color: var(--text-3);
  white-space: nowrap;
}
.space-surface.is-compact .member-meta-note {
  display: none;
}
.space-tabs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  padding: 6px 14px 0;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
.space-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 36px;
  padding: 6px 10px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--text-3);
  font-size: 13px;
  font-weight: 550;
  cursor: pointer;
  white-space: nowrap;
}
.space-tab:hover {
  color: var(--text);
}
.space-tab[aria-selected="true"] {
  border-bottom-color: var(--accent);
  color: var(--accent);
}
.tab-count {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--surface-alt);
  color: var(--text-2);
}
.space-tab[aria-selected="true"] .tab-count {
  background: var(--accent-soft);
  color: var(--accent);
}
.space-panel {
  display: grid;
  gap: 10px;
  padding: 12px 14px 14px;
  min-width: 0;
}
.space-panel[hidden] {
  display: none !important;
}
.thread-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.thread-list {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.msg-card {
  display: grid;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-alt);
  min-width: 0;
}
.msg-card.is-owner {
  background: var(--surface);
  border-color: rgba(var(--accent-rgb), 0.28);
}
.msg-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 10px;
  min-width: 0;
}
.msg-author-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.msg-author-wrap .avatar-stack {
  width: 28px;
  height: 28px;
  border-radius: 8px;
}
.msg-author-wrap .bot-avatar {
  border-radius: 8px;
}
.msg-author-wrap .executor-badge {
  width: 13px;
  height: 13px;
  padding: 2px;
  right: -2px;
  bottom: -2px;
}
.msg-author {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  overflow-wrap: anywhere;
}
.msg-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}
.msg-body {
  display: grid;
  gap: 6px;
  font-size: 13px;
  line-height: 1.55;
  color: var(--text);
  overflow-wrap: anywhere;
  min-width: 0;
}
.msg-body .md-p {
  color: var(--text);
}
.mention-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 12px;
  font-weight: 600;
}
`;
}

function spaceWorkspaceStylesPart2() {
  return `
.composer-box {
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--border-strong);
  border-radius: 10px;
  background: var(--surface);
  min-width: 0;
}
.composer-input {
  width: 100%;
  min-width: 0;
  min-height: 54px;
  padding: 8px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--surface-alt);
  color: var(--text);
  font: inherit;
  font-size: 13px;
  line-height: 1.45;
  resize: vertical;
}
.composer-input::placeholder {
  color: var(--text-3);
}
.composer-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.composer-target {
  flex: 1 1 180px;
  min-width: 0;
  max-width: 100%;
  min-height: 32px;
  padding: 4px 9px;
  border: 1px solid var(--border-strong);
  border-radius: 7px;
  background: var(--surface-alt);
  color: var(--text);
  font: inherit;
  font-size: 12px;
}
.composer-input:focus-visible,
.composer-target:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.space-task-grid,
.wiki-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  min-width: 0;
}
.space-task-grid.single,
.wiki-grid.single {
  grid-template-columns: minmax(0, 1fr);
}
.space-task-card,
.wiki-card {
  position: relative;
  display: grid;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: var(--surface-alt);
  min-width: 0;
  overflow: hidden;
}
.space-task-card.is-selected,
.wiki-card.is-selected {
  border-color: rgba(var(--accent-rgb), 0.6);
  background: var(--surface);
}
.space-task-card.is-active {
  border-color: rgba(var(--accent-rgb), 0.52);
  box-shadow: 0 0 0 1px rgba(var(--accent-rgb), 0.14);
}
.space-task-card-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--border);
}
.space-task-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.btn-text-link {
  min-height: 28px;
  padding: 3px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--accent);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.btn-text-link:hover {
  background: var(--accent-soft);
}
.space-inspector,
.wiki-reader {
  display: grid;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: var(--surface);
  min-width: 0;
}
.space-inspector-head,
.wiki-reader-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border);
}
.space-steps-list {
  display: grid;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface-alt);
}
.wiki-search-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.wiki-search-row .search-input {
  border-color: var(--border-strong);
}
.wiki-card-btn {
  display: grid;
  gap: 6px;
  width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
  min-width: 0;
}
.wiki-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.wiki-title {
  margin: 0;
  font-size: 13px;
  font-weight: 650;
  color: var(--text);
  overflow-wrap: anywhere;
}
.wiki-excerpt {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-2);
  overflow-wrap: anywhere;
}
.wiki-meta-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}
.space-surface.is-compact .wiki-excerpt,
.space-surface.is-compact .msg-seq-chip {
  display: none;
}
`;
}

function spaceWorkspaceStylesPart3() {
  return `
:root[data-skin="kimi"] .space-surface {
  background: var(--kimi-surface);
  border-color: var(--kimi-divider);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.04);
}
:root[data-skin="kimi"] .members-rail {
  background: var(--kimi-surface);
  border-color: var(--kimi-divider);
}
:root[data-skin="kimi"] .space-tabs {
  background: var(--kimi-surface);
  border-bottom-color: var(--kimi-divider);
}
:root[data-skin="kimi"] .space-tab[aria-selected="true"] {
  border-bottom-color: var(--kimi-emerald);
  color: var(--kimi-emerald);
}
:root[data-skin="kimi"] .space-task-grid,
:root[data-skin="kimi"] .wiki-grid {
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
}
:root[data-skin="kimi"] .msg-card,
:root[data-skin="kimi"] .space-task-card,
:root[data-skin="kimi"] .wiki-card {
  border-color: transparent;
  border-radius: 12px;
  background: var(--kimi-card);
}
:root[data-skin="kimi"] .space-task-card.is-selected,
:root[data-skin="kimi"] .wiki-card.is-selected,
:root[data-skin="kimi"] .msg-card.is-owner {
  background: var(--kimi-card-active);
  border-color: var(--kimi-divider);
}
:root[data-skin="kimi"] .mention-chip {
  background: rgba(16, 163, 127, 0.12);
  color: var(--kimi-emerald);
}
:root[data-skin="kimi"] .dot-matrix.is-active .dot-cell,
:root[data-skin="kimi"] .dot-matrix.is-completed .dot-cell {
  background: var(--kimi-emerald);
}
:root[data-skin="rail"] .members-rail {
  padding: 6px 14px;
  gap: 5px;
}
:root[data-skin="rail"] .member-pill {
  min-height: 26px;
  padding: 2px 9px 2px 4px;
}
:root[data-skin="rail"] .space-panel {
  gap: 7px;
  padding: 9px 14px 12px;
}
:root[data-skin="rail"] .msg-card {
  gap: 3px;
  padding: 6px 12px;
  border-radius: 999px;
  background: var(--surface-alt);
}
:root[data-skin="rail"] .msg-card.is-has-multiline {
  border-radius: 14px;
}
:root[data-skin="rail"] .space-task-grid,
:root[data-skin="rail"] .space-task-grid.single {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}
:root[data-skin="rail"] .space-task-card {
  flex: 0 1 auto;
  max-width: 100%;
  border-radius: 999px;
  padding: 5px 12px 5px 8px;
  gap: 5px;
}
:root[data-skin="rail"] .space-task-card .task-preview,
:root[data-skin="rail"] .space-task-card .task-engine {
  display: none;
}
:root[data-skin="rail"] .space-task-card-foot {
  border-top: 0;
  padding-top: 0;
}
:root[data-skin="terminal"] .space-surface {
  border-radius: 6px;
  border-color: var(--term-border);
  background: var(--term-surface);
}
:root[data-skin="terminal"] .members-rail,
:root[data-skin="terminal"] .space-tabs {
  background: var(--term-surface);
  border-color: var(--term-border);
}
:root[data-skin="terminal"] .space-tab,
:root[data-skin="terminal"] .member-pill,
:root[data-skin="terminal"] .msg-meta,
:root[data-skin="terminal"] .wiki-meta-line,
:root[data-skin="terminal"] .space-counts,
:root[data-skin="terminal"] .composer-target {
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
}
:root[data-skin="terminal"] .msg-card,
:root[data-skin="terminal"] .space-task-card,
:root[data-skin="terminal"] .wiki-card,
:root[data-skin="terminal"] .space-inspector,
:root[data-skin="terminal"] .wiki-reader,
:root[data-skin="terminal"] .composer-box,
:root[data-skin="terminal"] .composer-input,
:root[data-skin="terminal"] .composer-target,
:root[data-skin="terminal"] .member-pill {
  border-radius: 6px;
  border-color: var(--term-border);
}
:root[data-skin="terminal"] .msg-card,
:root[data-skin="terminal"] .space-task-card,
:root[data-skin="terminal"] .wiki-card {
  border-left-width: 3px;
  background: var(--term-card);
}
:root[data-skin="terminal"] .msg-card.is-owner,
:root[data-skin="terminal"] .space-task-card[data-tone="accent"] {
  border-left-color: var(--accent);
}
:root[data-skin="terminal"] .space-task-card[data-tone="ok"] {
  border-left-color: var(--ok-fg);
}
:root[data-skin="terminal"] .space-task-card[data-tone="warn"] {
  border-left-color: var(--warn-fg);
}
:root[data-skin="terminal"] .space-task-card[data-tone="danger"] {
  border-left-color: var(--danger-fg);
}
:root[data-skin="terminal"] .space-task-card .pill::before,
:root[data-skin="terminal"] .space-inspector-head .pill::before {
  content: "[";
  opacity: 0.65;
  margin-right: 1px;
}
:root[data-skin="terminal"] .space-task-card .pill::after,
:root[data-skin="terminal"] .space-inspector-head .pill::after {
  content: "]";
  opacity: 0.65;
  margin-left: 1px;
}
@media (max-width: 620px) {
  .space-task-grid,
  .wiki-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .members-rail,
  .space-tabs,
  .space-panel {
    padding-left: 10px;
    padding-right: 10px;
  }
  .composer-controls {
    flex-direction: column;
    align-items: stretch;
  }
  .composer-target {
    flex: 0 0 auto;
    width: 100%;
    height: 34px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .space-surface *, .space-surface *::before, .space-surface *::after {
    animation: none !important;
    transition: none !important;
  }
}
`;
}

function spaceWorkspaceStyles() {
  return spaceWorkspaceStylesPart1() + spaceWorkspaceStylesPart2() + spaceWorkspaceStylesPart3();
}

module.exports = { spaceWorkspaceStyles };
