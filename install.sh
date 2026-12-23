#!/usr/bin/env bash
set -euo pipefail

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 22+ is required (https://nodejs.org)" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_JS="$SCRIPT_DIR/install.js"

if [ ! -f "$INSTALL_JS" ]; then
  CLONE_DIR="${HOME}/.trim-mcp-src"
  if [ -d "$CLONE_DIR/.git" ]; then
    git -C "$CLONE_DIR" pull --ff-only
  else
    git clone https://github.com/jihun18/trim-mcp.git "$CLONE_DIR"
  fi
  INSTALL_JS="$CLONE_DIR/install.js"
fi

node "$INSTALL_JS" "$@"
