#!/bin/sh
set -eu
umask 077

: "${OPENBOT_BROWSER_EXECUTABLE:?Set OPENBOT_BROWSER_EXECUTABLE to the pinned image Chromium executable}"
if [ ! -x "$OPENBOT_BROWSER_EXECUTABLE" ]; then
  echo 'Bot Studio: the configured Chromium executable is unavailable' >&2
  exit 1
fi
if [ "$(id -u)" = 0 ]; then
  echo 'Bot Studio: browser execution requires the dedicated non-root user' >&2
  exit 1
fi
if [ ! -w "${OPENBOT_HOME:-/var/lib/openbot}" ]; then
  echo 'Bot Studio: the persistent data directory is not writable by the dedicated user' >&2
  exit 1
fi

data_dir=${OPENBOT_HOME:-/var/lib/openbot}
# flock and the CLI identity lock have different formats and lifecycles.
# Never truncate the CLI's .node-instance.lock JSON metadata.
lock_file=$data_dir/.node-container.lock
if [ -L "$lock_file" ] || { [ -e "$lock_file" ] && [ ! -f "$lock_file" ]; }; then
  echo 'Bot Studio: instance lock must be a regular file' >&2
  exit 1
fi
# flock belongs to the shared open file description. FD 9 stays open through
# exec, so another container using this data directory cannot clear live locks.
exec 9>"$lock_file"
if ! flock -n 9; then
  echo 'Bot Studio: another instance is using this data directory' >&2
  exit 1
fi
profiles=$data_dir/browser-profiles
if [ -L "$profiles" ] || { [ -e "$profiles" ] && [ ! -d "$profiles" ]; }; then
  echo 'Bot Studio: browser profiles must be an ordinary directory' >&2
  exit 1
fi
# All browser processes from the previous container are gone at this point.
# Chromium's hostname/PID locks can survive a crash, including PID reuse.
# Remove only its transient symlinks, retaining login data and cookies.
for profile in "$profiles"/*; do
  [ -d "$profile" ] || continue
  if [ -L "$profile" ]; then
    echo 'Bot Studio: browser profile must be an ordinary directory' >&2
    exit 1
  fi
  for name in SingletonLock SingletonSocket SingletonCookie; do
    [ ! -L "$profile/$name" ] || rm -- "$profile/$name"
  done
done

if [ "${OPENBOT_WITH_INTEGRATIONS:-0}" = 1 ]; then
  set -- --with-integrations "$@"
fi
exec node /app/node/index.js serve --with-browser \
  --browser "$OPENBOT_BROWSER_EXECUTABLE" --host 0.0.0.0 --port 4718 "$@"
