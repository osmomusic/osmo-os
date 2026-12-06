#!/usr/bin/env bash
# Runs every time the codespace starts (and once after setup): wait for the desktop and Chrome, then open Chrome
(
  for i in $(seq 1 150); do
    if [ -e /tmp/.X11-unix/X1 ] && command -v chrome >/dev/null; then break; fi
    sleep 2
  done
  sleep 3
  pgrep -f google-chrome >/dev/null || DISPLAY=:1 nohup chrome >/tmp/chrome.log 2>&1 &
) >/dev/null 2>&1 &
