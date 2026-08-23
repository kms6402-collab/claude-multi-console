const { app, BrowserWindow, ipcMain, dialog, Tray, Menu, Notification, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const { execFile } = require('child_process');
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

/** @type {Map<string, { proc: import('node-pty').IPty, name: string }>} */
const sessions = new Map();
let mainWindow = null;
let tray = null;
let isQuitting = false;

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
  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    mainWindow.hide();
  });
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  tray = new Tray(path.join(__dirname, 'build', 'icon.ico'));
  tray.setToolTip('Claude Multi Console');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '열기', click: showWindow },
    {
      label: '종료',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]));
  tray.on('click', showWindow);
}

app.whenReady().then(() => {
  createWindow();
  createTray();
  globalShortcut.register('Control+Alt+C', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isVisible() && mainWindow.isFocused()) {
      mainWindow.hide();
    } else {
      showWindow();
    }
  });
});

app.on('window-all-closed', () => {
  for (const { proc } of sessions.values()) {
    try { proc.kill(); } catch (_) { /* already dead */ }
  }
  sessions.clear();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// ---- PTY session management ----

ipcMain.handle('pty:create', (event, { id, cwd, cols, rows, command, name }) => {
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
    if (!mainWindow.isFocused()) {
      const body = name
        ? `'${name}' 세션이 종료되었습니다 (code ${exitCode}).`
        : `세션이 종료되었습니다 (code ${exitCode}).`;
      new Notification({ title: 'Claude Multi Console', body }).show();
    }
  });

  sessions.set(id, { proc, name });
  return { pid: proc.pid };
});

ipcMain.on('pty:input', (event, { id, data }) => {
  sessions.get(id)?.proc.write(data);
});

ipcMain.on('pty:resize', (event, { id, cols, rows }) => {
  if (!cols || !rows) return;
  try { sessions.get(id)?.proc.resize(cols, rows); } catch (_) { /* pane closing */ }
});

ipcMain.on('pty:kill', (event, { id }) => {
  try { sessions.get(id)?.proc.kill(); } catch (_) { /* already dead */ }
  sessions.delete(id);
});

// ---- Misc ----

ipcMain.handle('app:getHome', () => os.homedir());
ipcMain.handle('app:getVersion', () => app.getVersion());

ipcMain.handle('app:checkUpdate', async () => {
  const fallback = { hasUpdate: false };
  try {
    const body = await new Promise((resolve, reject) => {
      const req = https.get(
        'https://api.github.com/repos/kms6402-collab/claude-multi-console/releases/latest',
        { headers: { 'User-Agent': 'claude-multi-console-app' }, timeout: 5000 },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error(`status ${res.statusCode}`));
            return;
          }
          let data = '';
          res.on('data', (chunk) => { data += chunk; });
          res.on('end', () => resolve(data));
        }
      );
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
    });

    const release = JSON.parse(body);
    const latestVersion = String(release.tag_name || '').replace(/^v/, '');
    const currentParts = app.getVersion().split('.').map(Number);
    const latestParts = latestVersion.split('.').map(Number);
    let hasUpdate = false;
    for (let i = 0; i < Math.max(currentParts.length, latestParts.length); i++) {
      const cur = currentParts[i] || 0;
      const lat = latestParts[i] || 0;
      if (lat > cur) { hasUpdate = true; break; }
      if (lat < cur) break;
    }

    return { hasUpdate, latestVersion, url: release.html_url };
  } catch (_) {
    return fallback;
  }
});

// Claude Code CLI writes every session's transcript (including per-message
// token usage) to ~/.claude/projects/**/*.jsonl regardless of which project
// directory a session runs in, so scanning that whole tree gives account-wide
// usage rather than just this app's own sessions. A resumed/compacted session
// can be re-written into a new file carrying its older messages along with
// it, so the same message can appear more than once across files; dedupe by
// message id + requestId (ccusage-style) to avoid double counting.
function collectJsonlFiles(dir, cutoffMs, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsonlFiles(full, cutoffMs, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      let mtimeMs;
      try {
        mtimeMs = fs.statSync(full).mtimeMs;
      } catch (_) {
        continue;
      }
      if (mtimeMs >= cutoffMs) out.push(full);
    }
  }
}

ipcMain.handle('usage:getStats', () => {
  const fallback = { today: 0, week: 0 };
  try {
    const projectsDir = path.join(os.homedir(), '.claude', 'projects');
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const todayStart = now - dayMs;
    const weekStart = now - 7 * dayMs;

    const files = [];
    collectJsonlFiles(projectsDir, weekStart, files);

    const seen = new Set();
    let today = 0;
    let week = 0;

    for (const file of files) {
      let content;
      try {
        content = fs.readFileSync(file, 'utf-8');
      } catch (_) {
        continue;
      }
      for (const line of content.split('\n')) {
        if (!line) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch (_) {
          continue;
        }
        const usage = entry?.message?.usage;
        if (!usage) continue;
        const ts = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
        if (Number.isNaN(ts) || ts < weekStart) continue;

        const dedupeKey = `${entry.message.id || ''}:${entry.requestId || ''}`;
        if (dedupeKey !== ':') {
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
        }

        const total = (usage.input_tokens || 0) + (usage.output_tokens || 0) +
          (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);

        week += total;
        if (ts >= todayStart) today += total;
      }
    }

    return { today, week };
  } catch (_) {
    return fallback;
  }
});

// `claude auth status --text` is the CLI's own sanctioned way to surface the
// signed-in plan without touching ~/.claude/.credentials.json directly.
// Anthropic doesn't publish an exact token quota per plan anywhere the CLI
// or local files expose, so this only returns the plan label — the renderer
// pairs it with a user-set target rather than a fabricated official cap.
ipcMain.handle('account:getPlanInfo', () => {
  return new Promise((resolve) => {
    execFile('claude', ['auth', 'status', '--text'], { timeout: 5000, windowsHide: true, shell: true }, (err, stdout) => {
      if (err || !stdout) return resolve({ plan: null });
      const match = stdout.match(/Login method:\s*(.+)/i);
      resolve({ plan: match ? match[1].trim() : null });
    });
  });
});

ipcMain.handle('dialog:chooseFolder', async (event, defaultPath) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: defaultPath || os.homedir()
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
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

ipcMain.handle('dialog:saveTextFile', async (event, { defaultName, content }) => {
  try {
    const result = await dialog.showSaveDialog(mainWindow, {
      defaultPath: path.join(os.homedir(), defaultName),
      filters: [{ name: 'Text', extensions: ['txt'] }]
    });
    if (result.canceled || !result.filePath) return null;
    fs.writeFileSync(result.filePath, content, 'utf-8');
    return result.filePath;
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
