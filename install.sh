#!/usr/bin/env bash
set -euo pipefail

resolve_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return
  fi
  for cand in \
    "/Applications/Antigravity.app/Contents/Resources/app/bin/agy-node" \
    "${HOME}/.local/share/antigravity/bin/agy-node"; do
    if [ -x "$cand" ]; then
      echo "$cand"
      return
    fi
  done
  return 1
}

NODE_BIN="$(resolve_node || true)"
if [ -z "$NODE_BIN" ]; then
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

"$NODE_BIN" "$INSTALL_JS" "$@"
