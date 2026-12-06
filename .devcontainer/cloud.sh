#!/usr/bin/env bash
# Osmo Cloud Browser: make sure Node 22+ exists, start the server on port 8787,
# and make the port reachable from Osmo OS (the server itself requires the Osmo OS key).
DIR="$(cd "$(dirname "$0")/.." && pwd)"
need_node() { ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; }
if need_node; then
  echo ">> Installing Node 22…"
  F=$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | grep -o 'node-v22[^ ]*-linux-x64.tar.xz' | head -1)
  curl -fsSL "https://nodejs.org/dist/latest-v22.x/$F" | sudo tar -xJ -C /usr/local --strip-components=1
  hash -r
fi
if ! pgrep -f "cloud-browser/server.js" >/dev/null; then
  nohup node "$DIR/cloud-browser/server.js" > /tmp/osmo-cloud.log 2>&1 &
  sleep 3
fi
if [ -n "$CODESPACE_NAME" ] && command -v gh >/dev/null; then
  gh codespace ports visibility 8787:public -c "$CODESPACE_NAME" >/dev/null 2>&1 || true
fi
echo ">> Osmo Cloud Browser: https://${CODESPACE_NAME:-localhost}-8787.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-app.github.dev}"
