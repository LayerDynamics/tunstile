import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, session } from 'electron';
import { registerIpcHandlers, type IpcController } from './ipc.js';
import {
  CSP_HEADER,
  DEV_CSP_HEADER,
  isAllowedNavigationUrl,
  isAllowedRequestUrl,
} from './security.js';

export { CSP_HEADER, DEV_CSP_HEADER, isAllowedNavigationUrl, isAllowedRequestUrl };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let mainWindow: BrowserWindow | null = null;
let ipcController: IpcController | null = null;
let securityHooksInstalled = false;
let isQuitting = false;

export function installSecurityPolicies(): void {
  if (securityHooksInstalled) {
    return;
  }
  securityHooksInstalled = true;

  const isDevMode = Boolean(process.env.VITE_DEV_SERVER_URL);
  const rendererDir = path.join(__dirname, '../renderer');
  const activeCsp = isDevMode ? DEV_CSP_HEADER : CSP_HEADER;

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(details.responseHeaders ?? {})) {
      if (!/^content-security-policy$/i.test(key)) {
        responseHeaders[key] = value;
      }
    }
    responseHeaders['Content-Security-Policy'] = [activeCsp];
    callback({ responseHeaders });
  });

  // FR-17: block all outbound network traffic from renderer/session.
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isAllowedRequestUrl(details.url, isDevMode, rendererDir) });
  });

  // Deny all browser permission requests (camera, mic, geolocation, notifications, etc.).
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
}

export function createWindow(): BrowserWindow {
  const preloadPath = path.join(__dirname, '../preload/index.cjs');
  const entryHtmlPath = path.join(__dirname, '../renderer/index.html');
  const isDevMode = Boolean(process.env.VITE_DEV_SERVER_URL);

  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#020617',
    title: 'Turnstile',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedNavigationUrl(targetUrl, isDevMode, entryHtmlPath)) {
      event.preventDefault();
    }
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    void win.loadURL(devServerUrl);
  } else {
    void win.loadFile(entryHtmlPath);
  }

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  return win;
}

app.whenReady().then(() => {
  installSecurityPolicies();
  const isDevMode = Boolean(process.env.VITE_DEV_SERVER_URL);
  const entryHtmlPath = path.join(__dirname, '../renderer/index.html');
  const workerPath = path.join(__dirname, '../worker/scan-worker.js');
  ipcController = registerIpcHandlers({
    workerPath,
    getMainWindow: () => mainWindow,
    isDevMode,
    entryHtmlPath,
  });
  mainWindow = createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', (event) => {
  if (!isQuitting && ipcController) {
    event.preventDefault();
    isQuitting = true;
    const controller = ipcController;
    ipcController = null;
    void controller.disposeAsync().finally(() => {
      app.quit();
    });
  }
});
