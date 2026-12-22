/* Boot sequence, global event wiring and keyboard shortcuts. */
async function bootApp() {
  applyTheme();
  try {
    state.claude = { found: false, detecting: true };
    refreshClaudeInfo(false);
    const data = await hostCall('bootstrap', {});
    state.settings = clampSettings(data.settings);
    state.projects = data.projects || []; state.sessions = data.sessions || [];
    state.sessionsTotal = data.sessionsTotal || state.sessions.length; state.sessionsHasMore = !!data.sessionsHasMore;
    state.modelPicker = data.modelPicker || []; state.defaultModel = data.defaultModel || ''; state.paths = data.paths || {}; state.appVersion = data.appVersion || '1.0.0';
    { const bv = $('#brand-ver'); if (bv) bv.textContent = 'v' + state.appVersion; }
    state.prompts = Array.isArray(data.prompts) ? data.prompts : [];
    let ws = state.settings.lastWorkspace || '';
    if (!ws) ws = (state.projects[0] && state.projects[0].path) || '';
    if (ws && !state.projects.some(p => samePath(p.path, ws))) {
      try { const res = await hostCall('add_project', { path: ws }); state.projects = res.projects || state.projects; }
      catch (e) { ws = (state.projects[0] && state.projects[0].path) || ''; }
    }
    state.workspace = ws;
    if (window.innerWidth < 1180) state.settings.inspectorVisible = false;
    if (window.innerWidth < 960) state.settings.sidebarVisible = false;
    state.ready = true;
    mountComposer(); applyTheme(); applyLayout();
    hostCall('set_zoom', { factor: state.settings.zoom || 1 }).catch(() => {});
    const t = createTab({ cwd: state.workspace, kind: 'pristine', status: 'empty' });
    state.activeId = t.id; ensureTabEl(t); loadComposerForTab(t); syncTimelineToActive(); renderAllChrome();
    if (t.cwd && state.settings.inspectorTab === 'files') loadDirEntries(t.cwd);
    if (t.cwd && state.settings.inspectorTab === 'changes') refreshGitForTab(t);
    setTimeout(() => { if (!state.modalOpen) focusComposer(); }, 260);
    sendDebug(`boot ok v${state.appVersion} cli=${state.claude.detecting ? 'detecting' : state.claude.found} sessions=${state.sessions.length} size=${window.innerWidth}x${window.innerHeight}`);
  } catch (e) {
    state.bootError = String(e && e.message || e); console.error('[ccs] boot failed', e);
    const host = $('#timeline'); if (host) {
      host.innerHTML = `<div class="hero"><div class="hero-logo">${sparkLogo(62)}</div><h1>启动遇到问题</h1><div class="hero-sub">无法连接 Rust 后端：${esc(state.bootError)}</div><button class="btn btn-primary">重新加载</button></div>`;
      host.querySelector('button').addEventListener('click', () => location.reload());
    }
    sendDebug('boot error: ' + state.bootError);
  }
}

/** Native close requests and the custom titlebar share one save/confirm operation. */
async function closeWindowSafely() {
  if (state.closing) return;
  state.closing = true;
  let proceed = false;
  try { proceed = await flushPendingSaves(); }
  catch (e) { dbg('flushPendingSaves failed', e); }
  if (!proceed) {
    try {
      proceed = await confirmDialog({
        title: '部分内容尚未保存',
        messageHtml: '还有会话或设置未写入本地存储。继续关闭会丢失未保存的修改。',
        confirmLabel: '仍然关闭', cancelLabel: '返回重试', danger: true, iconName: 'alert',
      });
    } catch (e) { dbg('close confirmation failed', e); }
  }
  try { await hostCall('window', { action: proceed ? 'close' : 'cancelClose' }); }
  catch (e) { proceed = false; toast('无法完成窗口关闭请求：' + (e.message || e), 'error'); }
  state.closing = proceed;
}

// Never let a link navigate the host, including links without our Markdown class.
function interceptLink(e) {
  const link = e.target.closest('a[href], area[href]');
  if (!link) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (e.type !== 'click' || !link.matches('a.md-link')) return;
  const href = safeMarkdownHref(link.getAttribute('href'));
  if (href) openExternal(href);
}

function initEvents() {
  document.addEventListener('click', interceptLink, true);
  document.addEventListener('auxclick', interceptLink, true);
  document.addEventListener('click', (e) => {
    const backdrop = e.target.closest('[data-modal-backdrop]');
    if (backdrop && e.target === backdrop) { if (state.modalOpen && state.modalOpen.dismissible) { e.preventDefault(); closeModal(); } return; }
    const inPop = e.target.closest('#active-popover');
    const menuToggle = e.target.closest(POPOVER_TRIGGER_SEL);
    if (state.popover && !inPop && !menuToggle) closePopovers();
    const el = e.target.closest('[data-action]'); if (!el) return;
    handleAction(el, e);
  });
  document.addEventListener('contextmenu', (e) => {
    if (e.target.closest('a[href], area[href], .md-body')) { e.preventDefault(); return; }
    if (e.target.closest('input, textarea, .tool-pre, .term-out, .term-cmd, .preview-body, .thinking-text, .user-text, .sys-body')) return;
    e.preventDefault();
  });
  const sc = $('#timeline-scroll');
  if (sc) sc.addEventListener('scroll', () => {
    const tab = activeTab(); if (!tab) return;
    if (state.subagentView && state.subagentView.tabId === tab.id) { tab._subViewPinned = (sc.scrollHeight - sc.scrollTop - sc.clientHeight < 140); updateScrollButton(); return; }
    // A delayed scroll event for a programmatic pin can arrive after a code
    // block has grown. Only user movement should cancel that pending pin.
    if (sc.scrollTop !== tab._pinTop) {
      tab._pinTop = null;
      tab._pinned = isNearBottom(tab, sc);
    }
    tab.scrollTop = sc.scrollTop;
    updateScrollButton();
  }, { passive: true });
  window.addEventListener('resize', debounce(() => { closePopovers(); if (typeof fitTerminal === 'function') fitTerminal(); }, 120));

  const bind = (sel, fn) => { const el = $(sel); if (el) el.addEventListener('click', fn); };
  // The window is frameless, so WebView2 does not consistently honor the
  // app-region CSS hint on every titlebar surface.  Start the native move loop
  // explicitly from non-interactive titlebar areas.  Buttons, tabs and form
  // controls keep their normal click/focus behavior.
  const titlebar = $('#titlebar');
  if (titlebar) titlebar.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const target = e.target && typeof e.target.closest === 'function' ? e.target : null;
    if (target && target.closest('button, input, textarea, select, a, .tab, .win-controls')) return;
    e.preventDefault();
    hostCall('window', { action: 'drag' }).catch(() => {});
  });
  bind('#win-min', () => hostCall('window', { action: 'minimize' }).catch(() => {}));
  bind('#win-max', () => hostCall('window', { action: 'maximize' }).catch(() => {}));
  bind('#win-close', closeWindowSafely);
  window.addEventListener('pagehide', () => { if (!state.closing) flushPendingSaves().catch(() => {}); });
  bind('#btn-palette', () => openPalette());
  bind('#btn-theme', () => cycleTheme());
  bind('#btn-settings', () => openSettings());
  bind('#btn-new', () => startNewSession());
  bind('#btn-global-search', () => openGlobalSearch());
  const search = $('#session-search'), wrap = search && search.parentElement, clear = $('#session-search-clear');
  if (search) {
    search.addEventListener('input', () => { state.sidebarQuery = search.value; if (wrap) wrap.classList.toggle('has-value', !!search.value); renderSidebar(); });
    search.addEventListener('keydown', (e) => { if (e.key === 'Escape') { search.value = ''; state.sidebarQuery = ''; if (wrap) wrap.classList.remove('has-value'); renderSidebar(); search.blur(); } });
  }
  if (clear) clear.addEventListener('click', () => { if (search) { search.value = ''; state.sidebarQuery = ''; if (wrap) wrap.classList.remove('has-value'); renderSidebar(); search.focus(); } });

  window.addEventListener('error', (e) => { dbg('window error', e.message); });
  window.addEventListener('unhandledrejection', (e) => { dbg('unhandled rejection', e.reason && (e.reason.message || String(e.reason))); });

  document.addEventListener('keydown', (e) => {
    const ctrl = e.ctrlKey || e.metaKey; const key = e.key; const target = e.target || {};
    if (key === 'F5' || (ctrl && String(key).toLowerCase() === 'r')) { e.preventDefault(); return; }
    const typing = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable;
    const tab = activeTab();
    if (!state.modalOpen && tab && tab.permissions && tab.permissions.length) {
      if (key === 'Escape') { e.preventDefault(); resolvePermission(tab, tab.permissions[0].requestId, 'deny'); return; }
      if (key === 'Enter' && !typing) { e.preventDefault(); resolvePermission(tab, tab.permissions[0].requestId, 'allow'); return; }
    }
    if (state.popover && handlePopoverKeyDown(e)) return;
    const popTrig = !state.popover && (key === 'ArrowDown' || key === 'ArrowUp') && target.closest ? target.closest(POPOVER_TRIGGER_SEL) : null;
    if (popTrig) { e.preventDefault(); popTrig.click(); if (state.popover) showPopoverKb(key === 'ArrowUp'); return; }
    if (state.modalOpen) {
      if (key === 'Escape') { if (state.modalOpen.dismissible) { e.preventDefault(); closeModal(); } }
      return;
    }
    if (key === 'F1') { e.preventDefault(); openShortcuts(); return; }
    if (key === 'Escape') {
      const fb = $('#find-bar'); if (fb && fb.classList.contains('show')) { e.preventDefault(); closeFindBar(); return; }
      if (state.popover) { closePopovers(); return; }
      if (state.mention || state.slash) { closeMentionPopup(); closeSlashPopup(); return; }
      if (state.subagentView) { e.preventDefault(); closeSubagentView(); return; }
      if (tab && isBusyTab(tab)) { e.preventDefault(); stopGeneration(); }
      return;
    }
    if (ctrl && !e.altKey) {
      if (state.popover) closePopovers();
      const k = String(key).toLowerCase();
      if (e.code === 'Backquote' || key === '`') { e.preventDefault(); toggleTerminal(); return; }
      if (k === '=' || key === '+') { e.preventDefault(); stepZoom(1); return; }
      if (key === '-') { e.preventDefault(); stepZoom(-1); return; }
      if (key === '0') { e.preventDefault(); stepZoom(0); return; }
      if (k === 'k') { e.preventDefault(); if (e.shiftKey) openGlobalSearch(); else openPalette(); return; }
      if (k === 'n') { e.preventDefault(); startNewSession(); return; }
      if (k === 'b') { e.preventDefault(); toggleSidebar(); return; }
      if (k === 'j') { e.preventDefault(); toggleInspector(); return; }
      if (k === 'm' && e.shiftKey) { e.preventDefault(); toggleFocusMode(); return; }
      if (key === ',') { e.preventDefault(); openSettings(); return; }
      if (k === 'w') { e.preventDefault(); closeActiveTab(); return; }
      if (k === 'l') { e.preventDefault(); focusComposer(); return; }
      if (key === 'Tab') { e.preventDefault(); switchTabByOffset(e.shiftKey ? -1 : 1); return; }
      if (/^[1-9]$/.test(key)) { const i = parseInt(key, 10) - 1; if (state.tabOrder[i]) { e.preventDefault(); activateTab(state.tabOrder[i]); } return; }
      if (k === 's' && e.shiftKey) { e.preventDefault(); exportCurrentSession(); return; }
      if (k === 'e' && e.shiftKey) { e.preventDefault(); exportCurrentSessionJson(); return; }
      if (k === 'f' && e.shiftKey) { e.preventDefault(); forkCurrentSession(); return; }
      if (k === 'f' && !e.shiftKey) { e.preventDefault(); openFindBar(); return; }
      if (k === 'p' && e.shiftKey) { e.preventDefault(); openPromptVault(); return; }
    }
  });
}

initEvents();
bootApp();
