#!/usr/bin/env bash
# Shared OB vector → PNG variants → macOS ICNS + Windows ICO.
set -euo pipefail
cd "$(dirname "$0")/.."

# Keep the short-lived native Electron profile on a supported local filesystem
# when the main build's TMPDIR points at an external artifact volume.
TMPDIR="${OPENBOT_ICON_TMPDIR:-${TMPDIR:-/tmp}}" node scripts/make-icon.cjs

# Windows exe/任务栏图标与 ICNS 同源重生成，避免两份图标漂移。
node scripts/make-icon-win.cjs

ICON_TMP=$(mktemp -d "${TMPDIR:-/tmp}/openbot-iconset.XXXXXX")
trap 'rm -rf "$ICON_TMP"' EXIT
ICONSET="$ICON_TMP/OpenBot.iconset"
mkdir -p "$ICONSET"

for s in 16 32 128 256 512; do
  sips -z $s $s build/icon.png --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) build/icon.png --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done

iconutil -c icns "$ICONSET" -o "$ICON_TMP/icon.icns"
mv "$ICON_TMP/icon.icns" build/icon.icns
echo "icon.icns ready"
