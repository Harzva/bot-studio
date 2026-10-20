#!/bin/sh
set -eu

: "${OPENBOT_DESKTOP_IMAGE:?Set OPENBOT_DESKTOP_IMAGE to a verified fixed image}"
: "${OPENBOT_DESKTOP_BOT_ID:?Set the exact Bot ID}"
: "${OPENBOT_DESKTOP_HOME:?Set an isolated directory for this Bot only}"
: "${OPENBOT_DESKTOP_SOCKET_DIR:?Set an isolated control socket directory for this Bot only}"
deploy_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
case "$OPENBOT_DESKTOP_BOT_ID" in
  ''|*[!a-zA-Z0-9_-]*) echo 'Invalid desktop Bot ID' >&2; exit 1 ;;
esac
if [ "${#OPENBOT_DESKTOP_BOT_ID}" -gt 80 ]; then
  echo 'Desktop Bot ID is too long' >&2; exit 1
fi
for desktop_dir in "$OPENBOT_DESKTOP_HOME" "$OPENBOT_DESKTOP_SOCKET_DIR"; do
  case "$desktop_dir" in /*) ;; *) echo 'Desktop directories must be absolute' >&2; exit 1 ;; esac
  if [ ! -d "$desktop_dir" ] || [ -L "$desktop_dir" ]; then
    echo 'Prepare separate real directories owned by 10001:10001 with mode 0700 first' >&2
    exit 1
  fi
done
if [ "$OPENBOT_DESKTOP_HOME" = "$OPENBOT_DESKTOP_SOCKET_DIR" ] ||
   [ -e "$OPENBOT_DESKTOP_SOCKET_DIR/control.sock" ]; then
  echo 'Desktop directories must be separate and the control socket must be unused' >&2
  exit 1
fi
desktop_network=${OPENBOT_DESKTOP_NETWORK:-none}
case "$desktop_network" in host|container:*|'') echo 'Desktop requires an isolated network namespace' >&2; exit 1 ;; esac
desktop_name=${OPENBOT_DESKTOP_CONTAINER:-openbot-desktop-$OPENBOT_DESKTOP_BOT_ID}

# The operator supplies a dedicated per-Bot home and socket directory, never
# the Node home. Node sees only this socket mount. There are no published ports,
# Docker socket mounts, host X11/Wayland sockets, host network or host devices.
exec /usr/bin/docker run --rm --name "$desktop_name" --hostname openbot-desktop --init \
  --network "$desktop_network" \
  --user 10001:10001 \
  --read-only \
  --cpus 2 --memory 3g --memory-swap 3g --pids-limit 512 --shm-size 512m \
  --tmpfs /tmp:rw,nosuid,nodev,size=512m,mode=1777 \
  --cap-drop ALL --cap-add SYS_CHROOT \
  --security-opt no-new-privileges:true \
  --security-opt "seccomp=$deploy_dir/../node/seccomp_profile.json" \
  --mount "type=bind,src=$OPENBOT_DESKTOP_HOME,dst=/home/desktop" \
  --mount "type=bind,src=$OPENBOT_DESKTOP_SOCKET_DIR,dst=/run/openbot-desktop" \
  --env OPENBOT_DESKTOP_BOT_ID \
  --log-driver local --log-opt max-size=10m --log-opt max-file=3 \
  "$OPENBOT_DESKTOP_IMAGE"
