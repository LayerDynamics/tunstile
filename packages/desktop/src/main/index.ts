import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, session } from 'electron';
import { registerIpcHandlers, type IpcController } from './ipc.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const CSP_HEADER =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'";

export function isAllowedRequestUrl(url: string, isDevMode: boolean): boolean {
  if (
    url.startsWith('file://') ||
    url.startsWith('devtools://') ||
    url.startsWith('data:')
  ) {
    return true;
  }
  if (isDevMode && (url.startsWith('http://localhost:5173/') || url.startsWith('ws://localhost:5173/'))) {
    return true;
  }
  return false;
}

let mainWindow: BrowserWindow | null = null;
let ipcController: IpcController | null = null;
let securityHooksInstalled = false;

function installSecurityPolicies(): void {
  if (securityHooksInstalled) {
    return;
  }
  securityHooksInstalled = true;

  const isDevMode = Boolean(process.env.VITE_DEV_SERVER_URL);

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = {
      ...details.responseHeaders,
      'Content-Security-Policy': [CSP_HEADER],
    };
    callback({ responseHeaders });
  });

  // FR-17: block all outbound network traffic from renderer/session.
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isAllowedRequestUrl(details.url, isDevMode) });
  });

  // Deny all browser permission requests (camera, mic, geolocation, notifications, etc.).
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
}

function createWindow(): BrowserWindow {
  const preloadPath = path.join(__dirname, '../preload/index.cjs');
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
    const isDevMode = Boolean(process.env.VITE_DEV_SERVER_URL);
    if (!isAllowedRequestUrl(targetUrl, isDevMode)) {
      event.preventDefault();
    }
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    void win.loadURL(devServerUrl);
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'));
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
  const workerPath = path.join(__dirname, '../worker/scan-worker.js');
  ipcController = registerIpcHandlers({
    workerPath,
    getMainWindow: () => mainWindow,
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

app.on('before-quit', () => {
  if (ipcController) {
    ipcController.dispose();
    ipcController = null;
  }
});
