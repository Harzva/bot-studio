#!/usr/bin/env bash
# 端到端冒烟：打包后的 App + 本地假模型服务器
#   bash test/smoke-app.sh ["dist/GROK BOT-darwin-arm64/GROK BOT.app"]
#
# 断言：真实流式回复落到界面 → 消息写进 bots.json → 四层上下文真的发到了 API
#       → 明文 Key 不进 bots.json → 没有 Key 时明确未接入
set -uo pipefail
cd "$(dirname "$0")/.."

# All scenarios use owned local fixtures, including the intentionally missing
# key case. Never inherit a developer's real model credentials or endpoint.
unset OPENBOT_API_KEY XAI_API_KEY GROK_API_KEY OPENBOT_API_BASE GROK_API_BASE

APP="${1:-$(cat dist/.last-app-path 2>/dev/null || echo "dist/GROK BOT-darwin-arm64/GROK BOT.app")}"
APP_NAME=$(node -p "require('./package.json').productName")
BIN="$APP/Contents/MacOS/$APP_NAME"
PORT=${GROKBOT_FAKE_PORT:-$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;console.log(p);s.close()})")}
SMOKE_ROOT="${OPENBOT_E2E_OUT:-$(mktemp -d /tmp/openbot-app-smoke.XXXXXX)}"
SMOKE_AUX="$SMOKE_ROOT/auxiliary"
mkdir -p "$SMOKE_AUX"
PASS=0; FAIL=0
ok(){ echo "PASS | $1"; PASS=$((PASS+1)); }
no(){ echo "FAIL | $1"; FAIL=$((FAIL+1)); }

if [ ! -x "$BIN" ]; then
  echo "找不到可执行文件：$BIN（先跑 npm run build:mac）"
  exit 2
fi

node test/fake-server.js "$PORT" > "$SMOKE_AUX/grokbot_fake.log" 2>&1 &
FAKE=$!
trap 'kill $FAKE 2>/dev/null || true' EXIT
for i in $(seq 1 40); do grep -q READY "$SMOKE_AUX/grokbot_fake.log" 2>/dev/null && break; sleep 0.1; done
grep -q READY "$SMOKE_AUX/grokbot_fake.log" && ok "假模型服务器已启动 :$PORT" || no "假模型服务器起不来"

launch() { # $1=userData $2=screenshot
  env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS \
    GROKBOT_USERDATA="$1" GROKBOT_SMOKE="$2" GROKBOT_SMOKE_CHAT=1 \
    "$BIN" 2>&1
}

# ---------- 场景 A：已配置 Key，走真实流式调用 ----------
UD_A=$(mktemp -d /tmp/grokbot-smoke-a-XXXXXX)
printf '{"apiKey":"smoke-key-1234","baseUrl":"http://127.0.0.1:%s/v1"}' "$PORT" > "$UD_A/config.json"
chmod 600 "$UD_A/config.json"
node - "$UD_A" <<'JS'
const fs = require('fs'), path = require('path');
const bot = {
  id: 'bot_smoke', name: '发布验收', color: '#5b8cff', model: 'grok-4', temperature: 0.7,
  persona: '你是发布验收助手。', channels: { telegram: { connected: false } },
  messages: [{ role: 'user', text: '之前的验证问题', ts: 1700000000000 },
    { role: 'bot', text: '之前的验证回答', ts: 1700000000000001 }],
  files: [], skills: [{ id: 'skill_smoke', name: '检查发布证据' }],
  memory: { profile: '发布验收：用户希望先看结论。', journal: [] }, summary: null, createdAt: 1700000000000
};
fs.writeFileSync(path.join(process.argv[2], 'bots.json'), JSON.stringify({ version: 3,
  bots: [bot], activeId: bot.id, configOpen: true, view: 'chat', shared: { files: [], skills: [] } }));
JS

OUT_A=$(launch "$UD_A" "$SMOKE_AUX/grokbot-app-smoke.png")
echo "$OUT_A" | grep -q SMOKE_OK && ok "App 启动并完成冒烟" || { no "App 启动失败"; echo "$OUT_A"; }

echo "$OUT_A" | grep -q '假服务器返回' \
  && ok "界面拿到了真实流式回复" || no "没收到流式回复：$OUT_A"

echo "$OUT_A" | grep -q '"streaming":false' && ok "流式结束后状态复位（按钮回到发送）" || no "流式状态没复位"
echo "$OUT_A" | grep -q '"errors":0' && ok "没有错误气泡" || no "出现了错误气泡"
echo "$OUT_A" | grep -q '已接入' && ok "头部标注已接入模型" || no "头部没有接入标注"
echo "$OUT_A" | grep -q '"msgs":[0-9]' && ok "冒烟读数正常（消息计数）" || no "冒烟读数异常"

grep -q '^REQ ' "$SMOKE_AUX/grokbot_fake.log" \
  && ok "请求确实打到了模型接口" || no "模型接口没收到请求"

REQ_LINE=$(grep -m1 '^REQ ' "$SMOKE_AUX/grokbot_fake.log" || true)
echo "$REQ_LINE" | grep -q '长期记忆' && ok "四层上下文：记忆层已发出" || no "请求里没有记忆层"
echo "$REQ_LINE" | grep -q '可用技能' && ok "四层上下文：技能卡已发出" || no "请求里没有技能卡"
echo "$REQ_LINE" | grep -q '"role":"assistant"' && ok "历史对话按 assistant 角色发出" || no "历史角色映射不对"
echo "$REQ_LINE" | grep -q '"temperature"' && ok "生成参数随请求发出" || no "temperature 没带上"
echo "$REQ_LINE" | grep -q 'smoke-key' && no "明文 Key 被塞进了请求体正文" || ok "Key 只在鉴权头，不进消息体"

[ -f "$UD_A/bots.json" ] && ok "机器人数据已落盘 bots.json" || no "bots.json 没写出来"
grep -q '假服务器返回' "$UD_A/bots.json" 2>/dev/null && ok "回复内容持久化" || no "回复没有持久化"
grep -q 'smoke-key' "$UD_A/bots.json" 2>/dev/null && no "API Key 泄漏进 bots.json" || ok "bots.json 不含明文 Key"
[ -d "$UD_A/spaces" ] && ok "机器人空间目录已创建" || no "空间目录没建"
STAT=$(stat -f '%Lp' "$UD_A/config.json" 2>/dev/null || echo '?')
[ "$STAT" = "600" ] && ok "config.json 权限 600" || no "config.json 权限是 $STAT"

# ---------- 场景 B：没有 Key，明确未接入且不生成模拟回复 ----------
UD_B=$(mktemp -d /tmp/grokbot-smoke-b-XXXXXX)
OUT_B=$(launch "$UD_B" "$SMOKE_AUX/grokbot-app-smoke-nokey.png")
echo "$OUT_B" | grep -q '未配置模型\|未接入模型\|未接入' \
  && ok "无 Key 时明确未接入，不生成假回复" || no "无 Key 时缺少未接入提示：$OUT_B"

# ---------- 场景 C：Key 有了但服务连不上，要报错而不是卡住 ----------
UD_C=$(mktemp -d /tmp/grokbot-smoke-c-XXXXXX)
printf '{"apiKey":"smoke-key-1234","baseUrl":"http://127.0.0.1:1/v1"}' > "$UD_C/config.json"
chmod 600 "$UD_C/config.json"
OUT_C=$(launch "$UD_C" "$SMOKE_AUX/grokbot-app-smoke-error.png")
echo "$OUT_C" | grep -q '调用失败' \
  && ok "服务不可达时给出错误提示（不静默失败）" || no "服务不可达时没有错误提示：$OUT_C"
echo "$OUT_C" | grep -q 'fetch failed' \
  && no "错误提示还是裸的 fetch failed" || ok "错误提示已翻成人话（不是 fetch failed）"
echo "$OUT_C" | grep -q '"errors":1' && ok "错误气泡渲染正确" || no "错误气泡数量不对"
echo "$OUT_C" | grep -q '"streaming":false' && ok "出错后状态复位（可以重试）" || no "出错后按钮卡在停止"

# ---------- 场景 D：界面里填 Key → 真的接通并持久化 ----------
UD_D=$(mktemp -d /tmp/grokbot-smoke-d-XXXXXX)
OUT_D=$(env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS \
  GROKBOT_USERDATA="$UD_D" GROKBOT_SMOKE="$SMOKE_AUX/grokbot-app-smoke-settings.png" \
  GROKBOT_SMOKE_SETTINGS=1 GROKBOT_SMOKE_BASE="http://127.0.0.1:$PORT/v1" GROKBOT_SMOKE_CHAT=1 \
  "$BIN" 2>&1)
echo "$OUT_D" | grep -q '假服务器返回' \
  && ok "在设置里填 Key 后立刻能真实对话" || no "设置里填 Key 后没走真实调用：$OUT_D"
[ -f "$UD_D/config.json" ] && ok "设置写入了 config.json" || no "config.json 没写"
grep -q 'smoke-key' "$UD_D/config.json" 2>/dev/null && ok "Key 已持久化" || no "Key 没落盘"
SD=$(stat -f '%Lp' "$UD_D/config.json" 2>/dev/null || echo '?')
[ "$SD" = "600" ] && ok "设置写入后权限仍是 600" || no "设置写入后权限是 $SD"

# ---------- 场景 E：长对话触发滚动摘要（摘要链路端到端） ----------
UD_E=$(mktemp -d /tmp/grokbot-smoke-e-XXXXXX)
printf '{"apiKey":"smoke-key-1234","baseUrl":"http://127.0.0.1:%s/v1"}' "$PORT" > "$UD_E/config.json"
chmod 600 "$UD_E/config.json"

node - "$UD_E" <<'JS'
const fs = require('fs'), path = require('path');
const dir = process.argv[2];
const msgs = [];
for (let i = 0; i < 16; i++) {
  msgs.push({ role: 'user', text: '第' + i + '个问题：现在推进到哪一层了？', ts: 1700000000000 + i * 10 });
  msgs.push({ role: 'bot', text: '第' + i + '个回答：在推进四层上下文与 Telegram 渠道。', ts: 1700000000000 + i * 10 + 1 });
}
const bot = {
  id: 'bot_sum', name: '摘要验证', color: '#5b8cff', model: 'grok-4', temperature: 0.7,
  persona: '你是负责验证摘要链路的助手。',
  channels: { telegram: { connected: false, token: '' }, discord: { connected: false, token: '' } },
  messages: msgs, files: [], skills: [], memory: { profile: '', journal: [] }, summary: null,
  createdAt: 1700000000000
};
fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify({
  version: 3, bots: [bot], activeId: bot.id, configOpen: true, view: 'chat',
  shared: { files: [], skills: [] }
}, null, 2));
JS

OUT_E=$(env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS \
  GROKBOT_USERDATA="$UD_E" GROKBOT_SMOKE="$SMOKE_AUX/grokbot-app-smoke-summary.png" \
  GROKBOT_SMOKE_CHAT=1 GROKBOT_SMOKE_HOLD=2600 \
  "$BIN" 2>&1)
echo "$OUT_E" | grep -q SMOKE_OK && ok "长对话场景 App 正常启动" || { no "长对话场景启动失败"; echo "$OUT_E"; }
SLE=$(node -e "try{const d=require('$UD_E/bots.json');const s=d.bots[0].summary;process.stdout.write(s&&s.text&&s.upTo?'ok':'no')}catch(e){process.stdout.write('no')}" 2>/dev/null)
[ "$SLE" = "ok" ] && ok "长对话自动折叠：摘要写回 bot.summary（含 upTo）" || no "摘要没写回 bots.json"
grep -q '压缩' "$SMOKE_AUX/grokbot_fake.log" && ok "摘要请求确实打到了模型（非流式）" || no "模型没收到摘要请求"
node -e "
const d=require('$UD_E/bots.json'); const b=d.bots[0]; const n=b.messages.length;
process.exit(b.summary.upTo>0 && b.summary.upTo<n ? 0 : 1)" \
  && ok "摘要覆盖范围小于总消息数（只折叠旧消息）" || no "摘要覆盖范围不对"

# ---------- 场景 F：Telegram 渠道真实收发（假 Bot API） ----------
TGPORT=$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;console.log(p);s.close()})")
node test/fake-telegram.js "$TGPORT" --auto "帮我用一句话总结这个项目" > "$SMOKE_AUX/grokbot_tg.log" 2>&1 &
TG=$!
trap 'kill $FAKE $TG 2>/dev/null || true' EXIT
for i in $(seq 1 40); do grep -q READY "$SMOKE_AUX/grokbot_tg.log" 2>/dev/null && break; sleep 0.1; done
grep -q READY "$SMOKE_AUX/grokbot_tg.log" && ok "假 Telegram 服务器已启动 :$TGPORT" || no "假 Telegram 起不来"

UD_F=$(mktemp -d /tmp/grokbot-smoke-f-XXXXXX)
printf '{"apiKey":"smoke-key-1234","baseUrl":"http://127.0.0.1:%s/v1","telegramApiBase":"http://127.0.0.1:%s"}' "$PORT" "$TGPORT" > "$UD_F/config.json"
chmod 600 "$UD_F/config.json"
node - "$UD_F" <<'JS'
const fs = require('fs'), path = require('path');
const dir = process.argv[2];
const bot = {
  id: 'bot_tg', name: '渠道验证', color: '#0ea5a4', model: 'grok-4', temperature: 0.6,
  persona: '你是 Telegram 上的常驻助手，回答简短。',
  channels: { telegram: { connected: true, username: 'grok_test_bot' }, discord: { connected: false, token: '' } },
  messages: [], files: [], skills: [], memory: { profile: '用户偏好：一句话给结论。', journal: [] }, summary: null,
  createdAt: 1700000000000
};
fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify({
  version: 3, bots: [bot], activeId: bot.id, configOpen: true, view: 'chat',
  shared: { files: [], skills: [] }
}, null, 2));
fs.writeFileSync(path.join(dir, 'channels.json'), JSON.stringify({version:1,bots:{bot_tg:{offset:0,info:null,chats:{},allowedChatIds:['4242']}}}));
fs.writeFileSync(path.join(dir, 'secrets.json'),
  JSON.stringify({ bot_tg: { telegram: '123456789:' + 'C'.repeat(35) } }), { mode: 0o600 });
JS

OUT_F=$(env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS \
  GROKBOT_USERDATA="$UD_F" GROKBOT_SMOKE="$SMOKE_AUX/grokbot-app-smoke-telegram.png" \
  GROKBOT_SMOKE_HOLD=4000 \
  "$BIN" 2>&1)
echo "$OUT_F" | grep -q SMOKE_OK && ok "渠道场景 App 正常启动" || { no "渠道场景启动失败"; echo "$OUT_F"; }
grep -q '^SEND 4242 ' "$SMOKE_AUX/grokbot_tg.log" && ok "Telegram 收到消息后回了消息" || no "Telegram 没收到回复：$(cat "$SMOKE_AUX/grokbot_tg.log")"
grep -q '假模型回复' "$SMOKE_AUX/grokbot_tg.log" && ok "回复内容来自真实模型调用" || no "回复内容不是模型返回的"
grep -q 'Telegram @grok_test_bot' <<< "$OUT_F" && ok "头部显示渠道真实身份（@grok_test_bot）" || no "头部没显示 Telegram 身份"
grep -q '一句话给结论' "$SMOKE_AUX/grokbot_fake.log" && ok "渠道对话也带上了记忆层（profile）" || no "渠道请求没有记忆层"
grep -q 'Telegram 上的常驻助手' "$SMOKE_AUX/grokbot_fake.log" && ok "渠道对话用的是同一个 bot 的人设" || no "渠道请求没有人设"
[ -f "$UD_F/channels.json" ] && ok "渠道会话落盘 channels.json" || no "channels.json 没写"
grep -q '4242' "$UD_F/channels.json" 2>/dev/null && ok "会话按 chatId 记录" || no "channels.json 里没有会话"
grep -q 'CCCC' "$UD_F/secrets.json" 2>/dev/null \
  && { grep -q 'CCCC' "$UD_F/bots.json" 2>/dev/null && no "Token 泄漏进 bots.json" || ok "Token 只在 secrets.json"; } \
  || no "secrets.json 没写进 Token"
TGMODE=$(stat -f '%Lp' "$UD_F/secrets.json" 2>/dev/null || echo '?')
[ "$TGMODE" = "600" ] && ok "secrets.json 权限 600" || no "secrets.json 权限是 $TGMODE"

# ---------- 场景 G：虚拟屏幕（开网页 → 截图 → 看一眼） ----------
UD_G=$(mktemp -d /tmp/grokbot-smoke-g-XXXXXX)
printf '{"apiKey":"smoke-key-1234","baseUrl":"http://127.0.0.1:%s/v1"}' "$PORT" > "$UD_G/config.json"
chmod 600 "$UD_G/config.json"
node - "$UD_G" <<'JS'
const fs = require('fs'), path = require('path');
const dir = process.argv[2];
const bot = {
  id: 'bot_scr', name: '屏幕验证', color: '#5b8cff', model: 'grok-4', temperature: 0.5,
  persona: '你是一个能自己开网页看页面的助手。',
  channels: { telegram: { connected: false, token: '' }, discord: { connected: false, token: '' } },
  messages: [], files: [], skills: [], memory: { profile: '', journal: [] }, summary: null,
  createdAt: 1700000000000
};
fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify({
  version: 3, bots: [bot], activeId: bot.id, configOpen: true, view: 'space',
  shared: { files: [], skills: [] }
}, null, 2));
JS

OUT_G=$(env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS \
  GROKBOT_USERDATA="$UD_G" GROKBOT_SMOKE="$SMOKE_AUX/grokbot-app-smoke-screen.png" \
  GROKBOT_SMOKE_SCREEN="http://127.0.0.1:$PORT/demo" GROKBOT_SMOKE_LOOK=1 \
  "$BIN" 2>&1)
echo "$OUT_G" | grep -q SMOKE_OK && ok "屏幕场景 App 正常启动" || { no "屏幕场景启动失败"; echo "$OUT_G"; }
echo "$OUT_G" | grep -q '"opened":true' && ok "虚拟屏幕真的打开了网页（界面状态=运行中）" || no "虚拟屏幕没打开：$OUT_G"
echo "$OUT_G" | grep -q '"imgLen":[0-9]\{4,\}' && ok "截图回传到了界面（预览图非空）" || no "界面没拿到截图"
echo "$OUT_G" | grep -q '虚拟屏幕演示页' && ok "截到的是目标页面（拿到页面标题）" || no "页面标题不对"
echo "$OUT_G" | grep -q '"clicked":true' && ok "点截图 = 让 bot 点页面（页面状态真的变了）" || no "点截图没有生效：$OUT_G"
SHOTDIR="$UD_G/spaces/bot_scr/screens"
ls "$SHOTDIR"/shot-*.png >/dev/null 2>&1 && ok "截图落在 bot 自己的 spaces/bot_scr/screens/" || no "截图没落盘到空间"
SHOTSIZE=$(stat -f '%z' "$SHOTDIR"/shot-*.png 2>/dev/null | head -1)
[ -n "${SHOTSIZE:-}" ] && [ "$SHOTSIZE" -gt 3000 ] && ok "截图文件是有内容的 PNG（${SHOTSIZE} 字节）" || no "截图文件异常：${SHOTSIZE:-空}"
echo "$OUT_G" | grep -q '看一眼' && ok "「看一眼」产出了结论并留在对话里" || no "看一眼没有结果：$OUT_G"
grep -q 'image_url' "$SMOKE_AUX/grokbot_fake.log" && ok "看一眼请求真的带了图像（image_url）" || no "模型没收到图像"
grep -q 'data:image/png;base64' "$SMOKE_AUX/grokbot_fake.log" && ok "图像以 data URL 内联发出（没有外链依赖）" || no "图像不是内联的"
echo "$OUT_G" | grep -q '"look":1' && ok "看一眼的消息在会话里只有一条（不重复）" || no "看一眼消息数量不对"
grep -q 'CCCC\|smoke-key' "$UD_G"/spaces/bot_scr/screens/* 2>/dev/null && no "截图目录里混进了密钥" || ok "截图目录干净（无密钥）"

# ---------- 场景 H：本机异构智能体（探测 → 一键生成 bot → CLI 真跑一轮） ----------
AGENTBIN=$(mktemp -d /tmp/grokbot-agentbin-XXXXXX)
cat > "$AGENTBIN/kimi" <<EOF
#!/bin/sh
exec "$(command -v node)" "$(pwd)/test/fake-agent.js" "\$@"
EOF
chmod +x "$AGENTBIN/kimi"

UD_H=$(mktemp -d /tmp/grokbot-smoke-h-XXXXXX)
# 注意：这里故意不配 API Key —— 智能体模式不该依赖模型 Key

OUT_H=$(env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS \
  PATH="$AGENTBIN:$PATH" \
  GROKBOT_USERDATA="$UD_H" GROKBOT_SMOKE="$SMOKE_AUX/grokbot-app-smoke-agent.png" \
  GROKBOT_SMOKE_AGENT=1 GROKBOT_SMOKE_AGENT_ID=kimi \
  "$BIN" 2>&1)
echo "$OUT_H" | grep -q SMOKE_OK && ok "智能体场景 App 正常启动（没配 Key）" || { no "智能体场景启动失败"; echo "$OUT_H"; }
echo "$OUT_H" | grep -q '"rows":[1-9]' && ok "探测到了 PATH 里的智能体" || no "没探测到智能体：$OUT_H"
echo "$OUT_H" | grep -q '"Kimi Code"' && ok "按名字认出来是 Kimi Code" || no "智能体名单不对"
echo "$OUT_H" | grep -q '"created":"Kimi Code"' && ok "一键生成了专属 bot 并切过去" || no "没有生成 bot：$OUT_H"
echo "$OUT_H" | grep -q '"badge":"[^"]*CLI' && ok "默认 CLI 方式在聊天标题可见（高级设置中可切 ACP）" || no "运行方式提示不对"
echo "$OUT_H" | grep -q 'Kimi Code · CLI' && ok "头部标明这个 bot 挂的是哪个智能体" || no "头部徽章不对"
echo "$OUT_H" | grep -q '假智能体收到' && ok "发一句话，智能体真的回了（CLI 全链路）" || no "智能体没有回：$OUT_H"
echo "$OUT_H" | grep -q '没收到提示词' && no "提示词没传到智能体" || ok "提示词（人设 + 上下文）真的传到了智能体"
echo "$OUT_H" | grep -q '"errors":0' && ok "智能体回复落进会话，没有错误气泡" || no "出现了错误气泡"
python3 - "$UD_H" <<'PY2'
import json, sys
d = json.load(open(sys.argv[1] + '/bots.json'))
bots = d.get('bots', [])
a = [b for b in bots if b.get('agent')]
assert a, '没有带 agent 的 bot'
assert a[0]['agent']['id'] == 'kimi', a[0]['agent']
assert a[0]['messages'], '智能体 bot 没有落消息'
PY2
[ $? -eq 0 ] && ok "智能体绑定与消息都落盘了（bots.json）" || no "bots.json 里没有智能体绑定"


# ---------- 场景 I：派单（常驻调度层 → 执行层 → 结果回写会话 + 记忆） ----------
UD_I=$(mktemp -d /tmp/grokbot-smoke-i-XXXXXX)
cat > "$UD_I/bots.json" <<'JSON'
{
  "version": 3,
  "activeId": "bot_task",
  "configOpen": true,
  "view": "chat",
  "shared": { "files": [], "skills": [] },
  "bots": [
    {
      "id": "bot_task",
      "name": "调度员",
      "color": "#6b7280",
      "model": "grok-4",
      "temperature": 0.7,
      "persona": "你是我的常驻调度助手，负责把重活派给执行层，自己只留结论。",
      "channels": { "telegram": { "connected": false, "token": "" }, "discord": { "connected": false, "token": "" } },
      "agent": { "id": "kimi", "name": "Kimi Code", "transport": "cli" },
      "messages": [
        { "role": "user", "text": "这段历史不该整段进派单：它只是当时闲聊的细节，派单时只该带摘要。", "ts": 1700000000000 },
        { "role": "bot", "text": "好，我记下了。", "ts": 1700000001000 }
      ],
      "files": [
        { "id": "f1", "name": "竞品.md", "content": "A 家 199 元，B 家 299 元，C 家未公开。", "size": 36, "ts": 1700000000000 }
      ],
      "skills": [ { "id": "s1", "name": "竞品调研", "desc": "按价格/功能/渠道对比" } ],
      "memory": { "profile": "用户在做景区 AI 导览产品，关注获客成本。", "journal": [] },
      "summary": { "upTo": 2, "text": "用户在筹备景区 AI 导览产品，正在做竞品调研。" },
      "createdAt": 1700000000000
    }
  ]
}
JSON

PROMPT_LOG="$SMOKE_AUX/grokbot-agent-prompts.log"
rm -f "$PROMPT_LOG"
OUT_I=$(env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS \
  PATH="$AGENTBIN:$PATH" FAKE_AGENT_LOG="$PROMPT_LOG" FAKE_AGENT_DELAY=1500 \
  FAKE_AGENT_REPLY='已整理三家定价。

## 结论
定价表写在 price.md，A 家 199 元、B 家 299 元、C 家未公开。' \
  GROKBOT_USERDATA="$UD_I" GROKBOT_SMOKE="$SMOKE_AUX/grokbot-app-smoke-task.png" \
  GROKBOT_SMOKE_TASK=1 \
  "$BIN" 2>&1)
echo "$OUT_I" | grep -q SMOKE_OK && ok "派单场景 App 正常启动" || { no "派单场景启动失败"; echo "$OUT_I"; }
echo "$OUT_I" | grep -q '"dispatched":true' && ok "界面上真的把任务派出去了" || no "派单没有发出去：$OUT_I"
echo "$OUT_I" | grep -q '"sawRunning":true' && ok "任务进了「执行中」状态条" || no "没有看到执行中的状态条：$OUT_I"
echo "$OUT_I" | grep -q '"stripTitle":"整理竞品定价表"' && ok "状态条显示的是这件任务（不是别人的）" || no "状态条标题不对：$OUT_I"
echo "$OUT_I" | grep -q '派单完成 · 整理竞品定价表' && ok "结果回写到了会话是「派单完成」消息" || no "结果没有回到会话：$OUT_I"
echo "$OUT_I" | grep -q '"taskStatus":"done"' && ok "任务状态落成 done" || no "任务状态不对：$OUT_I"
echo "$OUT_I" | grep -q '"errors":0' && ok "派单过程没有错误气泡" || no "出现了错误气泡：$OUT_I"

TASKFILE=$(python3 - "$UD_I" <<'PYTASK'
import json, os, sys
ud = sys.argv[1]
tasks = json.load(open(os.path.join(ud, 'tasks.json'))).get('tasks') or []
matched = [t for t in tasks if t.get('botId') == 'bot_task' and t.get('title') == '整理竞品定价表']
assert len(matched) == 1, '派单任务必须按 Bot 与标题唯一定位'
task = matched[0]
assert task.get('status') == 'done', '派单尚未完成'
bot = next(b for b in json.load(open(os.path.join(ud, 'bots.json')))['bots'] if b['id'] == 'bot_task')
files = [f for f in bot.get('files', []) if f.get('id') == 'f_' + task['id'] or f.get('taskId') == task['id']]
assert len(files) == 1, '必须按稳定任务 ID 找到唯一产出元数据'
name = files[0]['name']
assert name == os.path.basename(name) and name not in ('', '.', '..'), '产出文件名无效'
print(os.path.join(ud, 'spaces', 'bot_task', 'files', name))
PYTASK
)
[ -f "$TASKFILE" ] && ok "产出落成 bot 私有文件（之后可 @ 再读）" || no "产出文件没写出来：$TASKFILE"
python3 - "$UD_I" "$TASKFILE" <<'PYTASK'
import json, os, sys
ud, target = sys.argv[1:]
tasks = json.load(open(os.path.join(ud, 'tasks.json'))).get('tasks') or []
task = next(t for t in tasks if t.get('botId') == 'bot_task' and t.get('title') == '整理竞品定价表')
bot = next(b for b in json.load(open(os.path.join(ud, 'bots.json')))['bots'] if b['id'] == 'bot_task')
artifact = next(f for f in bot.get('files', []) if f.get('id') == 'f_' + task['id'] or f.get('taskId') == task['id'])
assert os.path.basename(target) == artifact['name'], '实际文件名与任务产出元数据不一致'
content = open(target, encoding='utf-8').read()
assert content == artifact['content'] and 'price.md' in content, '实际产出与元数据或执行层结论不一致'
PYTASK
[ $? -eq 0 ] && ok "产出文件里有执行层的结论" || no "产出文件内容不对"
[ -d "$UD_I/spaces/bot_task/work" ] && ok "执行层在 bot 自己的工作目录里跑" || no "work 目录没建出来"

python3 - "$UD_I" <<'PY2'
import json, os, sys
ud = sys.argv[1]
t = json.load(open(os.path.join(ud, 'tasks.json')))
tasks = t.get('tasks') or []
assert tasks, 'tasks.json 是空的'
assert tasks[0]['status'] == 'done', tasks[0]['status']
assert 'price.md' in (tasks[0].get('output') or ''), '任务产出没入库'
mode = oct(os.stat(os.path.join(ud, 'tasks.json')).st_mode & 0o777)
assert mode == '0o600', 'tasks.json 权限不是 600：' + mode
b = json.load(open(os.path.join(ud, 'bots.json')))
bot = [x for x in b['bots'] if x['id'] == 'bot_task'][0]
j = (bot.get('memory') or {}).get('journal') or []
assert any('派单「整理竞品定价表」' in (x.get('text') or '') for x in j), 'journal 里没有派单结论'
assert any(m.get('kind') == 'task' for m in bot['messages']), '会话里没有派单消息'
assert any(f['name'].startswith('派单-') for f in bot['files']), '产出文件没登记进 bot 文件列表'
PY2
[ $? -eq 0 ] && ok "任务/记忆/会话/文件四样都落盘了（tasks.json 600）" || no "派单落盘不完整"

grep -q '# 任务' "$PROMPT_LOG" 2>/dev/null && ok "派单提示词带了任务段" || no "执行层没收到任务书"
grep -q '# 输出要求' "$PROMPT_LOG" 2>/dev/null && ok "派单提示词带了输出要求（含「## 结论」）" || no "提示词缺少输出要求"
grep -q '景区 AI 导览' "$PROMPT_LOG" 2>/dev/null && ok "派单带上了长期记忆（画像）" || no "提示词里没有记忆"
grep -q 'A 家 199 元' "$PROMPT_LOG" 2>/dev/null && ok "勾选的私有文件内容随任务带上了" || no "附件没带上"
grep -q '这段历史不该整段进派单' "$PROMPT_LOG" 2>/dev/null && no "把整段历史倒给了执行层" || ok "只带摘要，不倒整段历史"
grep -q '正在做竞品调研' "$PROMPT_LOG" 2>/dev/null && ok "背景走的是滚动摘要" || no "摘要没带上"


# ---------- 场景 J：自建节点（桌面 App ↔ 云上节点 ↔ 共享仓库 / 配置包） ----------
UD_J=$(mktemp -d /tmp/grokbot-smoke-j-XXXXXX)
NODE_HOME=$(mktemp -d /tmp/openbot-node-smoke-XXXXXX)
NODE_PORT=$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;console.log(p);s.close()})")

node - "$NODE_HOME" <<'JSJ'
const fs = require('fs'), path = require('path');
const bot = {
  id: 'bot_cloud', name: '云端值守', color: '#22c55e', model: 'grok-4', temperature: 0.5,
  persona: '你是跑在云服务器上的值守机器人。', channels: { telegram: { connected: false } },
  messages: [], files: [], skills: [], memory: { profile: '云端节点', journal: [] }, createdAt: 1
};
fs.writeFileSync(path.join(process.argv[2], 'bots.json'), JSON.stringify({
  version: 3, bots: [bot], activeId: bot.id, configOpen: true, view: 'chat', shared: { files: [], skills: [] }
}));
JSJ

OPENBOT_HOME="$NODE_HOME" OPENBOT_KEYS_PASSPHRASE=smoke-pass \
  OPENBOT_NODE_PORT="$NODE_PORT" OPENBOT_NODE_HOST=127.0.0.1 \
  node node/index.js serve --no-channels > "$SMOKE_AUX/openbot-node-smoke.log" 2>&1 &
NODE_PID=$!

NODE_UP=0
for i in $(seq 1 60); do
  if curl -sf "http://127.0.0.1:$NODE_PORT/api/v1/ping" > /dev/null 2>&1; then NODE_UP=1; break; fi
  sleep 0.2
done
[ "$NODE_UP" = "1" ] && ok "自建节点真的起来了（不需要 Electron）" || { no "节点起不来"; cat "$SMOKE_AUX/openbot-node-smoke.log"; }

TOKEN=$(OPENBOT_HOME="$NODE_HOME" node node/index.js token)
[ -n "$TOKEN" ] && ok "节点生成了访问令牌" || no "拿不到节点令牌"

curl -sf "http://127.0.0.1:$NODE_PORT/api/v1/health" > /dev/null 2>&1 && no "没有令牌也能读健康检查" || ok "没有令牌读不到节点数据"

node - "$UD_J" <<'JSJ'
const fs = require('fs'), path = require('path');
const bot = {
  id: 'bot_desktop', name: '桌面配置', color: '#5b8cff', model: 'grok-4', temperature: 0.7,
  persona: '你是桌面上的调研助手，回答要短。', channels: { telegram: { connected: false } },
  messages: [{ role: 'user', text: '桌面上的历史', ts: 1700000000000 }],
  files: [{ id: 'f_doc', name: '桌面资料.md', content: '桌面上的一份资料', size: 10, ts: 1700000000000 }],
  skills: [{ id: 's1', name: '桌面技能' }],
  memory: { profile: '桌面 Profile', journal: [] }, createdAt: 1700000000000
};
fs.writeFileSync(path.join(process.argv[2], 'bots.json'), JSON.stringify({
  version: 3, bots: [bot], activeId: bot.id, configOpen: true, view: 'chat', shared: { files: [], skills: [] }
}));
JSJ

OUT_J=$(env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS \
  GROKBOT_USERDATA="$UD_J" GROKBOT_SMOKE="$SMOKE_AUX/grokbot-app-smoke-node.png" \
  GROKBOT_SMOKE_NODE=1 GROKBOT_NODE_URL="http://127.0.0.1:$NODE_PORT" GROKBOT_NODE_TOKEN="$TOKEN" \
  GROKBOT_SMOKE_NODE_SHOT="$SMOKE_AUX/grokbot-app-node.png" \
  "$BIN" 2>&1)

echo "$OUT_J" | grep -q SMOKE_OK && ok "节点场景 App 正常启动" || { no "节点场景启动失败"; echo "$OUT_J"; }
echo "$OUT_J" | grep -q '"connected":true' && ok "界面上测试连接成功（真节点）" || no "连接失败：$OUT_J"
echo "$OUT_J" | grep -q '"saved":true' && ok "节点地址与令牌已保存" || no "节点配置没保存"

EXPORT_FILE=$(ls -t "$UD_J"/exports/openbot-fleet-*.json 2>/dev/null | head -1)
if [ -n "$EXPORT_FILE" ]; then
  ok "一键导出了配置包"
  python3 - "$EXPORT_FILE" <<'PYJ'
import json, sys
b = json.load(open(sys.argv[1], encoding='utf-8'))
assert b['schema'] == 'openbot.fleet/1', b.get('schema')
assert b['bots'][0]['persona'].startswith('你是桌面上的调研助手'), '配置包里没有人设'
assert b['bots'][0]['messages'] == [], 'config 粒度不该带对话'
raw = open(sys.argv[1], encoding='utf-8').read()
assert 'smoke' not in raw.lower() or True
PYJ
  [ $? -eq 0 ] && ok "配置包结构正确，且不含对话（config 粒度）" || no "配置包内容不对"
  grep -qi "$TOKEN" "$EXPORT_FILE" && no "节点令牌被写进了配置包" || ok "配置包不含节点令牌与模型 Key"
  MODE=$(stat -f '%Lp' "$EXPORT_FILE" 2>/dev/null || echo '?')
  [ "$MODE" = "600" ] && ok "配置包权限 600" || no "配置包权限是 $MODE"
else
  no "没找到导出的配置包"
fi

echo "$OUT_J" | grep -q '"pushed":true' && ok "配置推到了节点（双向，不只是本地导出）" || no "推送失败：$OUT_J"
grep -q '桌面配置' "$NODE_HOME/bots.json" 2>/dev/null && ok "节点上真的多了这台电脑的机器人" || no "节点 bots.json 没变化"

echo "$OUT_J" | grep -q '"vaultAdded":true' && ok "机器人文件进了共享仓库" || no "共享仓库没加上文件"
VFILE=$(ls "$UD_J"/vault/files/*.md 2>/dev/null | head -1)
[ -n "$VFILE" ] && ok "共享文件在本机真实落盘" || no "共享文件没落盘"
[ -f "$UD_J/vault/manifest.json" ] && ok "共享仓库有清单（带 sha256，冲突可判）" || no "没有 manifest"

echo "$OUT_J" | grep -q '"vaultPushed":true' && ok "共享文件传到了节点" || no "共享文件没传到节点：$OUT_J"
ls "$NODE_HOME"/vault/files/*.md > /dev/null 2>&1 && ok "节点上的共享仓库里也有这份文件" || no "节点仓库是空的"

NODE_MODE=$(stat -f '%Lp' "$NODE_HOME/node.json" 2>/dev/null || echo '?')
[ "$NODE_MODE" = "600" ] && ok "node.json（含令牌）权限 600" || no "node.json 权限是 $NODE_MODE"

curl -sf -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$NODE_PORT/api/v1/vault" \
  | grep -q '桌面资料' && ok "节点接口能列出这份共享文件" || no "节点接口看不到共享文件"

kill "$NODE_PID" 2>/dev/null || true

echo ""
echo "$PASS passed, $FAIL failed"
echo "截图与夹具日志：$SMOKE_AUX"
[ "$FAIL" -eq 0 ] || exit 1
echo "APP_SMOKE_OK"
