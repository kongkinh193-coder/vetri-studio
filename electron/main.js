const { app, BrowserWindow, shell } = require('electron');
const path = require('path');

const LIVE_URL = 'https://kongkinh193-coder.github.io/vetri-studio/www/';
let mainWindow = null;

// Single-instance RAM guard: focus existing window instead of opening duplicate copies
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 920,
    minHeight: 640,
    title: 'VETRINIZER',
    backgroundColor: '#fdf8f2',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // Smooth window reveal once the luminous UI is ready
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // Fetch fresh UI on launch without wiping localStorage (saved API key / Voice DNA)
  await mainWindow.webContents.session.clearCache();

  // Online-only retry screen styled in the matching luminous ivory/crimson/gold theme
  mainWindow.webContents.on('did-fail-load', (_event, _code, _desc, _url, isMainFrame) => {
    if (isMainFrame) {
      const retryHtml = `<!DOCTYPE html>
      <html><body style="margin:0;height:100vh;display:grid;place-items:center;background:linear-gradient(135deg,#fdf8f2,#f7dfd7,#f8ebc8);color:#271314;font-family:Segoe UI,Inter,sans-serif;text-align:center;">
        <div style="max-width:440px;padding:28px;border:1px solid rgba(255,255,255,0.9);border-radius:24px;background:rgba(255,252,248,0.82);backdrop-filter:blur(18px);box-shadow:0 24px 48px -20px rgba(128,32,42,0.22);">
          <div style="width:46px;height:46px;margin:0 auto 14px;border-radius:14px;display:grid;place-items:center;background:linear-gradient(145deg,#c81e3a,#9f1239,#d99b26);color:#fffdf8;font-weight:900;font-size:1.3rem;">V</div>
          <h2 style="color:#9f1239;margin:0 0 10px;font-size:1.25rem;">VETRINIZER Requires Internet</h2>
          <p style="color:#6f5355;margin:0 0 20px;font-size:0.9rem;line-height:1.55;">Offline mode is disabled so every AI scan and humanize pass uses full online neural precision. Reconnect to the internet and try again.</p>
          <button onclick="location.href='${LIVE_URL}'" style="padding:11px 22px;border:none;border-radius:999px;background:linear-gradient(135deg,#c81e3a,#9f1239,#cb8b1e);color:#fffdf8;font-weight:700;cursor:pointer;box-shadow:0 10px 22px -8px rgba(159,18,57,0.5);">Retry Connection</button>
        </div>
      </body></html>`;
      mainWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(retryHtml));
    }
  });

  mainWindow.loadURL(LIVE_URL);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(() => {
  if (gotTheLock) createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
