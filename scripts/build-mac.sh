#!/usr/bin/env bash
# 构建 macOS 应用（.app + .dmg）
#
# .app 打到临时目录（每次全新路径，不原地覆盖删除），dist/ 只留交付用的 dmg。
# 构建出的 .app 路径写进 dist/.last-app-path，冒烟脚本默认读它。
set -euo pipefail
cd "$(dirname "$0")/.."

APP_NAME="OpenBot"
VERSION=$(node -p "require('./package.json').version")
TS=$(date +%s)
OUT="${GROKBOT_BUILD_OUT:-${TMPDIR:-/tmp}/grokbot-build-$TS}"
STAGE="${TMPDIR:-/tmp}/grokbot-dmg-stage-$TS"

# 1. 空间预检 + 重新生成图标
#
# 磁盘写满时 hdiutil 仍会「成功」产出一个 dmg：koly trailer 在、imageinfo 能读、
# sha256 算得出来，但 verify / convert 全报 EAGAIN（资源暂时不可用）—— 打不开。
# 这种产物只能靠人事后发现，所以开工前先拒绝。
node scripts/build-preflight.js .
bash scripts/make-icons.sh

# 2. 打包 .app（输出到全新目录）
#
# 先做一份源码快照再从快照打包：
# - 构建期间别的进程（编辑器、另一个自动化）改了工作区，产物也不会半新半旧；
# - build-info.json 的指纹和 asar 里的内容来自同一份快照，发布检查才对得上。
SNAP=$(mktemp -d "${TMPDIR:-/tmp}/openbot-src.XXXXXX")
# 快照与 dmg 暂存目录都是一次性的：退出就删（成功失败都删）。
# 只有 .app 留在 $OUT —— 冒烟脚本读 dist/.last-app-path 去跑它。
# 不清理的话每次打包在临时区留 ~485MB（.app 380MB + 快照 105MB），
# 攒够几十次就把盘写满，然后下一次打包就产出一个打不开的 dmg。
cleanup() {
  [ -n "${SNAP:-}" ] && rm -rf "$SNAP"
  [ -n "${STAGE:-}" ] && rm -rf "$STAGE"
  return 0
}
trap cleanup EXIT
cp main.js preload.js package.json package-lock.json LICENSE THIRD_PARTY_LICENSES.txt "$SNAP"/
cp -R src renderer scripts "$SNAP"/
# 只在快照中从 lockfile 安装生产依赖；禁止生命周期脚本，也不触及工作区的 Electron。
# 不能直接复制工作区 node_modules，否则会把开发依赖或未锁定的本地修改带进产物。
npm --prefix "$SNAP" ci --omit=dev --ignore-scripts --engine-strict --no-audit --no-fund
node "$SNAP/scripts/build-manifest.js"
# build-info.json 同时留在工作区，便于对照「这份产物对应哪次构建」
cp "$SNAP/build-info.json" build-info.json
mkdir -p "$OUT"

# 本机已有 electron 的 zip 缓存时直接用，避免 @electron/get 联网校验 checksum（内网/离线会超时）
ELECTRON_VER=$(node -p "require('./node_modules/electron/package.json').version")
ZIP=$(find "$HOME/Library/Caches/electron" -maxdepth 2 -name "electron-v${ELECTRON_VER}-darwin-arm64.zip" 2>/dev/null | head -1)
ZIP_ARG=()
[ -n "$ZIP" ] && ZIP_ARG=(--electron-zip-dir="$(dirname "$ZIP")")

# 已由 npm ci --omit=dev 得到生产闭包；packager 的二次 prune 会查找快照中刻意未安装的开发依赖。
./node_modules/.bin/electron-packager "$SNAP" "$APP_NAME" \
  --platform=darwin \
  --arch=arm64 \
  --icon=build/icon.icns \
  --out="$OUT" \
  --app-bundle-id=app.openbot.desktop \
  --app-version="$VERSION" \
  --electron-version="$ELECTRON_VER" \
  --asar \
  --prune=false \
  "${ZIP_ARG[@]}" \
  --ignore="^/dist" \
  --ignore="^/scripts" \
  --ignore="^/build/" \
  --ignore="^/test" \
  --ignore="^/docs" \
  --ignore="^/node$" \
  --ignore="^/work" \
  --ignore="^/outputs" \
  --ignore="^/\\.git" \
  --ignore="\.DS_Store"

APP_PATH="$OUT/$APP_NAME-darwin-arm64/$APP_NAME.app"

# 3. ad-hoc 签名（Apple Silicon 上未签名的应用容易被系统判为损坏）
codesign --force --deep --sign - "$APP_PATH"
codesign --verify --deep --strict "$APP_PATH"

# 4. DMG（带 Applications 拖拽入口）
mkdir -p dist "$STAGE"
cp -R "$APP_PATH" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
# 先写到临时名字再原子替换：两个构建同时写同一个 dmg 会互相截断，
# 得到「recognized as a disk image」都失败的文件。临时名保证每个产出都是完整的。
DMG_TMP="dist/.${APP_NAME}-${VERSION}-arm64.$TS.dmg"
hdiutil create -volname "$APP_NAME" -srcfolder "$STAGE" -ov -format UDZO "$DMG_TMP" > /dev/null
mv -f "$DMG_TMP" "dist/${APP_NAME}-${VERSION}-arm64.dmg"

# 5. 记录路径给冒烟脚本（.app 留在临时区供冒烟用；SNAP 与 STAGE 由 EXIT trap 清掉）
printf '%s' "$APP_PATH" > dist/.last-app-path

echo "APP:  $APP_PATH"
echo "DONE: dist/${APP_NAME}-${VERSION}-arm64.dmg"
