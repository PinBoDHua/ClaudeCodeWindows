/* App actions: tabs, sessions, workspace, theme/layout, and the global data-action dispatcher. */
const THEME_META = { dark: { label: '黑曜石', next: 'midnight' }, midnight: { label: '深海', next: 'light' }, light: { label: '暖纸', next: 'dark' } };
function applyTheme() {
  const theme = Object.prototype.hasOwnProperty.call(THEME_META, state.settings.theme) ? state.settings.theme : 'dark';
  document.documentElement.setAttribute('data-theme', theme); document.body.setAttribute('data-theme', theme);
  const btn = $('#btn-theme'); const next = THEME_META[THEME_META[theme].next];
  if (btn) { btn.innerHTML = theme === 'light' ? icon('moon', 16) : icon(theme === 'midnight' ? 'waves' : 'sun', 16); btn.title = '切换到' + next.label + '主题'; }
  if (typeof refreshTerminalTheme === 'function') refreshTerminalTheme();
}
function applyLayout() {
  // Focus mode is a transient presentation state. Keep the user's preferred
  // panel visibility intact so leaving focus mode restores the exact layout.
  document.body.classList.toggle('sidebar-collapsed', state.focusMode || state.settings.sidebarVisible === false);
  document.body.classList.toggle('inspector-collapsed', state.focusMode || state.settings.inspectorVisible === false);
  const tab = activeTab(); if (tab && state.settings.inspectorVisible && state.settings.inspectorTab === 'changes' && tab.cwd && (tab.gitDirty || !tab.git)) refreshGitForTab(tab);
}
function updateWindowTitle() { const tab = activeTab(); document.title = (tab && tab.title && tab.title !== '新会话') ? `${tab.title} — Claude Code Studio` : 'Claude Code Studio'; }
function renderAllChrome() { renderTabs(); renderSidebar(); renderChatHead(); updateComposerUI(); renderInspector(); renderPermissionHost(); updateWindowTitle(); applyLayout(); }
function toggleSidebar() {
  if (state.focusMode) { toggleFocusMode(); return; }
  saveSettingsSoon({ sidebarVisible: state.settings.sidebarVisible === false }); applyLayout(); renderChatHead();
}
function toggleInspector() {
  if (state.focusMode) { toggleFocusMode(); return; }
  saveSettingsSoon({ inspectorVisible: !state.settings.inspectorVisible }); applyLayout(); renderChatHead(); renderInspector();
  const tab = activeTab(); if (state.settings.inspectorVisible && tab && state.settings.inspectorTab === 'changes' && tab.cwd && (tab.gitDirty || !tab.git)) refreshGitForTab(tab);
}
function toggleFocusMode() {
  state.focusMode = !state.focusMode;
  applyLayout();
  renderChatHead();
  if (state.focusMode) toast('已进入专注模式：左右面板已暂时收起', 'info', { duration: 2200 });
  else toast('已退出专注模式：已恢复之前的面板布局', 'info', { duration: 2200 });
}
function cycleTheme() { const order = ['dark', 'midnight', 'light']; const cur = Math.max(0, order.indexOf(state.settings.theme)); const next = order[(cur + 1) % order.length]; saveSettingsSoon({ theme: next }); applyTheme(); toast('已切换到' + THEME_META[next].label + '主题', 'info', { duration: 1600 }); }
const ZOOM_STEPS = [0.8, 0.9, 1.0, 1.1, 1.2, 1.3];
async function applyZoom(factor, opts) {
  opts = opts || {}; const z = Math.round(Math.min(1.3, Math.max(0.8, Number(factor) || 1)) * 10) / 10;
  try { await hostCall('set_zoom', { factor: z }); } catch (e) {}
  if (opts.persist !== false) saveSettingsSoon({ zoom: z });
  if (typeof syncSelectValue === 'function') syncSelectValue('set-zoom', String(z));
  if (opts.toast !== false) toast('界面缩放 ' + Math.round(z * 100) + '%', 'info', { duration: 1200 });
}
function stepZoom(dir) {
  const cur = state.settings.zoom || 1;
  if (dir === 0) { applyZoom(1); return; }
  let idx = ZOOM_STEPS.indexOf(Math.round(cur * 10) / 10); if (idx < 0) idx = ZOOM_STEPS.indexOf(1.0);
  idx = Math.min(ZOOM_STEPS.length - 1, Math.max(0, idx + dir));
  if (ZOOM_STEPS[idx] !== cur) applyZoom(ZOOM_STEPS[idx]);
}
function isPristine(tab) { return !!tab && tab.kind === 'pristine' && !tab.items.length && !tab.runtimeAlive && !tab.saved; }
function startNewSession() {
  const cur = activeTab();
  if (isPristine(cur)) { focusComposer(); return cur; }
  const t = createTab({ cwd: state.workspace || '', kind: 'pristine', status: 'empty' });
  activateTab(t.id, { focusComposer: true });
  return t;
}
function normalizeLoadedItem(it) {
  const o = Object.assign({}, it);
  if (o.kind === 'tool') {
    if (o.status === 'running' || o.status === 'waiting') { o.status = o.result ? (o.isError ? 'error' : 'done') : 'done'; if (!o.result) o.noResult = true; }
    o.needsPermission = false; delete o.inputJson; delete o.streamingArgs;
    if (o.subagent && typeof o.subagent === 'object') { try { o.subagent = normalizeSubagentLoaded(o.subagent); } catch (e) {} }
  } else if (o.kind === 'assistant' || o.kind === 'thinking') { o.streaming = false; o.done = true; }
  return o;
}
function tabFromDoc(doc) {
  const m = doc.meta || {}; const isNative = m.source === 'claude'; const rawItems = Array.isArray(doc.items) ? doc.items : [];
  const items = rawItems.map(normalizeLoadedItem);
  // Per-session effort / context length: an explicit choice made for that session wins;
  // otherwise (native Claude sessions, older Studio sessions, or sessions left on the
  // "follow Claude Code" value) the current Studio defaults apply.
  const savedEffort = (typeof m.effort === 'string' && EFFORT_LEVELS.some(e => e.id === m.effort)) ? m.effort : '';
  const savedCtx = (m.contextLength != null && CONTEXT_LENGTHS.some(c => c.id === String(m.contextLength))) ? String(m.contextLength) : null;
  const effortExplicit = (m.effortExplicit === true || (m.effortExplicit == null && !!savedEffort && savedEffort !== 'default')) && !!savedEffort;
  const ctxExplicit = (m.contextLengthExplicit === true || (m.contextLengthExplicit == null && savedCtx != null && savedCtx !== '')) && savedCtx != null;
  const effort = effortExplicit ? savedEffort : (state.settings.effort || 'default');
  const contextLength = ctxExplicit ? savedCtx : (state.settings.contextLength || '');
  const tk = m.tokens || {};
  const origin = (m.origin === 'claude' || isNative) ? 'claude' : 'studio';
  const tab = makeTab({
    id: m.id, title: m.title || '未命名会话', cwd: m.cwd || '', createdAt: m.createdAt || Date.now(), updatedAt: m.updatedAt || m.savedAt || Date.now(),
    items, status: 'idle', origin, autoTitle: false, kind: 'loaded', canResume: m.resumable !== false, saved: !isNative,
    modelResolved: m.model || '', effort, contextLength, effortExplicit, contextLengthExplicit: ctxExplicit,
    usage: {
      cost: m.cost == null ? null : (Number(m.cost) || 0), turns: Number(m.turns) || 0, contextWindow: Number(m.contextWindow) || 0,
      contextTokens: Number(m.contextTokens) || 0,
      live: m.live && typeof m.live === 'object' ? { input: Number(m.live.input) || 0, cacheRead: Number(m.live.cacheRead) || 0, cacheWrite: Number(m.live.cacheWrite) || 0, output: Number(m.live.output) || 0 } : null,
      input: Number(tk.input) || 0, output: Number(tk.output) || 0, cacheRead: Number(tk.cacheRead) || 0, cacheWrite: Number(tk.cacheWrite) || 0, durationMs: Number(m.durationMs) || 0,
    },
    costBase: Number(m.cost) || 0,
    _seenIds: new Set(items.map(i => i.id)),
  });
  return tab;
}
async function openSession(id) {
  if (state.tabs[id]) { activateTab(id); return; }
  state._requestedSession = id;
  state._opening ??= new Map();
  if (state._opening.has(id)) return state._opening.get(id);
  const opening = loadSessionTab(id);
  state._opening.set(id, opening);
  try { await opening; } finally { state._opening.delete(id); }
}
async function loadSessionTab(id) {
  try {
    const doc = await hostCall('get_session', { id });
    if (!doc || !doc.meta) throw new Error('会话数据无效');
    const tab = tabFromDoc(doc); state.tabs[tab.id] = tab; state.tabOrder.push(tab.id);
    // A slow disk read must not steal focus or lay out a transcript after
    // the user has already switched elsewhere.
    if (state._requestedSession === id) activateTab(tab.id);
    else renderTabs();
  } catch (e) { toast('无法打开会话：' + (e.message || e), 'error'); }
}
function activateTab(id, opts) {
  opts = opts || {}; const next = state.tabs[id]; if (!next) return;
  state._requestedSession = null;
  // Prepare detached content before changing the active composer or tab.
  ensureTabEl(next);
  const hadSubView = !!state.subagentView;
  if (hadSubView) { state.subagentView = null; document.body.classList.remove('subagent-view-open'); }
  const old = activeTab(); const input = $('#composer-input'); const sc = $('#timeline-scroll');
  if (old && old.id !== id) {
    if (sc && !hadSubView) rememberTimelinePosition(old, sc);
    if (input) old.draft = input.value;
  } else if (old && old.id === id) { if (hadSubView) syncTimelineToActive(); loadComposerForTab(next); if (opts.focusComposer) focusComposer(); return; }
  closePopovers(); closeMentionPopup(); closeSlashPopup(); if (typeof closeFindBar === 'function') closeFindBar(false);
  state.activeId = id;
  loadComposerForTab(next);
  renderTabs(); syncSidebarSelection(); renderChatHead(); renderInspector(); renderPermissionHost(); updateWindowTitle();
  syncTimelineToActive();
  const inv = state.settings.inspectorTab || 'overview';
  if (next.cwd && inv === 'changes' && (next.gitDirty || !next.git)) refreshGitForTab(next);
  if (next.cwd && inv === 'files') loadDirEntries(next.cwd);
  if (opts.focusComposer) focusComposer();
}
async function closeTab(id, opts) {
  opts = opts || {}; const tab = state.tabs[id]; if (!tab) return false;
  if (!opts.force && isBusyTab(tab)) {
    const ok = await confirmDialog({ title: '停止并关闭会话？', messageHtml: `「<b>${esc(tab.title)}</b>」正在运行。关闭标签页会立即停止 Claude 的当前任务，已经产生的对话记录会被保存。`, confirmLabel: '停止并关闭', danger: true, iconName: 'alert' });
    if (!ok) return false;
  }
  cancelRuntimeStart(tab);
  if (tab.items.length && !tab.closed && !(await saveSession(tab))) return false;
  if (state.subagentView && state.subagentView.tabId === id) { state.subagentView = null; document.body.classList.remove('subagent-view-open'); }
  tab.closed = true;
  clearTimeout(tab.saveTimer); clearTimeout(tab._gitTimer); clearTimeout(tab._chromeTimer); if (tab.streamTimer) clearTimeout(tab.streamTimer);
  if (tab.runtimeAlive) { tab.runtimeAlive = false; hostCall('claude_close', { sessionId: tab.id }).catch(() => {}); }
  const idx = state.tabOrder.indexOf(id); if (idx >= 0) state.tabOrder.splice(idx, 1);
  delete state.tabs[id];
  if (state.activeId === id) {
    state.activeId = null;
    if (state.tabOrder.length) { const nextId = state.tabOrder[Math.min(idx, state.tabOrder.length - 1)]; activateTab(nextId); }
    else { renderAllChrome(); startNewSession(); }
  } else { renderTabs(); renderSidebar(); renderPermissionHost(); }
  return true;
}
function closeActiveTab() { const tab = activeTab(); if (tab) closeTab(tab.id); }
function switchTabByOffset(dir) {
  if (!state.tabOrder.length) return; const i = state.tabOrder.indexOf(state.activeId); const n = state.tabOrder.length;
  activateTab(state.tabOrder[((i + dir) % n + n) % n]);
}

async function renameCurrentSession() { const tab = activeTab(); if (tab) await renameSession(tab.id); }
async function renameSession(id) {
  const tab = state.tabs[id]; const meta = state.sessions.find(s => s.id === id); const cur = tab ? tab.title : (meta ? meta.title : '');
  const v = await promptDialog({ title: '重命名会话', label: '会话标题', value: cur, placeholder: '给这段对话起个好记的名字…', confirmLabel: '保存', maxlength: 80 });
  if (v == null) return; const title = v.trim(); if (!title) return;
  const entry = state.sessions.find(s => s.id === id); if (entry) entry.title = title;
  if (tab) {
    tab.title = title; tab.autoTitle = false;
    if (tab.items.length) saveSessionSoon(tab, 60);
    renderTabs(); renderChatHead(); renderSidebar(); updateWindowTitle(); if (tab.id === state.activeId) updateComposerUI();
  } else if (meta) {
    try { const doc = await hostCall('get_session', { id }); doc.meta.title = title; doc.meta.updatedAt = Date.now(); const res = await hostCall('save_session', { id, meta: doc.meta, items: doc.items || [] }); upsertSessionMeta(res.meta); renderSidebar(); }
    catch (e) { toast('重命名失败：' + (e.message || e), 'error'); renderSidebar(); }
  }
}
async function archiveSession(id) {
  const meta = state.sessions.find(s => s.id === id);
  const tab = state.tabs[id];
  if (tab && isBusyTab(tab)) { toast('该会话正在运行，请先停止生成后再归档', 'warn'); return; }
  const title = tab ? tab.title : (meta ? meta.title : '该会话');
  const nativeOnly = !!(meta && meta.source === 'claude');
  const ok = await confirmDialog({
    title: '归档这个会话？', iconName: 'archive', confirmLabel: '归档到回收站', danger: false,
    messageHtml: `「<b>${esc(truncate(title, 44))}</b>」将从会话列表中收起，移动到本应用的<b>回收站</b>。<br><br>${icon('shield-check', 14)} 不会删除任何对话内容、工作区文件或 Claude 原始终端记录${nativeOnly ? '（仅取消显示，<code>~/.claude</code> 下的原始转录保持不变）' : ''}；你可以随时在回收站中一键恢复。`,
  });
  if (!ok) return;
  const hint = { title, cwd: tab ? tab.cwd : ((meta && meta.cwd) || ''), updatedAt: tab ? tab.updatedAt : ((meta && meta.updatedAt) || 0), origin: tab ? tab.origin : ((meta && meta.origin) || null) };
  if (tab) {
    if (!(await closeTab(id, { force: true }))) return;
  }
  try { await hostCall('archive_session', { id, hint }); }
  catch (e) { toast('归档失败：' + (e.message || e), 'error'); await refreshSessions(); return; }
  state.sessions = state.sessions.filter(s => s.id !== id);
  if ((state.settings.pinnedSessions || []).includes(id)) saveSettingsSoon({ pinnedSessions: state.settings.pinnedSessions.filter(x => x !== id) });
  renderSidebar(); renderTabs(); renderPermissionHost();
  toast(`已归档会话「${truncate(title, 26)}」，可随时从回收站恢复`, 'ok', { duration: 6800, action: { label: '撤销', fn: () => restoreArchivedSession(id) } });
}
async function restoreArchivedSession(id, opts) {
  opts = opts || {};
  try {
    const res = await hostCall('restore_session', { id });
    await refreshSessions();
    const t = (res.meta && res.meta.title) || (res.entry && res.entry.title) || '会话';
    if (opts.fromArchive) openArchiveModal();
    toast(`已恢复会话「${truncate(t, 26)}」到列表`, 'ok', { duration: 4600, action: { label: '打开', fn: () => openSession(id) } });
    return true;
  } catch (e) { toast('恢复失败：' + (e.message || e), 'error', { duration: 5000 }); if (opts.fromArchive) openArchiveModal(); return false; }
}
function quoteItem(id) {
  const tab = activeTab(); if (!tab) return;
  const it = findItem(tab, id); if (!it || (it.kind !== 'assistant' && it.kind !== 'user')) return;
  const input = $('#composer-input'); if (!input) return;
  const raw = String(it.text || '').split('\n').map(l => l.replace(/\s+$/, ''));
  while (raw.length && !raw[raw.length - 1].trim()) raw.pop();
  const quoted = raw.slice(0, 10).map(l => '> ' + l).join('\n') + (raw.length > 10 ? '\n> …' : '');
  input.value = quoted + '\n\n' + input.value;
  tab.draft = input.value; closeMentionPopup(); closeSlashPopup(); autoResizeComposer(); updateComposerUI(); focusComposer();
  try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) {}
  toast('已引用到输入框，可以继续补充你的问题', 'ok', { duration: 1700 });
}
async function refreshSessions() {
  try {
    const res = await hostCall('list_sessions', { offset: 0, limit: 400 });
    state.sessions = res.sessions || []; state.projects = res.projects || state.projects;
    state.sessionsTotal = res.total || state.sessions.length; state.sessionsHasMore = !!res.hasMore;
    renderSidebar(); renderProjectSwitch();
  } catch (e) { dbg('refreshSessions failed', e && e.message); }
}
async function loadMoreSessions() {
  if (state.sessionsLoading || !state.sessionsHasMore) return;
  state.sessionsLoading = true;
  try {
    const res = await hostCall('list_sessions', { offset: state.sessions.length, limit: 400 });
    const known = new Set(state.sessions.map(s => s.id));
    const extra = (res.sessions || []).filter(s => !known.has(s.id));
    state.sessions = state.sessions.concat(extra);
    state.sessionsTotal = res.total || state.sessions.length;
    state.sessionsHasMore = !!res.hasMore;
    state.projects = res.projects || state.projects;
    renderSidebar();
  } catch (e) { toast('加载更早的会话失败：' + (e.message || e), 'error'); }
  finally { state.sessionsLoading = false; }
}
async function exportCurrentSession() {
  const tab = activeTab(); if (!tab || !tab.items.length) { toast('当前会话还没有可导出的内容', 'info'); return; }
  if (!tab.cwd) { toast('请先为当前会话选择工作区', 'warn'); return; }
  const md = buildSessionMarkdown(tab); const safe = (tab.title || 'claude-session').replace(/[^\w\u4e00-\u9fa5-]+/g, '-').slice(0, 36) || 'claude-session';
  try {
    const res = await hostCall('export_markdown', { cwd: tab.cwd, filename: `claude-${safe}.md`, markdown: md });
    toast('已导出 Markdown 到 ' + res.path, 'ok', { duration: 5600, action: { label: '显示文件', fn: () => openPathInExplorer(res.path) } });
  } catch (e) { toast('导出失败：' + (e.message || e), 'error'); }
}
function sessionJsonSnapshot(tab) {
  const u = tab.usage || {};
  return {
    schema: 'claude-code-studio.session',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    exportedBy: { name: 'Claude Code Studio', version: state.appVersion || '' },
    meta: {
      id: tab.id, title: tab.title || '新会话', cwd: tab.cwd || '', createdAt: tab.createdAt,
      updatedAt: tab.updatedAt || Date.now(), model: tab.modelResolved || tab.model || '',
      origin: tab.origin || 'studio', permissionMode: tab.permissionMode || 'default',
      claudeVersion: tab.claudeVersion || '', outputStyle: tab.outputStyle || '',
      cost: Number(u.cost) || 0,
      tokens: { input: Number(u.input) || 0, output: Number(u.output) || 0, cacheRead: Number(u.cacheRead) || 0, cacheWrite: Number(u.cacheWrite) || 0 },
      contextWindow: Number(u.contextWindow) || 0, contextTokens: Number(u.contextTokens) || 0,
      live: u.live ? { input: Number(u.live.input) || 0, cacheRead: Number(u.live.cacheRead) || 0, cacheWrite: Number(u.live.cacheWrite) || 0, output: Number(u.live.output) || 0 } : null,
      effort: tab.effort || 'default', contextLength: tab.contextLength || '',
      effortExplicit: !!tab.effortExplicit, contextLengthExplicit: !!tab.contextLengthExplicit, turns: Number(u.turns) || 0,
      tools: Array.isArray(tab.tools) ? tab.tools : [], skills: Array.isArray(tab.skills) ? tab.skills : [],
      agents: Array.isArray(tab.agents) ? tab.agents : [], mcpServers: Array.isArray(tab.mcpServers) ? tab.mcpServers : [],
    },
    items: tab.items.map(itemForStorage),
  };
}
async function exportCurrentSessionJson() {
  const tab = activeTab(); if (!tab || !tab.items.length) { toast('当前会话还没有可导出的内容', 'info'); return; }
  if (!tab.cwd) { toast('请先为当前会话选择工作区', 'warn'); return; }
  const safe = (tab.title || 'claude-session').replace(/[^\w\u4e00-\u9fa5-]+/g, '-').slice(0, 36) || 'claude-session';
  try {
    const res = await hostCall('export_json', { cwd: tab.cwd, filename: `claude-${safe}.json`, document: sessionJsonSnapshot(tab) });
    toast('已导出 JSON 到 ' + res.path, 'ok', { duration: 5600, action: { label: '显示文件', fn: () => openPathInExplorer(res.path) } });
  } catch (e) { toast('导出失败：' + (e.message || e), 'error'); }
}
async function setWorkspace(path, persist) {
  const p = String(path || '').trim(); if (!p) return;
  const prev = state.workspace; state.workspace = p; saveSettingsSoon({ lastWorkspace: p });
  try { const res = await hostCall('add_project', { path: p }); state.projects = res.projects || state.projects; }
  catch (e) { toast('无法打开工作区：' + (e.message || e), 'error'); state.workspace = prev; renderProjectSwitch(); return; }
  const tab = activeTab(); const pristine = isPristine(tab);
  closePopovers();
  if (pristine) {
    tab.cwd = p; tab.git = null; tab.gitDirty = true; state.fileCache.clear(); state.dirExpanded.clear();
    renderProjectSwitch(); renderTabs(); renderSidebar(); renderChatHead(); updateComposerUI(); renderTimeline(tab, false); renderInspector();
    if (state.settings.inspectorTab === 'files') loadDirEntries(p);
    if (state.settings.inspectorTab === 'changes') refreshGitForTab(tab);
    focusComposer();
  } else { renderProjectSwitch(); renderSidebar(); toast('新会话将使用工作区「' + basename(p) + '」', 'info', { duration: 2300 }); }
}
function openExternal(url) { hostCall('open_external', { url }).catch(e => toast('无法打开链接：' + (e.message || e), 'error')); }

function handleAction(el, e) {
  const a = el.dataset.action; const tab = activeTab();
  switch (a) {
    case 'tab-activate': activateTab(el.dataset.id); break;
    case 'tab-close': e.stopPropagation(); closeTab(el.dataset.id); break;
    case 'new-tab': startNewSession(); break;
    case 'open-session': openSession(el.dataset.id); break;
    case 'load-more-sessions': loadMoreSessions(); break;
    case 'load-earlier': pageTimeline(tab, true); break;
    case 'load-later': pageTimeline(tab, false); break;
    case 'rename-session': e.stopPropagation(); renameSession(el.dataset.id); break;
    case 'archive-session': e.stopPropagation(); archiveSession(el.dataset.id); break;
    case 'archive-restore': restoreArchivedSession(el.dataset.id, { fromArchive: true }); break;
    case 'open-archive': openArchiveModal(); break;
    case 'open-archive-dir': openPathInExplorer((state.paths || {}).archiveDir || ''); break;
    case 'open-memory': openMemoryEditor(el.dataset.scope || 'project'); break;
    case 'quote-item': quoteItem(el.dataset.id); break;
    case 'scroll-bottom': jumpToBottom(); break;
    case 'pin-session': e.stopPropagation(); togglePinSession(el.dataset.id); break;
    case 'fork-session': e.stopPropagation(); forkSessionById(el.dataset.id); break;
    case 'fork-current': forkCurrentSession(); break;
    case 'filter-sessions': filterSessions(el.dataset.path || ''); break;
    case 'clear-session-filter': clearSessionFilter(); break;
    case 'queue-add': enqueueCurrentMessage(); break;
    case 'queue-remove': { if (tab && tab.queue) { tab.queue = tab.queue.filter(q => q.id !== el.dataset.id); if (!tab.queue.length) tab.queuePaused = false; updateComposerUI(); } break; }
    case 'queue-clear': { if (tab) { tab.queue = []; tab.queuePaused = false; updateComposerUI(); } break; }
    case 'queue-resume': { if (tab) { tab.queuePaused = false; updateComposerUI(); if (!isBusyTab(tab)) flushQueue(tab); else toast('队列将在当前任务结束后自动继续', 'info', { duration: 1600 }); } break; }
    case 'refresh-cli': refreshClaudeInfo(true); break;
    case 'project-menu': { const was = state.popover && state.popover.anchor === el; closePopovers(); if (!was) openProjectMenu(el); break; }
    case 'pick-project': { const p = el.dataset.path; closePopovers(); setWorkspace(p, true); break; }
    case 'open-workspace-picker': closePopovers(); openWorkspacePicker({ onSelect: (p) => setWorkspace(p, true) }); break;
    case 'pick-workspace': openWorkspacePicker({ onSelect: (p) => setWorkspace(p, true) }); break;
    case 'select-open': { const was = state.popover && state.popover.anchor === el; closePopovers(); if (!was) openSelectMenu(el); break; }
    case 'select-pick': { pickSelectOption(el.dataset.selectId, el.dataset.value == null ? '' : el.dataset.value); break; }
    case 'mode-menu': { const was = state.popover && state.popover.anchor === el; closePopovers(); if (!was && tab) openPopover(el, modeMenuHtml(tab), { className: 'rich-menu', role: 'menu' }); break; }
    case 'model-menu': { const was = state.popover && state.popover.anchor === el; closePopovers(); if (!was && tab) openPopover(el, modelMenuHtml(tab), { className: 'rich-menu', role: 'menu' }); break; }
    case 'pick-mode': { const m = el.dataset.mode; closePopovers(); if (tab) setPermissionMode(tab, m); break; }
    case 'pick-model': { const m = el.dataset.model || ''; closePopovers(); if (tab) setModel(tab, m); break; }
    case 'effort-menu': { const was = state.popover && state.popover.anchor === el; closePopovers(); if (!was && tab) openPopover(el, effortMenuHtml(tab), { className: 'rich-menu', role: 'menu' }); break; }
    case 'context-menu': { const was = state.popover && state.popover.anchor === el; closePopovers(); if (!was && tab) openPopover(el, contextMenuHtml(tab), { className: 'rich-menu', role: 'menu' }); break; }
    case 'pick-effort': { const v = el.dataset.effort || 'default'; closePopovers(); if (tab) setEffort(tab, v); break; }
    case 'pick-context': { const v = el.dataset.context == null ? '' : el.dataset.context; closePopovers(); if (tab) setContextLength(tab, v); break; }
    case 'open-subagent-list': openSubagentList(); break;
    case 'open-subagent': if (el.dataset.id) openSubagentView(el.dataset.id, el.dataset.tab || (tab && tab.id)); break;
    case 'close-subagent': closeSubagentView(); break;
    case 'send': triggerSendButton(); break;
    case 'attach-file': openFilePicker({ onPick: (f) => addAttachmentFromPath(f.path) }); break;
    case 'remove-att': if (tab) { tab.attachments.splice(parseInt(el.dataset.idx, 10), 1); updateComposerUI(); focusComposer(); } break;
    case 'toggle-thinking': {
      if (!tab) break; const it = findItem(tab, el.dataset.id); if (!it) break;
      const nowOpen = !thinkingIsOpen(tab, it); tab.thinkingOpen.set(el.dataset.id, nowOpen);
      const card = el.closest('.thinking-card'); if (card) card.classList.toggle('open', nowOpen);
      const textEl = card && card.querySelector('.thinking-text');
      if (textEl && !it.streaming) {
        textEl.textContent = nowOpen ? (it.text || '…') : '';
        if (nowOpen) textEl.scrollTop = 0;
      } else if (textEl && nowOpen) {
        setThinkingFollow(tab, it.id, true);
        requestAnimationFrame(() => { if (card.classList.contains('open')) textEl.scrollTop = textEl.scrollHeight; });
      }
      if (typeof scheduleFindRecompute === 'function') scheduleFindRecompute();
      break;
    }
    case 'toggle-tool': {
      if (!tab) break;
      const card = el.closest('.tool-card'); if (!card) break;
      const body = card.querySelector('.tool-body'); if (!body) break;
      const nowOpen = !card.classList.contains('open');
      if (nowOpen) {
        const it = findItem(tab, el.dataset.id); if (!it || it.kind !== 'tool') break;
        body.innerHTML = toolBodyHtml(it, describeTool(it), tab.items.length > TL_FULL_LIMIT);
      } else body.replaceChildren();
      tab.toolOpen.set(el.dataset.id, nowOpen); card.classList.toggle('open', nowOpen);
      if (tab.items.length > TL_FULL_LIMIT) observeCodePreviews(card.closest('.timeline-inner, .subagent-page'));
      if (typeof scheduleFindRecompute === 'function') scheduleFindRecompute();
      break;
    }
    case 'copy-item': { const it = tab && findItem(tab, el.dataset.id); if (it) copyWithToast(it.text || ''); break; }
    case 'copy-code': { const codeEl = el.closest('.md-code') && el.closest('.md-code').querySelector('pre code'); if (codeEl) copyWithToast(codeEl.innerText || '', '代码已复制'); break; }
    case 'search-all-content': { const q = (state.sidebarQuery || '').trim(); openGlobalSearch(q); break; }
    case 'copy-tool-result': { const it = tab && findItem(tab, el.dataset.id); if (it) copyWithToast(it.result || ''); break; }
    case 'open-file': openFilePreview(el.dataset.path); break;
    case 'preview-open-file': { const p = el.dataset.path; closeModal(true); openFilePreview(p); break; }
    case 'open-in-explorer': openPathInExplorer(el.dataset.path); break;
    case 'starter': { const s = STARTERS[parseInt(el.dataset.idx, 10)]; const input = $('#composer-input'); if (s && input) { input.value = s.prompt; if (tab) tab.draft = input.value; autoResizeComposer(); updateComposerUI(); focusComposer(); } break; }
    case 'inspector-tab': { const which = el.dataset.tab; saveSettingsSoon({ inspectorTab: which }); renderInspector(); if (tab && which === 'changes' && tab.cwd && (tab.gitDirty || !tab.git)) refreshGitForTab(tab); if (tab && which === 'files' && tab.cwd) loadDirEntries(tab.cwd); break; }
    case 'refresh-inspector': { if (!tab) break; if (state.settings.inspectorTab === 'files') { state.fileCache.clear(); renderInspector(); } else { tab.gitDirty = true; refreshGitForTab(tab); } break; }
    case 'tree-toggle': { const p = el.dataset.path; if (el.dataset.dir === '1') { if (state.dirExpanded.has(p)) state.dirExpanded.delete(p); else { state.dirExpanded.add(p); loadDirEntries(p); } renderInspector(); } else openFilePreview(p); break; }
    case 'git-file': openGitPreview(el.dataset.root, el.dataset.path, el.dataset.untracked === '1'); break;
    case 'toggle-sidebar': toggleSidebar(); break;
    case 'toggle-inspector': toggleInspector(); break;
    case 'toggle-focus': toggleFocusMode(); break;
    case 'rename-current': renameCurrentSession(); break;
    case 'open-usage': openUsage(); break;
    case 'open-settings': openSettings(); break;
    case 'open-prompts': openPromptVault(); break;
    case 'toggle-terminal': toggleTerminal(); break;
    case 'term-hide': hideTerminal(); break;
    case 'term-restart': restartTerminal(); break;
    case 'term-clear': clearTerminal(); break;
    case 'term-expand': toggleTerminalExpand(); break;
    case 'perm-deny': if (tab) resolvePermission(tab, el.dataset.id, 'deny'); break;
    case 'perm-once': if (tab) resolvePermission(tab, el.dataset.id, 'allow'); break;
    case 'perm-always': if (tab) resolvePermission(tab, el.dataset.id, 'always'); break;
    case 'goto-permission': { const t = state.tabs[el.dataset.id]; if (t) activateTab(t.id); renderPermissionHost(); break; }
    case 'slash-pick': selectSlashItem(parseInt(el.dataset.idx, 10)); break;
    case 'mention-pick': selectMentionItem(parseInt(el.dataset.idx, 10)); break;
    case 'preview-copy': copyWithToast(state._previewContent || ''); break;
    case 'preview-attach': addAttachmentFromPath(el.dataset.path); closeModal(true); break;
    case 'modal-close': closeModal(); break;
    default: break;
  }
}

/* ---------- v0.2: pins, project filter, session forks, drag-drop, CLI re-detect ---------- */
function togglePinSession(id) {
  const list = (state.settings.pinnedSessions || []).slice();
  const i = list.indexOf(id);
  if (i >= 0) list.splice(i, 1); else list.unshift(id);
  saveSettingsSoon({ pinnedSessions: list });
  renderSidebar();
}
function filterSessions(path) { saveSettingsSoon({ sessionFilter: path || '' }); renderSidebar(); }
function clearSessionFilter() {
  saveSettingsSoon({ sessionFilter: '' }); state.sidebarQuery = '';
  const s = $('#session-search'); if (s) { s.value = ''; const w = s.parentElement; if (w) w.classList.remove('has-value'); }
  renderSidebar();
}
async function forkSessionById(id) {
  if (!id || state._forking) return;
  const openSrc = state.tabs[id];
  if (openSrc && isBusyTab(openSrc)) { toast('请等待该会话当前任务完成或先停止，再进行分叉', 'warn'); return; }
  state._forking = true;
  try {
    const srcTab = state.tabs[id]; let doc = null;
    if (!srcTab) { try { doc = await hostCall('get_session', { id }); } catch (e) { toast('无法读取会话：' + (e.message || e), 'error'); return; } }
    const raw = (srcTab ? srcTab.items : ((doc && doc.items) || [])).map(itemForStorage).map(normalizeLoadedItem);
    if (!raw.length) { toast('这个会话还没有可分支的内容', 'info'); return; }
    const items = JSON.parse(JSON.stringify(raw));
    const meta = doc ? (doc.meta || {}) : {};
    const baseTitle = srcTab ? srcTab.title : (meta.title || '会话');
    const cwd = srcTab ? srcTab.cwd : (meta.cwd || '');
    const origin = srcTab ? srcTab.origin : ((meta.origin === 'claude' || meta.source === 'claude') ? 'claude' : 'studio');
    const modelResolved = srcTab ? (srcTab.modelResolved || '') : (meta.model || '');
    const permMode = state.settings.defaultPermissionMode || 'default';
    const newId = uid();
    const rawBase = String(baseTitle || '会话').replace(/ · 分叉[0-9]*$/, '').replace(/\s+/g, ' ').trim();
    const forkTitle = (rawBase.length > 34 ? rawBase.slice(0, 33) + '…' : rawBase) + ' · 分叉';
    const t = createTab({
      id: newId, title: forkTitle, cwd, createdAt: Date.now(), updatedAt: Date.now(),
      items, status: 'idle', origin, autoTitle: false, kind: 'fork', canResume: false, saved: false, forkFrom: id,
      model: '', modelResolved, permissionMode: permMode, _seenIds: new Set(items.map(i => i.id)),
      effort: srcTab ? (srcTab.effort || 'default') : (state.settings.effort || 'default'),
      contextLength: srcTab ? (srcTab.contextLength || '') : (state.settings.contextLength || ''),
      effortExplicit: srcTab ? !!srcTab.effortExplicit : false, contextLengthExplicit: srcTab ? !!srcTab.contextLengthExplicit : false,
      usage: { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, contextWindow: (srcTab && srcTab.usage && srcTab.usage.contextWindow) || 0, contextTokens: 0, live: null, turns: 0, durationMs: 0 },
    });
    activateTab(t.id, { focusComposer: true });
    toast('已创建分叉会话，发送消息即可在新分支继续，原会话不受影响', 'ok', { duration: 2800 });
  } finally { state._forking = false; }
}
async function forkCurrentSession() {
  const tab = activeTab(); if (!tab) return;
  if (!tab.items.some(i => i.kind === 'user')) { toast('当前会话还没有可分支的对话内容', 'info'); return; }
  if (!tab.canResume && !tab.runtimeAlive && !tab.initSeen) { toast('当前会话尚未建立可续写的 Claude 记录，暂时无法分叉', 'warn'); return; }
  await forkSessionById(tab.id);
}
function onFilesDropped(paths) {
  const tab = activeTab(); if (!tab || !paths || !paths.length) return;
  tab.attachments = tab.attachments || []; let added = 0;
  for (const p of paths) {
    const key = String(p).toLowerCase();
    if (tab.attachments.some(a => String(a.path).toLowerCase() === key)) continue;
    const att = { name: basename(p), path: p, kind: isImagePath(p) ? 'image' : 'file' };
    tab.attachments.push(att); loadAttachmentPreview(att, tab.id); added++;
  }
  updateComposerUI(); focusComposer();
  if (added) toast(`已添加 ${added} 个拖拽附件，随下一条消息一起发送`, 'ok', { duration: 2000 });
  else toast('这些文件已经在附件列表中了', 'info');
}
async function refreshClaudeInfo(showToast) {
  try {
    const res = await hostCall('claude_refresh', {}); state.claude = res.claude || state.claude;
    if (!state.ready) return; // The initial probe can finish before bootstrap.
    const tab = activeTab(); if (tab && !tab.items.length) renderTimeline(tab, false);
    renderSideFoot(); renderChatHead(); renderSidebar();
    if (showToast !== false) toast(state.claude.found ? `已检测到 Claude Code ${state.claude.version || ''}` : '仍未检测到 Claude Code CLI，请确认已安装并加入 PATH', state.claude.found ? 'ok' : 'error', { duration: 3600 });
    const about = $('#about-cli');
    if (about) about.textContent = cliDescription(state.claude);
  } catch (e) {
    if (state.claude.detecting) {
      state.claude = { found: false };
      if (state.ready) {
        renderSideFoot();
        const tab = activeTab(); if (tab && !tab.items.length) renderTimeline(tab, false);
      }
    }
    toast('检测 Claude Code 失败：' + (e.message || e), 'error');
  }
}
