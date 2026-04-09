#!/usr/bin/env bash
set -euo pipefail

APP_ROOT="${1:-${APP_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}}"

if [ -d "$APP_ROOT/current" ]; then
  DEPLOY_ROOT="$APP_ROOT"
  CURRENT_DIR="$APP_ROOT/current"
else
  CURRENT_DIR="$APP_ROOT"
  DEPLOY_ROOT="$(cd "$APP_ROOT/.." && pwd)"
fi

SHARED_DIR="$DEPLOY_ROOT/shared"
CONFIG_DIR="$SHARED_DIR/config"
ENV_FILE="$CONFIG_DIR/ctma-lims.env"
HOME_DIR="$SHARED_DIR/home"
NPM_CACHE_DIR="$SHARED_DIR/npm-cache"
DATA_DIR="$SHARED_DIR/data"
BACKUP_DIR="$SHARED_DIR/backups"
LOG_DIR="$SHARED_DIR/logs"
RUN_DIR="$SHARED_DIR/run"
SECRETS_DIR="$SHARED_DIR/secrets"

mkdir -p "$CONFIG_DIR" "$HOME_DIR" "$NPM_CACHE_DIR" "$DATA_DIR" "$BACKUP_DIR" "$LOG_DIR" "$RUN_DIR" "$SECRETS_DIR"

"$CURRENT_DIR/scripts/install-node-runtime-remote.sh" "$DEPLOY_ROOT"

NODE_BIN="$SHARED_DIR/runtime/node/bin/node"
NPM_CLI="$SHARED_DIR/runtime/node/lib/node_modules/npm/bin/npm-cli.js"

if [ ! -f "$ENV_FILE" ]; then
  echo "Missing environment file: $ENV_FILE" >&2
  exit 1
fi

(
  cd "$CURRENT_DIR"
  export HOME="$HOME_DIR"
  export npm_config_cache="$NPM_CACHE_DIR"
  export PATH="$SHARED_DIR/runtime/node/bin:$PATH"
  "$NODE_BIN" "$NPM_CLI" ci --omit=dev --no-audit --no-fund
)

"$CURRENT_DIR/scripts/manage-node-service.sh" restart ctma-lims "$ENV_FILE" "$DEPLOY_ROOT"

find "$DEPLOY_ROOT/releases" -mindepth 1 -maxdepth 1 -type d | sort | head -n -5 | xargs -r rm -rf

if command -v curl >/dev/null 2>&1; then
  PORT="$(sed -n 's/^PORT=//p' "$ENV_FILE" | tail -n 1)"
  if [ -n "${PORT:-}" ]; then
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null; then
        exit 0
      fi
      sleep 1
    done
    echo "Health check failed on port ${PORT}" >&2
    exit 1
  fi
fi
