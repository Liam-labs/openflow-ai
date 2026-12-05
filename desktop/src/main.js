/**
 * OpenFlow Desktop: first it is the installer, afterwards it is the window onto your own OpenFlow.
 * The installer window is a local page with a narrow bridge. The OpenFlow window shows a remote site, so it gets no Node access,
 * no bridge script, and cannot leave the install's own address.
 */
import { app, BrowserWindow, Menu, dialog, ipcMain, session, shell } from 'electron';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { install } from './lib/install.js';
import { createStore } from './lib/store.js';
import { firstOpenUrl, localOrigin, siteOrigin } from './lib/result.js';
import { ARCHIVE, findArchive, freePort, importSpace, installWsl, localChoiceDescription, localState, removeTemporary, startSpace, stopSpace, waitReady } from './lib/local-wsl.js';
import { MAC_ARCHIVE, findMacArchive, macLocalState, prepareMacRuntime, removeMacTemporary, startMacApp, stopMacApp, unpackMacBundle } from './lib/local-mac.js';
import { isSameSite } from './lib/window-rules.js';
import { entryAddress, isRefusedCode } from './lib/setup-code.js';
import { isTransientGateway, waitForSite } from './lib/site-loader.js';
import { connectExisting, existingOrigin } from './lib/existing.js';
import { createPermissionHandlers, originOf } from './lib/permissions.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const installerPage = path.join(here, 'installer', 'index.html');
const loadingPage = path.join(here, 'installer', 'loading.html');
const loadingPageUrl = pathToFileURL(loadingPage).href;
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
  const origin = existingOrigin(address) ?? siteOrigin(address) ?? localOrigin(address);
  if (!origin) return showInstaller();
  siteWindow?.destroy();
  siteWindow = new BrowserWindow({
    width: 1360, height: 880, title: 'OpenFlow', backgroundColor: '#050510',
    // Its own storage, no preload.
    webPreferences: { partition: 'persist:openflow-site', contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false },
  });
  const guard = (event, url) => { if (url !== loadingPageUrl && !isSameSite(url, origin)) { event.preventDefault(); openOutside(url); } };
  siteWindow.webContents.on('will-navigate', guard);
  siteWindow.webContents.on('will-redirect', guard);
  siteWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  siteWindow.webContents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: 'deny' }; });
  const own = siteSession();
  const window = siteWindow;
  const permissions = createPermissionHandlers({
    allowedOrigin: origin,
    store,
    ask: async (target) => {
      if (window.isDestroyed()) return null;
      const { response } = await dialog.showMessageBox(window, {
        type: 'question',
        message: `Allow ${target} to use the microphone?`,
        buttons: ['Yes', 'No'],
        defaultId: 0,
        cancelId: 1,
      });
      return window.isDestroyed() ? null : response === 0;
    },
  });
  own.setPermissionRequestHandler(permissions.request);
  own.setPermissionCheckHandler(permissions.check);
  const controller = new AbortController();
  siteWindow.on('closed', () => {
    controller.abort();
    if (siteWindow === window) siteWindow = null;
  });
  // A setup code lasts an hour. If the page's code is refused, fetch a new one and load the page with it.
  let renewing = false;
  let waiting = false;
  let loaded = false;
  const askRetry = (detail) => {
    if (window.isDestroyed() || controller.signal.aborted) return;
    void dialog.showMessageBox(window, {
      type: 'warning', message: 'Your OpenFlow did not answer.',
      detail: `${origin}\n${detail}\nA new server can take a minute to start.`,
      buttons: ['Try again', 'Open in browser', 'Close'], defaultId: 0, cancelId: 2,
    }).then(({ response }) => {
      if (window.isDestroyed()) return;
      if (response === 0) void openWhenReady();
      else if (response === 1) openOutside(address);
      else window.close();
    });
  };
  const openWhenReady = async () => {
    if (waiting || window.isDestroyed() || controller.signal.aborted) return;
    waiting = true;
    try {
      await window.loadFile(loadingPage).catch(() => {});
      const ready = await waitForSite({
        origin,
        fetchPage: (url, options) => own.fetch(url, options),
        signal: controller.signal,
      });
      if (window.isDestroyed() || controller.signal.aborted) return;
      if (!ready.ok) {
        if (!ready.aborted) askRetry(ready.reason);
        return;
      }
      loaded = true;
      await window.loadURL(address).catch(() => {});
    } finally {
      waiting = false;
    }
  };
  own.webRequest.onCompleted((details) => {
    if (window.isDestroyed()) return;
    if (isTransientGateway(details, origin) && !waiting) {
      void openWhenReady();
      return;
    }
    if (renewing || !isRefusedCode(details, origin)) return;
    renewing = true;
    void renewCode(window, origin).finally(() => { renewing = false; });
  });
  // A server that drops mid-load retries cleanly behind the loading screen before asking the user.
  window.webContents.on('did-fail-load', (_event, code, description, _failed, isMainFrame) => {
    if (!isMainFrame || code === -3 /* a load we cancelled */ || window.isDestroyed()) return;
    if (!loaded && !waiting) { void openWhenReady(); return; }
    askRetry(description);
  });
  void openWhenReady();
}

const siteSession = () => session.fromPartition('persist:openflow-site');
const lookUp = (origin) => entryAddress({ origin, store, fetchPage: (url, options) => siteSession().fetch(url, options) });

function sayNoCode(window, error) {
  return dialog.showMessageBox(window, { type: 'warning', message: 'OpenFlow could not get a new setup code.', detail: `${error}\nThe setup page shows how to get one yourself.`, buttons: ['OK'] });
}

async function renewCode(window, origin) {
  const { address, error } = await lookUp(origin);
  if (window.isDestroyed()) return;
  if (error) return sayNoCode(window, error);
  if (!address.includes('#code=')) return; // there is a login now
  await dialog.showMessageBox(window, { type: 'info', message: 'That setup code did not work.', detail: 'It was wrong or had run out. OpenFlow got a new one from your server and filled it in. Choose your password again.', buttons: ['OK'] });
  if (window.isDestroyed()) return;
  // A change after the # alone does not reload the page, so leave it first.
  await window.loadURL('about:blank');
  await window.loadURL(address).catch(() => {});
}

/** Opens the saved install: straight to the setup page, with a fresh code, while it still has no login. */
async function openSaved(origin) {
  const { address, error } = await lookUp(origin);
  showSite(address);
  if (error && siteWindow) void sayNoCode(siteWindow, error);
}

/** OpenFlow on this computer (Windows WSL or Apple Silicon Mac): one child process for as long as the app runs. */
let local = null;
const isWinLocal = () => process.platform === 'win32';
const isMacLocal = () => process.platform === 'darwin' && process.arch === 'arm64';
// Windows: Local, not roaming (the Linux disk grows to gigabytes). Mac: ~/Library/Application Support/OpenFlow.
const localData = () => (isWinLocal() ? path.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'OpenFlow') : app.getPath('userData'));
const spaceFolder = () => path.join(localData(), 'wsl');
const downloads = () => path.join(localData(), 'download');

async function runLocal(port, onEvent = () => {}) {
  if (local && local.exitCode === null) return;
  if (isMacLocal()) {
    const dataDir = localData();
    const bundled = path.join(process.resourcesPath, 'bundle', MAC_ARCHIVE);
    if (existsSync(bundled)) await unpackMacBundle({ archive: bundled, dataDir });
    await prepareMacRuntime({ dataDir, port, onLine: (line) => onEvent({ type: 'log', line }) });
    local = startMacApp({ dataDir, port, onLine: (line) => onEvent({ type: 'log', line }) });
  } else {
    local = startSpace(port, { onLine: (line) => onEvent({ type: 'log', line }) });
  }
  const child = local;
  await waitReady(`http://127.0.0.1:${port}`, { alive: () => child.exitCode === null });
}

async function stopLocal() {
  if (!local) return;
  const child = local;
  local = null;
  if (isMacLocal()) {
    await stopMacApp(child);
  } else {
    child.kill();
    await stopSpace();
  }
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
handle('local-state', () => {
  if (isWinLocal()) return localState();
  if (isMacLocal()) return macLocalState({ dataDir: localData() });
  return 'unsupported';
});
handle('local-choice-description', () => localChoiceDescription({
  resources: process.resourcesPath,
  archive: isMacLocal() ? MAC_ARCHIVE : ARCHIVE,
}));
handle('local-install-wsl', async () => {
  try { await installWsl(); return { ok: true }; } catch (error) { return { ok: false, error: error.message }; }
});
handle('local-start', async (event) => {
  if (busy) return { ok: false, error: 'An install is already running.' };
  busy = true;
  const say = (e) => { if (!event.sender.isDestroyed()) event.sender.send('progress', e); };
  try {
    if (isMacLocal()) {
      say({ type: 'stage', stage: 'unpack' });
      const archive = await findMacArchive({ resources: process.resourcesPath, cache: downloads(), onProgress: (percent) => say({ type: 'download', percent }) });
      await unpackMacBundle({ archive, dataDir: localData() });
    } else if ((await localState()) !== 'ready') {
      say({ type: 'stage', stage: 'unpack' });
      const archive = await findArchive({ resources: process.resourcesPath, cache: downloads(), onProgress: (percent) => say({ type: 'download', percent }) });
      await importSpace({ archive, folder: spaceFolder() });
    }
    say({ type: 'stage', stage: 'start' });
    const port = store.localPort() ?? (await freePort());
    await runLocal(port, say);
    store.saveLocal(port);
    return { ok: true };
  } catch (error) {
    if (isMacLocal()) removeMacTemporary(downloads());
    else removeTemporary(downloads());
    return { ok: false, error: error.message };
  } finally {
    busy = false;
  }
});
handle('open-local', () => {
  if (!store.localPort()) return;
  showSite(store.url());
  installerWindow?.close();
});

handle('open-app', () => {
  if (!finished) return;
  showSite(firstOpenUrl(finished));
  installerWindow?.close();
});
handle('open-link', () => { if (finished) openOutside(firstOpenUrl(finished)); });
handle('connect-existing', async (_event, address) => {
  if (busy) return { ok: false, error: 'An install is already running.' };
  busy = true;
  try {
    const result = await connectExisting({
      address: String(address),
      store,
      fetchPage: (url, options) => siteSession().fetch(url, options),
    });
    if (!result.ok) return result;
    showSite(result.origin);
    installerWindow?.close();
    return { ok: true, origin: result.origin };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    busy = false;
  }
});

function buildMenu() {
  const site = () => store.url();
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { label: 'OpenFlow', submenu: [
      { label: 'Open in browser', click: () => { const url = site(); if (url) void lookUp(url).then(({ address }) => openOutside(address)); } },
      { label: 'Open in this app', click: () => { const url = site(); if (url) void openSaved(url); else showInstaller(); } },
      { type: 'separator' },
      { label: 'Switch or install OpenFlow…', click: () => { const current = originOf(site()); if (current) store.clearMicrophone(current); showInstaller(); } },
      ...(process.platform === 'darwin' ? [] : [{ role: 'quit' }]),
    ] },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]));
}

let opening = null;
const start = () => {
  if (store.localPort()) {
    opening ??= runLocal(store.localPort()).then(() => showSite(store.url()), (error) => {
      dialog.showErrorBox('OpenFlow did not start.', error.message);
      showInstaller();
    }).finally(() => { opening = null; });
    return;
  }
  if (!store.url()) return showInstaller();
  opening ??= openSaved(store.url()).finally(() => { opening = null; });
};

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
  // Closing the app stops OpenFlow on this computer, and only its own space.
  let stopped = false;
  app.on('before-quit', (event) => {
    if (stopped || !local) return;
    event.preventDefault();
    stopped = true;
    void stopLocal().finally(() => app.quit());
  });
}
