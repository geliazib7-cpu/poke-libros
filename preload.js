const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  isDesktop: true,
  pickFolder: (current) => ipcRenderer.invoke('pick-folder', current),
  scanRoot: (root) => ipcRenderer.invoke('scan-root', root),
  version: () => ipcRenderer.invoke('app-version'),
  isDir: (p) => ipcRenderer.invoke('is-dir', p),
  readFile: (p) => ipcRenderer.invoke('read-file', p),
  pathForFile: (file) => webUtils.getPathForFile(file),
});
