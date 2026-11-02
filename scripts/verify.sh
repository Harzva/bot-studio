#!/usr/bin/env bash
# 一条命令跑完本地闸门：语法 → 单测 → 浏览器冒烟 →（可选）打包 App 冒烟
#
#   bash scripts/verify.sh              # 语法 + 单测 + 浏览器冒烟
#   bash scripts/verify.sh --with-app   # 再用 dist/.last-app-path 的产物跑打包 App 冒烟
#
# 设计口径：这是回归闸门，不是发布闸门。发布仍走 scripts/release-check.js（核对源码指纹）。
# 收集各步结果，任何失败均以非零退出；不会把缺失 App 算作通过。
set -uo pipefail
cd "$(dirname "$0")/.."

WITH_APP=0
case "${1:-}" in
  '') ;;
  --with-app) WITH_APP=1 ;;
  *) echo "用法：bash scripts/verify.sh [--with-app]"; exit 2 ;;
esac
if [ "$WITH_APP" = "1" ] && [ ! -f dist/.last-app-path ]; then
  echo "缺少打包 App：请先运行 npm run build:mac。"; exit 2
fi

STEP=0; FAILED=()
step() { STEP=$((STEP+1)); printf '\n[%d] %s\n' "$STEP" "$1"; }
keep() { if [ "$1" -ne 0 ]; then FAILED+=("$2"); fi; }

step "语法检查（main/preload/src/node/test/scripts）"
bad=0
for f in main.js preload.js src/*.js node/*.js test/*.js scripts/*.js; do
  node --check "$f" >/dev/null 2>&1 || { echo "  语法错误：$f"; bad=1; }
done
keep "$bad" "语法检查"

step "单元测试（不打网络、不花 token）"
node test/run-tests.js 2>&1 | tail -6
keep "${PIPESTATUS[0]}" "单元测试"

step "浏览器冒烟（渲染层，file:// + 本地 mock 桥）"
node test/smoke-web.js 2>&1 | tail -4
keep "${PIPESTATUS[0]}" "浏览器冒烟"

if [ "$WITH_APP" = "1" ]; then
  step "打包 App 冒烟（真 Electron + 假模型服务器）"
  bash test/smoke-app.sh 2>&1 | tail -6
  keep "${PIPESTATUS[0]}" "打包 App 冒烟"
fi

printf '\n────────────────────────────\n'
if [ ${#FAILED[@]} -eq 0 ]; then
  echo "全部闸门通过（$STEP 步）"
  exit 0
fi
echo "未通过：${FAILED[*]}"
exit 1
