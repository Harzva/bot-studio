#!/bin/bash
set -euo pipefail

umask 077
# Resolve script directory even when invoked via Desktop symlink
SOURCE="${BASH_SOURCE[0]}"
while [ -L "$SOURCE" ]; do
  DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
  TARGET="$(readlink "$SOURCE")"
  if [[ "$TARGET" != /* ]]; then
    SOURCE="$DIR/$TARGET"
  else
    SOURCE="$TARGET"
  fi
done
SCRIPT_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
NODE_BIN="${BOTSTUDIO_WEB_NODE:-}"
if [ -z "$NODE_BIN" ]; then
  for candidate in "$HOME/.local/node/current/bin/node" "$(command -v node || true)" /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -x "$candidate" ] && [ -f "$candidate" ]; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "[BotStudio-Web] Install Node.js or set BOTSTUDIO_WEB_NODE to its executable." >&2
  exit 1
fi

exec "$NODE_BIN" "$SCRIPT_DIR/desktop-launcher.js"
