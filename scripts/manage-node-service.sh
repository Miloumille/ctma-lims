#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 4 ]; then
  echo "Usage: $0 <start|stop|restart|status> <name> <env_file> <app_root>" >&2
  exit 1
fi

ACTION="$1"
NAME="$2"
ENV_FILE="$3"
APP_ROOT="$4"

if [ -d "$APP_ROOT/current" ]; then
  DEPLOY_ROOT="$APP_ROOT"
  CURRENT_DIR="$APP_ROOT/current"
else
  CURRENT_DIR="$APP_ROOT"
  DEPLOY_ROOT="$(cd "$APP_ROOT/.." && pwd)"
fi

SHARED_DIR="$DEPLOY_ROOT/shared"
HOME_DIR="$SHARED_DIR/home"
RUN_DIR="$SHARED_DIR/run"
LOG_DIR="$SHARED_DIR/logs"
PID_FILE="$RUN_DIR/${NAME}.pid"
LOG_FILE="$LOG_DIR/${NAME}.log"
RUNTIME_NODE="$SHARED_DIR/runtime/node/bin/node"

mkdir -p "$HOME_DIR" "$RUN_DIR" "$LOG_DIR"

is_running() {
  [ -f "$PID_FILE" ] || return 1
  local pid
  pid="$(cat "$PID_FILE")"
  kill -0 "$pid" 2>/dev/null
}

start_service() {
  if is_running; then
    echo "$NAME already running (pid $(cat "$PID_FILE"))"
    return 0
  fi

  if [ ! -x "$RUNTIME_NODE" ]; then
    echo "Node runtime not found at $RUNTIME_NODE" >&2
    exit 1
  fi

  if [ ! -f "$ENV_FILE" ]; then
    echo "Environment file not found at $ENV_FILE" >&2
    exit 1
  fi

  local port
  port="$(sed -n 's/^PORT=//p' "$ENV_FILE" | tail -n 1)"
  if [ -n "${port:-}" ] && command -v lsof >/dev/null 2>&1 && lsof -ti "tcp:$port" >/dev/null 2>&1; then
    echo "Port $port is already in use" >&2
    exit 1
  fi

  (
    cd "$CURRENT_DIR"
    export HOME="$HOME_DIR"
    nohup "$RUNTIME_NODE" --env-file="$ENV_FILE" src/server.js >>"$LOG_FILE" 2>&1 &
    echo $! >"$PID_FILE"
  )

  echo "Started $NAME"
}

stop_service() {
  if ! is_running; then
    rm -f "$PID_FILE"
    echo "$NAME not running"
    return 0
  fi

  local pid
  pid="$(cat "$PID_FILE")"
  kill "$pid" 2>/dev/null || true

  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if kill -0 "$pid" 2>/dev/null; then
      sleep 0.2
      continue
    fi
    break
  done

  if kill -0 "$pid" 2>/dev/null; then
    kill -9 "$pid" 2>/dev/null || true
  fi

  rm -f "$PID_FILE"
  echo "Stopped $NAME"
}

status_service() {
  if is_running; then
    echo "$NAME running (pid $(cat "$PID_FILE"))"
  else
    echo "$NAME stopped"
  fi
}

case "$ACTION" in
  start) start_service ;;
  stop) stop_service ;;
  restart)
    stop_service
    start_service
    ;;
  status) status_service ;;
  *)
    echo "Unknown action: $ACTION" >&2
    exit 1
    ;;
esac
