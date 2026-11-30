/** The only bridge into the installer page. The OpenFlow window never loads this. */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('openflow', {
  install: (server, password) => ipcRenderer.invoke('install', server, password),
  onProgress: (listener) => { ipcRenderer.on('progress', (_event, update) => listener(update)); },
  openApp: () => ipcRenderer.invoke('open-app'),
  openLink: () => ipcRenderer.invoke('open-link'),
});
