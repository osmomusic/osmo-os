#!/usr/bin/env bash
# Osmo OS remote desktop — one-time setup (runs when the codespace is created)
set -e
echo ">> Installing Google Chrome, Hebrew fonts and desktop tools…"
sudo apt-get update -y
sudo apt-get install -y wget fonts-noto-core fonts-noto-color-emoji fonts-culmus locales xdg-utils feh
sudo locale-gen he_IL.UTF-8 en_US.UTF-8 || true
wget -q -O /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo apt-get install -y /tmp/chrome.deb
rm -f /tmp/chrome.deb

# Chrome inside a container needs these flags
sudo tee /usr/local/bin/chrome >/dev/null <<'SH'
#!/usr/bin/env bash
exec google-chrome-stable --no-sandbox --disable-dev-shm-usage --no-first-run --start-maximized "${@:-https://www.google.com}"
SH
sudo chmod +x /usr/local/bin/chrome

# Add Chrome to the desktop right-click menu (Fluxbox)
mkdir -p ~/.fluxbox
if [ -f ~/.fluxbox/menu ] && ! grep -q "Google Chrome" ~/.fluxbox/menu; then
  sed -i '0,/\[begin\].*/s//&\n    [exec] (Google Chrome) {chrome}\n    [exec] (Terminal) {x-terminal-emulator}\n    [separator]/' ~/.fluxbox/menu
elif [ ! -f ~/.fluxbox/menu ]; then
  printf '[begin] (Osmo OS)\n    [exec] (Google Chrome) {chrome}\n    [exec] (Terminal) {x-terminal-emulator}\n[end]\n' > ~/.fluxbox/menu
fi
# osmo-install: install any Linux software by name (e.g. osmo-install vlc gimp audacity)
sudo tee /usr/local/bin/osmo-install >/dev/null <<'SH'
#!/usr/bin/env bash
if [ $# -eq 0 ]; then
  echo "Usage: osmo-install <app> [app...]   e.g. osmo-install vlc gimp audacity inkscape libreoffice"
  echo "Search: apt-cache search <word>      Remove: sudo apt-get remove <app>"
  exit 1
fi
sudo apt-get update -y >/dev/null
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y "$@" && echo ">> Installed: $* — find it in the right-click menu or run it by name."
for app in "$@"; do
  if command -v "$app" >/dev/null && [ -f ~/.fluxbox/menu ] && ! grep -q "{$app}" ~/.fluxbox/menu; then
    sed -i "0,/\[begin\].*/s//&\n    [exec] ($app) {$app}/" ~/.fluxbox/menu
  fi
done
SH
sudo chmod +x /usr/local/bin/osmo-install
sudo apt-get install -y xterm >/dev/null || true
# osmo-cloud: start the cloud browser, or "osmo-cloud relink" to link a different Osmo OS
sudo tee /usr/local/bin/osmo-cloud >/dev/null <<SH
#!/usr/bin/env bash
exec bash "$(cd "$(dirname "$0")" && pwd)/cloud.sh" "\$@"
SH
sudo chmod +x /usr/local/bin/osmo-cloud
mkdir -p ~/Desktop ~/Documents ~/Downloads ~/Music ~/Pictures
echo ">> Osmo OS remote desktop is ready."

# open Chrome now that it is installed
bash "$(dirname "$0")/start.sh"
