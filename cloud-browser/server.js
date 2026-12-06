// Osmo Cloud Browser — Osmo Softwares
// Runs a real Chrome on the server and streams it into the Osmo OS browser window.
// Zero dependencies: needs Node 22+ (built-in WebSocket client) and Google Chrome.
'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const PORT = +process.env.PORT || 8787;
const CDP_PORT = +process.env.CDP_PORT || 9333;
const HOME = os.homedir();
let DL = '';
const KEYF = path.join(HOME, '.osmo-cloud-key');
const CHROME = process.env.CHROME || ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
const MAX_FILE = 300e6;
const IDLE_WIPE_MS = 30000; // Osmo OS window closed for this long -> close Chrome and erase its data
const LINK_WINDOW_MS = 15 * 60e3; // a new Osmo OS can link only in the first 15 minutes after the server starts
const MAX_TABS = 40;
const MAX_MSG = 256 * 1024;      // largest message accepted from the Osmo OS window
const PRE_AUTH_MSG = 1024;       // largest message before the key is checked
const AUTH_TIMEOUT_MS = 10000;
const STARTED = Date.now();
// pages may never reach the server itself, Chrome's control port or the private network
const PRIVATE_HOST = /^(localhost|.*\.localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|\[?::1?\]?|\[?f[cd][0-9a-f]{2}:.*|\[?fe80:.*|metadata\.google\.internal)$/i;
function allowedUrl(u) {
  if (u === 'about:blank') return true;
  let x; try { x = new URL(u); } catch (e) { return false; }
  if (!/^https?:$/.test(x.protocol) || x.username || x.password) return false;
  const h = x.hostname.replace(/^\[|\]$/g, '');
  if (PRIVATE_HOST.test(h) || PRIVATE_HOST.test('[' + h + ']')) return false;
  if (/^\d+$/.test(h) || /^0x/i.test(h)) return false; // numeric host tricks (e.g. http://2130706433/)
  return true;
}
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ---------------- Chrome over the DevTools protocol ---------------- */
let chromeProc = null, cdp = null, cdpReady = null, cmdId = 0, UA = '', ready = false, creating = 0, popN = 0;
const waiters = new Map();
const tabs = new Map();      // client tab id -> tab
const bySession = new Map();
const byTarget = new Map();
const downloads = new Map(); // guid -> filename
let client = null, active = null, size = { w: 1280, h: 800 };

function cdpSend(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    if (!cdp || cdp.readyState !== 1) return reject(new Error('browser not running'));
    const id = ++cmdId;
    waiters.set(id, { resolve, reject });
    cdp.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
  });
}

let PROFILE = '';

async function startChrome() {
  if (!CHROME) throw new Error('Google Chrome is not installed');
  // a Chrome left over from an earlier run would hand its old tabs to us: close it first
  try { require('child_process').spawnSync('pkill', ['-f', 'osmo-chrome-']); } catch (e) {}
  await new Promise((r) => setTimeout(r, 700));
  // a fresh, temporary profile every time: no sign-ins, cookies or history survive a session
  PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'osmo-chrome-'));
  DL = fs.mkdtempSync(path.join(os.tmpdir(), 'osmo-dl-'));
  const proc = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${CDP_PORT}`, '--remote-debugging-address=127.0.0.1',
    '--host-resolver-rules=MAP localhost ~NOTFOUND, MAP *.localhost ~NOTFOUND, MAP metadata.google.internal ~NOTFOUND',
    '--disable-sync', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-domain-reliability', '--no-pings', '--metrics-recording-only', '--password-store=basic',
    '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${PROFILE}`, '--window-size=1280,800', '--lang=he-IL',
    '--autoplay-policy=no-user-gesture-required', 'about:blank'
  ], { stdio: 'ignore' });
  chromeProc = proc;
  const myProfile = PROFILE, myDl = DL;
  proc.on('exit', (code) => { log('chrome exited', code); wipeDirs(myProfile, myDl); if (chromeProc !== proc) return; chromeProc = null; if (cdp) try { cdp.close(); } catch (e) {} cdp = null; cdpReady = null; resetTabs(); });
  for (let i = 0; i < 150; i++) {
    try {
      const j = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
      UA = String(j['User-Agent'] || '').replace('HeadlessChrome', 'Chrome');
      return j.webSocketDebuggerUrl;
    } catch (e) { await new Promise((r) => setTimeout(r, 200)); }
  }
  throw new Error('Chrome did not start');
}

function ensureBrowser() {
  if (cdp && cdp.readyState === 1) return Promise.resolve();
  if (cdpReady) return cdpReady;
  cdpReady = (async () => {
    const url = await startChrome();
    cdp = new WebSocket(url);
    await new Promise((res, rej) => { cdp.onopen = res; cdp.onerror = () => rej(new Error('cannot reach Chrome')); });
    cdp.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id) {
        const w = waiters.get(m.id);
        if (w) { waiters.delete(m.id); m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result); }
        return;
      }
      onEvent(m);
    };
    cdp.onclose = () => { cdp = null; cdpReady = null; resetTabs(); log('browser connection closed'); };
    await cdpSend('Target.setDiscoverTargets', { discover: true });
    await cdpSend('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: DL, eventsEnabled: true });
    setTimeout(() => { ready = true; }, 600);
    log('Chrome ready');
  })().catch((e) => { cdpReady = null; throw e; });
  return cdpReady;
}

function wipeDirs(...dirs) { for (const d of dirs) { if (d && d.startsWith(os.tmpdir())) try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} } }

let wipeTimer = null;
function stopBrowser() {
  log('Osmo OS window closed: closing Chrome and erasing the session');
  const p = chromeProc;
  try { if (cdp) cdp.close(); } catch (e) {}
  try { if (p) p.kill(); } catch (e) {}
  cdp = null; cdpReady = null; resetTabs();
}

function resetTabs() { tabs.clear(); bySession.clear(); byTarget.clear(); active = null; ready = false; }

async function attach(id, targetId) {
  const { sessionId } = await cdpSend('Target.attachToTarget', { targetId, flatten: true });
  const t = { id, targetId, sessionId, url: '', title: '' };
  tabs.set(id, t); bySession.set(sessionId, t); byTarget.set(targetId, t);
  await cdpSend('Page.enable', {}, sessionId);
  await cdpSend('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] }, sessionId).catch(() => {});
  if (UA) await cdpSend('Emulation.setUserAgentOverride', { userAgent: UA, acceptLanguage: 'he-IL,he,en-US,en' }, sessionId).catch(() => {});
  await metrics(t);
  return t;
}

function metrics(t) {
  return cdpSend('Emulation.setDeviceMetricsOverride', { width: size.w, height: size.h, deviceScaleFactor: 1, mobile: false }, t.sessionId).catch(() => {});
}

async function openTab(id, url) {
  creating++;
  try {
    const { targetId } = await cdpSend('Target.createTarget', { url: 'about:blank' });
    const t = await attach(id, targetId);
    if (url) await navigate(t, url);
    return t;
  } finally { setTimeout(() => creating--, 300); }
}

function navigate(t, url) {
  if (!allowedUrl(url)) { toClient({ t: 'err', m: 'blocked address' }); return Promise.resolve(); }
  return cdpSend('Page.navigate', { url }, t.sessionId).catch((e) => toClient({ t: 'err', m: e.message }));
}

async function show(t) {
  if (active && active !== t) cdpSend('Page.stopScreencast', {}, active.sessionId).catch(() => {});
  active = t;
  if (!t) return;
  await metrics(t);
  await cdpSend('Target.activateTarget', { targetId: t.targetId }).catch(() => {});
  await cdpSend('Page.startScreencast', { format: 'jpeg', quality: 65, maxWidth: size.w, maxHeight: size.h, everyNthFrame: 1 }, t.sessionId).catch(() => {});
  toClient({ t: 'info', id: t.id, url: t.url, title: t.title });
}

function readTitle(t) {
  cdpSend('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, t.sessionId).then((r) => {
    const title = r && r.result && typeof r.result.value === 'string' ? r.result.value.trim().slice(0, 300) : '';
    if (title && title !== t.title) { t.title = title; toClient({ t: 'info', id: t.id, url: t.url, title }); }
  }).catch(() => {});
}

function forget(t) {
  tabs.delete(t.id); bySession.delete(t.sessionId); byTarget.delete(t.targetId);
  if (active === t) active = null;
}

function onEvent(m) {
  const p = m.params || {};
  switch (m.method) {
    case 'Fetch.requestPaused': {
      const ok = allowedUrl(p.request && p.request.url);
      if (!ok) log('blocked a page request to a private or invalid address');
      cdpSend(ok ? 'Fetch.continueRequest' : 'Fetch.failRequest', ok ? { requestId: p.requestId } : { requestId: p.requestId, errorReason: 'BlockedByClient' }, m.sessionId).catch(() => {});
      return;
    }
    case 'Page.screencastFrame': {
      cdpSend('Page.screencastFrameAck', { sessionId: p.sessionId }, m.sessionId).catch(() => {});
      const t = bySession.get(m.sessionId);
      if (t && t === active && client) { const idb = Buffer.from(t.id); client.sendBinary(Buffer.concat([Buffer.from([0, idb.length]), idb, Buffer.from(p.data, 'base64')])); }
      return;
    }
    case 'Page.domContentEventFired':
    case 'Page.loadEventFired':
    case 'Page.navigatedWithinDocument': {
      const t = bySession.get(m.sessionId);
      if (t) setTimeout(() => readTitle(t), m.method === 'Page.navigatedWithinDocument' ? 400 : 0);
      return;
    }
    case 'Target.targetInfoChanged': {
      const i = p.targetInfo, t = byTarget.get(i.targetId);
      if (t && (t.url !== i.url || t.title !== i.title)) {
        const urlChanged = t.url !== i.url;
        t.url = i.url;
        if (i.title && !i.url.includes(i.title)) t.title = i.title; else if (urlChanged) t.title = '';
        toClient({ t: 'info', id: t.id, url: t.url, title: t.title });
      }
      return;
    }
    case 'Target.targetCreated': {
      const i = p.targetInfo;
      if (!ready || i.type !== 'page' || byTarget.has(i.targetId)) return;
      if (!i.openerId && creating > 0) return;
      if (tabs.size >= MAX_TABS) { cdpSend('Target.closeTarget', { targetId: i.targetId }).catch(() => {}); return; }
      const id = 's' + (++popN);
      attach(id, i.targetId).then(() => toClient({ t: 'popup', id, url: i.url })).catch(() => {});
      return;
    }
    case 'Target.targetDestroyed': {
      const t = byTarget.get(p.targetId);
      if (t) { forget(t); toClient({ t: 'gone', id: t.id }); }
      return;
    }
    case 'Browser.downloadWillBegin':
      downloads.set(p.guid, safeName(p.suggestedFilename));
      toClient({ t: 'dl', state: 'start', name: downloads.get(p.guid) });
      return;
    case 'Browser.downloadProgress': {
      const name = downloads.get(p.guid);
      if (!name) return;
      if (p.state === 'completed') { downloads.delete(p.guid); sendFile(p.guid, name); }
      else if (p.state === 'canceled') { downloads.delete(p.guid); toClient({ t: 'dl', state: 'canceled', name }); }
      return;
    }
  }
}

function safeName(n) {
  n = path.basename(String(n || 'download')).replace(/[\\/:*?"<>|\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, '_').replace(/^\.+/, '').slice(0, 120);
  return n || 'download';
}

function sendFile(guid, name) {
  if (!/^[\w-]+$/.test(String(guid))) return;
  const file = path.join(DL, guid);
  fs.stat(file, (err, st) => {
    if (err || !client) return;
    if (st.size > MAX_FILE) return toClient({ t: 'dl', state: 'big', name });
    const data = fs.readFileSync(file), CH = 512 * 1024, n = Math.max(1, Math.ceil(data.length / CH));
    for (let i = 0; i < n; i++) client.sendText(JSON.stringify({ t: 'file', fid: guid, name, i, n, data: data.subarray(i * CH, (i + 1) * CH).toString('base64') }));
    toClient({ t: 'dl', state: 'completed', name });
    try { fs.unlinkSync(file); } catch (e) {}
  });
}

function toClient(m) { if (client) client.sendText(JSON.stringify(m)); }

/* ---------------- input from the Osmo OS window ---------------- */
const MODS = (m = {}) => (m.a ? 1 : 0) | (m.c ? 2 : 0) | (m.m ? 4 : 0) | (m.s ? 8 : 0);
const MOUSE_T = new Set(['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel']);
const MOUSE_B = new Set(['none', 'left', 'middle', 'right', 'back', 'forward']);
const EDIT = { a: 'selectAll', c: 'copy', x: 'cut', z: 'undo', y: 'redo' };

function input(t, m) {
  const s = t.sessionId;
  const num = (v, lo, hi) => Math.max(lo, Math.min(hi, +v || 0));
  if (m.t === 'mouse') {
    if (!MOUSE_T.has(m.type)) return;
    return cdpSend('Input.dispatchMouseEvent', {
      type: m.type, x: num(m.x, 0, 4000), y: num(m.y, 0, 4000), button: MOUSE_B.has(m.button) ? m.button : 'none', buttons: num(m.buttons, 0, 31) | 0,
      clickCount: num(m.clickCount, 0, 3) | 0, modifiers: MODS(m.mods), deltaX: num(m.dx, -5000, 5000), deltaY: num(m.dy, -5000, 5000)
    }, s).catch(() => {});
  }
  if (m.t === 'key') {
    const mods = MODS(m.mods);
    const kc = num(m.kc, 0, 255) | 0;
    const base = { modifiers: mods, key: String(m.key || '').slice(0, 32), code: String(m.code || '').slice(0, 32), windowsVirtualKeyCode: kc, nativeVirtualKeyCode: kc };
    if (m.type === 'up') return cdpSend('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, s).catch(() => {});
    if (m.text) { const tx = String(m.text).slice(0, 8); return cdpSend('Input.dispatchKeyEvent', { type: 'keyDown', text: tx, unmodifiedText: tx, ...base }, s).catch(() => {}); }
    const cmd = (m.mods && (m.mods.c || m.mods.m)) ? EDIT[String(m.key).toLowerCase()] : null;
    return cdpSend('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base, ...(cmd ? { commands: [cmd] } : {}) }, s)
      .then(() => (m.key === 'Enter' ? cdpSend('Input.dispatchKeyEvent', { type: 'char', text: '\r', ...base }, s) : 0))
      .catch(() => {});
  }
  if (m.t === 'text') return cdpSend('Input.insertText', { text: String(m.text).slice(0, 20000) }, s).catch(() => {});
}

/* ---------------- minimal WebSocket server (RFC 6455) ---------------- */
function wsAccept(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || !/^[A-Za-z0-9+/]{22}==$/.test(key) || req.headers['sec-websocket-version'] !== '13') { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return null; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  const ws = { onText: null, onClose: null, closed: false, limit: PRE_AUTH_MSG };
  const frame = (op, data) => {
    if (ws.closed) return;
    const len = data.length;
    let h;
    if (len < 126) h = Buffer.from([0x80 | op, len]);
    else if (len < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(len, 2); }
    else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); }
    socket.write(Buffer.concat([h, data]));
  };
  ws.sendText = (s) => frame(1, Buffer.from(s));
  ws.sendBinary = (b) => { if (socket.writableLength < 3e6) frame(2, b); }; // drop video frames when the line is busy
  ws.close = () => { if (ws.closed) return; try { frame(8, Buffer.alloc(0)); } catch (e) {} ws.closed = true; socket.end(); };
  let buf = Buffer.alloc(0), frag = [], fragOp = 0;
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    if (buf.length > ws.limit + 64) return ws.close();
    while (buf.length >= 2) {
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > ws.limit || !masked) return ws.close(); // clients must mask; no oversized messages
      const mo = 4;
      if (buf.length < off + mo + len) return;
      let payload = Buffer.from(buf.subarray(off + mo, off + mo + len));
      if (masked) { const mk = buf.subarray(off, off + 4); for (let i = 0; i < payload.length; i++) payload[i] ^= mk[i & 3]; }
      buf = buf.subarray(off + mo + len);
      if (op === 8) return ws.close();
      if (op === 9) { frame(10, payload); continue; }
      if (op === 10) continue;
      if (op === 0) { frag.push(payload); if (frag.reduce((a, b) => a + b.length, 0) > ws.limit) return ws.close(); if (fin) { const all = Buffer.concat(frag); frag = []; if (fragOp === 1 && ws.onText) ws.onText(all.toString()); } continue; }
      if (!fin) { fragOp = op; frag = [payload]; continue; }
      if (op === 1 && ws.onText) ws.onText(payload.toString());
    }
  });
  let done = false;
  const end = () => { if (done) return; done = true; ws.closed = true; if (ws.onClose) ws.onClose(); };
  socket.on('close', end);
  socket.on('error', end);
  return ws;
}

function readKey() { try { return fs.readFileSync(KEYF, 'utf8').trim(); } catch (e) { return ''; } }

const fails = new Map(); // ip -> { n, until }
function blocked(ip) { const f = fails.get(ip); return f && f.until > Date.now(); }
function failed(ip) {
  const f = fails.get(ip) || { n: 0, until: 0 };
  f.n++; if (f.n >= 5) { f.until = Date.now() + Math.min(3600e3, 60e3 * 2 ** (f.n - 5)); log('too many wrong keys from one address: blocked for a while'); }
  fails.set(ip, f);
  if (fails.size > 5000) fails.clear();
}

function onClient(ws, ip) {
  let authed = false, chain = Promise.resolve();
  const authTimer = setTimeout(() => { if (!authed) ws.close(); }, AUTH_TIMEOUT_MS);
  ws.onText = (txt) => {
    let peek;
    try { peek = JSON.parse(txt); } catch (e) { return; }
    // input goes straight through; everything else runs strictly in order
    if (authed && (peek.t === 'mouse' || peek.t === 'key' || peek.t === 'text')) return handle(txt);
    chain = chain.then(() => handle(txt)).catch(() => {});
  };
  const handle = async (txt) => {
    let m;
    try { m = JSON.parse(txt); } catch (e) { return; }
    if (!authed) {
      if (m.t !== 'auth' || typeof m.key !== 'string' || !/^[0-9a-f]{32,128}$/i.test(m.key)) { failed(ip); return ws.close(); }
      let key = readKey();
      if (!key) {
        if (Date.now() - STARTED > LINK_WINDOW_MS) { log('link refused: the 15-minute linking window is over (run osmo-cloud again to reopen it)'); ws.sendText(JSON.stringify({ t: 'denied' })); return ws.close(); }
        fs.writeFileSync(KEYF, m.key, { mode: 0o600 }); key = m.key; log('cloud browser linked to an Osmo OS');
      }
      // compare fixed-length hashes so neither the content nor the length of the key leaks through timing
      const a = crypto.createHash('sha256').update(key).digest(), b = crypto.createHash('sha256').update(m.key).digest();
      if (!crypto.timingSafeEqual(a, b)) { failed(ip); ws.sendText(JSON.stringify({ t: 'denied' })); return ws.close(); }
      fails.delete(ip);
      authed = true; clearTimeout(authTimer); ws.limit = MAX_MSG;
      clearTimeout(wipeTimer);
      if (client && client !== ws) client.close();
      client = ws;
      try { await ensureBrowser(); }
      catch (e) { ws.sendText(JSON.stringify({ t: 'err', m: e.message })); return; }
      ws.sendText(JSON.stringify({ t: 'ok', tabs: [...tabs.values()].map((t) => ({ id: t.id, url: t.url, title: t.title })) }));
      return;
    }
    const id = typeof m.id === 'string' ? m.id.slice(0, 40) : '';
    const t = id && tabs.get(id);
    try {
      switch (m.t) {
        case 'open': {
          const url = String(m.url || '');
          if (t) { await navigate(t, url); await show(t); }
          else if (id && tabs.size < MAX_TABS) { const nt = await openTab(id, url); await show(nt); }
          break;
        }
        case 'myip': {
          // the server's public address: what websites see when browsing through the cloud browser
          let ip = '';
          try { ip = String((await (await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(6000) })).json()).ip || '').slice(0, 64); } catch (e) {}
          ws.sendText(JSON.stringify({ t: 'myip', rid: String(m.rid || '').slice(0, 40), ip }));
          break;
        }
        case 'go': if (t) await navigate(t, String(m.url || '')); break;
        case 'show': if (t) await show(t); break;
        case 'back': case 'fwd': {
          if (!t) break;
          const h = await cdpSend('Page.getNavigationHistory', {}, t.sessionId);
          const e = h.entries[h.currentIndex + (m.t === 'back' ? -1 : 1)];
          if (e) await cdpSend('Page.navigateToHistoryEntry', { entryId: e.id }, t.sessionId);
          break;
        }
        case 'reload': if (t) await cdpSend('Page.reload', {}, t.sessionId); break;
        case 'close': if (t) { forget(t); await cdpSend('Target.closeTarget', { targetId: t.targetId }).catch(() => {}); } break;
        case 'size': {
          size = { w: Math.max(200, Math.min(2560, m.w | 0)), h: Math.max(200, Math.min(1600, m.h | 0)) };
          if (active) await show(active);
          break;
        }
        default: if (t) input(t, m);
      }
    } catch (e) { ws.sendText(JSON.stringify({ t: 'err', m: String(e.message || e).slice(0, 200) })); }
  };
  ws.onClose = () => {
    clearTimeout(authTimer);
    if (client !== ws) return;
    client = null;
    if (active) cdpSend('Page.stopScreencast', {}, active.sessionId).catch(() => {});
    active = null;
    clearTimeout(wipeTimer);
    wipeTimer = setTimeout(() => { if (!client) stopBrowser(); }, IDLE_WIPE_MS);
  };
}

/* ---------------- HTTP ---------------- */
const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Osmo Cloud Browser</title>
<body style="margin:0;height:100vh;display:grid;place-items:center;background:#05080D;color:#E6EDF5;font:17px system-ui;text-align:center" dir="rtl">
<div><h1 style="margin:0 0 8px">Osmo Cloud Browser פועל</h1><p style="color:#B6C3D1">חזור ל-Osmo OS ופתח את הדפדפן. כל אתר נפתח שם ב-Chrome אמיתי.</p></div></body>`;
const SEC = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Strict-Transport-Security': 'max-age=31536000'
};
const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, SEC); return res.end(); }
  if (req.url !== '/' && !req.url.startsWith('/?')) { res.writeHead(404, { ...SEC, 'Content-Type': 'text/plain' }); return res.end('not found'); }
  res.writeHead(200, { ...SEC, 'Content-Type': 'text/html; charset=utf-8' });
  res.end(req.method === 'HEAD' ? undefined : page);
});
server.headersTimeout = 15000; server.requestTimeout = 20000; server.maxHeadersCount = 60;
const clientIp = (req) => String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress || '?'; // last hop = added by the Codespaces proxy, cannot be forged
server.on('upgrade', (req, socket) => {
  socket.on('error', () => {});
  if (!/^\/ws(\?|$)/.test(String(req.url))) return socket.destroy();
  const ip = clientIp(req);
  if (blocked(ip)) { socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n'); return; }
  const ws = wsAccept(req, socket);
  if (ws) onClient(ws, ip);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { wipeDirs(PROFILE, DL); try { chromeProc && chromeProc.kill(); } catch (e) {} process.exit(0); });
process.umask(0o077); // files the server creates are readable by this user only
server.listen(PORT, '0.0.0.0', () => log(`Osmo Cloud Browser listening on port ${PORT}${readKey() ? ' (linked)' : ' (waiting for an Osmo OS to link — open for 15 minutes)'}`));
