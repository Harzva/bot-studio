#!/bin/bash
set -euo pipefail
# Explicit setup only. The application never runs pip during discovery.
PYTHON="${OPENBOT_SETUP_PYTHON:-python3}"
RUNTIME="${OPENBOT_ANDROID_RUNTIME:-$HOME/Library/Application Support/OpenBot Hardware/android}"
if ! command -v "$PYTHON" >/dev/null; then
  echo "Python 3.10+ is required for the optional Android text input worker." >&2
  exit 1
fi
"$PYTHON" -c 'import sys; assert sys.version_info >= (3, 10), "Python 3.10+ required"'
mkdir -p "$RUNTIME"
if [[ ! -x "$RUNTIME/venv/bin/python3" ]]; then
  "$PYTHON" -m venv "$RUNTIME/venv"
fi
"$RUNTIME/venv/bin/python3" -m pip install 'uiautomator2==3.5.0'
"$RUNTIME/venv/bin/python3" -c 'import importlib.metadata; assert importlib.metadata.version("uiautomator2") == "3.5.0"; print("Android text input runtime ready")'
