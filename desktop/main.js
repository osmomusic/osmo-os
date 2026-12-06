// Osmo OS — Windows app (Osmo Softwares)
// Runs the Osmo OS desktop with a real Chromium engine, so the built-in browser can open any website.
const { app, BrowserWindow, session, ipcMain, shell, Menu } = require('electron');
const path = require('path');

let win = null;

// Present as regular Chrome so sites treat the built-in browser like a normal browser
app.userAgentFallback = app.userAgentFallback.replace(/\s(Electron|osmo-os|Osmo OS)\/\S+/g, '');

const ALLOWED_PERMISSIONS = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock']);

function hookSession(ses) {
  ses.setPermissionRequestHandler((wc, permission, cb) => cb(ALLOWED_PERMISSIONS.has(permission)));
  ses.on('will-download', (e, item) => {
    const file = path.join(app.getPath('downloads'), item.getFilename());
    item.setSavePath(file);
    send('osmo-dl', { name: item.getFilename(), state: 'start' });
    item.once('done', (ev, state) => send('osmo-dl', { name: item.getFilename(), state, path: file }));
  });
}

function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 880,
    title: 'Osmo OS',
    backgroundColor: '#05080D',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true
    }
  });
  Menu.setApplicationMenu(null);
  win.maximize();
  win.loadFile(path.join(__dirname, 'app', 'index.html'));

  // The Osmo OS shell itself never navigates away; "open outside" links go to the system browser
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) e.preventDefault(); });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
  });
}

app.on('web-contents-created', (e, wc) => {
  // Lock down every embedded browser view
  wc.on('will-attach-webview', (ev, prefs) => {
    delete prefs.preload;
    prefs.nodeIntegration = false;
    prefs.contextIsolation = true;
  });
  // Pop-ups and target=_blank links from websites open as a new tab in the Osmo browser
  if (wc.getType() === 'webview') {
    wc.setWindowOpenHandler(({ url }) => { send('osmo-open', url); return { action: 'deny' }; });
  }
});

ipcMain.on('osmo-show', (e, file) => { if (typeof file === 'string') shell.showItemInFolder(file); });

app.whenReady().then(() => {
  hookSession(session.defaultSession);
  hookSession(session.fromPartition('osmo')); // in-memory: nothing from browsing is kept on disk
  createWindow();
});

// Secure session: wipe everything the app stored when it closes
app.on('before-quit', async (e) => {
  if (app.__wiped) return;
  e.preventDefault();
  app.__wiped = true;
  try {
    await session.defaultSession.clearStorageData();
    await session.defaultSession.clearCache();
    await session.fromPartition('osmo').clearStorageData();
  } catch (err) {}
  app.quit();
});
app.on('window-all-closed', () => app.quit());
