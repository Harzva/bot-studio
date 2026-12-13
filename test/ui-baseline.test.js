'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkUiBaseline } = require('../scripts/check-ui-baseline');

const root = path.resolve(__dirname, '..');
const TEMP_ROOT = path.join(os.tmpdir(), 'openbot-ui-baseline-fixtures'); fs.mkdirSync(TEMP_ROOT, { recursive: true });
const EXPECTED_A2UI = Object.freeze([
  'renderer/openbot-a2ui-chat.bundle.js',
  'renderer/openbot-a2ui-chat.bundle.js.LEGAL.txt',
  'renderer/openbot-a2ui-chat.css',
  'renderer/openbot-a2ui-chat.mjs',
  'renderer/openbot-pages.mjs',
  'src/bot-page-reply.js',
]);
const EXPECTED_FOOTER = Object.freeze([
  "renderer/openbot-account-sidebar.js",
  "renderer/openbot-account-sidebar.css",
  "renderer/openbot-platform-account.js",
  "renderer/openbot-platform-account.css"
]);
const EXPECTED_LEGACY = Object.freeze([
  "renderer/openbot-local-discovery.js",
  "renderer/openbot-local-discovery.css",
  "renderer/openbot-executor-switch.js",
  "renderer/openbot-executor-switch.css",
  "renderer/openbot-feishu.js",
  "renderer/openbot-feishu.css",
  "renderer/openbot-interconnect.js",
  "renderer/openbot-interconnect.css",
  "renderer/openbot-bot-service.js",
  "renderer/openbot-bot-service.css",
  "src/board-layout.js",
  "src/bot-scope.js",
  "src/chat-handoffs.js",
  "renderer/openbot-chat-handoffs.js",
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
  "renderer/openbot-markdown.js",
  "renderer/openbot-office.css",
  "renderer/openbot-presence.js",
  "renderer/openbot-produce-characters.js",
  "renderer/openbot-quiet-ui.css",
  "renderer/openbot-settings.css",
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
  "renderer/openbot-project-collaboration.css",
  "renderer/openbot-project-collaboration.js",
  "renderer/openbot-unified-workspace.css",
  "renderer/openbot-sidebar-chat-shortcuts.js",
  "renderer/openbot-sidebar-sort.js",
  "renderer/openbot-sidebar-group-preview.js",
  "renderer/openbot-node-execution-state.js",
  "renderer/openbot-session-execution-view.js",
  "renderer/openbot-unified-workspace.js",
  "src/bot-role-labels.js",
  "renderer/openbot-role-label-settings.css",
  "renderer/openbot-chat-message-actions.js",
  "renderer/openbot-chat-message-actions.css",
  "renderer/openbot-sidebar-resize.js"
]);
const EXPECTED_ADDITIONS = Object.freeze([
  "renderer/openbot-codex-quota.js",
  "renderer/bot-as-scenarios.js",
  "renderer/openbot-task-delegation.js",
  "renderer/openbot-task-recovery.css",
  "renderer/openbot-task-recovery.js",
  "renderer/openbot-executor-assets.js",
  "renderer/openbot-shortcuts.js",
  "renderer/openbot-shortcuts.css",
  "renderer/openbot-office-runtime.js",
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
  "renderer/openbot-guest-rooms.js",
  "renderer/openbot-guest-rooms.css",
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
  "renderer/openbot-sidebar-room-layout.js",
  "renderer/openbot-cat-characters.js",
  "renderer/openbot-skin-registry.js",
  "renderer/openbot-skin-market.js",
  "renderer/openbot-skin-market.css",
  "renderer/openbot-memory-migration.css",
  "renderer/openbot-memory-migration.js",
"renderer/openbot-health-center.js",
  "renderer/openbot-health-center.css",
  "renderer/openbot-n8n-workflows.js",
  "renderer/openbot-n8n-workflows.css",
  "renderer/openbot-skill-center.js",
  "renderer/openbot-skill-center.css",
  "renderer/openbot-personality.js",
  "renderer/openbot-rail-shortcuts.js",
  "renderer/openbot-rail-shortcuts.css",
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
  "renderer/openbot-knowledge.js",
  "renderer/openbot-knowledge.css",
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
  "renderer/voice-web-client.js"
]);
const EXPECTED_1039 = Object.freeze([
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
const descriptorPath = 'renderer/ui-baseline.json';
const approved = JSON.parse(fs.readFileSync(path.join(root, descriptorPath), 'utf8'));
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(TEMP_ROOT, 'openbot-ui-baseline-'));
  const source = path.join(dir, 'source'); fs.mkdirSync(source);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of [descriptorPath, 'renderer/index.html', ...Object.keys(approved.files)]) {
    const target = path.join(source, name); fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, name), target);
  }
  const changeDescriptor = mutate => {
    const value = JSON.parse(fs.readFileSync(path.join(source, descriptorPath), 'utf8'));
    mutate(value); fs.writeFileSync(path.join(source, descriptorPath), JSON.stringify(value));
  };
  return { dir, source, file: name => path.join(source, name), changeDescriptor };
}
function rejected(source, file, code = 'UI_BASELINE_INVALID') {
  assert.throws(() => checkUiBaseline(source), error => error.code === code && error.file === file && error.message.includes(file));
}

test('combined local candidate validates schema2; joint native acceptance is separate', () => {
  const result = checkUiBaseline(root);
  assert.equal(result.id, "bot-studio-1.0.39-20261213");
  assert.equal(result.uiSourceCommit, "af427a38d4f320104f95256043209dfa062ef9b0");
  assert.equal(result.kernelSourceCommit, result.uiSourceCommit);
  assert.equal(result.installedSourceSha256, "4394587a88e8ed10dae7c5a3dd1729059b6ef9eb4c5ace6d54bab6ee82878ecc");
  assert.equal(result.reviewedSourceSha256, '659125b8a2d940b8de70ce212b5453b36a399a2ea1cfe46004326c7fd2d81033');
  assert.equal(result.protectedSha256, 'f52384f0563363fda75045d53d5f7a391a6a2c5ad827feb6503d061ef4203ad7');
  assert.equal(result.extensionLoaderSha256, '836325299181113ef65eece1b988cc002a6d74c7a52250127749b8b16e51fe24');
  assert.equal(result.schema, 2); assert.equal(result.protectedFiles, 608); assert.equal(result.externalResourceTags, 227);
  assert.equal(result.inlineStyleBlocks, 1); assert.match(result.protectedSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(checkUiBaseline(root), result);
  assert(!JSON.stringify(result).includes(root));
  assert.equal(result.uiSourceCommit, approved.uiSourceCommit);
});

test('a source copy without Git still verifies and permits new inline backend bindings', t => {
  const f = fixture(t); const before = checkUiBaseline(f.source);
  const html = fs.readFileSync(f.file('renderer/index.html'), 'utf8');
  fs.writeFileSync(f.file('renderer/index.html'), html + '\n<script>window.ownedBackendBinding = true;</script>\n');
  assert.deepEqual(checkUiBaseline(f.source), before);
  assert(!fs.existsSync(f.file('.git')));
});

for (const file of ['renderer/openbot-account-sidebar.js', 'renderer/openbot-account-sidebar.css', 'renderer/openbot-sidebar-chat-shortcuts.js', 'renderer/openbot-sidebar-sort.js', 'renderer/openbot-sidebar-group-preview.js', 'renderer/openbot-unified-workspace.js', 'renderer/openbot-unified-workspace.css', 'renderer/openbot-agui-connections.js', 'renderer/openbot-agui-connections.css', 'renderer/openbot-local-discovery.js', 'renderer/openbot-local-discovery.css', 'src/bot-role-labels.js', 'renderer/openbot-role-label-settings.css', 'renderer/openbot-executor-switch.js', 'renderer/openbot-executor-switch.css', 'renderer/openbot-team-mode.js', 'renderer/openbot-team-mode.css', 'renderer/openbot-bot-service.js', 'renderer/openbot-bot-service.css', 'src/chat-handoffs.js', 'renderer/openbot-chat-handoffs.js', 'renderer/openbot-chat-handoffs.css', 'renderer/openbot-avatar-theme.css', 'renderer/openbot-i18n.js', 'renderer/openbot-browser.js', 'renderer/openbot-browser.css', 'renderer/assets/app-logos/aliyundrive.png', 'renderer/assets/app-logos/baidu-netdisk.png', 'renderer/assets/app-logos/quark-drive.png', 'renderer/phone-connect.html', 'renderer/openbot-meetings.js', 'renderer/openbot-meetings.css', 'renderer/openbot-bot-dashboard.js', 'renderer/openbot-bot-dashboard.css', 'renderer/org-chart-model.js', 'renderer/openbot-org-chart.js', 'renderer/openbot-org-chart.css', 'renderer/openbot-org-workspaces.js', 'renderer/openbot-org-workspaces.css', 'renderer/openbot-agent-workspace.js', 'renderer/openbot-agent-workspace.css', 'renderer/openbot-quiet-ui.css', 'renderer/openbot-avatars.js', 'src/board-layout.js', 'src/bot-scope.js',
  'renderer/openbot-bot-workbench-pane.js', 'renderer/openbot-bot-workbench-pane.css', 'renderer/openbot-app-catalog.js', 'renderer/openbot-history-media.js', 'renderer/openbot-interactions.js', 'renderer/openbot-interactions.css', 'renderer/openbot-composer-drafts.js', 'renderer/openbot-computer-capabilities.js', 'renderer/openbot-desktop.js', 'renderer/openbot-desktop.css', 'renderer/assets/app-logos/telegram.svg', 'renderer/assets/app-logos/feishu.png', 'renderer/openbot-executor-picker.js', 'renderer/openbot-executor-picker.css', 'renderer/assets/agent-logos/codex.svg', 'renderer/assets/agent-logos/aider.png', 'renderer/assets/agent-logos/generic.svg', 'renderer/assets/agent-logos/manifest.json']) {
  test('rejects a changed native visual asset: ' + file, t => {
    const f = fixture(t); fs.appendFileSync(f.file(file), '\n/* owned old-UI replacement */\n');
    rejected(f.source, file, 'UI_BASELINE_CHANGED');
  });
}

test('rejects changed, additional and removed inline styles without locking ordinary page scripts', t => {
  const f = fixture(t), file = f.file('renderer/index.html'), html = fs.readFileSync(file, 'utf8');
  for (const changed of [html.replace('<style>', '<style>\nbody { color: red; }'),
    html + '<style>.owned { display:none; }</style>', html.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/i, '')]) {
    fs.writeFileSync(file, changed); rejected(f.source, 'renderer/index.html', 'UI_BASELINE_CHANGED');
  }
});

test('missing protected files and weakened or escaped descriptor paths fail before any alternative file read', t => {
  const f = fixture(t); fs.unlinkSync(f.file('renderer/openbot-avatars.js'));
  rejected(f.source, 'renderer/openbot-avatars.js');
  f.changeDescriptor(value => { delete value.files['renderer/openbot-avatars.js']; });
  rejected(f.source, descriptorPath);
  f.changeDescriptor(value => { value.files['../owned-private-fixture'] = 'a'.repeat(64); });
  rejected(f.source, descriptorPath);
});

test('unknown metadata, changed provenance and malformed hashes cannot silently redefine the baseline', t => {
  const f = fixture(t), original = fs.readFileSync(f.file(descriptorPath));
  for (const mutate of [value => { Object.assign(value, { id: 'openbot-split-bot-sessions-files-20261106-r6-local-candidate',
      uiSourceCommit: '13f9f2fd034596f0ebb9d1553bb3a6beffeab320', kernelSourceCommit: '13f9f2fd034596f0ebb9d1553bb3a6beffeab320',
      installedSourceSha256: '5cb1e58be7cf50761ef088ff56275e44a0b698cac4a57dc4e89e79698dc6cee7' }); },
    value => { value.privatePath = '/OWNED_PRIVATE_FIXTURE'; },
    value => { Object.assign(value, { id: 'openbot-formal-28-r8-collaboration-20261105-reviewed',
      uiSourceCommit: '8c6c192c95e6759c7ef68e544d77855749138bec',
      kernelSourceCommit: '8c6c192c95e6759c7ef68e544d77855749138bec',
      installedSourceSha256: '60a4dcf93efd4b2369499ab812b218fdb877213c92d02517b63f87d7c9792896' }); },
    value => { value.uiSourceCommit = 'a'.repeat(40); }, value => { value.installedSourceSha256 = 'b'.repeat(64); },
    value => { value.reviewedSourceSha256 = '5'.repeat(64); },
    value => { value.files['src/board-layout.js'] = 'not-a-digest'; },
    value => { value.inlineStyles.file = '../owned-private-fixture'; }]) {
    fs.writeFileSync(f.file(descriptorPath), original); f.changeDescriptor(mutate); rejected(f.source, descriptorPath);
  }
});

test('a substituted descriptor digest does not approve unchanged source, while declaration key order is immaterial', t => {
  const f = fixture(t), original = fs.readFileSync(f.file(descriptorPath));
  const before = checkUiBaseline(f.source);
  f.changeDescriptor(value => {
    const styles = value.inlineStyles;
    value.inlineStyles = { sha256: styles.sha256, blocks: styles.blocks, file: styles.file };
    value.files = Object.fromEntries(Object.entries(value.files).reverse());
  });
  assert.deepEqual(checkUiBaseline(f.source), before);
  fs.writeFileSync(f.file(descriptorPath), original);
  f.changeDescriptor(value => { value.files['src/board-layout.js'] = 'a'.repeat(64); });
  rejected(f.source, 'src/board-layout.js', 'UI_BASELINE_CHANGED');
});

for (const target of ['descriptor', 'file', 'directory']) {
  test('rejects symbolic links in a protected ' + target, t => {
    const f = fixture(t); const outside = path.join(f.dir, 'owned-outside');
    if (target === 'directory') {
      fs.renameSync(f.file('renderer/assets'), outside); fs.symlinkSync(outside, f.file('renderer/assets'), 'dir');
      rejected(f.source, 'renderer/assets/scenario-logos/chatbox.png');
    } else {
      const name = target === 'descriptor' ? descriptorPath : 'src/board-layout.js';
      fs.renameSync(f.file(name), outside); fs.symlinkSync(outside, f.file(name)); rejected(f.source, name);
    }
  });
}

test('CLI fails closed with a relative filename and no source contents when the descriptor is invalid', t => {
  const f = fixture(t); fs.mkdirSync(f.file('scripts'));
  fs.copyFileSync(path.join(root, 'scripts/check-ui-baseline.js'), f.file('scripts/check-ui-baseline.js'));
  fs.writeFileSync(f.file(descriptorPath), '{ "OWNED_PRIVATE_FIXTURE": ');
  const result = spawnSync(process.execPath, [f.file('scripts/check-ui-baseline.js')], { encoding: 'utf8', timeout: 3000 });
  assert.equal(result.status, 1); assert.equal(result.stdout, ''); assert.match(result.stderr, /renderer\/ui-baseline\.json: invalid JSON/);
  assert(!result.stderr.includes('OWNED_PRIVATE_FIXTURE')); assert(!result.stderr.includes(f.dir));
});

const EXPECTED_SCENARIO_EVIDENCE = [
  'renderer/assets/client-checks/antigravity-approval.png',
  'renderer/assets/client-checks/antigravity-completed.png',
  'renderer/assets/client-checks/chatbox-chat.png',
  'renderer/assets/client-checks/chatbox-panel.png',
  'renderer/assets/client-checks/cherry-branch.png',
  'renderer/assets/client-checks/cherry-chat.png',
  'renderer/assets/client-checks/gemini-approval.png',
  'renderer/assets/client-checks/gemini-completed.png',
  'renderer/assets/scenario-logos/antigravity.png',
  'renderer/assets/scenario-logos/chatbox.png',
  'renderer/assets/scenario-logos/cherry-studio.png',
  'renderer/assets/scenario-logos/codex.png',
  'renderer/assets/scenario-logos/feishu.png',
  'renderer/assets/scenario-logos/gemini.png',
  'renderer/assets/scenario-logos/mcp.png',
  'renderer/assets/scenario-logos/wechat-kf.png',
  'renderer/assets/scenario-logos/wechat.png',
];
// Explicit literals remain independent from the mutable descriptor under test.
test('retains the latest formal baseline assets and exactly four A2UI files', () => {
 assert.equal(EXPECTED_LEGACY.length,155);assert.equal(EXPECTED_ADDITIONS.length,378);assert.equal(EXPECTED_FOOTER.length,4);
 assert.deepEqual([...Object.keys(approved.files)].sort(),[...EXPECTED_1039,...EXPECTED_FOOTER,...EXPECTED_LEGACY,...EXPECTED_ADDITIONS,...EXPECTED_A2UI,...EXPECTED_SCENARIO_EVIDENCE,'renderer/openbot-bot-workbench-pane.js','renderer/openbot-bot-workbench-pane.css','renderer/openbot-app-rpa.js','renderer/openbot-app-rpa.css','renderer/openbot-session-health.css','renderer/openbot-session-health.js','renderer/openbot-mcp-activity.js','renderer/openbot-buttons.css','renderer/openbot-grokbot-sync.js','renderer/openbot-right-pane-v2.css','renderer/openbot-session-context-drag.js'].sort());
});
for (const file of EXPECTED_A2UI) test('rejects changed A2UI asset: ' + file, t => {
  const f = fixture(t); fs.appendFileSync(f.file(file), '\nchanged');
  rejected(f.source, file, 'UI_BASELINE_CHANGED');
});
for(const file of EXPECTED_FOOTER)test('rejects changed footer asset: '+file,t=>{
 const f=fixture(t);fs.appendFileSync(f.file(file),Buffer.from([0,1,2]));rejected(f.source,file,'UI_BASELINE_CHANGED');
});
for(const file of EXPECTED_ADDITIONS)test('rejects changed addition: '+file,t=>{
 const f=fixture(t);fs.appendFileSync(f.file(file),Buffer.from([0,1,2]));rejected(f.source,file,'UI_BASELINE_CHANGED');
});
test('new-list removal, escaped addition and recomputed remaining hashes do not shrink the independent allowlist',t=>{
 const f=fixture(t);f.changeDescriptor(v=>{delete v.files['renderer/game-room-viewer.html'];});rejected(f.source,descriptorPath);
 f.changeDescriptor(v=>{v.files['../outside']='a'.repeat(64);});rejected(f.source,descriptorPath);
});
test('rejects symlink in a newly protected vendor directory',t=>{
 const f=fixture(t),outside=path.join(f.dir,'vendor-outside');fs.renameSync(f.file('vendor'),outside);fs.symlinkSync(outside,f.file('vendor'),'dir');
 const first=EXPECTED_ADDITIONS.find(n=>n.startsWith('vendor/'));rejected(f.source,first);
});
test('external resource metadata is mandatory, exact and bounded before source reads',t=>{
 const f=fixture(t),initial=fs.readFileSync(f.file(descriptorPath));
 for(const mutate of [v=>{delete v.externalResources;},v=>{v.externalResources=null;},v=>{v.externalResources.extra=true;},v=>{v.externalResources.file='../outside';},v=>{v.externalResources.tags=0;},v=>{v.externalResources.tags=513;},v=>{v.externalResources.sha256='bad';}]){
 fs.writeFileSync(f.file(descriptorPath),initial);f.changeDescriptor(mutate);rejected(f.source,descriptorPath);
 }
});
test('descriptor still rejects more than65536 bytes',t=>{
 const f=fixture(t);fs.writeFileSync(f.file(descriptorPath),Buffer.alloc(65537,32));rejected(f.source,descriptorPath);
});
test('source tags cannot be removed/reordered/duplicated/redirected or attribute-modified',t=>{
 const f=fixture(t),file=f.file('renderer/index.html'),html=fs.readFileSync(file,'utf8');
 const links=Array.from(html.matchAll(/<link\b[^>]*>/gi),m=>m[0]);
 const scripts=Array.from(html.matchAll(/<script\b[^>]*\bsrc\s*=\s*(?:"[^"]*"|'[^']*')[^>]*>/gi),m=>m[0]);
 for(const tags of [links,scripts]){
 assert(tags.length>1);const [a,b]=tags;
 for(const changed of [html.replace(a,''),html.replace(a,a+a),html.replace(a,'MARKER').replace(b,a).replace('MARKER',b),html.replace(a,a.replace('>',' data-owned="change">')),html.replace(a,a.replace(/(?:src|href)="[^"]*"/,'src="https://example.invalid/payload.js"'))]){
 fs.writeFileSync(file,changed);rejected(f.source,'renderer/index.html','UI_BASELINE_CHANGED');
 }
 }
 for(const added of ['<script src=unquoted.js></script>','<script src=""></script>','<script src></script>']){
 fs.writeFileSync(file,html+added);rejected(f.source,'renderer/index.html','UI_BASELINE_CHANGED');
 }
});
test('guard CLI has no switch, path argument or environment bypass',t=>{
 const f=fixture(t);fs.mkdirSync(f.file('scripts'));fs.copyFileSync(path.join(root,'scripts/check-ui-baseline.js'),f.file('scripts/check-ui-baseline.js'));
 for(const args of [['--skip'],['--update'],['--root',root]]){
 const r=spawnSync(process.execPath,[f.file('scripts/check-ui-baseline.js'),...args],{encoding:'utf8'});assert.equal(r.status,1);assert.equal(r.stdout,'');assert(!r.stderr.includes(root));
 }
 fs.appendFileSync(f.file(EXPECTED_ADDITIONS[0]),'changed');const r=spawnSync(process.execPath,[f.file('scripts/check-ui-baseline.js')],{encoding:'utf8',env:{...process.env,OPENBOT_SKIP_UI_BASELINE:'1',OPENBOT_UI_BASELINE:'ignore'}});assert.equal(r.status,1);
});

for (const file of ["renderer/openbot-buttons.css","renderer/openbot-thread-workbench.css","renderer/openbot-session-execution.css","renderer/openbot-composer-style.js","renderer/openbot-session-health.css"]) {
  test("rejects changed session/workbench stylesheet: " + file, t => {
    const f = fixture(t); fs.appendFileSync(f.file(file), "\n/* unexpected style replacement */\n");
    rejected(f.source, file, "UI_BASELINE_CHANGED");
  });
}

test('changing an approved resource and its descriptor digest cannot approve new bytes', t => {
  const f = fixture(t), file = 'renderer/openbot-agent-brand.css';
  fs.appendFileSync(f.file(file), '\n/* replacement */\n');
  const digest = require('node:crypto').createHash('sha256').update(fs.readFileSync(f.file(file))).digest('hex');
  f.changeDescriptor(value => { value.files[file] = digest; });
  rejected(f.source, descriptorPath);
});

test('dynamic UI dependencies cannot be removed, changed or reordered', t => {
  const f = fixture(t), file = 'renderer/index.html', html = fs.readFileSync(f.file(file), 'utf8');
  const names = "'openbot-session-health.js', 'openbot-system-permissions.js'";
  for (const replacement of ["'openbot-session-health.js'", "'different.js'",
    "'openbot-system-permissions.js', 'openbot-session-health.js'"]) {
    const changed = html.replace(names, replacement);
    assert.notEqual(changed, html);
    fs.writeFileSync(f.file(file), changed);
    rejected(f.source, file, 'UI_BASELINE_CHANGED');
  }
});

test('all 37 newly registered 1.0.39 UI files (incl. HUD) are enforced', t => {
  assert.equal(EXPECTED_1039.length, 37);
  const f = fixture(t);
  for (const file of EXPECTED_1039) {
    const target = f.file(file), before = fs.readFileSync(target);
    fs.appendFileSync(target, Buffer.from([1, 2]));
    rejected(f.source, file, 'UI_BASELINE_CHANGED');
    fs.writeFileSync(target, before);
  }
  assert.deepEqual(checkUiBaseline(f.source), checkUiBaseline(root));
});
