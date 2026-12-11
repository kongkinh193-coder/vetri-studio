const { app, BrowserWindow, shell } = require('electron');
const path = require('path');

const LIVE_URL = 'https://kongkinh193-coder.github.io/vetri-studio/www/';

async function createWindow() {
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 900,
    minHeight: 640,
    title: 'VETRI Studio',
    backgroundColor: '#14090a',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // Fetch the latest UI on startup without wiping localStorage (your API key)
  await mainWindow.webContents.session.clearCache();

  let fellBackToLocal = false;
  mainWindow.webContents.on('did-fail-load', (_event, _code, _desc, _url, isMainFrame) => {
    if (isMainFrame && !fellBackToLocal) {
      fellBackToLocal = true;
      mainWindow.loadFile(path.join(__dirname, '..', 'www', 'index.html'));
    }
  });

  mainWindow.loadURL(LIVE_URL);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
