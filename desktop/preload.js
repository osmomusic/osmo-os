// Bridge between the Osmo OS page and the Windows app
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('osmoNative', {
  version: process.versions.electron,
  onOpen: (cb) => ipcRenderer.on('osmo-open', (e, url) => cb(String(url))),
  onDownload: (cb) => ipcRenderer.on('osmo-dl', (e, d) => cb({ name: String(d.name), state: String(d.state), path: d.path ? String(d.path) : '' })),
  showFile: (file) => ipcRenderer.send('osmo-show', String(file))
});
