/* v0.6 integrated terminal: ConPTY-backed PowerShell rendered with xterm.js.
   Commands are typed by the user directly and are not routed through Claude's permission prompts. */
function termTheme() {
  if (state.settings.theme === 'light') return {
    background: '#f3ede3', foreground: '#2b241d', cursor: '#cf6345', cursorAccent: '#f3ede3', selectionBackground: 'rgba(207,99,69,.24)',
    black: '#2b241d', red: '#c14946', green: '#438050', yellow: '#996a1c', blue: '#36749c', magenta: '#6d4fb0', cyan: '#2c7887', white: '#62584c',
    brightBlack: '#928678', brightRed: '#d15855', brightGreen: '#529660', brightYellow: '#b1822e', brightBlue: '#4b8fbb', brightMagenta: '#8466c7', brightCyan: '#3a91a3', brightWhite: '#1f1914',
  };
  if (state.settings.theme === 'midnight') return {
    background: '#081120', foreground: '#dbe7fa', cursor: '#5aa9f8', cursorAccent: '#081120', selectionBackground: 'rgba(90,169,248,.30)',
    black: '#0c1525', red: '#f08a8a', green: '#7dd3a8', yellow: '#edc97b', blue: '#82bbff', magenta: '#bfaef7', cyan: '#8fdbe8', white: '#c6d5ea',
    brightBlack: '#6b7f9c', brightRed: '#ff9f9f', brightGreen: '#95e5bd', brightYellow: '#ffdf9c', brightBlue: '#a3cfff', brightMagenta: '#d4c6ff', brightCyan: '#a9ebf5', brightWhite: '#f2f7ff',
  };
  return {
    background: '#0d0b09', foreground: '#ede5da', cursor: '#e27b5f', cursorAccent: '#0d0b09', selectionBackground: 'rgba(226,123,95,.32)',
    black: '#1b1815', red: '#eb7c79', green: '#84ba8c', yellow: '#e7b768', blue: '#86b8dc', magenta: '#b8a3e6', cyan: '#7cc7c2', white: '#c8beb0',
    brightBlack: '#7a7064', brightRed: '#ff9a97', brightGreen: '#a0d4a8', brightYellow: '#f6cc86', brightBlue: '#a4d0ef', brightMagenta: '#cfbdf5', brightCyan: '#98e0db', brightWhite: '#f6efe6',
  };
}
function initTerminalState() {
  if (!state.terminal) state.terminal = { xterm: null, fit: null, open: false, running: false, starting: false, sessionId: null, cwd: '', shell: '', expanded: false };
  return state.terminal;
}
function b64ToBytes(b64) {
  const bin = atob(b64); const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}
function ensureXterm() {
  const st = initTerminalState(); if (st.xterm) return true;
  if (typeof Terminal === 'undefined') { toast('终端组件未就绪，无法打开内置终端', 'error'); return false; }
  const host = document.getElementById('terminal-host'); if (!host) return false;
  st.xterm = new Terminal({ cursorBlink: true, cursorStyle: 'bar', fontSize: 13, lineHeight: 1.22, scrollback: 5000, theme: termTheme(), fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, "Microsoft YaHei UI", monospace' });
  if (window.FitAddon && window.FitAddon.FitAddon) { st.fit = new window.FitAddon.FitAddon(); st.xterm.loadAddon(st.fit); }
  st.xterm.open(host);
  st.xterm.onData(data => { const cur = state.terminal; if (cur && cur.sessionId && cur.running) hostCall('term_write', { id: cur.sessionId, data }).catch(() => {}); });
  st.xterm.onResize(size => { const cur = state.terminal; if (cur && cur.sessionId && cur.running) hostCall('term_resize', { id: cur.sessionId, cols: size.cols, rows: size.rows }).catch(() => {}); });
  return true;
}
function fitTerminal() {
  const st = initTerminalState(); const panel = document.getElementById('terminal-panel');
  if (!st.xterm || !st.fit || !st.open || !panel || !panel.classList.contains('open')) return;
  try { st.fit.fit(); } catch (e) {}
}
async function openTerminal() {
  if (!state.ready) return;
  const st = initTerminalState(); const panel = document.getElementById('terminal-panel'); if (!panel) return;
  panel.classList.add('open'); panel.classList.toggle('expanded', !!st.expanded); st.open = true;
  closePopovers(); if (!ensureXterm()) { st.open = false; panel.classList.remove('open'); return; }
  await new Promise(r => requestAnimationFrame(r)); fitTerminal(); setTimeout(fitTerminal, 90);
  if (!st.running && !st.starting) await startTerminalSession();
  if (st.xterm) st.xterm.focus(); renderChatHead();
}
function hideTerminal() {
  const st = initTerminalState(); if (!st.open) return;
  st.open = false; const panel = document.getElementById('terminal-panel'); if (panel) panel.classList.remove('open');
  renderChatHead(); const c = document.getElementById('composer-input'); if (c) c.focus();
}
function toggleTerminal() { const st = initTerminalState(); if (st.open) hideTerminal(); else openTerminal(); }
async function startTerminalSession() {
  const st = initTerminalState(); if (st.starting) return;
  const tab = activeTab(); const cwd = (tab && tab.cwd) || state.workspace || '';
  if (!cwd) { toast('请先选择工作区，再打开内置终端', 'warn'); return; }
  st.starting = true; const sub = document.getElementById('term-sub'); if (sub) sub.textContent = '正在启动 PowerShell…';
  fitTerminal(); const cols = (st.xterm && st.xterm.cols) || 100; const rows = (st.xterm && st.xterm.rows) || 26;
  const sid = 'term-' + shortId(); st.sessionId = sid; st.cwd = cwd; st.running = false;
  try {
    const res = await hostCall('term_start', { id: sid, cwd, cols, rows });
    if (st.sessionId !== sid) return;
    st.running = true; st.starting = false; st.shell = res.shell || 'Windows PowerShell';
    if (sub) sub.textContent = st.shell + ' · ' + cwd;
    fitTerminal(); setTimeout(fitTerminal, 140); renderChatHead();
    if (st.xterm) st.xterm.focus();
  } catch (e) {
    if (st.sessionId === sid) { st.starting = false; st.running = false; st.sessionId = null; }
    if (sub) sub.textContent = 'Windows PowerShell · 未启动';
    if (st.xterm) st.xterm.writeln('\r\n\x1b[31m无法启动终端：' + String(e && e.message || e).replace(/\r?\n/g, ' ') + '\x1b[0m');
    toast('无法启动内置终端：' + (e && e.message || e), 'error', { duration: 4800 }); renderChatHead();
  }
}
async function restartTerminal() {
  const st = initTerminalState(); if (!st.open) { await openTerminal(); return; }
  if (st.starting) return;
  const old = st.sessionId; st.sessionId = null; st.running = false; st.starting = false;
  if (old) { try { await hostCall('term_close', { id: old }); } catch (e) {} }
  if (st.xterm) st.xterm.reset();
  await startTerminalSession();
  toast('终端已重启', 'ok', { duration: 1500 });
}
function clearTerminal() { const st = initTerminalState(); if (st.xterm) { st.xterm.clear(); st.xterm.focus(); } }
function toggleTerminalExpand() {
  const st = initTerminalState(); if (!st.open) return;
  st.expanded = !st.expanded; const panel = document.getElementById('terminal-panel'); if (panel) panel.classList.toggle('expanded', st.expanded);
  fitTerminal(); setTimeout(fitTerminal, 90); setTimeout(fitTerminal, 280); if (st.xterm) st.xterm.focus();
}
function refreshTerminalTheme() { const st = state.terminal; if (st && st.xterm) { try { st.xterm.options.theme = termTheme(); } catch (e) {} } }
function onTerminalData(termId, b64) {
  const st = state.terminal; if (!st || !st.xterm || st.sessionId !== termId) return;
  try { st.xterm.write(b64ToBytes(b64)); } catch (e) {}
}
function onTerminalExit(termId, code) {
  const st = state.terminal; if (!st || !st.xterm || st.sessionId !== termId) return;
  st.running = false; st.starting = false;
  try { st.xterm.write('\r\n\x1b[90m[终端进程已退出，退出码 ' + code + '。点击“重启终端”可重新打开]\x1b[0m\r\n'); } catch (e) {}
  renderChatHead();
}
