#!/bin/sh
#
# Entrypoint for CTMA LIMS container.
#
# Responsibilities:
#   1. Ensure the persistent data directories exist.
#   2. Fix ownership so the unprivileged 'node' user can write the SQLite DB
#      and backups. This matters on Fly.io where the machine mounts the
#      volume as root:root regardless of the Dockerfile build-time chown.
#   3. Drop privileges via `gosu` and exec the app as 'node'.
#
# Both the Fly.io volume path (/data) and the docker-compose path (/app/data)
# are handled so the same image works on both platforms.

set -eu

for dir in /data /data/backups /app/data /app/backups; do
  if [ -d "$dir" ] || mkdir -p "$dir" 2>/dev/null; then
    chown -R node:node "$dir" 2>/dev/null || true
  fi
done

exec gosu node "$@"
