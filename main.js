const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const pty = require('node-pty');

// Portable config: settings live next to the executable (or the project
// folder in dev) rather than in AppData, so the app carries its state with
// it. Falls back to the normal per-user data dir if that location isn't
// writable (e.g. installed under Program Files, or extracted read-only).
function resolveConfigDir() {
  const preferred = app.isPackaged ? path.dirname(process.execPath) : __dirname;
  try {
    fs.accessSync(preferred, fs.constants.W_OK);
    return preferred;
  } catch (_) {
    return app.getPath('userData');
  }
}
const STATE_FILE = path.join(resolveConfigDir(), 'claude-multi-console.state.json');
const ATTACH_DIR = path.join(resolveConfigDir(), 'attachments');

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

ipcMain.handle('dialog:chooseFiles', async (event, defaultPath) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    defaultPath: defaultPath || os.homedir()
  });
  if (result.canceled || result.filePaths.length === 0) return [];
  return result.filePaths;
});

// Clipboard images have no filesystem path, so a pasted image is saved here
// first and its path is typed into the terminal in place of the image data.
ipcMain.handle('attachment:saveImage', (event, buffer) => {
  try {
    fs.mkdirSync(ATTACH_DIR, { recursive: true });
    const file = path.join(ATTACH_DIR, `pasted-${Date.now()}.png`);
    fs.writeFileSync(file, Buffer.from(buffer));
    return file;
  } catch (_) {
    return null;
  }
});

ipcMain.handle('state:load', () => {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
  } catch (_) {
    return null;
  }
});

ipcMain.handle('state:save', (event, state) => {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state), 'utf-8');
  } catch (_) { /* best-effort — a lost write just means state doesn't persist */ }
  return true;
});
