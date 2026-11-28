const path = require('node:path');
const crypto = require('node:crypto');
const { app, BrowserWindow, ipcMain, dialog } = require('electron');

const { createGameServer } = require('./server');
const { startTunnel } = require('./tunnel');
const { makeLink, parseLink, websocketUrl, SCHEME } = require('./link');
const { createStorage } = require('./storage');
const { normalizeRoomConfig } = require('./settings');
const { checkInstallAndRestart } = require('./updater');

let mainWindow = null;
let storage = null;
let activeRoom = null;
let pendingDeepLink = null;

function getBinaryDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'bin')
    : path.join(app.getAppPath(), 'bin');
}

function getIconPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'icon.ico')
    : path.join(app.getAppPath(), 'assets', 'icon.ico');
}

function send(channel, payload) {
  if (mainWindow && mainWindow.webContents) mainWindow.webContents.send(channel, payload);
}

function handleDeepLink(link) {
  if (!link) return;
  if (mainWindow && mainWindow.webContents) send('deep-link', link);
  else pendingDeepLink = link;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 900,
    minHeight: 620,
    fullscreen: true,
    backgroundColor: '#050a14',
    title: 'Police Chase',
    icon: getIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingDeepLink) {
      send('deep-link', pendingDeepLink);
      pendingDeepLink = null;
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    const link = commandLine.find((argument) => argument.startsWith(`${SCHEME}://`));
    if (link) handleDeepLink(link);
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

app.setAsDefaultProtocolClient(SCHEME);
// Keeps the Windows taskbar button associated with the installer's shortcut icon.
if (app.setAppUserModelId) app.setAppUserModelId('com.policechase.desktop');

app.whenReady().then(() => {
  const startupLink = process.argv.find((argument) => argument.startsWith(`${SCHEME}://`));
  if (startupLink) pendingDeepLink = startupLink;
  storage = createStorage(path.join(app.getPath('userData'), 'stats.db'));
  createWindow();

  // Automatic update: check the shared GitHub release once on startup. If a
  // newer build exists it is downloaded, installed silently and the game is
  // relaunched. PC_SKIP_UPDATE prevents a loop after the relaunch.
  setTimeout(() => {
    checkInstallAndRestart({
      currentVersion: app.getVersion(),
      onLog: (text) => send('log', text),
    }).catch((error) => console.error('Update check failed:', error));
  }, 1500);

  ipcMain.handle('get-stats', () => storage.getStats());
  ipcMain.handle('get-player-id', () => storage.getPlayerId());

  ipcMain.handle('record-result', (_event, result) => {
    const playerId = storage.getPlayerId();
    const won = result && result.winnerId === playerId;
    return storage.recordMatch({
      matchId: result.matchId,
      playerId,
      roomId: result.roomId,
      role: result.role,
      result: won ? 'win' : 'loss',
      captures: won && result.role === 'police',
      escapes: won && result.role === 'criminal',
      playedAt: result.playedAt,
    });
  });

  ipcMain.handle('create-room', async (_event, requestedSettings) => {
    // Validate on the host process too; the server repeats the same checks.
    const config = normalizeRoomConfig(requestedSettings);
    if (activeRoom) closeRoom();
    const roomId = crypto.randomBytes(6).toString('hex');
    const key = crypto.randomBytes(12).toString('hex');
    try {
      const server = await createGameServer({
        roomId,
        key,
        config,
        onLog: (text) => send('log', text),
      });
      const tunnel = await startTunnel({
        port: server.port,
        binaryDir: getBinaryDir(),
        onLog: (text) => send('log', text),
      });
      activeRoom = { server, tunnel, roomId, key };
      const link = makeLink({ tunnelUrl: tunnel.url, roomId, key });
      const query = new URLSearchParams({ room: roomId, key });
      return {
        link,
        tunnelUrl: tunnel.url,
        roomId,
        config,
        // The host uses the local server directly, avoiding a Cloudflare
        // round-trip for its own cursor; guests use the public tunnel URL.
        localWebsocketUrl: `ws://127.0.0.1:${server.port}/ws?${query.toString()}`,
        websocketUrl: websocketUrl({ tunnelUrl: tunnel.url, roomId, key }),
      };
    } catch (error) {
      closeRoom();
      throw error;
    }
  });

  ipcMain.handle('parse-invite', (_event, text) => {
    const details = parseLink(text);
    return { websocketUrl: websocketUrl(details), roomId: details.roomId };
  });

  ipcMain.handle('close-room', () => {
    closeRoom();
    return true;
  });

  ipcMain.handle('list-maps', () => storage.listMaps());
  ipcMain.handle('save-map', (_event, map) => storage.saveMap(map));
  ipcMain.handle('rename-map', (_event, id, name) => storage.renameMap(id, name));
  ipcMain.handle('delete-map', (_event, id) => storage.deleteMap(id));

  ipcMain.handle('backup-stats', async () => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Backup statistics',
      defaultPath: 'police-chase-stats.db',
      filters: [{ name: 'SQLite database', extensions: ['db'] }],
    });
    if (result.canceled) return false;
    storage.backup(result.filePath);
    return true;
  });

  ipcMain.handle('restore-stats', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Restore statistics',
      properties: ['openFile'],
      filters: [{ name: 'SQLite database', extensions: ['db'] }],
    });
    if (result.canceled || !result.filePaths[0]) return false;
    storage.restore(result.filePaths[0]);
    return true;
  });
});

function closeRoom() {
  if (!activeRoom) return;
  try { activeRoom.tunnel.stop(); } catch { /* ignore */ }
  try { activeRoom.server.close(); } catch { /* ignore */ }
  activeRoom = null;
}

app.on('window-all-closed', () => {
  closeRoom();
  if (storage) storage.close();
  app.quit();
});
