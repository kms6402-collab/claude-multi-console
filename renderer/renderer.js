const { ipcRenderer, clipboard, shell } = require('electron');
const { Terminal } = require('xterm');
const { FitAddon } = require('xterm-addon-fit');
const { SearchAddon } = require('xterm-addon-search');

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

let homeDir = 'C:\\';
let focusedSessionId = null;

// Fixed swatch palette for per-session color labels — chosen to read clearly
// against the app's near-black terminal background.
const COLOR_PALETTE = ['#e2555a', '#e2a13f', '#e2d94a', '#4caf6d', '#4ac9c2', '#6c8cff', '#a670e2', '#e270b8'];

/** @type {string[]} */
let presets = [];

const el = (id) => document.getElementById(id);

const tabsEl = el('tabs');
const panesContainer = el('panes-container');
const emptyState = el('empty-state');
const sessionListEl = el('session-list');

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
const modalBrowse = el('modal-browse');
const modalOk = el('modal-ok');
const modalCancel = el('modal-cancel');

function openSessionModal({ title, defaultName, defaultCwd, defaultCommand, okLabel }) {
  return new Promise((resolve) => {
    modalTitle.textContent = title;
    modalName.value = defaultName || '';
    modalCwd.value = defaultCwd || homeDir;
    modalCommand.value = defaultCommand || 'claude';
    modalOk.textContent = okLabel || '실행';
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
      cleanup();
      resolve({ name, cwd, command });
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

async function createSessionRecord({ name, cwd, command, color, tabId }) {
  const id = uid();

  const wrapperEl = document.createElement('div');
  wrapperEl.className = 'pane-leaf';
  wrapperEl.dataset.sessionId = id;

  const headerEl = document.createElement('div');
  headerEl.className = 'pane-header';

  const colorDotEl = makeColorDot(id);

  const nameEl = document.createElement('span');
  nameEl.className = 'pane-name';
  nameEl.textContent = name;

  const cwdEl = document.createElement('span');
  cwdEl.className = 'pane-cwd';
  cwdEl.textContent = cwd;

  const actionsEl = document.createElement('div');
  actionsEl.className = 'pane-actions';
  actionsEl.append(
    makeMiniBtn('⬇', '로그 내보내기', () => exportSessionLog(id)),
    makeMiniBtn('➕', '현재 탭에 세션 추가', () => addSessionToCurrentTab()),
    makeMiniBtn('✎', '이름 변경', () => startInlineRename(id, nameEl)),
    makeMiniBtn('✕', '세션 종료', () => closePane(id))
  );

  headerEl.append(colorDotEl, nameEl, cwdEl, actionsEl);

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
  const searchAddon = new SearchAddon();
  term.loadAddon(searchAddon);
  term.open(hostEl);

  term.onData((data) => {
    ipcRenderer.send('pty:input', { id, data });
  });

  term.attachCustomKeyEventHandler((e) => {
    if (e.type === 'keydown' && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && term.hasSelection()) {
      clipboard.writeText(term.getSelection());
      return false;
    }
    if (e.type === 'keydown' && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      openSearchBar();
      return false;
    }
    return true;
  });

  hostEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const text = clipboard.readText();
    if (text) ipcRenderer.send('pty:input', { id, data: text });
  });

  // Handled explicitly end-to-end (not left to xterm's own textarea paste
  // handling — it binds the *same* handler to both the textarea and its
  // wrapper element, so without stopPropagation() here a single paste can
  // reach xterm's own handling too) so both the text and file/image cases
  // are guaranteed to work the same way right-click paste does, via pty:input.
  //
  // Two defensive extras, both aimed at real (non-synthetic) Windows paste
  // reports of it "sometimes not pasting" or "sometimes pasting twice":
  //  - e.clipboardData.getData('text/plain') has been observed to come back
  //    empty even though the OS clipboard clearly has text (seen right after
  //    certain apps write the clipboard, or over RDP). Electron's clipboard
  //    module reads the OS clipboard directly and doesn't share that gap, so
  //    it's used as a fallback instead of silently pasting nothing.
  //  - a short per-session dedupe window guards against the same text
  //    landing twice from one physical paste (e.g. a stray extra 'paste'
  //    dispatch some Windows clipboard managers / IME setups are known to
  //    produce), without blocking a genuine intentional repeat paste.
  let lastPaste = null;
  hostEl.addEventListener('paste', async (e) => {
    const cd = e.clipboardData;
    if (!cd) return;
    const fileItem = cd.items && [...cd.items].find((item) => item.kind === 'file');

    if (fileItem) {
      e.preventDefault();
      e.stopPropagation();
      const file = fileItem.getAsFile();
      // A file copied from Explorer keeps its real path here (an Electron
      // extension to the File object); a raw screenshot bitmap from the
      // clipboard has no backing file, so it has to be saved out first.
      let insertPath = file.path;
      if (!insertPath) {
        const buffer = Buffer.from(await file.arrayBuffer());
        insertPath = await ipcRenderer.invoke('attachment:saveImage', buffer);
      }
      if (insertPath) ipcRenderer.send('pty:input', { id, data: `"${insertPath}"` });
      return;
    }

    e.preventDefault();
    e.stopPropagation();

    const text = cd.getData('text/plain') || cd.getData('text') || clipboard.readText();
    if (!text) return;

    const now = Date.now();
    if (lastPaste && lastPaste.text === text && now - lastPaste.time < 250) return;
    lastPaste = { text, time: now };

    ipcRenderer.send('pty:input', { id, data: text });
  }, true);

  sessions[id] = {
    name, cwd, command, tabId, color: color || null,
    term, fitAddon, searchAddon, hostEl, headerEl, wrapperEl, cwdEl, nameEl, colorDotEl, exitBanner,
    exited: false
  };
  applySessionColorUI(id);

  fitAddon.fit();
  const dims = { cols: term.cols, rows: term.rows };
  await ipcRenderer.invoke('pty:create', { id, cwd, cols: dims.cols, rows: dims.rows, command, name });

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

// ---------------------------------------------------------------------------
// Per-session color labels
// ---------------------------------------------------------------------------

function makeColorDot(id) {
  const dot = document.createElement('button');
  dot.type = 'button';
  dot.className = 'color-dot';
  dot.title = '색상 라벨';
  dot.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleColorPicker(id, dot);
  });
  return dot;
}

function applySessionColorUI(id) {
  const s = sessions[id];
  if (!s) return;
  if (s.colorDotEl) s.colorDotEl.style.background = s.color || 'transparent';
  s.headerEl.style.borderLeft = s.color ? `3px solid ${s.color}` : '';
}

function setSessionColor(id, color) {
  const s = sessions[id];
  if (!s) return;
  s.color = color || null;
  applySessionColorUI(id);
  renderSessionList();
  persistLayout();
}

let openColorPopupEl = null;
let onDocMouseDownForColorPopup = null;

function closeColorPopup() {
  if (!openColorPopupEl) return;
  openColorPopupEl.remove();
  openColorPopupEl = null;
  if (onDocMouseDownForColorPopup) {
    document.removeEventListener('mousedown', onDocMouseDownForColorPopup, true);
    onDocMouseDownForColorPopup = null;
  }
}

function toggleColorPicker(id, anchorEl) {
  if (openColorPopupEl) {
    closeColorPopup();
    return;
  }
  const popup = document.createElement('div');
  popup.className = 'color-popup';
  const rect = anchorEl.getBoundingClientRect();
  popup.style.top = `${rect.bottom + 4}px`;
  popup.style.left = `${rect.left}px`;

  COLOR_PALETTE.forEach((c) => {
    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 'color-swatch';
    sw.style.background = c;
    sw.title = c;
    sw.addEventListener('click', (e) => {
      e.stopPropagation();
      setSessionColor(id, c);
      closeColorPopup();
    });
    popup.appendChild(sw);
  });

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'color-swatch clear';
  clearBtn.title = '색상 지우기';
  clearBtn.textContent = '✕';
  clearBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setSessionColor(id, null);
    closeColorPopup();
  });
  popup.appendChild(clearBtn);

  document.body.appendChild(popup);
  openColorPopupEl = popup;
  onDocMouseDownForColorPopup = (e) => {
    if (openColorPopupEl && !openColorPopupEl.contains(e.target) && e.target !== anchorEl) closeColorPopup();
  };
  // Deferred so the click that opened the popup doesn't immediately close it.
  setTimeout(() => document.addEventListener('mousedown', onDocMouseDownForColorPopup, true), 0);
}

// ---------------------------------------------------------------------------
// Session output export
// ---------------------------------------------------------------------------

async function exportSessionLog(id) {
  const s = sessions[id];
  if (!s) return;
  const buf = s.term.buffer.active;
  const lines = [];
  for (let i = 0; i < buf.length; i++) {
    const line = buf.getLine(i);
    lines.push(line ? line.translateToString(true) : '');
  }
  const content = lines.join('\n');
  await ipcRenderer.invoke('dialog:saveTextFile', { defaultName: `${s.name}.txt`, content });
}

// ---------------------------------------------------------------------------
// Token usage (오늘 / 이번 주), read from ~/.claude/projects/**/*.jsonl.
// Anthropic doesn't expose an official per-plan token cap through the CLI or
// any local file, so the "max"/% bar is measured against a user-set target
// rather than a fabricated official limit — usageTargets is persisted
// alongside the rest of the layout (see serializeState/restoreLastSession).
// ---------------------------------------------------------------------------

let usageTargets = { today: 50_000_000, week: 300_000_000 };

function formatTokenCount(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function updateUsageBar(key, used) {
  const target = usageTargets[key] || 1;
  const pct = Math.min(100, Math.round((used / target) * 100));
  const fill = el(`usage-${key}-fill`);
  fill.style.width = `${Math.min(100, pct)}%`;
  fill.classList.toggle('warn', pct >= 80 && pct < 100);
  fill.classList.toggle('over', pct >= 100);
  const realPct = target > 0 ? Math.round((used / target) * 100) : 0;
  el(`usage-${key}-sub`).textContent =
    `${formatTokenCount(used)} / ${formatTokenCount(target)} (${realPct}%)`;
}

async function refreshUsageStats() {
  const [stats, planInfo] = await Promise.all([
    ipcRenderer.invoke('usage:getStats'),
    ipcRenderer.invoke('account:getPlanInfo')
  ]);
  if (stats) {
    el('usage-today').textContent = formatTokenCount(stats.today);
    el('usage-week').textContent = formatTokenCount(stats.week);
    updateUsageBar('today', stats.today);
    updateUsageBar('week', stats.week);
  }
  el('usage-plan').textContent = (planInfo && planInfo.plan) || '알 수 없음';
}

function editUsageTarget(key, label) {
  const current = usageTargets[key] || 0;
  const input = window.prompt(`${label} 목표 사용량 (토큰 수)을 입력하세요.\nAnthropic이 공식 한도를 제공하지 않아 직접 설정한 기준치입니다.`, String(current));
  if (input === null) return;
  const n = Number(input.replace(/[, ]/g, ''));
  if (!Number.isFinite(n) || n <= 0) return;
  usageTargets[key] = Math.round(n);
  persistLayout();
  refreshUsageStats();
}

// ---------------------------------------------------------------------------
// In-terminal search (Ctrl+F)
// ---------------------------------------------------------------------------

function openSearchBar() {
  if (!focusedSessionId || !sessions[focusedSessionId]) return;
  const searchBarEl = el('search-bar');
  const searchInputEl = el('search-input');
  searchBarEl.classList.remove('hidden');
  searchInputEl.focus();
  searchInputEl.select();
}

function closeSearchBar() {
  el('search-bar').classList.add('hidden');
  const s = sessions[focusedSessionId];
  if (s) s.term.focus();
}

function searchNext() {
  const s = sessions[focusedSessionId];
  if (!s) return;
  s.searchAddon.findNext(el('search-input').value);
}

function searchPrev() {
  const s = sessions[focusedSessionId];
  if (!s) return;
  s.searchAddon.findPrevious(el('search-input').value);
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

// Electron does not implement window.prompt() (it silently no-ops), so
// renaming has to happen via inline contenteditable instead of a native
// dialog. `displayEl` is whichever on-screen label the user clicked to
// start editing (the pane header name, or the sidebar list name).
function startInlineRename(id, displayEl) {
  const s = sessions[id];
  if (!s) return;
  displayEl.contentEditable = 'true';
  displayEl.spellcheck = false;
  displayEl.focus();
  document.execCommand('selectAll', false, null);

  const commit = () => {
    displayEl.contentEditable = 'false';
    displayEl.removeEventListener('blur', commit);
    displayEl.removeEventListener('keydown', onKeydown);
    const next = displayEl.textContent.trim();
    s.name = next || s.name;
    s.nameEl.textContent = s.name;
    renderSessionList();
    persistLayout();
  };
  const onKeydown = (e) => {
    if (e.key === 'Enter') { e.preventDefault(); displayEl.blur(); }
    if (e.key === 'Escape') { displayEl.textContent = s.name; displayEl.blur(); }
  };
  displayEl.addEventListener('blur', commit);
  displayEl.addEventListener('keydown', onKeydown);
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
  if (node.type === 'grid') { out.push(...node.sessionIds); return out; }
  for (const child of node.children) collectSessionIds(child, out);
  return out;
}

function buildPaneDOM(node) {
  if (node.type === 'leaf') {
    return sessions[node.sessionId].wrapperEl;
  }
  if (node.type === 'grid') {
    const gridEl = document.createElement('div');
    gridEl.className = 'pane-grid';
    gridEl.style.gridTemplateColumns = `repeat(${node.cols}, 1fr)`;
    node.sessionIds.forEach((sid) => gridEl.appendChild(sessions[sid].wrapperEl));
    return gridEl;
  }
  const splitEl = document.createElement('div');
  splitEl.className = `pane-split dir-${node.dir}`;

  node.children.forEach((child, i) => {
    const branch = document.createElement('div');
    branch.className = 'pane-branch';
    branch.style.flex = `${node.sizes[i]} ${node.sizes[i]} 0%`;
    branch.style.flexDirection = node.dir === 'row' ? 'column' : 'row';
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
      persistLayout();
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
    defaultCommand: 'claude'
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

  rebuildTabDOM(tab);
  switchToTab(tab.id);
  renderTabBar();
  renderSessionList();
  persistLayout();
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
  // Keep the header's cols field showing this tab's actual layout, so typing
  // in it immediately after switching tabs doesn't silently reuse a number
  // left over from a different tab.
  if (tab && tab.root.type === 'grid') el('grid-cols').value = tab.root.cols;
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
  persistLayout();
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
      persistLayout();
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
// Add session to current tab / close pane
// ---------------------------------------------------------------------------

// Replaces the old per-pane "split right / split down" buttons: each pane's
// ➕ button always grows the ACTIVE tab, while the tabbar's ＋ button stays
// reserved for creating a brand new tab — kept as two clearly different
// controls (one lives in the pane header, the other in the tabbar) instead
// of two similar-looking icons sitting side by side. Whatever the tab's
// current layout is (a lone leaf, an old manual split tree, or an existing
// grid) it gets folded into a grid so repeated clicks just keep adding cells.
async function addSessionToCurrentTab() {
  if (!activeTabId) return newTab();
  const tab = tabs.find((t) => t.id === activeTabId);
  if (!tab) return;

  const existingIds = collectSessionIds(tab.root);
  const baseCwd = existingIds.length > 0 ? sessions[existingIds[0]].cwd : homeDir;
  const result = await openSessionModal({
    title: '현재 탭에 세션 추가',
    defaultName: `세션 ${existingIds.length + 1}`,
    defaultCwd: baseCwd,
    defaultCommand: 'claude',
    okLabel: '추가'
  });
  if (!result) return;

  const newId = await createSessionRecord({ name: result.name, cwd: result.cwd, command: result.command, tabId: tab.id });

  if (tab.root.type === 'grid') {
    tab.root.sessionIds.push(newId);
  } else {
    const cols = clamp(parseInt(el('grid-cols').value, 10) || Math.ceil(Math.sqrt(existingIds.length + 1)), 1, 8);
    tab.root = { type: 'grid', cols, sessionIds: [...existingIds, newId], parent: null };
    el('grid-cols').value = cols;
  }

  rebuildTabDOM(tab);
  renderSessionList();
  setFocusedSession(newId);
  persistLayout();
}

function closePane(sessionId) {
  const s = sessions[sessionId];
  if (!s) return;
  const tab = tabs.find((t) => t.id === s.tabId);
  if (!tab) return;

  if (tab.root.type === 'grid') {
    killSession(sessionId);
    tab.root.sessionIds = tab.root.sessionIds.filter((id) => id !== sessionId);
    if (tab.root.sessionIds.length === 0) {
      closeTab(tab.id);
      return;
    }
    rebuildTabDOM(tab);
    renderSessionList();
    persistLayout();
    return;
  }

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
  persistLayout();
}

// ---------------------------------------------------------------------------
// Grid layout (cols x rows) — an alternative to manual split/drag-resize.
// Arranges the active tab's sessions into an even CSS grid. If there are
// fewer sessions than cols*rows, the shortfall is created (via one shared
// modal, not one per cell); existing sessions are never discarded even if
// the requested grid is smaller than the current pane count.
// ---------------------------------------------------------------------------

function clamp(n, min, max) {
  return Math.min(Math.max(n, min), max);
}

// Live re-flow: editing the cols/rows fields rearranges whatever sessions
// the active tab already has, immediately, with no modal and no new
// sessions created. This is what the header inputs do as you type/spin
// them; the ▦ button is the separate, heavier action that also creates
// sessions to fill a grid bigger than what's currently open.
function relayoutGrid() {
  if (!activeTabId) return;
  const tab = tabs.find((t) => t.id === activeTabId);
  if (!tab) return;

  const existingIds = collectSessionIds(tab.root);
  if (existingIds.length === 0) return;

  const cols = clamp(parseInt(el('grid-cols').value, 10) || 1, 1, 8);
  tab.root = { type: 'grid', cols, sessionIds: existingIds, parent: null };
  rebuildTabDOM(tab);
  renderSessionList();
  persistLayout();
}

async function applyGrid() {
  if (!activeTabId) return;
  const tab = tabs.find((t) => t.id === activeTabId);
  if (!tab) return;

  const cols = clamp(parseInt(el('grid-cols').value, 10) || 1, 1, 8);
  const rows = clamp(parseInt(el('grid-rows').value, 10) || 1, 1, 8);
  const target = cols * rows;

  const existingIds = collectSessionIds(tab.root);
  let finalIds = existingIds;

  if (existingIds.length < target) {
    const need = target - existingIds.length;
    const baseCwd = existingIds.length > 0 ? sessions[existingIds[0]].cwd : homeDir;
    const result = await openSessionModal({
      title: `그리드에 세션 ${need}개 추가`,
      defaultName: `세션 ${existingIds.length + 1}`,
      defaultCwd: baseCwd,
      defaultCommand: 'claude',
      okLabel: '추가'
    });
    if (!result) return;

    const newIds = [];
    for (let i = 0; i < need; i++) {
      const name = need === 1 ? result.name : `${result.name} ${i + 1}`;
      const id = await createSessionRecord({ name, cwd: result.cwd, command: result.command, tabId: tab.id });
      newIds.push(id);
    }
    finalIds = [...existingIds, ...newIds];
  }

  tab.root = { type: 'grid', cols, sessionIds: finalIds, parent: null };
  rebuildTabDOM(tab);
  renderSessionList();
  persistLayout();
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

    const colorDot = document.createElement('span');
    colorDot.className = 'color-dot-side' + (s.color ? '' : ' empty');
    if (s.color) colorDot.style.background = s.color;

    const nameWrap = document.createElement('span');
    nameWrap.className = 'name';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'name-editable';
    nameSpan.textContent = s.name;

    const tabSuffix = document.createElement('span');
    tabSuffix.className = 'name-tab-suffix';
    tabSuffix.textContent = tab ? ` · ${tab.name}` : '';

    nameWrap.append(nameSpan, tabSuffix);

    const actions = document.createElement('div');
    actions.className = 'actions';
    actions.append(
      makeMiniBtn('✎', '이름 변경', () => startInlineRename(id, nameSpan)),
      makeMiniBtn('✕', '종료', () => closePane(id))
    );

    row1.append(dot, colorDot, nameWrap, actions);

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
// Command presets — small user-editable chips that type (not submit) a
// saved command string into the focused session.
// ---------------------------------------------------------------------------

function renderPresets() {
  const chipsEl = el('preset-chips');
  chipsEl.innerHTML = '';
  if (presets.length === 0) {
    const hint = document.createElement('div');
    hint.className = 'empty-hint';
    hint.textContent = '프리셋이 없습니다.';
    chipsEl.appendChild(hint);
    return;
  }

  presets.forEach((text, idx) => {
    const chip = document.createElement('div');
    chip.className = 'preset-chip';

    const label = document.createElement('span');
    label.className = 'preset-chip-label';
    label.textContent = text;
    label.title = text;
    label.addEventListener('click', () => {
      if (!focusedSessionId || !sessions[focusedSessionId]) return;
      ipcRenderer.send('pty:input', { id: focusedSessionId, data: text });
      sessions[focusedSessionId].term.focus();
    });

    const removeBtn = document.createElement('button');
    removeBtn.className = 'preset-chip-remove';
    removeBtn.textContent = '✕';
    removeBtn.title = '프리셋 삭제';
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      presets.splice(idx, 1);
      renderPresets();
      persistLayout();
    });

    chip.append(label, removeBtn);
    chipsEl.appendChild(chip);
  });
}

function addPresetFromInput() {
  const input = el('preset-input');
  const text = input.value.trim();
  if (!text) return;
  presets.push(text);
  input.value = '';
  renderPresets();
  persistLayout();
}

// ---------------------------------------------------------------------------
// Layout persistence — remembers the last session so it comes back on the
// next launch. Session identity (the live pty) can't survive a restart, so
// what's saved is a recipe (name/cwd/command per pane, plus the tree shape)
// that gets replayed into fresh sessions on load, not the sessions themselves.
// ---------------------------------------------------------------------------

function serializeNode(node) {
  if (node.type === 'leaf') {
    const s = sessions[node.sessionId];
    return { type: 'leaf', name: s.name, cwd: s.cwd, command: s.command, color: s.color || null };
  }
  if (node.type === 'grid') {
    return {
      type: 'grid',
      cols: node.cols,
      sessions: node.sessionIds.map((id) => {
        const s = sessions[id];
        return { name: s.name, cwd: s.cwd, command: s.command, color: s.color || null };
      })
    };
  }
  return { type: 'split', dir: node.dir, sizes: node.sizes, children: node.children.map(serializeNode) };
}

function serializeState() {
  return {
    activeTabIndex: Math.max(0, tabs.findIndex((t) => t.id === activeTabId)),
    tabs: tabs.map((t) => ({ name: t.name, root: serializeNode(t.root) })),
    presets: presets.slice(),
    usageTargets: { ...usageTargets }
  };
}

let persistScheduled = false;
function persistLayout() {
  // Coalesce bursts (e.g. several panes closing at once) into one write.
  if (persistScheduled) return;
  persistScheduled = true;
  setTimeout(() => {
    persistScheduled = false;
    ipcRenderer.invoke('state:save', serializeState());
  }, 200);
}

async function deserializeNode(node, tabId) {
  if (node.type === 'leaf') {
    const id = await createSessionRecord({ name: node.name, cwd: node.cwd, command: node.command, color: node.color, tabId });
    return { type: 'leaf', sessionId: id, parent: null };
  }
  if (node.type === 'grid') {
    const ids = [];
    for (const s of node.sessions) {
      ids.push(await createSessionRecord({ name: s.name, cwd: s.cwd, command: s.command, color: s.color, tabId }));
    }
    return { type: 'grid', cols: node.cols, sessionIds: ids, parent: null };
  }
  const children = [];
  for (const child of node.children) children.push(await deserializeNode(child, tabId));
  const splitNode = { type: 'split', dir: node.dir, sizes: node.sizes, children, parent: null };
  children.forEach((c) => { c.parent = splitNode; });
  return splitNode;
}

async function restoreLastSession() {
  const state = await ipcRenderer.invoke('state:load');
  if (!state) return false;

  presets = Array.isArray(state.presets) ? state.presets : [];
  renderPresets();

  if (state.usageTargets && typeof state.usageTargets === 'object') {
    usageTargets = { ...usageTargets, ...state.usageTargets };
  }

  if (!Array.isArray(state.tabs) || state.tabs.length === 0) return false;

  for (const savedTab of state.tabs) {
    const tabId = uid();
    const root = await deserializeNode(savedTab.root, tabId);
    const tab = { id: tabId, name: savedTab.name, root };
    tabs.push(tab);
    rebuildTabDOM(tab);
  }
  renderTabBar();
  const activeIdx = clamp(state.activeTabIndex || 0, 0, tabs.length - 1);
  switchToTab(tabs[activeIdx].id);
  renderSessionList();
  return true;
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
el('btn-apply-grid').addEventListener('click', applyGrid);
el('grid-cols').addEventListener('input', relayoutGrid);
el('grid-rows').addEventListener('input', relayoutGrid);

el('search-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (e.shiftKey) searchPrev(); else searchNext();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeSearchBar();
  }
});
el('search-next').addEventListener('click', searchNext);
el('search-prev').addEventListener('click', searchPrev);
el('search-close').addEventListener('click', closeSearchBar);

el('usage-refresh').addEventListener('click', refreshUsageStats);
el('usage-today-target').addEventListener('click', () => editUsageTarget('today', '오늘'));
el('usage-week-target').addEventListener('click', () => editUsageTarget('week', '이번 주'));

el('btn-add-preset').addEventListener('click', addPresetFromInput);
el('preset-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); addPresetFromInput(); }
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
  await restoreLastSession();
  renderSessionList();
  renderPresets();
  updateEmptyState();

  refreshUsageStats();
  setInterval(refreshUsageStats, 2 * 60 * 1000);

  const update = await ipcRenderer.invoke('app:checkUpdate');
  if (update && update.hasUpdate) {
    const banner = el('update-banner');
    banner.textContent = `새 버전 v${update.latestVersion} 사용 가능 — 클릭하여 다운로드`;
    banner.classList.remove('hidden');
    banner.addEventListener('click', () => shell.openExternal(update.url));
  }
})();
