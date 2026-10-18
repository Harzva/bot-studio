#!/usr/bin/env bash
# 生成 icon.png → icon.icns
set -euo pipefail
cd "$(dirname "$0")/.."

PY_CANDIDATES=()
if [[ -n "${OPENBOT_PYTHON:-}" ]]; then
  PY_CANDIDATES+=("$OPENBOT_PYTHON")
fi
if command -v python3 >/dev/null 2>&1; then
  PY_CANDIDATES+=("$(command -v python3)")
fi
if command -v python >/dev/null 2>&1; then
  PY_CANDIDATES+=("$(command -v python)")
fi
# macOS build hosts may provide Pillow only in the bundled workspace runtime.
PY_CANDIDATES+=("/Users/mac/.workbuddy/binaries/python/envs/default/bin/python")

PY=
for candidate in "${PY_CANDIDATES[@]}"; do
  [[ -x "$candidate" ]] || continue
  if "$candidate" -c 'import PIL' >/dev/null 2>&1; then
    PY="$candidate"
    break
  fi
done
if [[ -z "$PY" ]]; then
  echo "需要带 Pillow 的 Python；可设置 OPENBOT_PYTHON" >&2
  exit 1
fi
"$PY" scripts/make-icon.py

ICONSET=build/icon.iconset
rm -rf "$ICONSET" && mkdir -p "$ICONSET"

for s in 16 32 128 256 512; do
  sips -z $s $s build/icon.png --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) build/icon.png --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done

iconutil -c icns "$ICONSET" -o build/icon.icns
rm -rf "$ICONSET"
echo "icon.icns ready"
