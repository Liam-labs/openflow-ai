/**
 * OpenFlow Desktop: first it is the installer, afterwards it is the window onto your own OpenFlow.
 * The installer window is a local page with a narrow bridge. The OpenFlow window shows a remote site, so it gets no Node access,
 * no bridge script, and cannot leave the install's own address.
 */
import { app, BrowserWindow, Menu, ipcMain, session, shell } from 'electron';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { install } from './lib/install.js';
import { createStore } from './lib/store.js';
import { firstOpenUrl, siteOrigin } from './lib/result.js';
import { isSameSite } from './lib/window-rules.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const installerPage = path.join(here, 'installer', 'index.html');
let store;
let installerWindow = null;
let siteWindow = null;
let finished = null; // the last install's result, kept in memory only
let busy = false;

const openOutside = (address) => { if (/^https?:\/\//i.test(address)) void shell.openExternal(address); };

function showInstaller() {
  if (installerWindow) return installerWindow.focus();
  installerWindow = new BrowserWindow({
    width: 760, height: 720, minWidth: 420, minHeight: 560, title: 'OpenFlow', backgroundColor: '#050510',
    webPreferences: { preload: path.join(here, 'installer', 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  installerWindow.webContents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: 'deny' }; });
  installerWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  installerWindow.on('closed', () => { installerWindow = null; });
  void installerWindow.loadFile(installerPage);
}

function showSite(address) {
  const origin = siteOrigin(address);
  if (!origin) return showInstaller();
  siteWindow?.destroy();
  siteWindow = new BrowserWindow({
    width: 1360, height: 880, title: 'OpenFlow', backgroundColor: '#050510',
    // Its own storage, no preload.
    webPreferences: { partition: 'persist:openflow-site', contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false },
  });
  const guard = (event, url) => { if (!isSameSite(url, origin)) { event.preventDefault(); openOutside(url); } };
  siteWindow.webContents.on('will-navigate', guard);
  siteWindow.webContents.on('will-redirect', guard);
  siteWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  siteWindow.webContents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: 'deny' }; });
  // Only copying to the clipboard is allowed.
  const allowed = (permission) => permission === 'clipboard-sanitized-write';
  const own = session.fromPartition('persist:openflow-site');
  own.setPermissionRequestHandler((_contents, permission, done) => done(allowed(permission)));
  own.setPermissionCheckHandler((_contents, permission) => allowed(permission));
  siteWindow.on('closed', () => { siteWindow = null; });
  void siteWindow.loadURL(address);
}

/** Only the installer page may use the bridge. */
const fromInstaller = (event) => installerWindow && event.sender === installerWindow.webContents && event.senderFrame?.url === pathToFileURL(installerPage).href;

function handle(channel, action) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromInstaller(event)) throw new Error('Not allowed');
    return action(event, ...args);
  });
}

handle('install', async (event, server, password) => {
  if (busy) return { ok: false, error: 'An install is already running.' };
  busy = true;
  try {
    finished = await install({ server: String(server), password: String(password), store, onEvent: (e) => { if (!event.sender.isDestroyed()) event.sender.send('progress', e); } });
    return { ok: true, url: finished.url, passwordOff: finished.passwordOff };
  } catch (error) {
    return { ok: false, error: error.message, log: error.log ?? [] };
  } finally {
    busy = false;
  }
});
handle('open-app', () => {
  if (!finished) return;
  showSite(firstOpenUrl(finished));
  installerWindow?.close();
});
handle('open-link', () => { if (finished) openOutside(firstOpenUrl(finished)); });

function buildMenu() {
  const site = () => store.url();
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { label: 'OpenFlow', submenu: [
      { label: 'Open in browser', click: () => { const url = site(); if (url) openOutside(url); } },
      { label: 'Open in this app', click: () => { const url = site(); if (url) showSite(url); else showInstaller(); } },
      { type: 'separator' },
      { label: 'Install on a server…', click: showInstaller },
      ...(process.platform === 'darwin' ? [] : [{ role: 'quit' }]),
    ] },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]));
}

const start = () => (store.url() ? showSite(store.url()) : showInstaller());

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => (BrowserWindow.getAllWindows()[0] ?? { focus: start }).focus());
  void app.whenReady().then(() => {
    store = createStore(app.getPath('userData'));
    buildMenu();
    start();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) start(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
