#!/usr/bin/env bash
set -euo pipefail

APP_ROOT="${1:-${APP_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}}"

if [ -d "$APP_ROOT/current" ]; then
  DEPLOY_ROOT="$APP_ROOT"
else
  DEPLOY_ROOT="$(cd "$APP_ROOT/.." && pwd)"
fi

NODE_VERSION="22.22.0"
NODE_DIST="node-v${NODE_VERSION}-linux-x64"
NODE_URL="https://nodejs.org/dist/v${NODE_VERSION}/${NODE_DIST}.tar.xz"
RUNTIME_DIR="$DEPLOY_ROOT/shared/runtime"
TMP_DIR="$RUNTIME_DIR/tmp"
VERSION_DIR="$RUNTIME_DIR/$NODE_DIST"
CURRENT_LINK="$RUNTIME_DIR/node"
ARCHIVE="$TMP_DIR/${NODE_DIST}.tar.xz"

mkdir -p "$TMP_DIR"

if [ ! -d "$VERSION_DIR" ]; then
  curl -fsSL "$NODE_URL" -o "$ARCHIVE"
  rm -rf "$TMP_DIR/$NODE_DIST"
  tar -xJf "$ARCHIVE" -C "$TMP_DIR"
  mv "$TMP_DIR/$NODE_DIST" "$VERSION_DIR"
fi

ln -sfn "$VERSION_DIR" "$CURRENT_LINK"
