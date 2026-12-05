/** The only bridge into the installer page. The OpenFlow window never loads this. */
// A sandboxed preload must be CommonJS.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('openflow', {
  install: (server, password) => ipcRenderer.invoke('install', server, password),
  onProgress: (listener) => { ipcRenderer.on('progress', (_event, update) => listener(update)); },
  openApp: () => ipcRenderer.invoke('open-app'),
  localState: () => ipcRenderer.invoke('local-state'),
  localChoiceDescription: () => ipcRenderer.invoke('local-choice-description'),
  installWsl: () => ipcRenderer.invoke('local-install-wsl'),
  startLocal: () => ipcRenderer.invoke('local-start'),
  openLocal: () => ipcRenderer.invoke('open-local'),
  openLink: () => ipcRenderer.invoke('open-link'),
  connectExisting: (address) => ipcRenderer.invoke('connect-existing', address),
});
