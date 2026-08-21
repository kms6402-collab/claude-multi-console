const { ipcRenderer } = require('electron');
const { Terminal } = require('xterm');
const { FitAddon } = require('xterm-addon-fit');

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** @type {{id:string,name:string,root:PaneNode,domRoot:HTMLElement}[]} */
const tabs = [];
let activeTabId = null;

/**
 * sessionId -> {
 *   name, cwd, command, tabId,
 *   term, fitAddon, hostEl, headerEl, wrapperEl,
 *   exited, resizeObserver
 * }
 */
const sessions = {};

/** {id,name,cwd,command}[] persisted to disk */
let profiles = [];

let homeDir = 'C:\\';
let focusedSessionId = null;

const el = (id) => document.getElementById(id);

const tabsEl = el('tabs');
const panesContainer = el('panes-container');
const emptyState = el('empty-state');
const sessionListEl = el('session-list');
const profileListEl = el('profile-list');

function uid() {
  return (crypto.randomUUID && crypto.randomUUID()) || `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

// ---------------------------------------------------------------------------
// Modal (promise-based)
// ---------------------------------------------------------------------------

const modalOverlay = el('modal-overlay');
const modalTitle = el('modal-title');
const modalName = el('modal-name');
const modalCwd = el('modal-cwd');
const modalCommand = el('modal-command');
const modalCommandField = el('modal-command-field');
const modalSaveRow = el('modal-save-row');
const modalSaveProfile = el('modal-save-profile');
const modalBrowse = el('modal-browse');
const modalOk = el('modal-ok');
const modalCancel = el('modal-cancel');

function openSessionModal({ title, defaultName, defaultCwd, defaultCommand, launch = true, okLabel }) {
  return new Promise((resolve) => {
    modalTitle.textContent = title;
    modalName.value = defaultName || '';
    modalCwd.value = defaultCwd || homeDir;
    modalCommand.value = defaultCommand || 'claude';
    modalSaveProfile.checked = false;
    modalCommandField.classList.toggle('hidden', !launch);
    modalSaveRow.classList.toggle('hidden', !launch);
    modalOk.textContent = okLabel || (launch ? '실행' : '저장');
    modalOverlay.classList.remove('hidden');
    modalName.focus();
    modalName.select();

    const cleanup = () => {
      modalOverlay.classList.add('hidden');
      modalOk.removeEventListener('click', onOk);
      modalCancel.removeEventListener('click', onCancel);
      modalBrowse.removeEventListener('click', onBrowse);
      modalOverlay.removeEventListener('keydown', onKeydown);
    };
    const onOk = () => {
      const name = modalName.value.trim() || 'session';
      const cwd = modalCwd.value.trim() || homeDir;
      const command = modalCommand.value.trim() || 'claude';
      const saveProfile = modalSaveProfile.checked;
      cleanup();
      resolve({ name, cwd, command, saveProfile });
    };
    const onCancel = () => {
      cleanup();
      resolve(null);
    };
    const onBrowse = async () => {
      const dir = await ipcRenderer.invoke('dialog:chooseFolder', modalCwd.value.trim() || homeDir);
      if (dir) modalCwd.value = dir;
    };
    const onKeydown = (e) => {
      if (e.key === 'Enter' && document.activeElement !== modalCwd) onOk();
      if (e.key === 'Escape') onCancel();
    };

    modalOk.addEventListener('click', onOk);
    modalCancel.addEventListener('click', onCancel);
    modalBrowse.addEventListener('click', onBrowse);
    modalOverlay.addEventListener('keydown', onKeydown);
  });
}

// ---------------------------------------------------------------------------
// Session (pty + terminal) lifecycle
// ---------------------------------------------------------------------------

async function createSessionRecord({ name, cwd, command, tabId }) {
  const id = uid();

  const wrapperEl = document.createElement('div');
  wrapperEl.className = 'pane-leaf';
  wrapperEl.dataset.sessionId = id;

  const headerEl = document.createElement('div');
  headerEl.className = 'pane-header';

  const nameEl = document.createElement('span');
  nameEl.className = 'pane-name';
  nameEl.textContent = name;

  const cwdEl = document.createElement('span');
  cwdEl.className = 'pane-cwd';
  cwdEl.textContent = cwd;

  const actionsEl = document.createElement('div');
  actionsEl.className = 'pane-actions';
  actionsEl.append(
    makeMiniBtn('⬌', '오른쪽으로 분할', () => splitPane(id, 'row')),
    makeMiniBtn('⬍', '아래로 분할', () => splitPane(id, 'col')),
    makeMiniBtn('✎', '이름 변경', () => renameSession(id)),
    makeMiniBtn('✕', '세션 종료', () => closePane(id))
  );

  headerEl.append(nameEl, cwdEl, actionsEl);

  const hostEl = document.createElement('div');
  hostEl.className = 'terminal-host';

  const exitBanner = document.createElement('div');
  exitBanner.className = 'pane-exited-banner hidden';

  wrapperEl.append(headerEl, hostEl, exitBanner);
  wrapperEl.addEventListener('mousedown', () => setFocusedSession(id));

  const term = new Terminal({
    fontFamily: "Cascadia Mono, Consolas, 'Malgun Gothic', monospace",
    fontSize: 13,
    cursorBlink: true,
    theme: {
      background: '#0c0c0e',
      foreground: '#e3e3e6',
      cursor: '#6c8cff'
    }
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.open(hostEl);

  term.onData((data) => {
    ipcRenderer.send('pty:input', { id, data });
  });

  sessions[id] = {
    name, cwd, command, tabId,
    term, fitAddon, hostEl, headerEl, wrapperEl, cwdEl, nameEl, exitBanner,
    exited: false
  };

  fitAddon.fit();
  const dims = { cols: term.cols, rows: term.rows };
  await ipcRenderer.invoke('pty:create', { id, cwd, cols: dims.cols, rows: dims.rows, command });

  const ro = new ResizeObserver(() => scheduleFit(id));
  ro.observe(hostEl);
  sessions[id].resizeObserver = ro;

  return id;
}

function makeMiniBtn(label, title, onClick) {
  const b = document.createElement('button');
  b.className = 'mini-btn';
  b.textContent = label;
  b.title = title;
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  return b;
}

let fitQueue = new Set();
let fitScheduled = false;
function scheduleFit(id) {
  fitQueue.add(id);
  if (fitScheduled) return;
  fitScheduled = true;
  requestAnimationFrame(() => {
    fitScheduled = false;
    const ids = [...fitQueue];
    fitQueue.clear();
    for (const sid of ids) {
      const s = sessions[sid];
      if (!s || s.exited) continue;
      try {
        s.fitAddon.fit();
        ipcRenderer.send('pty:resize', { id: sid, cols: s.term.cols, rows: s.term.rows });
      } catch (_) { /* pane not visible/attached */ }
    }
  });
}

function setFocusedSession(id) {
  if (focusedSessionId && sessions[focusedSessionId]) {
    sessions[focusedSessionId].wrapperEl.classList.remove('focused');
  }
  focusedSessionId = id;
  const s = sessions[id];
  if (s) {
    s.wrapperEl.classList.add('focused');
    s.term.focus();
  }
}

function markExited(id, exitCode) {
  const s = sessions[id];
  if (!s) return;
  s.exited = true;
  s.exitBanner.textContent = `프로세스가 종료되었습니다 (code ${exitCode}).`;
  s.exitBanner.classList.remove('hidden');
  s.resizeObserver && s.resizeObserver.disconnect();
  renderSessionList();
}

function killSession(id) {
  const s = sessions[id];
  if (!s) return;
  ipcRenderer.send('pty:kill', { id });
  s.resizeObserver && s.resizeObserver.disconnect();
  s.term.dispose();
  delete sessions[id];
}

function renameSession(id) {
  const s = sessions[id];
  if (!s) return;
  const next = window.prompt('세션 이름', s.name);
  if (next && next.trim()) {
    s.name = next.trim();
    s.nameEl.textContent = s.name;
    renderSessionList();
  }
}

// ---------------------------------------------------------------------------
// Pane tree: {type:'leaf', sessionId, parent} | {type:'split', dir, children:[node,node], sizes:[n,n], parent}
// ---------------------------------------------------------------------------

function findNodeBySessionId(root, sessionId) {
  if (root.type === 'leaf') return root.sessionId === sessionId ? root : null;
  for (const child of root.children) {
    const found = findNodeBySessionId(child, sessionId);
    if (found) return found;
  }
  return null;
}

function collectSessionIds(node, out = []) {
  if (node.type === 'leaf') { out.push(node.sessionId); return out; }
  for (const child of node.children) collectSessionIds(child, out);
  return out;
}

function buildPaneDOM(node) {
  if (node.type === 'leaf') {
    return sessions[node.sessionId].wrapperEl;
  }
  const splitEl = document.createElement('div');
  splitEl.className = `pane-split dir-${node.dir}`;

  node.children.forEach((child, i) => {
    const branch = document.createElement('div');
    branch.className = 'pane-branch';
    branch.style.flex = `${node.sizes[i]} ${node.sizes[i]} 0%`;
    if (node.dir === 'row') branch.style.flexDirection = 'column';
    branch.appendChild(buildPaneDOM(child));
    splitEl.appendChild(branch);

    if (i < node.children.length - 1) {
      const resizer = document.createElement('div');
      resizer.className = `resizer dir-${node.dir}`;
      attachResizer(resizer, node, i, splitEl);
      splitEl.appendChild(resizer);
    }
  });

  return splitEl;
}

function attachResizer(resizer, node, index, splitEl) {
  resizer.addEventListener('mousedown', (downEvent) => {
    downEvent.preventDefault();
    resizer.classList.add('active');
    const branches = [...splitEl.children].filter((c) => c.classList.contains('pane-branch'));
    const isRow = node.dir === 'row';
    const rect = splitEl.getBoundingClientRect();
    const total = isRow ? rect.width : rect.height;
    const startPos = isRow ? downEvent.clientX : downEvent.clientY;
    const startSizes = [...node.sizes];

    const onMove = (moveEvent) => {
      const pos = isRow ? moveEvent.clientX : moveEvent.clientY;
      const delta = (pos - startPos) / total;
      const a = Math.max(0.08, startSizes[index] + delta);
      const b = Math.max(0.08, startSizes[index + 1] - delta);
      node.sizes[index] = a;
      node.sizes[index + 1] = b;
      branches[index].style.flex = `${a} ${a} 0%`;
      branches[index + 1].style.flex = `${b} ${b} 0%`;
      const ids = [
        ...collectSessionIds(node.children[index]),
        ...collectSessionIds(node.children[index + 1])
      ];
      ids.forEach(scheduleFit);
    };
    const onUp = () => {
      resizer.classList.remove('active');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
}

function rebuildTabDOM(tab) {
  // tab.domRoot is a stable container that outlives individual rebuilds.
  // Leaf panes are persistent DOM nodes (they own a live xterm instance), and
  // buildPaneDOM() may move one of them (e.g. the tab's sole existing pane)
  // into a freshly built split tree. If we swapped the container itself via
  // replaceWith() using a node that had already been relocated inside the
  // new tree, it would try to replace an ancestor with its own descendant.
  // Keeping the container fixed and only swapping its content sidesteps that.
  if (!tab.domRoot) {
    tab.domRoot = document.createElement('div');
    tab.domRoot.className = 'tab-root';
    panesContainer.appendChild(tab.domRoot);
  }
  const built = buildPaneDOM(tab.root);
  tab.domRoot.replaceChildren(built);
  tab.domRoot.classList.toggle('hidden-tab', tab.id !== activeTabId);
  collectSessionIds(tab.root).forEach(scheduleFit);
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

async function newTab() {
  const result = await openSessionModal({
    title: '새 세션 / 새 탭',
    defaultName: `세션 ${tabs.length + 1}`,
    defaultCwd: homeDir,
    defaultCommand: 'claude',
    launch: true
  });
  if (!result) return;

  const sessionId = await createSessionRecord({ name: result.name, cwd: result.cwd, command: result.command, tabId: null });
  const tab = {
    id: uid(),
    name: result.name,
    root: { type: 'leaf', sessionId, parent: null }
  };
  sessions[sessionId].tabId = tab.id;
  tabs.push(tab);

  if (result.saveProfile) saveProfileFrom(result);

  rebuildTabDOM(tab);
  switchToTab(tab.id);
  renderTabBar();
  renderSessionList();
}

function switchToTab(tabId) {
  if (activeTabId) {
    const prev = tabs.find((t) => t.id === activeTabId);
    if (prev && prev.domRoot) prev.domRoot.classList.add('hidden-tab');
  }
  activeTabId = tabId;
  const tab = tabs.find((t) => t.id === tabId);
  if (tab && tab.domRoot) {
    tab.domRoot.classList.remove('hidden-tab');
    collectSessionIds(tab.root).forEach(scheduleFit);
    const firstSessionId = collectSessionIds(tab.root)[0];
    if (firstSessionId) setFocusedSession(firstSessionId);
  }
  updateEmptyState();
  renderTabBar();
}

async function closeTab(tabId) {
  const tab = tabs.find((t) => t.id === tabId);
  if (!tab) return;
  const ids = collectSessionIds(tab.root);
  ids.forEach(killSession);
  if (tab.domRoot) tab.domRoot.remove();

  const idx = tabs.indexOf(tab);
  tabs.splice(idx, 1);

  if (activeTabId === tabId) {
    activeTabId = null;
    const next = tabs[idx] || tabs[idx - 1];
    if (next) switchToTab(next.id);
  }
  renderTabBar();
  renderSessionList();
  updateEmptyState();
}

function renderTabBar() {
  tabsEl.innerHTML = '';
  for (const tab of tabs) {
    const tabEl = document.createElement('div');
    tabEl.className = 'tab' + (tab.id === activeTabId ? ' active' : '');
    tabEl.addEventListener('click', () => switchToTab(tab.id));

    const nameEl = document.createElement('span');
    nameEl.className = 'tab-name';
    nameEl.textContent = tab.name;
    nameEl.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      nameEl.contentEditable = 'true';
      nameEl.focus();
      document.execCommand('selectAll', false, null);
    });
    nameEl.addEventListener('blur', () => {
      nameEl.contentEditable = 'false';
      tab.name = nameEl.textContent.trim() || tab.name;
      nameEl.textContent = tab.name;
    });
    nameEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); nameEl.blur(); }
    });

    const closeBtn = document.createElement('button');
    closeBtn.className = 'tab-close';
    closeBtn.textContent = '✕';
    closeBtn.title = '탭 닫기';
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeTab(tab.id);
    });

    tabEl.append(nameEl, closeBtn);
    tabsEl.appendChild(tabEl);
  }
}

function updateEmptyState() {
  emptyState.classList.toggle('hidden', tabs.length > 0);
}

// ---------------------------------------------------------------------------
// Split / close pane
// ---------------------------------------------------------------------------

async function splitPane(sessionId, dir) {
  const s = sessions[sessionId];
  const tab = tabs.find((t) => t.id === s.tabId);
  if (!tab) return;

  const result = await openSessionModal({
    title: dir === 'row' ? '오른쪽으로 분할' : '아래로 분할',
    defaultName: `세션 ${Object.keys(sessions).length + 1}`,
    defaultCwd: s.cwd,
    defaultCommand: 'claude',
    launch: true
  });
  if (!result) return;

  const newId = await createSessionRecord({ name: result.name, cwd: result.cwd, command: result.command, tabId: tab.id });
  if (result.saveProfile) saveProfileFrom(result);

  const oldNode = findNodeBySessionId(tab.root, sessionId);
  const parent = oldNode.parent;
  const newLeaf = { type: 'leaf', sessionId: newId, parent: null };
  const newSplit = { type: 'split', dir, children: [oldNode, newLeaf], sizes: [0.5, 0.5], parent };
  oldNode.parent = newSplit;
  newLeaf.parent = newSplit;

  if (parent) {
    const idx = parent.children.indexOf(oldNode);
    parent.children[idx] = newSplit;
  } else {
    tab.root = newSplit;
  }

  rebuildTabDOM(tab);
  renderSessionList();
  setFocusedSession(newId);
}

function closePane(sessionId) {
  const s = sessions[sessionId];
  if (!s) return;
  const tab = tabs.find((t) => t.id === s.tabId);
  if (!tab) return;

  const node = findNodeBySessionId(tab.root, sessionId);
  const parent = node.parent;

  killSession(sessionId);

  if (!parent) {
    // last pane in the tab -> close whole tab
    closeTab(tab.id);
    return;
  }

  const siblingIdx = parent.children.indexOf(node) === 0 ? 1 : 0;
  const sibling = parent.children[siblingIdx];
  const grandparent = parent.parent;
  sibling.parent = grandparent;

  if (grandparent) {
    const idx = grandparent.children.indexOf(parent);
    grandparent.children[idx] = sibling;
  } else {
    tab.root = sibling;
  }

  rebuildTabDOM(tab);
  renderSessionList();
}

// ---------------------------------------------------------------------------
// Sidebar: running sessions
// ---------------------------------------------------------------------------

function renderSessionList() {
  sessionListEl.innerHTML = '';
  const ids = Object.keys(sessions);
  if (ids.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty-hint';
    li.textContent = '실행 중인 세션이 없습니다.';
    sessionListEl.appendChild(li);
    return;
  }

  for (const id of ids) {
    const s = sessions[id];
    const tab = tabs.find((t) => t.id === s.tabId);
    const li = document.createElement('li');
    li.className = 'side-item';

    const row1 = document.createElement('div');
    row1.className = 'row-1';

    const dot = document.createElement('span');
    dot.className = 'status-dot ' + (s.exited ? 'exited' : 'running');

    const nameSpan = document.createElement('span');
    nameSpan.className = 'name';
    nameSpan.textContent = s.name + (tab ? ` · ${tab.name}` : '');

    const actions = document.createElement('div');
    actions.className = 'actions';
    actions.append(
      makeMiniBtn('✎', '이름 변경', () => renameSession(id)),
      makeMiniBtn('✕', '종료', () => closePane(id))
    );

    row1.append(dot, nameSpan, actions);

    const cwdSpan = document.createElement('div');
    cwdSpan.className = 'cwd';
    cwdSpan.textContent = s.cwd;

    li.append(row1, cwdSpan);
    li.addEventListener('click', () => {
      if (tab) switchToTab(tab.id);
      setFocusedSession(id);
    });

    sessionListEl.appendChild(li);
  }
}

// ---------------------------------------------------------------------------
// Sidebar: saved profiles
// ---------------------------------------------------------------------------

async function loadProfiles() {
  profiles = (await ipcRenderer.invoke('profiles:load')) || [];
  renderProfileList();
}

function persistProfiles() {
  ipcRenderer.invoke('profiles:save', profiles);
}

function saveProfileFrom({ name, cwd, command }) {
  profiles.push({ id: uid(), name, cwd, command });
  persistProfiles();
  renderProfileList();
}

function renderProfileList() {
  profileListEl.innerHTML = '';
  if (profiles.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty-hint';
    li.textContent = '저장된 프로필이 없습니다.';
    profileListEl.appendChild(li);
    return;
  }

  for (const p of profiles) {
    const li = document.createElement('li');
    li.className = 'side-item';

    const row1 = document.createElement('div');
    row1.className = 'row-1';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'name';
    nameSpan.textContent = p.name;

    const actions = document.createElement('div');
    actions.className = 'actions';
    actions.append(
      makeMiniBtn('▶', '새 탭으로 실행', async () => {
        const sessionId = await createSessionRecord({ name: p.name, cwd: p.cwd, command: p.command, tabId: null });
        const tab = { id: uid(), name: p.name, root: { type: 'leaf', sessionId, parent: null } };
        sessions[sessionId].tabId = tab.id;
        tabs.push(tab);
        rebuildTabDOM(tab);
        switchToTab(tab.id);
        renderTabBar();
        renderSessionList();
      }),
      makeMiniBtn('✕', '프로필 삭제', () => {
        profiles = profiles.filter((x) => x.id !== p.id);
        persistProfiles();
        renderProfileList();
      })
    );

    row1.append(nameSpan, actions);

    const cwdSpan = document.createElement('div');
    cwdSpan.className = 'cwd';
    cwdSpan.textContent = p.cwd;

    li.append(row1, cwdSpan);
    profileListEl.appendChild(li);
  }
}

// ---------------------------------------------------------------------------
// IPC listeners
// ---------------------------------------------------------------------------

ipcRenderer.on('pty:data', (event, { id, data }) => {
  const s = sessions[id];
  if (s) s.term.write(data);
});

ipcRenderer.on('pty:exit', (event, { id, exitCode }) => {
  markExited(id, exitCode);
});

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

el('btn-new-tab').addEventListener('click', newTab);
el('btn-empty-new').addEventListener('click', newTab);

el('btn-new-profile').addEventListener('click', async () => {
  const result = await openSessionModal({
    title: '새 프로필 저장',
    defaultName: `프로필 ${profiles.length + 1}`,
    defaultCwd: homeDir,
    launch: false,
    okLabel: '저장'
  });
  if (!result) return;
  saveProfileFrom({ name: result.name, cwd: result.cwd, command: 'claude' });
});

window.addEventListener('resize', () => {
  if (!activeTabId) return;
  const tab = tabs.find((t) => t.id === activeTabId);
  if (tab) collectSessionIds(tab.root).forEach(scheduleFit);
});

(async function init() {
  homeDir = await ipcRenderer.invoke('app:getHome');
  const version = await ipcRenderer.invoke('app:getVersion');
  el('app-version').textContent = `v${version}`;
  await loadProfiles();
  renderSessionList();
  updateEmptyState();
})();
