#!/usr/bin/env bash
# 构建 macOS 应用（.app + .dmg）
#
# .app 打到临时目录（每次全新路径，不原地覆盖删除），dist/ 只留交付用的 dmg。
# 构建出的 .app 路径写进 dist/.last-app-path，冒烟脚本默认读它。
set -euo pipefail
cd "$(dirname "$0")/.."

# Stop before mutating build resources if this checkout regressed the approved UI.
node scripts/check-ui-baseline.js
node scripts/check-codexhome.js
node scripts/sync-market-resources.js --check

APP_NAME="Bot Studio"
VERSION=$(node -p "require('./package.json').version")
BUILD_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/openbot-build.XXXXXX")
OUT="${GROKBOT_BUILD_OUT:-$BUILD_ROOT/output}"
STAGE="$BUILD_ROOT/dmg-stage"

# Verify or fetch the exact official runtime inside this managed build run
# unless optional runtime packs are externalized for on-demand Market install.
if [ ! -f src/optional-runtime-packs-release.json ]; then
  node scripts/prepare-cua-runtime.js "$BUILD_ROOT"
fi

node scripts/sync-cloud-resources.js

# The versioned desktop PNGs and their generating vectors are pinned by the UI
# baseline. Rebuild the macOS icon set from those verified bytes.
bash scripts/make-icons.sh --use-approved-rasters
node scripts/check-ui-baseline.js
node scripts/sync-market-resources.js --check

# 2. 打包 .app（输出到全新目录）
#
# 先做一份源码快照再从快照打包：
# - 构建期间别的进程（编辑器、另一个自动化）改了工作区，产物也不会半新半旧；
# - build-info.json 的指纹和 asar 里的内容来自同一份快照，发布检查才对得上。
SNAP=$(mktemp -d "${TMPDIR:-/tmp}/openbot-src.XXXXXX")
cp main.js preload.js package.json package-lock.json LICENSE THIRD_PARTY_LICENSES.txt "$SNAP"/
cp -R src renderer mobile-web node desktop-runtime scripts cloud-resources vendor "$SNAP"/
if [ -f "$SNAP/src/optional-runtime-packs-release.json" ]; then
  rm -f "$SNAP/vendor/cua-driver/cua-driver"
fi
cp -R bin "$SNAP"/
mkdir -p "$SNAP/native"
cp native/browser-ocr.swift "$SNAP/native/"
CLANG_MODULE_CACHE_PATH="$BUILD_ROOT/ocr-module-cache" node "$SNAP/scripts/build-browser-ocr.js" "$SNAP/native/browser-ocr"
if [ -f native/app-audio-bridge.swift ]; then
  cp native/app-audio-bridge.swift "$SNAP/native/"
  CLANG_MODULE_CACHE_PATH="$BUILD_ROOT/audio-bridge-module-cache" node "$SNAP/scripts/build-app-audio-bridge.js" "$SNAP/native/app-audio-bridge"
fi
if [ -f native/app-rpa-helper.swift ]; then
  cp native/app-rpa-helper.swift "$SNAP/native/"
  CLANG_MODULE_CACHE_PATH="$BUILD_ROOT/rpa-helper-module-cache" node "$SNAP/scripts/build-app-rpa-helper.js" "$SNAP/native/app-rpa-helper"
fi
# Package the existing Feishu transport closure without unrelated integrations.
mkdir -p "$SNAP/integrations/channels"
cp integrations/client.mjs "$SNAP/integrations/"
cp integrations/channels/feishu.mjs integrations/channels/feishu-phone.mjs integrations/channels/delivery-store.mjs "$SNAP/integrations/channels/"
mkdir -p "$SNAP/integrations/teamai"
cp integrations/teamai/package.json integrations/teamai/package-lock.json integrations/teamai/PROVENANCE.json integrations/teamai/TEAMAI-LICENSE.txt "$SNAP/integrations/teamai/"
node "$SNAP/scripts/check-ui-baseline.js"
node "$SNAP/scripts/check-codexhome.js"
node "$SNAP/scripts/sync-market-resources.js" --check
# 只在快照中从 lockfile 安装生产依赖；禁止生命周期脚本，也不触及工作区的 Electron。
# 不能直接复制工作区 node_modules，否则会把开发依赖或未锁定的本地修改带进产物。
npm --prefix "$SNAP" ci --omit=dev --ignore-scripts --engine-strict --no-audit --no-fund
node "$SNAP/scripts/prepare-office-runtime.js"
node "$SNAP/scripts/prepare-node-pty.js"
node "$SNAP/scripts/prune-desktop-dependencies.js"
node "$SNAP/scripts/build-manifest.js"
# Capture code and its native helper are distributed as an optional plugin.
cat > "$BUILD_ROOT/recording-info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>NSMicrophoneUsageDescription</key><string>Bot Studio uses the microphone when you record an app or screen with sound.</string>
<key>NSScreenCaptureUsageDescription</key><string>Bot Studio records the app window or display you choose for your Bot conversation.</string>
<key>NSAudioCaptureUsageDescription</key><string>Bot Studio includes system audio in the app or screen recording you start.</string>
<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLName</key><string>Bot Studio History</string><key>CFBundleURLSchemes</key><array><string>botstudio</string></array></dict></array>
</dict></plist>
PLIST
# build-info.json 同时留在工作区，便于对照「这份产物对应哪次构建」
cp "$SNAP/build-info.json" build-info.json
mkdir -p "$OUT"

# 本机已有 electron 的 zip 缓存时直接用，避免 @electron/get 联网校验 checksum（内网/离线会超时）
ELECTRON_VER=$(node -p "require('./node_modules/electron/package.json').version")
find_cached_electron_zip() {
  local version="$1" cache_root candidate
  shift
  for cache_root in "$@"; do
    [[ -d "$cache_root" ]] || continue
    candidate=$(find "$cache_root" -maxdepth 2 -type f -name "electron-v${version}-darwin-arm64.zip" -print -quit)
    if [[ -n "$candidate" ]]; then printf '%s' "$candidate"; return 0; fi
  done
  # No cached archive is normal: packager downloads into the managed cache.
  return 0
}
ZIP=$(find_cached_electron_zip "$ELECTRON_VER" "${OPENBOT_ELECTRON_ZIP_DIR:-}" "${ELECTRON_CACHE:-}" "$HOME/Library/Caches/electron")
ZIP_DIR=""
if [[ -n "$ZIP" ]]; then
  node - "$ZIP" <<'NODE'
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const zip = process.argv[2], expected = require('./node_modules/electron/checksums.json')[path.basename(zip)];
if (!expected || crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex') !== expected) {
  throw new Error('Cached Electron archive does not match the installed package checksum');
}
NODE
  ZIP_DIR="$(dirname "$ZIP")"
fi

# Packager clears its entire temp base at startup. Give this invocation its own
# base so a parallel native build cannot delete an in-progress dependency copy.
PACKAGER_TMP="$BUILD_ROOT/packager"
mkdir -p "$PACKAGER_TMP"

# 已由 npm ci --omit=dev 得到生产闭包；packager 的二次 prune 会查找快照中刻意未安装的开发依赖。
TMPDIR="$PACKAGER_TMP" node scripts/package-mac.mjs "$SNAP" "$APP_NAME" "$OUT" \
  "$ELECTRON_VER" "$BUILD_ROOT/recording-info.plist" "$ZIP_DIR"

APP_PATH="$OUT/$APP_NAME-darwin-arm64/$APP_NAME.app"

# 3. ad-hoc 签名（Apple Silicon 上未签名的应用容易被系统判为损坏）
node "$SNAP/scripts/sign-mac-preserving-cua.js" "$APP_PATH"
codesign --verify --deep --strict "$APP_PATH"

# Candidate acceptance can validate the complete signed App without creating a
# distribution DMG. The default release path still requires both artifacts.
if [ "${OPENBOT_BUILD_APP_ONLY:-0}" = "1" ]; then
  mkdir -p dist
  printf '%s' "$APP_PATH" > dist/.last-app-path
  echo "APP ONLY: $APP_PATH"
  exit 0
fi

# 4. DMG（带 Applications 拖拽入口）
mkdir -p dist "$STAGE"
# On this Mac an APFS clone avoids another full dependency copy while keeping
# the DMG stage independent. Other filesystems retain the ordinary copy path.
if [ "${OPENBOT_CLONE_DMG_STAGE:-0}" = "1" ]; then
  cp -cR "$APP_PATH" "$STAGE/"
else
  cp -R "$APP_PATH" "$STAGE/"
fi
ln -s /Applications "$STAGE/Applications"
# 先写到临时名字再原子替换：两个构建同时写同一个 dmg 会互相截断，
# 得到「recognized as a disk image」都失败的文件。临时名保证每个产出都是完整的。
DMG_TMP="dist/.${APP_NAME}-${VERSION}-arm64.${BUILD_ROOT##*/}.dmg"
hdiutil create -volname "$APP_NAME" -srcfolder "$STAGE" -ov -format UDZO "$DMG_TMP" > /dev/null
node "$SNAP/scripts/sign-mac-installer.js" "$APP_PATH" "$DMG_TMP"
mv -f "$DMG_TMP" "dist/${APP_NAME}-${VERSION}-arm64.dmg"

# 5. 记录路径给冒烟脚本（暂存目录留在临时区，不删）
printf '%s' "$APP_PATH" > dist/.last-app-path

echo "APP:  $APP_PATH"
echo "DONE: dist/${APP_NAME}-${VERSION}-arm64.dmg"
