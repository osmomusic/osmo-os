#!/usr/bin/env bash
# Runs every time the codespace starts: wait for the desktop, then open Chrome
(
  for i in $(seq 1 60); do
    if DISPLAY=:1 xdpyinfo >/dev/null 2>&1 || [ -e /tmp/.X11-unix/X1 ]; then break; fi
    sleep 2
  done
  pgrep -f google-chrome >/dev/null || DISPLAY=:1 nohup chrome >/tmp/chrome.log 2>&1 &
) >/dev/null 2>&1 &
