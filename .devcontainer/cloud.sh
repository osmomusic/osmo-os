#!/usr/bin/env bash
# Osmo Cloud Browser: make sure Node 22+ exists, start the server on port 8787,
# and make the port reachable from Osmo OS (the server itself requires the Osmo OS key).
DIR="$(cd "$(dirname "$0")/.." && pwd)"
need_node() { ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; }
if need_node; then
  echo ">> Installing Node 22 (checksum verified)…"
  T=$(mktemp -d)
  curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt -o "$T/SHASUMS256.txt"
  F=$(grep -o 'node-v22[^ ]*-linux-x64.tar.xz' "$T/SHASUMS256.txt" | head -1)
  curl -fsSL "https://nodejs.org/dist/latest-v22.x/$F" -o "$T/$F"
  (cd "$T" && grep " $F\$" SHASUMS256.txt | sha256sum -c -) || { echo "!! Node download failed its checksum — not installing"; rm -rf "$T"; exit 1; }
  sudo tar -xJf "$T/$F" -C /usr/local --strip-components=1
  rm -rf "$T"; hash -r
fi
# "osmo-cloud relink": forget the linked Osmo OS and open a new 15-minute linking window
if [ "$1" = "relink" ]; then
  rm -f "$HOME/.osmo-cloud-key"
  pkill -f "cloud-browser/server.js" 2>/dev/null; sleep 1
  echo ">> Unlinked. Open Osmo OS in the next 15 minutes to link it again."
fi
if ! pgrep -f "cloud-browser/server.js" >/dev/null; then
  nohup node "$DIR/cloud-browser/server.js" > /tmp/osmo-cloud.log 2>&1 &
  sleep 3
fi
if [ -n "$CODESPACE_NAME" ] && command -v gh >/dev/null; then
  gh codespace ports visibility 8787:public -c "$CODESPACE_NAME" >/dev/null 2>&1 || true
fi
echo ">> Osmo Cloud Browser: https://${CODESPACE_NAME:-localhost}-8787.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-app.github.dev}"
