#!/bin/sh
set -eu

: "${OPENBOT_IMAGE:?Set OPENBOT_IMAGE to the verified release image}"
: "${OPENBOT_BROWSER_EXECUTABLE:?Set OPENBOT_BROWSER_EXECUTABLE to the pinned image Chromium executable}"
deploy_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
data_dir=${OPENBOT_DATA_DIR:-/var/lib/openbot}
case "$data_dir" in
  /*) ;;
  *) echo 'OpenBot: OPENBOT_DATA_DIR must be an absolute path' >&2; exit 1 ;;
esac
if [ ! -d "$data_dir" ] || [ ! -f "$deploy_dir/seccomp_profile.json" ]; then
  echo 'OpenBot: prepare the persistent directory and the pinned seccomp profile first' >&2
  exit 1
fi

exec /usr/bin/docker run --rm --name openbot-node --hostname openbot-node --init \
  --network openbot-node \
  --user 10001:10001 \
  --read-only \
  --cpus 2 --memory 4g --memory-swap 4g --pids-limit 1024 --shm-size 1g \
  --tmpfs /tmp:rw,nosuid,nodev,size=512m,mode=1777 \
  --cap-drop ALL \
  --cap-add SYS_CHROOT \
  --security-opt no-new-privileges:true \
  --security-opt "seccomp=$deploy_dir/seccomp_profile.json" \
  --mount "type=bind,src=$data_dir,dst=/var/lib/openbot" \
  --publish 127.0.0.1:4718:4718 \
  --env OPENBOT_BROWSER_EXECUTABLE \
  --env OPENBOT_MAX_ACTIVE_BROWSERS="${OPENBOT_MAX_ACTIVE_BROWSERS:-2}" \
  --env OPENBOT_BROWSER_IDLE_MS="${OPENBOT_BROWSER_IDLE_MS:-300000}" \
  --log-driver local --log-opt max-size=10m --log-opt max-file=3 \
  "$OPENBOT_IMAGE"
