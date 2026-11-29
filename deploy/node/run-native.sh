#!/bin/sh
set -eu
umask 077
: "${OPENBOT_BROWSER_EXECUTABLE:?Set the installed Chromium executable}"
: "${OPENBOT_DESKTOP_CONFIG:?Set the trusted desktop configuration}"
node_binary=${OPENBOT_NODE_EXECUTABLE:-node}
node_port=${OPENBOT_NODE_PORT-4718}
case "$node_port" in
  ''|0*|*[!0-9]*) echo 'Bot Studio: OPENBOT_NODE_PORT must be an integer from 1 to 65535' >&2; exit 1 ;;
esac
if [ "${#node_port}" -gt 5 ] || [ "$node_port" -gt 65535 ]; then
  echo 'Bot Studio: OPENBOT_NODE_PORT must be an integer from 1 to 65535' >&2; exit 1
fi
data_dir=${OPENBOT_DATA_DIR:-/var/lib/openbot}
deploy_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
source_dir=$(CDPATH= cd -- "$deploy_dir/../.." && pwd -P)
if [ "$(id -u)" = 0 ]; then
  echo 'Bot Studio: native services require the dedicated non-root user' >&2; exit 1
fi
for value in "$data_dir" "$OPENBOT_BROWSER_EXECUTABLE" "$OPENBOT_DESKTOP_CONFIG"; do
  case "$value" in /*) ;; *) echo 'Bot Studio: native paths must be absolute' >&2; exit 1 ;; esac
done
if [ ! -d "$data_dir" ] || [ -L "$data_dir" ] || [ ! -w "$data_dir" ] || [ ! -x "$OPENBOT_BROWSER_EXECUTABLE" ] || [ ! -f "$OPENBOT_DESKTOP_CONFIG" ] || [ -L "$OPENBOT_DESKTOP_CONFIG" ]; then
  echo 'Bot Studio: native home, browser or trusted desktop configuration is unavailable' >&2; exit 1
fi
# Retain an exclusive lifetime lock, separate from the CLI identity JSON lock.
lock_file=$data_dir/.node-native.lock
if [ -L "$lock_file" ] || { [ -e "$lock_file" ] && [ ! -f "$lock_file" ]; }; then
  echo 'Bot Studio: instance lock must be a regular file' >&2; exit 1
fi
exec 9>"$lock_file"
if ! flock -n 9; then
  echo 'Bot Studio: another native instance is using this data directory' >&2; exit 1
fi
export HOME="$data_dir" OPENBOT_HOME="$data_dir" NODE_ENV=production
export XDG_CACHE_HOME="$data_dir/cache" XDG_CONFIG_HOME="$data_dir/xdg-config"
if [ "${OPENBOT_WITH_INTEGRATIONS:-0}" = 1 ]; then
  set -- --with-integrations "$@"
fi
exec "$node_binary" "$source_dir/node/index.js" serve --home "$data_dir" \
  --host 127.0.0.1 --port "$node_port" --with-browser --browser "$OPENBOT_BROWSER_EXECUTABLE" \
  --with-desktop --desktop-config "$OPENBOT_DESKTOP_CONFIG" "$@"
