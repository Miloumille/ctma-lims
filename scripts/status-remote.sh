#!/usr/bin/env bash
set -euo pipefail

APP_ROOT="${1:-${APP_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}}"

if [ -d "$APP_ROOT/current" ]; then
  DEPLOY_ROOT="$APP_ROOT"
else
  DEPLOY_ROOT="$(cd "$APP_ROOT/.." && pwd)"
fi

ENV_FILE="$DEPLOY_ROOT/shared/config/ctma-lims.env"

"$DEPLOY_ROOT/current/scripts/manage-node-service.sh" status ctma-lims "$ENV_FILE" "$DEPLOY_ROOT"

PORT="$(sed -n 's/^PORT=//p' "$ENV_FILE" | tail -n 1)"
if [ -n "${PORT:-}" ]; then
  curl -fsS "http://127.0.0.1:${PORT}/api/health"
  printf '\n'
fi
