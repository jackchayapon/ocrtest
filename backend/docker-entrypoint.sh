#!/bin/sh
# The container starts as root only to hand the storage folder to the application user: a mounted
# volume arrives owned by root, and uploads must land on it. The application never runs as root.
set -eu
storage="${STORAGE_PATH:-/app/storage/uploads}"
if [ "$(id -u)" = 0 ]; then
  mkdir -p "$storage"
  if [ "$(stat -c %u "$storage")" != 10001 ]; then
    chown -R benchmark:benchmark "$storage"
  fi
  exec setpriv --reuid=benchmark --regid=benchmark --init-groups --no-new-privs "$@"
fi
exec "$@"
