#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REMOTE_HOST="${REMOTE_HOST:-gbl-server}"
REMOTE_HOME="${REMOTE_HOME:-/home/ctma}"
APP_NAME="ctma-lims"
REPO_PATH="$REMOTE_HOME/repos/$APP_NAME.git"
DEPLOY_ROOT="$REMOTE_HOME/apps/$APP_NAME"
DEPLOY_BRANCH="${DEPLOY_BRANCH:-$(git -C "$ROOT_DIR" rev-parse --abbrev-ref HEAD)}"
REMOTE_URL="${REMOTE_HOST}:${REPO_PATH}"

if ! git -C "$ROOT_DIR" remote get-url production >/dev/null 2>&1; then
  git -C "$ROOT_DIR" remote add production "$REMOTE_URL"
else
  git -C "$ROOT_DIR" remote set-url production "$REMOTE_URL"
fi

ssh "$REMOTE_HOST" "mkdir -p '$REMOTE_HOME/repos' '$DEPLOY_ROOT/shared/config' '$DEPLOY_ROOT/shared/data' '$DEPLOY_ROOT/shared/backups' '$DEPLOY_ROOT/shared/logs' '$DEPLOY_ROOT/shared/run' '$DEPLOY_ROOT/shared/secrets' '$DEPLOY_ROOT/releases'"
ssh "$REMOTE_HOST" "[ -d '$REPO_PATH' ] || git init --bare '$REPO_PATH'"
scp "$ROOT_DIR/deploy/post-receive" "$REMOTE_HOST:$REPO_PATH/hooks/post-receive"
ssh "$REMOTE_HOST" "chmod +x '$REPO_PATH/hooks/post-receive'"

ssh "$REMOTE_HOST" "cat > '$DEPLOY_ROOT/shared/config/deploy.env' <<'EOF'
DEPLOY_BRANCH=$DEPLOY_BRANCH
EOF"

ssh "$REMOTE_HOST" "if [ ! -f '$DEPLOY_ROOT/shared/config/ctma-lims.env' ]; then python3 - <<'PY'
from pathlib import Path
import secrets

env_path = Path('$DEPLOY_ROOT/shared/config/ctma-lims.env')
secret_path = Path('$DEPLOY_ROOT/shared/secrets/bootstrap_admin_password')
password = secrets.token_urlsafe(18)
env_path.write_text(
    '\\n'.join([
        'NODE_ENV=production',
        'PORT=4101',
        'BIND_HOST=127.0.0.1',
        'APP_BASE_URL=https://lims.gbl-blife.com',
        f'DB_PATH=$DEPLOY_ROOT/shared/data/lims.db',
        f'BACKUP_DIR=$DEPLOY_ROOT/shared/backups',
        'BACKUP_UPLOAD_MAX_BYTES=536870912',
        'PASSWORD_RESET_HOURS=2',
        'CORS_ORIGIN=https://lims.gbl-blife.com',
        'BOOTSTRAP_ADMIN_ENABLED=true',
        'BOOTSTRAP_ADMIN_USERNAME=admin',
        f'BOOTSTRAP_ADMIN_PASSWORD={password}',
        'BOOTSTRAP_ADMIN_FULL_NAME=CTMA LIMS Administrator',
        'BOOTSTRAP_ADMIN_EMAIL=admin@gbl-blife.com',
        'SEED_DEMO_DATA=false',
        'MAIL_SMTP_HOST=ssl0.ovh.net',
        'MAIL_SMTP_PORT=465',
        'MAIL_SMTP_SECURE=true',
        'MAIL_SMTP_USER=noreply@gbl-blife.com',
        'MAIL_SMTP_PASS=',
        'MAIL_FROM_ADDRESS=noreply@gbl-blife.com',
        'MAIL_FROM_NAME=GBL B-Life Support',
        '',
    ]),
    encoding='utf-8'
)
secret_path.write_text(password + '\\n', encoding='utf-8')
PY
chmod 600 '$DEPLOY_ROOT/shared/config/ctma-lims.env' '$DEPLOY_ROOT/shared/secrets/bootstrap_admin_password'; fi"

printf 'Remote ready.\n'
printf 'Push with: git -C %q push production %q\n' "$ROOT_DIR" "$DEPLOY_BRANCH"
