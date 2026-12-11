#!/bin/sh
# The container starts as root only to hand the storage folder to the application user: a mounted
# volume arrives owned by root, and uploads must land on it. The application never runs as root.
set -eu
storage="${STORAGE_PATH:-/app/storage/uploads}"
if [ "$(id -u)" = 0 ]; then
  mkdir -p "$storage"
  # Also files an operator put back as root.
  find "$storage" ! -user benchmark -exec chown benchmark:benchmark {} +
  exec setpriv --reuid=benchmark --regid=benchmark --init-groups --no-new-privs "$@"
fi
exec "$@"
