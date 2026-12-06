// Osmo OS — Windows app (Osmo Softwares)
// Runs the Osmo OS desktop with a real Chromium engine, so the built-in browser can open any website.
const { app, BrowserWindow, session, ipcMain, shell, Menu } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');

const APP_FILE = path.join(__dirname, 'app', 'index.html');
const APP_URL = pathToFileURL(APP_FILE).href;
const isWeb = (u) => { try { const x = new URL(u); return (x.protocol === 'https:' || x.protocol === 'http:') && !x.username && !x.password; } catch (e) { return false; } };
const safeName = (n) => (path.basename(String(n || 'download')).replace(/[\\/:*?"<>|\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, '_').replace(/^\.+/, '').slice(0, 120)) || 'download';

// one copy of Osmo OS at a time
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

let win = null;

// Present as regular Chrome so sites treat the built-in browser like a normal browser
app.userAgentFallback = app.userAgentFallback.replace(/\s(Electron|osmo-os|Osmo OS)\/\S+/g, '');

const ALLOWED_PERMISSIONS = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock']);

function hookSession(ses) {
  ses.setPermissionRequestHandler((wc, permission, cb) => cb(ALLOWED_PERMISSIONS.has(permission)));
  ses.setPermissionCheckHandler((wc, permission) => ALLOWED_PERMISSIONS.has(permission));
  ses.setDevicePermissionHandler(() => false); // no USB / serial / HID access for websites
  ses.on('will-download', (e, item) => {
    const dir = app.getPath('downloads');
    let name = safeName(item.getFilename()), file = path.join(dir, name);
    // never overwrite an existing file
    for (let i = 1; require('fs').existsSync(file) && i < 1000; i++) { const ext = path.extname(name); file = path.join(dir, `${path.basename(name, ext)} (${i})${ext}`); }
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
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
      webviewTag: true
    }
  });
  Menu.setApplicationMenu(null);
  win.maximize();
  win.loadFile(APP_FILE);

  // The Osmo OS shell itself never navigates away; "open outside" links go to the system browser
  win.webContents.on('will-navigate', (e, url) => { if (url.split('#')[0] !== APP_URL) e.preventDefault(); });
  win.webContents.on('will-redirect', (e, url) => { if (url.split('#')[0] !== APP_URL) e.preventDefault(); });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isWeb(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
  });
}

app.on('web-contents-created', (e, wc) => {
  // Lock down every embedded browser view
  wc.on('will-attach-webview', (ev, prefs, params) => {
    delete prefs.preload;
    delete prefs.preloadURL;
    prefs.nodeIntegration = false;
    prefs.nodeIntegrationInSubFrames = false;
    prefs.contextIsolation = true;
    prefs.sandbox = true;
    prefs.webSecurity = true;
    prefs.allowRunningInsecureContent = false;
    // websites only, always in the in-memory session; only the Osmo OS shell may create browser views
    if (wc !== (win && win.webContents) || !isWeb(params.src) || (params.partition && params.partition !== 'osmo')) ev.preventDefault();
    params.partition = 'osmo';
  });
  // Pop-ups and target=_blank links from websites open as a new tab in the Osmo browser
  if (wc.getType() === 'webview') {
    wc.setWindowOpenHandler(({ url }) => { if (isWeb(url)) send('osmo-open', url); return { action: 'deny' }; });
    wc.on('will-navigate', (e, url) => { if (!isWeb(url)) e.preventDefault(); });
    wc.on('will-frame-navigate', (e) => { if (e.url && !isWeb(e.url) && !/^(about:|data:|blob:)/.test(e.url)) e.preventDefault(); });
  }
  // websites may not open new Electron windows of any kind
  if (wc.getType() !== 'webview' && wc !== (win && win.webContents)) wc.setWindowOpenHandler(() => ({ action: 'deny' }));
});

ipcMain.on('osmo-show', (e, file) => {
  // only the Osmo OS shell may ask, and only for a file inside the Downloads folder
  if (!win || e.sender !== win.webContents || e.senderFrame !== win.webContents.mainFrame || typeof file !== 'string') return;
  const dl = path.resolve(app.getPath('downloads')), f = path.resolve(file);
  if (f.startsWith(dl + path.sep)) shell.showItemInFolder(f);
});

app.enableSandbox(); // every renderer runs in Chromium's sandbox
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
