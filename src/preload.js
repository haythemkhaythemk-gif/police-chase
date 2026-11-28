const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('gameApi', {
  getStats: () => ipcRenderer.invoke('get-stats'),
  getPlayerId: () => ipcRenderer.invoke('get-player-id'),
  createRoom: (settings) => ipcRenderer.invoke('create-room', settings),
  parseInvite: (text) => ipcRenderer.invoke('parse-invite', text),
  closeRoom: () => ipcRenderer.invoke('close-room'),
  recordResult: (result) => ipcRenderer.invoke('record-result', result),
  listMaps: () => ipcRenderer.invoke('list-maps'),
  saveMap: (map) => ipcRenderer.invoke('save-map', map),
  renameMap: (id, name) => ipcRenderer.invoke('rename-map', id, name),
  deleteMap: (id) => ipcRenderer.invoke('delete-map', id),
  backupStats: () => ipcRenderer.invoke('backup-stats'),
  restoreStats: () => ipcRenderer.invoke('restore-stats'),
  onLog: (callback) => ipcRenderer.on('log', (_event, text) => callback(text)),
  onDeepLink: (callback) => ipcRenderer.on('deep-link', (_event, link) => callback(link)),
});
