// Osmo Remote Host — the only bridge between the page and Windows.
'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
contextBridge.exposeInMainWorld('osmoHost', {
  config: () => ipcRenderer.invoke('host-config'),
  save: (patch) => ipcRenderer.invoke('host-save', patch),
  // pass on only plain, known input fields
  input: (m) => { if (m && typeof m.t === 'string' && m.t.length < 3) ipcRenderer.send('host-input', { t: m.t, x: num(m.x), y: num(m.y), b: num(m.b), dx: num(m.dx), dy: num(m.dy), c: typeof m.c === 'string' ? m.c.slice(0, 24) : '', d: !!m.d }); },
  session: (on) => ipcRenderer.send('host-session', !!on),
  onKick: (fn) => ipcRenderer.on('host-kick', () => fn())
});
