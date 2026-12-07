// Osmo Remote Host — Osmo Softwares
'use strict';
const { app, BrowserWindow, ipcMain, session, desktopCapturer, safeStorage, Notification, Tray, Menu, nativeImage, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const { createInput } = require('./input');

const PAGE = path.join(__dirname, 'host.html');
const PAGE_URL = pathToFileURL(PAGE).href;
let win = null, tray = null, connected = false, quitting = false;
const input = createInput((m) => console.error('[input]', m));

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => showWin());

/* ---------- settings (fixed password key encrypted with Windows DPAPI) ---------- */
const CFG = () => path.join(app.getPath('userData'), 'host.json');
function readCfg() { try { return JSON.parse(fs.readFileSync(CFG(), 'utf8')); } catch (e) { return {}; } }
function writeCfg(c) { fs.mkdirSync(path.dirname(CFG()), { recursive: true }); fs.writeFileSync(CFG(), JSON.stringify(c), { mode: 0o600 }); }
function publicCfg() {
  const c = readCfg();
  let fixedKey = null;
  if (c.fixedKey && safeStorage.isEncryptionAvailable()) { try { fixedKey = safeStorage.decryptString(Buffer.from(c.fixedKey, 'base64')); } catch (e) {} }
  return { id: /^\d{9}$/.test(c.id || '') ? c.id : null, fixedKey, control: c.control !== false, boot: !!c.boot, name: os.hostname().slice(0, 60) };
}

const fromPage = (e) => win && e.sender === win.webContents && e.senderFrame === win.webContents.mainFrame;
ipcMain.handle('host-config', (e) => (fromPage(e) ? publicCfg() : null));
ipcMain.handle('host-save', (e, patch) => {
  if (!fromPage(e) || !patch || typeof patch !== 'object') return false;
  const c = readCfg();
  if ('id' in patch && /^\d{9}$/.test(String(patch.id)) && !c.id) c.id = String(patch.id);
  if ('control' in patch) c.control = !!patch.control;
  if ('boot' in patch) { c.boot = !!patch.boot; app.setLoginItemSettings({ openAtLogin: c.boot, args: ['--hidden'] }); }
  if ('fixedKey' in patch) {
    if (patch.fixedKey === null) delete c.fixedKey;
    else if (typeof patch.fixedKey === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(patch.fixedKey)) {
      if (!safeStorage.isEncryptionAvailable()) return false;
      c.fixedKey = safeStorage.encryptString(patch.fixedKey).toString('base64');
    } else return false;
  }
  writeCfg(c);
  return true;
});
ipcMain.on('host-input', (e, m) => { if (fromPage(e) && connected) input.handle(m); });
ipcMain.on('host-session', (e, on) => {
  if (!fromPage(e)) return;
  connected = !!on;
  if (!connected) input.releaseAll();
  updateTray();
  if (Notification.isSupported()) new Notification({ title: 'Osmo Remote Host', body: connected ? 'מחשב מרוחק התחבר למחשב הזה' : 'החיבור המרוחק הסתיים' }).show();
  if (connected) showWin();
});

function showWin() { if (!win) return; if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
function updateTray() {
  if (!tray) return;
  tray.setToolTip(connected ? 'Osmo Remote Host — מחובר' : 'Osmo Remote Host — מוכן');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'פתח', click: showWin },
    { label: 'נתק את החיבור', enabled: connected, click: () => win && win.webContents.send('host-kick') },
    { type: 'separator' },
    { label: 'יציאה', click: () => { quitting = true; app.quit(); } }
  ]));
}

app.enableSandbox();
app.whenReady().then(() => {
  // the page may capture only the main screen, and only through getDisplayMedia (after a successful login)
  session.defaultSession.setDisplayMediaRequestHandler((req, cb) => {
    if (!win || req.frame !== win.webContents.mainFrame) return cb({});
    desktopCapturer.getSources({ types: ['screen'] }).then((s) => cb(s[0] ? { video: s[0] } : {})).catch(() => cb({}));
  });
  session.defaultSession.setPermissionRequestHandler((wc, p, cb) => cb(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => {
    // the page may load its own files and talk only to the two MQTT servers used to set up connections
    const ok = d.url.startsWith('file:') ? d.url.startsWith(pathToFileURL(__dirname).href) : /^wss:\/\/(broker\.emqx\.io:8084|test\.mosquitto\.org:8081)\/?/.test(d.url) || d.url.startsWith('devtools:');
    cb({ cancel: !ok });
  });

  win = new BrowserWindow({
    width: 560, height: 760, minWidth: 460, minHeight: 560, title: 'Osmo Remote Host', backgroundColor: '#f3f6fb', autoHideMenuBar: true,
    icon: path.join(__dirname, 'icon.png'), show: !process.argv.includes('--hidden'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false, devTools: !app.isPackaged, backgroundThrottling: false }
  });
  win.removeMenu();
  win.loadFile(PAGE);
  win.webContents.on('will-navigate', (e, url) => { if (url !== PAGE_URL) e.preventDefault(); });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  // closing the window keeps the host running in the tray, so the computer stays reachable
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } });

  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 16, height: 16 }));
  tray.on('click', showWin);
  updateTray();
});
app.on('before-quit', () => { quitting = true; input.stop(); });
app.on('window-all-closed', () => {});
