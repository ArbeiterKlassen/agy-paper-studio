#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
PLATFORM_ROOT="${1:-${PAPER_PLATFORM_ROOT:-$SCRIPT_DIR/../paper-platform}}"
PORT="${PAPER_STUDIO_PORT:-7717}"
HOST="${PAPER_STUDIO_HOST:-127.0.0.1}"
MCP_SET="${PAPER_MCP_SET:-core}"
TARGET_DIR="${HOME}/.gemini/config/plugins/agy-paper-studio"

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Error: Node.js (>= 20) not found on PATH." >&2
  exit 1
fi

if [ ! -f "$PLATFORM_ROOT/packages/mcp/src/index.mjs" ]; then
  echo "Error: Missing $PLATFORM_ROOT/packages/mcp/src/index.mjs" >&2
  exit 1
fi
if [ ! -f "$PLATFORM_ROOT/packages/panel/server.mjs" ]; then
  echo "Error: Missing $PLATFORM_ROOT/packages/panel/server.mjs" >&2
  exit 1
fi

ABS_PLATFORM="$(CDPATH= cd -- "$PLATFORM_ROOT" && pwd)"

mkdir -p "$TARGET_DIR"
for item in plugin.json mcp_config.json assets scripts sidecars skills README.md LICENSE; do
  rm -rf "$TARGET_DIR/$item"
  if [ -e "$SCRIPT_DIR/$item" ]; then
    cp -R "$SCRIPT_DIR/$item" "$TARGET_DIR/$item"
  fi
done

"$NODE_BIN" -e "
const fs = require('node:fs');
const path = require('node:path');
const target = process.argv[1];
const cfg = {
  platformRoot: process.argv[2],
  host: process.argv[3],
  port: Number(process.argv[4]),
  mcpSet: process.argv[5],
  nodePath: process.argv[6],
};
fs.writeFileSync(path.join(target, '.paper-studio-config.json'), JSON.stringify(cfg, null, 2) + '\n');
const scPath = path.join(target, 'sidecars', 'paper-studio', 'sidecar.json');
const sc = JSON.parse(fs.readFileSync(scPath, 'utf8'));
sc.command = cfg.nodePath;
fs.writeFileSync(scPath, JSON.stringify(sc, null, 2) + '\n');
" "$TARGET_DIR" "$ABS_PLATFORM" "$HOST" "$PORT" "$MCP_SET" "$NODE_BIN"

echo "Installed agy-paper-studio -> $TARGET_DIR"
