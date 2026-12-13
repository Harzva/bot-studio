'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ROOT = path.resolve(__dirname, '..');
const DESCRIPTOR = 'renderer/ui-baseline.json';
const HTML = 'renderer/index.html';
const SHA = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const LIMIT = 8 * 1024 * 1024;
// Local combined-source candidate: formal 51e544e7ae470c3fe9acdbb37372a9be68f20eba
// retains R8/collaboration/Keychain UI anchored at 8c6c192c95e6759c7ef68e544d77855749138bec
// (source 60a4dcf93efd4b2369499ab812b218fdb877213c92d02517b63f87d7c9792896).
// R4 local anchor: 2415826a029b51498d89bbf0c632fad76c1dde4c; source
// 49a6b8ffef74db6b8ce10c66a8979775b3bd56c280af5f42086cd0f5a75db60b.
// R5 local source anchor: 88ea39c1bc774b6debdaeef27507e516c151252d; source
// dfecfaeb77d46ecc9c7342c4b8e19774c77f0c0c0f74c754825f0632f7c3c1d5.
// R10 pinned size and spacing: /Volumes/T7/Builds/openbot-formal-sidebar-avatar-20261106/evidence/source-org-r10/sidebar-ui-report.json.
// R11 account-only footer: /Volumes/T7/Builds/openbot-formal-sidebar-avatar-20261106/evidence/source-org-r11/sidebar-ui-report.json.
// R9 desktop sidebar acceptance: /Volumes/T7/Builds/openbot-formal-sidebar-avatar-20261106/evidence/source-org-final/sidebar-ui-report.json.
// R8 contact avatar and sidebar interactions: /Volumes/T7/Builds/openbot-sidebar-contact-check.JSoWg7ul/source-evidence/sidebar-ui-report.json.
// R7 source-Electron evidence: /Volumes/T7/Builds/openbot-avatar-r7-20261106/full-source.PzTzpX/evidence/sidebar-ui-report.json.
// Four focused checks passed for the actual avatar footer, compact header and retained sidebar flows.
// R7 anchors the tested local candidate; packaged/native acceptance remains separate.
// R6 source-Electron evidence: /Volumes/T7/Builds/openbot-sidebar-r6-ui-20261106-05/evidence/sidebar-ui-report.json.
// Three focused checks passed for separate sessions/files, focus and scoped data.
// The combined packaged/native App still requires its separate acceptance.
// R5 source-Electron evidence: evidence/ui/composer-selection-r5-20261106-04/sidebar-ui-report.json.
// Ordinary and held tab clicks passed; system-select keyboard and joint packaged/native
// acceptance remain separate. This registration does not claim those pending checks passed.
// Sidebar R2 registration: 4f40529; R3 source-Electron evidence:
// evidence/ui/focused-sidebar-r3-20261106-01/sidebar-ui-report.json.
// Prior source/pixel evidence does not approve this new combination. Joint packaged/native
// acceptance is pending; this registration only binds the exact local source candidate.
// Session/history delta visually reviewed in production browser components; prior UI retained.
// Evidence: docs/session-history-fix.md; native/formal-App acceptance is separate.
// installedSourceSha256 is the build fingerprint of uiSourceCommit itself. Registering a baseline
// necessarily rewrites renderer/ui-baseline.json, which IS inside the fingerprint, so this value can
// never equal the fingerprint of the registering commit: recompute it from uiSourceCommit, not HEAD.
// Signed-App and full-App acceptance remain separate.
// DSH Hub flow & sidebar capabilities: source-Electron 8/8 and seven-image cxluna review
// (/Volumes/SanDisk/OpenBot/dsh-plugin-flow-20261110/native-ui/source-914H8A/report.json);
// packaged candidate acceptance remains separate.
// r38 health center + personality: source-Electron 79/79 with no page errors; light/dark
// screenshots in /Volumes/SanDisk/OpenBot/rsi-runs/20261112-080542-account-brand-logos-r1-beb41c/evidence/.
// Packaged/native acceptance remains separate.
// r42 owner/health/shortcuts candidate: development Electron journeys and independent
// visual reviews recorded under upgrade-execution-20261112-01a1ce33/evidence.
// This registration binds candidate bytes; packaged/formal acceptance remains separate.
// Recovery-copy candidate: Chromium zh-CN/en owner flow and scoped independent visual delta.
// This binds source bytes; it does not certify a package or install.
// Fast executor picker: full renderer light/dark, owner and cache checks, and
// isolated Electron picker checks. Full product Electron/package still separate.
// Model source preview: full renderer, light/dark, 74 options and save/cancel/busy checks.
// Harvis workbench: scoped rail and shortcut review in the candidate; packaged acceptance remains separate.
// UI de-AI closeout: isolated Electron perspectives 8/8, project-session 7/7, customer-pilot 9/9,
// right-rail keyboard & long-title 4/4, and independent OpenCode VL pixel review passed; packaged acceptance separate.
// Executor versions: browser workspace flows and targeted dark/light visual review; candidate only.
// Merged DSH Track 2 (2ce6737) + Bot Studio rebrand copy cleanup & @openbot/dsh-skin-bot-studio open-source asset plugin (fd3355f).
// Standardized Codex AppServer Workbench, wedding vertical preset, One-Click Creator Mode & DSH2Codex market integration (d194fa1).
// Knowledge market and local import refresh on the Tencent Meeting baseline.
// Unified Bot Studio release: bottom group chats, hide/dissolve, right-pane Plugins + Workbench, zero-red status, merged Tencent Meeting v1.1.0 & Knowledge Refresh.
// Candidate visual review covers settings density and sidebar portraits; production install is separate.
// Agent OS: actual source-Electron profile/usage capture, modular UI and independent visual review.
// Source candidate registration for BOT profile and project bindings. The installed baseline is recorded separately.
// Unified 5-track final release candidate + clean single-box composer, inline model/effort controls, and clean sidebar header at 1f31615a2a7e394604ad829c3bea3e94eefeb691.
// Unified swarm final release candidate: Jarvis rail, per-Bot scoped projects/workspace, 1-click session summary takeover, Finder PATH fix, personal 1-on-1 settings scope, and Phase-2 Playwright QA fixes at 2b5c105f2e550b87e85acf483951bbd8fd664fec.
// Discovery priority scoring, pop-out HTML overview, batch Bot project handoff packs, and merged Bot workspace bound projects at 866c6efb7acc25dfd7927742dd58c9d60e8f401b.
// macOS APFS st.dev drift tolerance, discovery failure recovery UI, and existing-project Bot binding at 1acedea80956d26e946e0e2b9830a473f4fb2c8c.
// 35-bug swarm audit & fix (discovery, workspace, history/context, UI & IPC runtime) at 7b0cdad34584d8f96f86b78924a00cd7795ef57f.
// 72-bug wave-2 swarm audit & fix (profile/org, exec/runtime, knowledge/chat, renderer core & aux/IPC) at 9f2d64a72907597f24a5f73b1d2a78159a3691a7.
// Skill System 2.0 (3-layer Bot skill registry, progressive disclosure, Codex extraRoots/SkillUserInput & /skill composer) at 33c35e49992386a8930108175099a0894d2dc630.
// Full-app UI & interaction craft polish across chat composer, steer tray, relationships graph, health center, global hub, workbench pane, local discovery & skin workshop verified across 4 Kimi rounds at 296d3ec6addba6dfd18dfdc959537d9e53947979.
// 26-item deep UI/UX polish & dark-mode overhaul (D01-D26, zero <11px fonts, zero emojis, unified controls/disclosures & recovery flows) verified across 3 Kimi rounds at c53650ee5e0ef17ce8b2bc7c04eedd2f1ad2c75e.
// Unified multi-thread release integrating bot-forge workbench/MCP sync, human escalation channels (Feishu & WeChat ClawBot), focused core supervision & session health (Phase 1+2), and OSS slim header / Codex App Server-only cleanup at 50c207cd7a0e0641ce38b11be7adc61763a1a9f8.
// Unified 5-thread release adding native macOS System Permissions authorization guide & floating drag card (4560d09 + 6cd8342) at 5c1fdd50be8f0242dd3f325baa290c4252b078b7.
// Merged core runtime fixes (ExternalExecutor smart route, 1x OCR scaling, permissions prototype lookup) + MCP Apps ui:// cards, live MCP activity toast & UI polish at ec7132153eb6ae3dfb4bd98ea61bf34e51369b3e.
// Project import and recommended Bot Profile reviewed in hidden source Electron and light/dark Chromium.
// Vault switching and receipt-backed task recovery reviewed in Chromium and isolated Electron.
// Merged Bot as Anything guide + Bot as Settings native calling UI (c068c19..475ddd5) at 66f174c11d060e1581182fd9bbd74c98d2ddeba0.
// Deep Antigravity ACP/continuation/MCP adaptation and Bot as Anything Antigravity UI at 26976cb67ffecedf6780806a1b15791bff8e48bd.
// Unified 1.0.36 merge with hardened Mika/WeMika MCP phone closed-loop (7a67138..623e15c) at 29c44d175e3922143cdb0431be1570d9dfa114c4.
// Native Kimi/AGY subscription quota, tags, expiry & CLI model support verified in isolated Electron at c7abb4e22e319876bb6c4737248f6eb4b65a65be.
// Task reflection settings and read-only class review verified in isolated Electron with CXLuna.
// Incremental native session previews verified in isolated Electron and reviewed by CXLuna.
// Right-pane v2 inline sessions, drag context, and terminal resume verified on isolated Electron.
// Preserve the current right pane and add the reviewed n8n workbench and skill center.
// 1.0.39 reviewed full-app UI baseline (Chromium 320-1440px + isolated Electron 164 full-window shots,
// ZH/EN, light/dark, keyboard/touch, 43/43 bot-chat-settings + n8n Electron + Gap #14 HUD).
// installedSourceSha256 identifies uiSourceCommit; reviewedSourceSha256 identifies the exact
// integrated source snapshot verified prior to baseline registration.
const APPROVED = Object.freeze({
  "id": "bot-studio-1.0.39-20261213",
  "uiSourceCommit": "af427a38d4f320104f95256043209dfa062ef9b0",
  "kernelSourceCommit": "af427a38d4f320104f95256043209dfa062ef9b0",
  "installedSourceSha256": "4394587a88e8ed10dae7c5a3dd1729059b6ef9eb4c5ace6d54bab6ee82878ecc",
  "reviewedSourceSha256": "659125b8a2d940b8de70ce212b5453b36a399a2ea1cfe46004326c7fd2d81033"
});
// An edited file plus a refreshed per-file hash still needs independent review.
const REVIEWED_PROTECTED_SHA256 = 'f52384f0563363fda75045d53d5f7a391a6a2c5ad827feb6503d061ef4203ad7';
const EXTENSION_LOADER_SHA256 = '836325299181113ef65eece1b988cc002a6d74c7a52250127749b8b16e51fe24';
// The set is deliberately independent of the descriptor: deleting a declared
// file must not weaken the guard. A reviewed new visual baseline updates both.
// Office card: full-renderer 9/9 and six-image Luna review; native candidate acceptance remains separate.
const FILES = Object.freeze([
  "renderer/openbot-a2ui-chat.bundle.js",
  "renderer/openbot-a2ui-chat.bundle.js.LEGAL.txt",
  "renderer/openbot-a2ui-chat.css",
  "renderer/openbot-a2ui-chat.mjs",
  "renderer/openbot-pages.mjs",
  "src/bot-page-reply.js",
  "renderer/openbot-executor-assets.js",
  "renderer/openbot-shortcuts.js",
  "renderer/openbot-knowledge.js",
  "renderer/openbot-knowledge.css",
  "renderer/openbot-shortcuts.css",
  "renderer/openbot-bot-workbench-pane.css",
  "renderer/openbot-bot-workbench-pane.js",
  "renderer/openbot-office-runtime.js",
  "renderer/openbot-account-sidebar.js",
  "renderer/openbot-account-sidebar.css",
  "renderer/openbot-platform-account.js",
  "renderer/openbot-platform-account.css",
  "renderer/openbot-local-discovery.js",
  "renderer/openbot-local-discovery.css",
  "renderer/openbot-executor-switch.js",
  "renderer/openbot-executor-switch.css",
  "renderer/openbot-feishu.js",
  "renderer/openbot-feishu.css",
  "renderer/openbot-interconnect.js",
  "renderer/openbot-interconnect.css",
  "renderer/bot-as-scenarios.js",
  "renderer/openbot-codex-quota.js",
  "renderer/openbot-task-delegation.js",
  "renderer/openbot-bot-service.js",
  "renderer/assets/scenario-logos/chatbox.png",
  "renderer/assets/scenario-logos/cherry-studio.png",
  "renderer/assets/scenario-logos/codex.png",
  "renderer/assets/scenario-logos/feishu.png",
  "renderer/assets/scenario-logos/gemini.png",
  "renderer/assets/scenario-logos/antigravity.png",
  "renderer/assets/scenario-logos/mcp.png",
  "renderer/assets/scenario-logos/wechat-kf.png",
  "renderer/assets/scenario-logos/wechat.png",
  "renderer/assets/client-checks/chatbox-chat.png",
  "renderer/assets/client-checks/chatbox-panel.png",
  "renderer/assets/client-checks/cherry-branch.png",
  "renderer/assets/client-checks/cherry-chat.png",
  "renderer/assets/client-checks/gemini-approval.png",
  "renderer/assets/client-checks/gemini-completed.png",
  "renderer/assets/client-checks/antigravity-approval.png",
  "renderer/assets/client-checks/antigravity-completed.png",
  "renderer/openbot-bot-service.css",
  "src/board-layout.js",
  "src/bot-scope.js",
  "src/chat-handoffs.js",
  "renderer/openbot-chat-handoffs.js",
  "renderer/openbot-task-recovery.css",
  "renderer/openbot-task-recovery.js",
  "renderer/openbot-chat-handoffs.css",
  "renderer/openbot-browser.js",
  "renderer/openbot-browser.css",
  "renderer/openbot-desktop.js",
  "renderer/openbot-desktop.css",
  "renderer/openbot-agent-workspace.js",
  "renderer/openbot-agent-workspace.css",
  "renderer/openbot-org-workspaces.js",
  "renderer/openbot-org-workspaces.css",
  "renderer/openbot-team-mode.js",
  "renderer/openbot-team-mode.css",
  "renderer/openbot-bot-dashboard.js",
  "renderer/openbot-bot-dashboard.css",
  "renderer/openbot-health-center.js",
  "renderer/openbot-health-center.css",
  "renderer/openbot-n8n-workflows.js",
  "renderer/openbot-n8n-workflows.css",
  "renderer/openbot-skill-center.js",
  "renderer/openbot-skill-center.css",
  "renderer/openbot-personality.js",
  "renderer/openbot-rail-shortcuts.js",
  "renderer/openbot-rail-shortcuts.css",
  "renderer/openbot-meetings.js",
  "renderer/openbot-meetings.css",
  "renderer/phone-connect.html",
  "renderer/org-chart-model.js",
  "renderer/openbot-org-chart.js",
  "renderer/openbot-org-chart.css",
  "renderer/assets/openbot-icon.png",
  "renderer/assets/openbot-icon.svg",
  "renderer/assets/openbot-mark-ink.svg",
  "renderer/assets/openbot-mark-white.svg",
  "renderer/assets/openbot-mark.png",
  "renderer/assets/openbot-mark.svg",
  "renderer/delegation-graph-view.js",
  "renderer/desktop-pet.css",
  "renderer/desktop-pet.html",
  "renderer/desktop-pet.js",
  "renderer/file-viewer.css",
  "renderer/file-viewer.html",
  "renderer/file-viewer.js",
  "renderer/openbot-avatars.css",
  "renderer/openbot-avatars.js",
  "renderer/openbot-board.css",
  "renderer/openbot-board.js",
  "renderer/openbot-brain-view.js",
  "renderer/openbot-brain.js",
  "renderer/openbot-brand.js",
  "renderer/openbot-avatar-theme.css",
  "renderer/openbot-brand-motion.js",
  "renderer/openbot-brand-motion.css",
  "renderer/openbot-dark-theme.css",
  "renderer/openbot-i18n.js",
  "renderer/openbot-theme.js",
  "renderer/openbot-canvas.js",
  "renderer/openbot-characters.js",
  "renderer/openbot-cat-characters.js",
  "renderer/openbot-skin-registry.js",
  "renderer/openbot-skin-market.js",
  "renderer/openbot-skin-market.css",
  "renderer/openbot-chat-layout.css",
  "renderer/openbot-chat-layout.js",
  "renderer/openbot-composer-drafts.js",
  "renderer/openbot-computer-capabilities.js",
  "renderer/openbot-cloud.css",
  "renderer/openbot-cloud.js",
  "renderer/openbot-companion.css",
  "renderer/openbot-companion.js",
  "renderer/openbot-dialogs.js",
  "renderer/openbot-file-cards.css",
  "renderer/openbot-icons.js",
  "renderer/openbot-inspector.js",
  "renderer/openbot-macos.css",
  "renderer/openbot-buttons.css",
  "renderer/openbot-markdown.js",
  "renderer/openbot-office.css",
  "renderer/openbot-presence.js",
  "renderer/openbot-produce-characters.js",
  "renderer/openbot-quiet-ui.css",
  "renderer/openbot-settings.css",
  "renderer/openbot-guest-rooms.js",
  "renderer/openbot-guest-rooms.css",
  "renderer/openbot-app-catalog.js",
  "renderer/openbot-history-media.js",
  "renderer/openbot-interactions.js",
  "renderer/openbot-interactions.css",
  "renderer/assets/app-logos/aliyundrive.png",
  "renderer/assets/app-logos/baidu-netdisk.png",
  "renderer/assets/app-logos/quark-drive.png",
  "renderer/assets/app-logos/telegram.svg",
  "renderer/assets/app-logos/weixin.svg",
  "renderer/assets/app-logos/feishu.png",
  "renderer/assets/app-logos/dingtalk.svg",
  "renderer/assets/app-logos/qq.svg",
  "renderer/assets/app-logos/slack.svg",
  "renderer/assets/app-logos/discord.svg",
  "renderer/assets/app-logos/teams.svg",
  "renderer/assets/app-logos/notion.svg",
  "renderer/assets/app-logos/obsidian.svg",
  "renderer/assets/app-logos/github.svg",
  "renderer/assets/app-logos/gitlab.svg",
  "renderer/assets/app-logos/google-drive.svg",
  "renderer/assets/app-logos/gmail.svg",
  "renderer/assets/app-logos/google-calendar.svg",
  "renderer/assets/app-logos/outlook.svg",
  "renderer/assets/app-logos/onedrive.svg",
  "renderer/assets/app-logos/microsoft-365.svg",
  "renderer/assets/app-logos/todoist.svg",
  "renderer/assets/app-logos/dropbox.svg",
  "renderer/assets/app-logos/zoom.svg",
  "renderer/assets/app-logos/linear.svg",
  "renderer/assets/app-logos/jira.svg",
  "renderer/assets/app-logos/figma.svg",
  "renderer/assets/agent-logos/agy.svg",
  "renderer/assets/agent-logos/aider.png",
  "renderer/assets/agent-logos/amp.svg",
  "renderer/assets/agent-logos/claude.svg",
  "renderer/assets/agent-logos/cline.svg",
  "renderer/assets/agent-logos/codebuddy.svg",
  "renderer/assets/agent-logos/codex.svg",
  "renderer/assets/agent-logos/copilot.svg",
  "renderer/assets/agent-logos/cursor-agent.svg",
  "renderer/assets/agent-logos/dsh.svg",
  "renderer/assets/agent-logos/gemini.svg",
  "renderer/assets/agent-logos/generic.svg",
  "renderer/assets/agent-logos/goose.svg",
  "renderer/assets/agent-logos/grok.svg",
  "renderer/assets/agent-logos/kimi.svg",
  "renderer/assets/agent-logos/legacy.svg",
  "renderer/assets/agent-logos/manifest.json",
  "renderer/assets/agent-logos/muse.svg",
  "renderer/assets/agent-logos/opencode.svg",
  "renderer/assets/agent-logos/pi.svg",
  "renderer/assets/agent-logos/qwen.svg",
  "renderer/openbot-executor-picker.css",
  "renderer/openbot-executor-picker.js",
  "renderer/openbot-market.css",
  "renderer/openbot-market.js",
  "renderer/assets/agent-logos/AIDER-LICENSE.txt",
  "renderer/assets/agent-logos/LOBE-ICONS-LICENSE.txt",
  "renderer/assets/agent-logos/PI-LICENSE.txt",
  "renderer/openbot-magpie.css",
  "renderer/openbot-magpie.js",
  "renderer/openbot-memory-migration.css",
  "renderer/openbot-memory-migration.js",
  "renderer/openbot-project-collaboration.css",
  "renderer/openbot-project-collaboration.js",
  "renderer/openbot-unified-workspace.css",
  "renderer/openbot-sidebar-chat-shortcuts.js",
  "renderer/openbot-sidebar-room-layout.js",
  "renderer/openbot-sidebar-sort.js",
  "renderer/openbot-sidebar-group-preview.js",
  "renderer/openbot-node-execution-state.js",
  "renderer/openbot-session-execution-view.js",
  "renderer/openbot-unified-workspace.js",
  "src/bot-role-labels.js",
  "renderer/openbot-role-label-settings.css",
  "renderer/openbot-chat-message-actions.js",
  "renderer/openbot-chat-message-actions.css",
  "renderer/openbot-sidebar-resize.js",
  "renderer/assets/app-logos/ANT-DESIGN-LICENSE.txt",
  "renderer/assets/app-logos/manifest.json",
  "renderer/assets/app-logos/SIMPLE-ICONS-LICENSE.txt",
  "renderer/assets/app-logos/SVGL-LICENSE.txt",
  "renderer/assets/classifier-logos/manifest.json",
  "renderer/assets/classifier-logos/tierflow.svg",
  "renderer/assets/classifier-logos/typesafe.png",
  "renderer/assets/game/icons/doudizhu.svg",
  "renderer/assets/game/icons/mahjong.svg",
  "renderer/assets/game/icons/sealed-bid.svg",
  "renderer/assets/game/LICENSES.md",
  "renderer/assets/game/lots/ink.svg",
  "renderer/assets/game/lots/jade.svg",
  "renderer/assets/game/lots/lacquer.svg",
  "renderer/assets/game/lots/porcelain.svg",
  "renderer/assets/game/lots/silk.svg",
  "renderer/assets/game/lots/tea.svg",
  "renderer/assets/game/mahjong/Back.svg",
  "renderer/assets/game/mahjong/Chun.svg",
  "renderer/assets/game/mahjong/Haku.svg",
  "renderer/assets/game/mahjong/Hatsu.svg",
  "renderer/assets/game/mahjong/Man1.svg",
  "renderer/assets/game/mahjong/Man2.svg",
  "renderer/assets/game/mahjong/Man3.svg",
  "renderer/assets/game/mahjong/Man4.svg",
  "renderer/assets/game/mahjong/Man5.svg",
  "renderer/assets/game/mahjong/Man6.svg",
  "renderer/assets/game/mahjong/Man7.svg",
  "renderer/assets/game/mahjong/Man8.svg",
  "renderer/assets/game/mahjong/Man9.svg",
  "renderer/assets/game/mahjong/Nan.svg",
  "renderer/assets/game/mahjong/Pei.svg",
  "renderer/assets/game/mahjong/Pin1.svg",
  "renderer/assets/game/mahjong/Pin2.svg",
  "renderer/assets/game/mahjong/Pin3.svg",
  "renderer/assets/game/mahjong/Pin4.svg",
  "renderer/assets/game/mahjong/Pin5.svg",
  "renderer/assets/game/mahjong/Pin6.svg",
  "renderer/assets/game/mahjong/Pin7.svg",
  "renderer/assets/game/mahjong/Pin8.svg",
  "renderer/assets/game/mahjong/Pin9.svg",
  "renderer/assets/game/mahjong/Shaa.svg",
  "renderer/assets/game/mahjong/Sou1.svg",
  "renderer/assets/game/mahjong/Sou2.svg",
  "renderer/assets/game/mahjong/Sou3.svg",
  "renderer/assets/game/mahjong/Sou4.svg",
  "renderer/assets/game/mahjong/Sou5.svg",
  "renderer/assets/game/mahjong/Sou6.svg",
  "renderer/assets/game/mahjong/Sou7.svg",
  "renderer/assets/game/mahjong/Sou8.svg",
  "renderer/assets/game/mahjong/Sou9.svg",
  "renderer/assets/game/mahjong/Ton.svg",
  "renderer/assets/game/manifest.json",
  "renderer/assets/game/poker/1B.svg",
  "renderer/assets/game/poker/1J.svg",
  "renderer/assets/game/poker/2C.svg",
  "renderer/assets/game/poker/2D.svg",
  "renderer/assets/game/poker/2H.svg",
  "renderer/assets/game/poker/2J.svg",
  "renderer/assets/game/poker/2S.svg",
  "renderer/assets/game/poker/3C.svg",
  "renderer/assets/game/poker/3D.svg",
  "renderer/assets/game/poker/3H.svg",
  "renderer/assets/game/poker/3S.svg",
  "renderer/assets/game/poker/4C.svg",
  "renderer/assets/game/poker/4D.svg",
  "renderer/assets/game/poker/4H.svg",
  "renderer/assets/game/poker/4S.svg",
  "renderer/assets/game/poker/5C.svg",
  "renderer/assets/game/poker/5D.svg",
  "renderer/assets/game/poker/5H.svg",
  "renderer/assets/game/poker/5S.svg",
  "renderer/assets/game/poker/6C.svg",
  "renderer/assets/game/poker/6D.svg",
  "renderer/assets/game/poker/6H.svg",
  "renderer/assets/game/poker/6S.svg",
  "renderer/assets/game/poker/7C.svg",
  "renderer/assets/game/poker/7D.svg",
  "renderer/assets/game/poker/7H.svg",
  "renderer/assets/game/poker/7S.svg",
  "renderer/assets/game/poker/8C.svg",
  "renderer/assets/game/poker/8D.svg",
  "renderer/assets/game/poker/8H.svg",
  "renderer/assets/game/poker/8S.svg",
  "renderer/assets/game/poker/9C.svg",
  "renderer/assets/game/poker/9D.svg",
  "renderer/assets/game/poker/9H.svg",
  "renderer/assets/game/poker/9S.svg",
  "renderer/assets/game/poker/AC.svg",
  "renderer/assets/game/poker/AD.svg",
  "renderer/assets/game/poker/AH.svg",
  "renderer/assets/game/poker/AS.svg",
  "renderer/assets/game/poker/JC.svg",
  "renderer/assets/game/poker/JD.svg",
  "renderer/assets/game/poker/JH.svg",
  "renderer/assets/game/poker/JS.svg",
  "renderer/assets/game/poker/KC.svg",
  "renderer/assets/game/poker/KD.svg",
  "renderer/assets/game/poker/KH.svg",
  "renderer/assets/game/poker/KS.svg",
  "renderer/assets/game/poker/QC.svg",
  "renderer/assets/game/poker/QD.svg",
  "renderer/assets/game/poker/QH.svg",
  "renderer/assets/game/poker/QS.svg",
  "renderer/assets/game/poker/TC.svg",
  "renderer/assets/game/poker/TD.svg",
  "renderer/assets/game/poker/TH.svg",
  "renderer/assets/game/poker/TS.svg",
  "renderer/game-room-viewer.html",
  "renderer/openbot-app-account-host.js",
  "renderer/openbot-app-accounts.css",
  "renderer/openbot-app-accounts.js",
  "renderer/openbot-game-art.js",
  "renderer/openbot-game-benchmark.css",
  "renderer/openbot-game-benchmark.js",
  "renderer/openbot-game-market.js",
  "renderer/openbot-game-room-viewer.css",
  "renderer/openbot-game-room-viewer.js",
  "renderer/openbot-game-space.css",
  "renderer/openbot-game-space.js",
  "renderer/openbot-human-team.css",
  "renderer/openbot-human-team.js",
  "renderer/openbot-jev.css",
  "renderer/openbot-jev.js",
  "renderer/openbot-project-watch.css",
  "renderer/openbot-project-watch.js",
  "src/classifier-providers.js",
  "src/game-benchmark.js",
  "src/game-plugin/games/doudizhu/game.json",
  "src/game-plugin/games/mahjong/game.json",
  "src/game-plugin/games/sealed-bid/game.json",
  "src/game-registry.js",
  "vendor/fleet-market/bundles/content-desk/1.0.0.json",
  "vendor/fleet-market/bundles/customer-loop/1.0.0.json",
  "vendor/fleet-market/bundles/indie-launch/1.0.0.json",
  "vendor/fleet-market/bundles/quality-gate/1.0.0.json",
  "vendor/fleet-market/bundles/research-sprint/1.0.0.json",
  "vendor/fleet-market/connectors/feishu/1.0.0.json",
  "vendor/fleet-market/connectors/notion/1.0.0.json",
  "vendor/fleet-market/connectors/qq-mail/1.0.0.json",
  "vendor/fleet-market/connectors/wechat-mp/1.0.0.json",
  "vendor/fleet-market/connectors/weread/1.0.0.json",
  "vendor/fleet-market/connectors/zhishixingqiu/1.0.0.json",
  "vendor/fleet-market/registry/index.json",
  "vendor/fleet-market/server/app.mjs",
  "vendor/fleet-market/server/catalogue.mjs",
  "vendor/fleet-market/server/views.mjs",
  "vendor/fleet-market/src/avatars.mjs",
  "vendor/fleet-market/src/guidance.mjs",
  "vendor/fleet-market/src/logo.mjs",
  "vendor/fleet-market/templates/bookkeeper/1.0.0.json",
  "vendor/fleet-market/templates/code-reviewer/1.0.0.json",
  "vendor/fleet-market/templates/code-reviewer/1.1.0.json",
  "vendor/fleet-market/templates/contract-reader/1.0.0.json",
  "vendor/fleet-market/templates/core-orchestrator/1.0.0.json",
  "vendor/fleet-market/templates/data-analyst/1.0.0.json",
  "vendor/fleet-market/templates/deck-builder/1.0.0.json",
  "vendor/fleet-market/templates/hiring-screener/1.0.0.json",
  "vendor/fleet-market/templates/localizer/1.0.0.json",
  "vendor/fleet-market/templates/meeting-scribe/1.0.0.json",
  "vendor/fleet-market/templates/ops-watch/1.0.0.json",
  "vendor/fleet-market/templates/release-runner/1.0.0.json",
  "vendor/fleet-market/templates/researcher/1.0.0.json",
  "vendor/fleet-market/templates/study-coach/1.0.0.json",
  "vendor/fleet-market/templates/support-replier/1.0.0.json",
  "vendor/fleet-market/templates/test-author/1.0.0.json",
  "vendor/fleet-market/templates/ui-critic/1.0.0.json",
  "vendor/fleet-market/templates/writer/1.0.0.json",
  "vendor/game-market/catalog.json",
  "vendor/game-market/icons/caravan.svg",
  "vendor/game-market/icons/doudizhu.svg",
  "vendor/game-market/icons/lantern-watch.svg",
  "vendor/game-market/icons/magictower.svg",
  "vendor/game-market/icons/mahjong.svg",
  "vendor/game-market/icons/rails.svg",
  "vendor/game-market/icons/sealed-bid.svg",
  "vendor/game-market/icons/zuma.svg",
  "renderer/openbot-company-data.js",
  "renderer/openbot-company-data.css",
  "renderer/openbot-multi-codex-home.js",
  "renderer/openbot-multi-codex-home.css",
  "renderer/assets/game/caravan/back.svg",
  "renderer/assets/game/caravan/camel.svg",
  "renderer/assets/game/caravan/jade.svg",
  "renderer/assets/game/caravan/porcelain.svg",
  "renderer/assets/game/caravan/silk.svg",
  "renderer/assets/game/caravan/tea.svg",
  "renderer/assets/game/icons/caravan.svg",
  "renderer/assets/game/icons/lantern-watch.svg",
  "renderer/assets/game/icons/rails.svg",
  "renderer/assets/game/icons/tycoon.svg",
  "renderer/assets/game/rails/README.md",
  "renderer/assets/game/rails/ticket.svg",
  "renderer/assets/game/rails/train-black.svg",
  "renderer/assets/game/rails/train-blue.svg",
  "renderer/assets/game/rails/train-green.svg",
  "renderer/assets/game/rails/train-loc.svg",
  "renderer/assets/game/rails/train-orange.svg",
  "renderer/assets/game/rails/train-piece.svg",
  "renderer/assets/game/rails/train-purple.svg",
  "renderer/assets/game/rails/train-red.svg",
  "renderer/assets/game/rails/train-white.svg",
  "renderer/assets/game/rails/train-yellow.svg",
  "renderer/assets/game/towers/east.svg",
  "renderer/assets/game/towers/lamp.svg",
  "renderer/assets/game/towers/north.svg",
  "renderer/assets/game/towers/south.svg",
  "renderer/assets/game/towers/storm.svg",
  "renderer/assets/game/towers/west.svg",
  "renderer/browser-recording-controls.css",
  "renderer/browser-recording-controls.html",
  "renderer/browser-recording-controls.js",
  "renderer/openbot-game-caravan-map.js",
  "renderer/openbot-game-rails-map.js",
  "renderer/openbot-game-rails.css",
  "renderer/openbot-game-rails.js",
  "renderer/openbot-game-tycoon-map.js",
  "renderer/openbot-game-tycoon.css",
  "renderer/openbot-game-tycoon.js",
  "renderer/openbot-fleet-office-link.js",
  "renderer/openbot-hardware-catalog.css",
  "renderer/openbot-hardware-catalog.js",
  "renderer/openbot-hardware.css",
  "renderer/openbot-hardware.js",
  "renderer/assets/agent-hud/README.md",
  "renderer/assets/agent-hud/SHA256SUMS.txt",
  "renderer/assets/agent-hud/antigravity-dark.png",
  "renderer/assets/agent-hud/antigravity-light.png",
  "renderer/assets/agent-hud/claude-dark.png",
  "renderer/assets/agent-hud/claude-light.png",
  "renderer/assets/agent-hud/codebuddy-dark.png",
  "renderer/assets/agent-hud/codebuddy-light.png",
  "renderer/assets/agent-hud/copilot-dark.png",
  "renderer/assets/agent-hud/copilot-light.png",
  "renderer/assets/agent-hud/cursor-dark.png",
  "renderer/assets/agent-hud/cursor-light.png",
  "renderer/assets/agent-hud/deepseek-dark.png",
  "renderer/assets/agent-hud/deepseek-light.png",
  "renderer/assets/agent-hud/devin-dark.png",
  "renderer/assets/agent-hud/devin-light.png",
  "renderer/assets/agent-hud/glm-dark.png",
  "renderer/assets/agent-hud/glm-light.png",
  "renderer/assets/agent-hud/grok-bot-dark.png",
  "renderer/assets/agent-hud/grok-bot-light.png",
  "renderer/assets/agent-hud/grok-dark.png",
  "renderer/assets/agent-hud/grok-light.png",
  "renderer/assets/agent-hud/hermes-dark.png",
  "renderer/assets/agent-hud/hermes-light.png",
  "renderer/assets/agent-hud/kimi-dark.png",
  "renderer/assets/agent-hud/kimi-light.png",
  "renderer/assets/agent-hud/openai-dark.png",
  "renderer/assets/agent-hud/openai-light.png",
  "renderer/assets/agent-hud/openclaw-dark.png",
  "renderer/assets/agent-hud/openclaw-light.png",
  "renderer/assets/agent-hud/opencode-dark.png",
  "renderer/assets/agent-hud/opencode-light.png",
  "renderer/assets/agent-hud/pi-dark.png",
  "renderer/assets/agent-hud/pi-light.png",
  "renderer/assets/agent-hud/qoder-dark.png",
  "renderer/assets/agent-hud/qoder-light.png",
  "renderer/assets/agent-hud/qwen-dark.png",
  "renderer/assets/agent-hud/qwen-light.png",
  "renderer/assets/agent-hud/workbuddy-dark.png",
  "renderer/assets/agent-hud/workbuddy-light.png",
  "renderer/assets/agent-hud/zcode-dark.png",
  "renderer/assets/agent-hud/zcode-light.png",
  "renderer/openbot-agent-avatars.js",
  "renderer/openbot-desktop-plugins.css",
  "renderer/openbot-desktop-plugins.js",
  "renderer/openbot-desktop-plugin-assets.js",
  "renderer/openbot-capture-history.js",
  "renderer/openbot-capture-history.css",
  "renderer/openbot-mobile-web.js",
  "renderer/openbot-mobile-web.css",
  "mobile-web/index.html",
  "mobile-web/styles.css",
  "mobile-web/app.js",
  "renderer/openbot-agui-connections.js",
  "renderer/openbot-agui-connections.css",
  "renderer/openbot-workspace-plan.js",
  "renderer/openbot-workspace-plan.css",
  "renderer/assets/hardware-plush/done.png",
  "renderer/assets/hardware-plush/error.png",
  "renderer/assets/hardware-plush/idle.png",
  "renderer/assets/hardware-plush/interrupted.png",
  "renderer/assets/hardware-plush/queued.png",
  "renderer/assets/hardware-plush/thinking.png",
  "renderer/assets/hardware-plush/waiting.png",
  "renderer/assets/hardware-plush/working.png",
  "renderer/botbar-collaboration.js",
  "renderer/botbar.css",
  "renderer/botbar.html",
  "renderer/botbar.js",
  "renderer/hardware-avatar-render.html",
  "renderer/hardware-avatar-runtime.js",
  "renderer/openbot-app-use.css",
  "renderer/openbot-app-use.js",
  "renderer/openbot-bot-drag.css",
  "renderer/openbot-bot-drag.js",
  "renderer/openbot-github-accounts.css",
  "renderer/openbot-github-accounts.js",
  "renderer/openbot-nas.css",
  "renderer/openbot-nas.js",
  "renderer/openbot-native-voice.css",
  "renderer/openbot-native-voice.js",
  "renderer/openbot-node-routes.js",
  "renderer/openbot-owner-services.css",
  "renderer/openbot-owner-services.js",
  "renderer/openbot-reply-speech-view.css",
  "renderer/openbot-reply-speech-view.js",
  "renderer/openbot-reply-speech.js",
  "renderer/openbot-temporary-bots.js",
  "renderer/openbot-thread-workbench.css",
  "renderer/openbot-session-execution.css",
  "renderer/openbot-composer-style.js",
  "renderer/openbot-composer-display.js",
  "renderer/openbot-voice-display-control.js",
  "renderer/openbot-dsh-capabilities.css",
  "renderer/openbot-dsh-capabilities.js",
  "renderer/openbot-dsh-hub.css",
  "renderer/openbot-dsh-hub.js",
  "renderer/dsh-hub/LICENSE.hub.txt",
  "renderer/dsh-hub/LICENSE.react.txt",
  "renderer/dsh-hub/PROVENANCE.md",
  "renderer/dsh-hub/hub-bootstrap.js",
  "renderer/dsh-hub/hub-client.js",
  "renderer/dsh-hub/hub-shell.css",
  "renderer/dsh-hub/index.html",
  "renderer/dsh-hub/react-runtime.js",
  "vendor/dsh-fish-hub/LICENSE",
  "vendor/dsh-fish-hub/PROVENANCE.json",
  "vendor/dsh-fish-hub/lib/install.js",
  "vendor/dsh-fish-hub/lib/review-text-BhWMIAoZ.js",
  "vendor/dsh-fish-hub/package.json",
  "renderer/openbot-studio-avatars.js",
  "renderer/assets/bot-studio/letter-b.svg",
  "renderer/assets/bot-studio/letter-d.svg",
  "renderer/assets/bot-studio/letter-i.svg",
  "renderer/assets/bot-studio/letter-o1.svg",
  "renderer/assets/bot-studio/letter-o2.svg",
  "renderer/assets/bot-studio/letter-s.svg",
  "renderer/assets/bot-studio/letter-t1.svg",
  "renderer/assets/bot-studio/letter-t2.svg",
  "renderer/assets/bot-studio/letter-u.svg",
  "renderer/assets/bot-studio/role-acceptance.svg",
  "renderer/assets/bot-studio/role-knowledge.svg",
  "renderer/assets/bot-studio/role-support.svg",
  "renderer/seeduplex-voice-audio.js",
  "renderer/voice-web-client.js",
  "renderer/openbot-app-rpa.css",
  "renderer/openbot-app-rpa.js",
  "renderer/openbot-session-health.css",
  "renderer/openbot-session-health.js",
  "renderer/openbot-mcp-activity.js",
  "renderer/openbot-grokbot-sync.js",
  "renderer/openbot-right-pane-v2.css",
  "renderer/openbot-session-context-drag.js",
  "renderer/openbot-claude-repair.css",
  "renderer/openbot-desktop-bridges.css",
  "renderer/openbot-agent-brand.css",
  "renderer/openbot-conversation-recall.css",
  "renderer/openbot-mcp-skin.css",
  "renderer/openbot-settings-permissions.css",
  "renderer/openbot-settings-sections.css",
  "renderer/openbot-settings-connections.css",
  "renderer/openbot-settings-integrations.css",
  "renderer/openbot-plugin-market.css",
  "src/bot-directory-context.js",
  "src/context.js",
  "renderer/openbot-direct-plan-accounts.js",
  "renderer/openbot-team-planner.js",
  "renderer/openbot-plugin-showcase.js",
  "src/delegation-graph.js",
  "renderer/openbot-clawd-sprites-data.js",
  "renderer/openbot-ai-characters.js",
  "renderer/openbot-agent-brand.js",
  "renderer/openbot-permission-settings.js",
  "renderer/openbot-claude-repair.js",
  "renderer/openbot-claude-approval.js",
  "renderer/openbot-preference-save-queue.js",
  "renderer/openbot-conversation-recall.js",
  "renderer/openbot-desktop-bridges.js",
  "renderer/openbot-mcp-skin.js",
  "renderer/openbot-native-handoff.js",
  "renderer/assets/agent-logos/hermes.svg",
  "renderer/assets/agent-logos/openai.svg",
  "renderer/assets/agent-logos/openclaw.svg",
  "renderer/assets/agent-logos/workbuddy.svg",
  "renderer/openbot-system-permissions.js",
  "renderer/openbot-feedback-proposals.css",
  "renderer/openbot-feedback-proposals.js",
  "renderer/mcp-activity-hud.html",
  "renderer/mcp-activity-hud.css",
  "renderer/mcp-activity-hud.js"
]);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const keysEqual = (value, keys) => plain(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
function fail(file, reason, code = 'UI_BASELINE_INVALID') {
  throw Object.assign(new Error('UI baseline: ' + file + ': ' + reason), { code, file });
}

// Only fixed, validated paths enter this reader. Check every component before
// opening a file so neither the descriptor nor a protected directory can point
// the check outside the source tree. Errors never include file contents.
function readFile(root, file, limit = LIMIT) {
  let current = root;
  const parts = file.split('/');
  try {
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) fail(file, 'symbolic links are not allowed');
      if (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) fail(file, 'expected a regular source file');
      if (i === parts.length - 1 && stat.size > limit) fail(file, 'source file exceeds the size limit');
    }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(current, flags);
    try {
      const bytes = fs.readFileSync(fd);
      if (bytes.length > limit) fail(file, 'source file exceeds the size limit');
      return bytes;
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error.code?.startsWith('UI_BASELINE_')) throw error;
    fail(file, error.code === 'ENOENT' ? 'required source file is missing' : 'cannot read a regular source file');
  }
}

function checkUiBaseline(root = ROOT) {
  const base = path.resolve(root);
  try {
    const stat = fs.lstatSync(base);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('<root>', 'expected a non-symlink source directory');
  } catch (error) {
    if (error.code?.startsWith('UI_BASELINE_')) throw error;
    fail('<root>', 'source directory is unavailable');
  }
  let descriptor;
  try { descriptor = JSON.parse(readFile(base, DESCRIPTOR, 65536).toString('utf8')); }
  catch (error) {
    if (error.code?.startsWith('UI_BASELINE_')) throw error;
    fail(DESCRIPTOR, 'invalid JSON');
  }
  const topKeys = ['schema', ...Object.keys(APPROVED), 'files', 'inlineStyles', 'externalResources'];
  if (!keysEqual(descriptor, topKeys) || descriptor.schema !== 2 ||
      !COMMIT.test(descriptor.uiSourceCommit) || !COMMIT.test(descriptor.kernelSourceCommit) ||
      !SHA.test(descriptor.installedSourceSha256) || !SHA.test(descriptor.reviewedSourceSha256) ||
      Object.entries(APPROVED).some(([key, value]) => descriptor[key] !== value)) {
    fail(DESCRIPTOR, 'unrecognized approved baseline metadata');
  }
  if (!keysEqual(descriptor.files, FILES) || FILES.some(file => typeof descriptor.files[file] !== 'string' || !SHA.test(descriptor.files[file]))) {
    fail(DESCRIPTOR, 'protected file set or digest is invalid');
  }
  const styles = descriptor.inlineStyles;
  if (!keysEqual(styles, ['file', 'blocks', 'sha256']) || styles.file !== HTML ||
      !Number.isSafeInteger(styles.blocks) || styles.blocks < 1 || styles.blocks > 64 || !SHA.test(styles.sha256)) {
    fail(DESCRIPTOR, 'inline style declaration is invalid');
  }
  const resources = descriptor.externalResources;
  if (!keysEqual(resources, ['file', 'tags', 'sha256']) || resources.file !== HTML ||
      !Number.isSafeInteger(resources.tags) || resources.tags < 1 || resources.tags > 512 || !SHA.test(resources.sha256)) {
    fail(DESCRIPTOR, 'external resource declaration is invalid');
  }
  for (const file of FILES) {
    if (hash(readFile(base, file)) !== descriptor.files[file]) fail(file, 'approved UI bytes changed; review the visual baseline before updating it', 'UI_BASELINE_CHANGED');
  }
  const html = readFile(base, HTML).toString('utf8');
  // Whole tags include media attributes and order. Inline application JS is
  // intentionally not pinned, so verified backend bindings can be integrated.
  const blocks = Array.from(html.matchAll(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi), match => match[0]);
  if (blocks.length !== styles.blocks || hash(JSON.stringify(blocks)) !== styles.sha256) {
    fail(HTML, 'approved inline styles changed; review the visual baseline before updating it', 'UI_BASELINE_CHANGED');
  }
  // Protect exact opening tags in source order, including unquoted/empty src.
  // Inline backend scripts without src remain outside this presentation lock.
  const tags = Array.from(html.matchAll(/<link\b[^>]*>|<script\b[^>]*>/gi), match => match[0])
    .filter(tag => /^<link\b/i.test(tag) || /\ssrc(?:\s*=|\s|>)/i.test(tag));
  if (tags.length !== resources.tags || hash(JSON.stringify(tags)) !== resources.sha256) {
    fail(HTML, 'approved external resource tags changed; review the visual baseline before updating it', 'UI_BASELINE_CHANGED');
  }
  // The dynamic loader registers eight more UI resources. Keep its source
  // order and callbacks stable without freezing unrelated inline IPC code.
  const loaders = Array.from(html.matchAll(/\/\/ Dynamic extension loader for Skin Market and animal mascot plugins\n[\s\S]*?\n\}\)\(\);/g), match => match[0]);
  if (loaders.length !== 1 || hash(loaders[0]) !== EXTENSION_LOADER_SHA256) {
    fail(HTML, 'approved UI extension loader changed', 'UI_BASELINE_CHANGED');
  }
  const files = Object.fromEntries(FILES.map(file => [file, descriptor.files[file]]));
  const inlineStyles = { file: HTML, blocks: styles.blocks, sha256: styles.sha256 };
  const externalResources = { file: HTML, tags: resources.tags, sha256: resources.sha256 };
  const protectedSha256 = hash(JSON.stringify({ files, inlineStyles, externalResources }));
  if (protectedSha256 !== REVIEWED_PROTECTED_SHA256) {
    fail(DESCRIPTOR, 'resource digests do not match the reviewed set');
  }
  return { ok: true, schema: 2, ...APPROVED, protectedFiles: FILES.length, inlineStyleBlocks: blocks.length,
    externalResourceTags: tags.length, extensionLoaderSha256: EXTENSION_LOADER_SHA256, protectedSha256 };
}

if (require.main === module) {
  try { if (process.argv.length !== 2) fail(DESCRIPTOR, 'this guard accepts no command-line arguments'); process.stdout.write(JSON.stringify(checkUiBaseline()) + '\n'); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
module.exports = { checkUiBaseline };
