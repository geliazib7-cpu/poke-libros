const { app, BrowserWindow, protocol, net, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { scanRoot } = require('./scan');

const SRC = __dirname;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon',
};
const WEB = new Set(['icon.png', 'index.html','app.js','style.css','pdf.min.js','pdf.worker.min.js','firebase-config.js','firebase-bundle.js','manifest.json','icon-192.png','icon-512.png']);

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

// El nombre con acento ("Poké Mangas") se cuela en el user-agent y rompe las peticiones internas: se quita del user-agent
app.userAgentFallback = (app.userAgentFallback || '').split(' ').filter((t) => /^[\x20-\x7e]*$/.test(t)).join(' ');

app.setPath('userData', path.join(app.getPath('appData'), 'Poke Libros'));

let win = null;
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 850,
    backgroundColor: '#120b22',
    autoHideMenuBar: true,
    title: 'Poké Libros',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (ev, url) => {
    if (!url.startsWith('app://')) {
      ev.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });
  win.loadURL('app://lector/index.html');
}

app.whenReady().then(() => {
  protocol.handle('app', async (request) => {
    const u = new URL(request.url);
    let rel = decodeURIComponent(u.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const name = rel.replace(/^\/+/, '');
    if (!WEB.has(name)) return new Response('No encontrado', { status: 404 });
    const file = path.join(SRC, name);
    try {
      const data = await fs.promises.readFile(file);
      const type = MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';
      return new Response(data, { status: 200, headers: { 'content-type': type } });
    } catch (e) {
      return new Response('No encontrado', { status: 404 });
    }
  });

  ipcMain.handle('pick-folder', async (_e, current) => {
    const opts = { title: 'Carpeta con tus libros', properties: ['openDirectory'] };
    if (current && typeof current === 'string' && fs.existsSync(current)) opts.defaultPath = current;
    const r = await dialog.showOpenDialog(win, opts);
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  });
  ipcMain.handle('scan-root', async (_e, root) => {
    if (typeof root !== 'string') return [];
    return scanRoot(root);
  });
  ipcMain.handle('app-version', () => app.getVersion());
  ipcMain.handle('is-dir', async (_e, p) => {
    try { return typeof p === 'string' && fs.statSync(p).isDirectory(); } catch (e) { return false; }
  });
  ipcMain.handle('read-file', async (_e, p) => {
    if (typeof p !== 'string' || !/\.pdf$/i.test(p)) throw new Error('Archivo no permitido');
    const buf = await fs.promises.readFile(p);
    return buf; // llega como Uint8Array
  });

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
