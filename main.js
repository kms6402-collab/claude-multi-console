const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const pty = require('node-pty');

const PROFILES_FILE = path.join(app.getPath('userData'), 'profiles.json');

/** @type {Map<string, import('node-pty').IPty>} */
const sessions = new Map();
let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    backgroundColor: '#1e1e1e',
    icon: path.join(__dirname, 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  for (const proc of sessions.values()) {
    try { proc.kill(); } catch (_) { /* already dead */ }
  }
  sessions.clear();
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// ---- PTY session management ----

ipcMain.handle('pty:create', (event, { id, cwd, cols, rows, command }) => {
  const shell = process.env.ComSpec || 'cmd.exe';
  const cmd = (command && command.trim()) || 'claude';
  const proc = pty.spawn(shell, ['/K', cmd], {
    name: 'xterm-256color',
    cols: cols || 80,
    rows: rows || 24,
    cwd: cwd || os.homedir(),
    env: process.env
  });

  proc.onData((data) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('pty:data', { id, data });
  });

  proc.onExit(({ exitCode }) => {
    sessions.delete(id);
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('pty:exit', { id, exitCode });
  });

  sessions.set(id, proc);
  return { pid: proc.pid };
});

ipcMain.on('pty:input', (event, { id, data }) => {
  sessions.get(id)?.write(data);
});

ipcMain.on('pty:resize', (event, { id, cols, rows }) => {
  if (!cols || !rows) return;
  try { sessions.get(id)?.resize(cols, rows); } catch (_) { /* pane closing */ }
});

ipcMain.on('pty:kill', (event, { id }) => {
  try { sessions.get(id)?.kill(); } catch (_) { /* already dead */ }
  sessions.delete(id);
});

// ---- Misc ----

ipcMain.handle('app:getHome', () => os.homedir());
ipcMain.handle('app:getVersion', () => app.getVersion());

ipcMain.handle('dialog:chooseFolder', async (event, defaultPath) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: defaultPath || os.homedir()
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('profiles:load', () => {
  try {
    return JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf-8'));
  } catch (_) {
    return [];
  }
});

ipcMain.handle('profiles:save', (event, profiles) => {
  fs.mkdirSync(path.dirname(PROFILES_FILE), { recursive: true });
  fs.writeFileSync(PROFILES_FILE, JSON.stringify(profiles, null, 2), 'utf-8');
  return true;
});
