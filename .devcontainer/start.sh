#!/usr/bin/env bash
# Runs every time the codespace starts (and once after setup)
HERE="$(cd "$(dirname "$0")" && pwd)"
# 1) Osmo Cloud Browser (real Chrome streamed into the Osmo OS browser window)
(command -v google-chrome-stable >/dev/null && bash "$HERE/cloud.sh") >/tmp/osmo-cloud-start.log 2>&1 &
# 2) Chrome on the remote desktop (port 6080)
(
  for i in $(seq 1 150); do
    if [ -e /tmp/.X11-unix/X1 ] && command -v chrome >/dev/null; then break; fi
    sleep 2
  done
  sleep 3
  pgrep -f "google-chrome.*--start-maximized" >/dev/null || DISPLAY=:1 nohup chrome >/tmp/chrome.log 2>&1 &
) >/dev/null 2>&1 &
