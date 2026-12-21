/* Global state, IPC bridge, tab/session persistence helpers. */
const EFFORT_LEVELS = [
  { id: 'default', label: '默认', long: '默认（跟随 Claude 设置）', desc: '不指定思考强度，交给 Claude Code 与模型默认决定' },
  { id: 'low', label: '低', long: '低 · 快速', desc: '快速、直接的实现，最少额外推理' },
  { id: 'medium', label: '中', long: '中 · 均衡', desc: '标准实现与测试，均衡速度与质量' },
  { id: 'high', label: '高', long: '高 · 深入', desc: '更深入的推理与更完整的实现' },
  { id: 'xhigh', label: '超高', long: '超高 · 更深', desc: '比高更深一层的推理（部分模型支持）' },
  { id: 'max', label: '最高', long: '最高 · 最大能力', desc: '当前模型可用的最强推理' },
];
const CONTEXT_LENGTHS = [
  { id: '', label: '自动', long: '自动（跟随模型）', window: 0, desc: '使用模型与 Claude Code 默认的上下文窗口' },
  { id: '200000', label: '200K', long: '200K · 标准', window: 200000, desc: '标准上下文窗口，接近上限时自动压缩' },
  { id: '500000', label: '500K', long: '500K · 长上下文', window: 500000, desc: '较长的上下文窗口，适合大型任务' },
  { id: '1048576', label: '1M', long: '1M · 超长上下文', window: 1048576, desc: '超长上下文窗口（约 100 万 tokens）' },
];
function effortInfo(id) { const hit = EFFORT_LEVELS.find(x => x.id === id); return hit || EFFORT_LEVELS[0]; }
function contextLengthInfo(id) { const key = String(id == null ? '' : id); const hit = CONTEXT_LENGTHS.find(x => x.id === key); return hit || CONTEXT_LENGTHS[0]; }
const DEFAULT_SETTINGS = {
  theme: 'dark', showThinking: true, expandThinking: false, autoScroll: true, showTurnSummary: true,
  defaultPermissionMode: 'default', defaultModel: '', effort: 'default', contextLength: '',
  sidebarVisible: true, inspectorVisible: true, inspectorTab: 'overview', lastWorkspace: '',
  sendKey: 'enter', soundOnPermission: false, zoom: 1, pinnedSessions: [], sessionFilter: '',
};
const PERM_MODES = [
  { id: 'default', label: '询问批准', short: '询问', icon: 'shield', desc: '执行敏感操作前询问你', hint: '敏感操作会弹出审批卡片' },
  { id: 'plan', label: '规划模式', short: '规划', icon: 'book', desc: '只读分析与规划，不修改文件', hint: 'Claude 只分析并给出计划，不执行修改' },
  { id: 'acceptEdits', label: '自动编辑', short: '自动编辑', icon: 'pencil', desc: '自动接受文件编辑，命令仍询问', hint: '文件编辑自动通过，终端命令仍会询问' },
  { id: 'bypassPermissions', label: '全自动', short: '全自动', icon: 'zap', desc: '跳过所有权限询问（请谨慎使用）', hint: '跳过全部权限检查，仅在你完全信任任务时使用' },
];
function permModeInfo(id) { return PERM_MODES.find(m => m.id === id) || PERM_MODES[0]; }

const state = {
  ready: false, settings: { ...DEFAULT_SETTINGS }, projects: [], sessions: [], sessionsTotal: 0, sessionsHasMore: false, sessionsLoading: false, workspace: '',
  tabs: {}, tabOrder: [], activeId: null, claude: { found: false, path: '', version: '' },
  modelPicker: [], defaultModel: '', paths: {}, appVersion: '', prompts: [], vault: null, gs: null, find: { query: '', hits: [], active: -1, capped: false }, ipcSeq: 1, ipcPending: new Map(),
  popover: null, sidebarQuery: '', fileCache: new Map(), dirExpanded: new Set(), dirLoading: new Set(),
  palette: null, modalOpen: null, bootError: null, maximized: false, _saveSettingsTimer: null, _storageWarned: false, _settingsSaveWarned: false,
  subagentView: null, focusMode: false, closing: false, _settingsSavePromise: null, _pendingSettingsPatch: null,
};
function activeTab() { return state.tabs[state.activeId] || null; }
function clampSettings(s) {
  const out = { ...DEFAULT_SETTINGS };
  if (s && typeof s === 'object') for (const k of Object.keys(DEFAULT_SETTINGS)) { if (s[k] !== undefined && s[k] !== null) out[k] = s[k]; }
  if (!PERM_MODES.some(m => m.id === out.defaultPermissionMode)) out.defaultPermissionMode = 'default';
  if (!['dark', 'light', 'midnight'].includes(out.theme)) out.theme = 'dark';
  if (!['overview', 'files', 'changes'].includes(out.inspectorTab)) out.inspectorTab = 'overview';
  if (!EFFORT_LEVELS.some(e => e.id === out.effort)) out.effort = 'default';
  if (!CONTEXT_LENGTHS.some(c => c.id === String(out.contextLength == null ? '' : out.contextLength))) out.contextLength = '';
  if (!Array.isArray(out.pinnedSessions)) out.pinnedSessions = [];
  out.pinnedSessions = out.pinnedSessions.filter(x => typeof x === 'string');
  if (typeof out.sessionFilter !== 'string') out.sessionFilter = '';
  out.zoom = Math.round(Math.min(1.3, Math.max(0.8, Number(out.zoom) || 1)) * 10) / 10;
  return out;
}

function dbg(...args) {
  try { console.log('[ccs]', ...args); } catch (e) {}
}
function sendDebug(line) { try { hostCall('debug_log', { line: String(line) }).catch(() => {}); } catch (e) {} }

/** Promise-based IPC to the Rust host. */
function hostCall(cmd, args) {
  return new Promise((resolve, reject) => {
    const reqId = state.ipcSeq++;
    const timer = setTimeout(() => { if (state.ipcPending.has(reqId)) { state.ipcPending.delete(reqId); reject(new Error('请求超时: ' + cmd)); } }, 60000);
    state.ipcPending.set(reqId, { resolve, reject, cmd, timer });
    try {
      if (!window.ipc || !window.ipc.postMessage) throw new Error('WebView IPC 通道尚未就绪');
      window.ipc.postMessage(JSON.stringify(Object.assign({ cmd, reqId }, args || {})));
    } catch (e) { clearTimeout(timer); state.ipcPending.delete(reqId); reject(e); }
  });
}

/** Single entry point called by Rust via evaluate_script. */
window.__ccsDispatch = function (payload) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.kind === 'ipc') {
    const pending = state.ipcPending.get(payload.reqId);
    if (!pending) return;
    clearTimeout(pending.timer); state.ipcPending.delete(payload.reqId);
    if (payload.ok) pending.resolve(payload.data); else pending.reject(new Error(payload.error || '操作失败'));
    return;
  }
  if (payload.kind === 'closeRequested') { closeWindowSafely(); return; }
  if (payload.kind === 'checkpoint') { if (!state.closing) flushPendingSaves().catch(e => dbg('checkpoint failed', e)); return; }
  if (payload.kind === 'claude') { if (typeof handleClaudeEvent === 'function') handleClaudeEvent(payload.sessionId, payload.event); return; }
  if (payload.kind === 'claude_log') { if (typeof handleClaudeLog === 'function') handleClaudeLog(payload.sessionId, payload.line); return; }
  if (payload.kind === 'window') { onWindowState(payload); return; }
  if (payload.kind === 'drop') { if (typeof onFilesDropped === 'function') onFilesDropped(payload.paths || []); return; }
  if (payload.kind === 'term') { if (typeof onTerminalData === 'function') onTerminalData(payload.termId, payload.data); return; }
  if (payload.kind === 'term_exit') { if (typeof onTerminalExit === 'function') onTerminalExit(payload.termId, payload.code); return; }
};
/** Large IPC responses are fetched as JSON from the host instead of being embedded in a script. */
window.__ccsFetchPayload = function (id) {
  return fetch('/__payload/' + encodeURIComponent(String(id)), { cache: 'no-store' })
    .then(res => { if (!res.ok) throw new Error('响应已失效 (' + res.status + ')'); return res.json(); })
    .then(payload => { window.__ccsDispatch(payload); })
    .catch(e => { dbg('fetch payload failed', e && e.message); });
};
const WIN_ICON_MAX = '<svg viewBox="0 0 12 12" width="12" height="12"><rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';
const WIN_ICON_RESTORE = '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"><rect x="2" y="4" width="6" height="6" rx="1.2"/><path d="M4.2 4V2.8A1.2 1.2 0 0 1 5.4 1.6h3.8a1.2 1.2 0 0 1 1.2 1.2v3.8a1.2 1.2 0 0 1-1.2 1.2H8"/></svg>';
function onWindowState(payload) {
  state.maximized = !!payload.maximized;
  document.body.classList.toggle('maximized', state.maximized);
  const btn = $('#win-max'); if (btn) { btn.title = state.maximized ? '还原' : '最大化'; btn.innerHTML = state.maximized ? WIN_ICON_RESTORE : WIN_ICON_MAX; }
}

function makeTab(opts) {
  const now = Date.now();
  return Object.assign({
    id: uid(), title: '新会话', cwd: state.workspace || '', createdAt: now, updatedAt: now,
    items: [], status: 'empty', origin: 'studio', canResume: false, runtimeAlive: false, runtimePid: null, initSeen: false,
    model: '', modelResolved: '', permissionMode: state.settings.defaultPermissionMode || 'default',
    effort: state.settings.effort || 'default', contextLength: state.settings.contextLength || '',
    effortExplicit: false, contextLengthExplicit: false,
    runtimeEffort: '', needsRestart: false, costBase: 0,
    usage: { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, contextWindow: 0, contextTokens: 0, live: null, turns: 0, durationMs: 0 },
    tools: [], slashCommands: [], skills: [], agents: [], mcpServers: [], claudeVersion: '', outputStyle: '',
    stream: null, streamPending: new Map(), streamTimer: null, turnActive: false, turnStartedAt: 0,
    permissions: [], toolOpen: new Map(), thinkingOpen: new Map(), pendingControls: {}, attachments: [], draft: '',
    queue: [], queuePaused: false, forkFrom: '', forked: false,
    autoTitle: true, saved: false, dirtySave: false, savePromise: null, saveTimer: null,
    git: null, gitLoading: false, gitError: null, gitDirty: true,
    el: null, scrollTop: 0, thinkingTokens: 0, closed: false, _pinged: false,
  }, opts || {});
}
function createTab(opts) {
  const t = makeTab(opts);
  state.tabs[t.id] = t; state.tabOrder.push(t.id);
  ensureTabEl(t);
  return t;
}
function upsertSessionMeta(meta) {
  state.sessions = state.sessions.filter(s => s.id !== meta.id);
  state.sessions.unshift(meta);
  state.sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}
function itemForStorage(it) {
  const o = {};
  for (const k of Object.keys(it)) {
    if (k === 'streaming' || k === 'inputJson' || k === 'streamingArgs') continue;
    if (k === 'subagent' && it.subagent && typeof it.subagent === 'object') {
      const s = it.subagent; const sub = {};
      for (const sk of Object.keys(s)) {
        if (sk === 'seen') continue;
        if (sk === 'events') sub.events = (Array.isArray(s.events) ? s.events : []).map(itemForStorage);
        else sub[sk] = s[sk];
      }
      o.subagent = sub; continue;
    }
    o[k] = it[k];
  }
  if (typeof o.text === 'string' && o.text.length > 200000) o.text = o.text.slice(0, 200000);
  if (typeof o.result === 'string' && o.result.length > 300000) o.result = o.result.slice(0, 300000);
  if (o.kind === 'tool' && o.status === 'waiting') o.status = o.result ? (o.isError ? 'error' : 'done') : 'running';
  return o;
}
function saveSessionSoon(tab, delay = 500) {
  if (!tab || tab.closed || !tab.items.length) return;
  // Keep an explicit in-memory dirty marker so a failed persistence attempt is
  // visible to the user instead of silently losing the recovery path on exit.
  tab.dirtySave = true;
  clearTimeout(tab.saveTimer);
  tab.saveTimer = setTimeout(() => { saveSession(tab); }, delay);
}
async function saveSession(tab) {
  if (!tab || tab.closed || !state.ready || !tab.items.length) return true;
  if (tab.savePromise) {
    // Multiple callers waiting for the same write can share the next snapshot.
    await tab.savePromise;
    if (tab.closed) return true;
    if (tab.savePromise) return tab.savePromise;
  }
  clearTimeout(tab.saveTimer); tab.saveTimer = null;
  tab.savePromise = writeSessionSnapshot(tab).finally(() => { tab.savePromise = null; });
  return tab.savePromise;
}
async function writeSessionSnapshot(tab) {
  const now = Date.now();
  const meta = {
    id: tab.id, title: tab.title || '新会话', cwd: tab.cwd, createdAt: tab.createdAt, updatedAt: now,
    model: tab.modelResolved || tab.model || '', origin: tab.origin, cost: tab.usage.cost || 0,
    tokens: { input: tab.usage.input || 0, output: tab.usage.output || 0, cacheRead: tab.usage.cacheRead || 0, cacheWrite: tab.usage.cacheWrite || 0 },
    contextWindow: tab.usage.contextWindow || 0, contextTokens: tab.usage.contextTokens || 0,
    live: tab.usage.live ? { input: tab.usage.live.input || 0, cacheRead: tab.usage.live.cacheRead || 0, cacheWrite: tab.usage.live.cacheWrite || 0, output: tab.usage.live.output || 0 } : null,
    effort: tab.effort || 'default', contextLength: tab.contextLength || '',
    effortExplicit: !!tab.effortExplicit, contextLengthExplicit: !!tab.contextLengthExplicit,
    turns: tab.usage.turns || 0, durationMs: tab.usage.durationMs || 0,
  };
  try {
    const clean = tab.items.map(itemForStorage);
    const res = await hostCall('save_session', { id: tab.id, meta, items: clean });
    const clearSaveIndicator = !!tab._saveIndicatorShown;
    // A timer armed since this snapshot belongs to a newer edit.
    tab.dirtySave = tab.saveTimer !== null;
    tab.saved = true; tab._saveWarned = false; tab._saveIndicatorShown = false; tab.updatedAt = res.meta.updatedAt || now;
    upsertSessionMeta(res.meta);
    if (typeof renderSidebar === 'function') renderSidebar();
    if (clearSaveIndicator && typeof renderTabs === 'function') renderTabs();
    return true;
  } catch (e) {
    tab.dirtySave = true;
    dbg('saveSession failed:', e && e.message);
    // Saving is normally debounced and can happen while Claude is streaming.
    // Surface the first failure, then avoid a toast storm while retries continue.
    if (!tab._saveWarned) {
      tab._saveWarned = true;
      tab._saveIndicatorShown = true;
      const detail = String(e && e.message || e || '未知错误');
      if (typeof toast === 'function') toast('会话暂未保存，内容仍保留在当前窗口：' + detail, 'error', {
        duration: 6200,
        action: { label: '立即重试', fn: () => { tab._saveWarned = false; saveSession(tab); } },
      });
      if (typeof renderTabs === 'function') renderTabs();
    }
    return false;
  }
}
async function sendSettingsSave(patch) {
  if (patch) state._pendingSettingsPatch = { ...state._pendingSettingsPatch, ...patch };
  if (state._settingsSavePromise) {
    await state._settingsSavePromise;
    if (state._settingsSavePromise) return state._settingsSavePromise;
  }
  clearTimeout(state._saveSettingsTimer); state._saveSettingsTimer = null;
  // Send only the keys that changed: the host merges them onto the settings on disk, so a
  // second Studio window left open with older values can never revert unrelated keys.
  const body = state._pendingSettingsPatch;
  state._pendingSettingsPatch = null;
  if (!body || !Object.keys(body).length) return true;
  state._settingsSavePromise = hostCall('save_settings', { settings: body }).then(() => {
    state._settingsSaveWarned = false;
    return true;
  }).catch(e => {
    // Preserve the patch for the next retry. Settings changes are local and
    // should never appear to have succeeded when the store could not be written.
    state._pendingSettingsPatch = { ...body, ...state._pendingSettingsPatch };
    dbg('save_settings failed', e && e.message);
    if (!state._settingsSaveWarned) {
      state._settingsSaveWarned = true;
      const detail = String(e && e.message || e || '未知错误');
      if (typeof toast === 'function') toast('设置暂未保存：' + detail, 'error', {
        duration: 6200,
        action: { label: '立即重试', fn: () => { state._settingsSaveWarned = false; sendSettingsSave(); } },
      });
    }
    return false;
  }).finally(() => { state._settingsSavePromise = null; });
  return state._settingsSavePromise;
}
function saveSettingsSoon(patch, delay = 250) {
  Object.assign(state.settings, patch || {});
  state._pendingSettingsPatch = Object.assign({}, state._pendingSettingsPatch || {}, patch || {});
  clearTimeout(state._saveSettingsTimer);
  state._saveSettingsTimer = setTimeout(() => { sendSettingsSave(); }, delay);
}
/** Persists a discrete settings change right away so it survives an immediate app exit. */
function saveSettingsNow(patch) {
  Object.assign(state.settings, patch || {});
  return sendSettingsSave(patch || {});
}
/** Wait for pending IPC too. Recheck every tab after each batch for edits made mid-save. */
async function flushPendingSaves() {
  // Stream deltas update the in-memory items without scheduling a save per token.
  for (const tab of Object.values(state.tabs)) if (tab.turnActive) saveSessionSoon(tab);
  for (let pass = 0; pass < 3; pass++) {
    const jobs = [];
    // Retry earlier failures once. Later passes only drain writes started or
    // scheduled since then, even if another tab failed in the same batch.
    for (const tab of Object.values(state.tabs)) {
      if (tab.closed) continue;
      if (tab.savePromise) jobs.push(tab.savePromise);
      else if (tab.saveTimer || (!pass && tab.dirtySave)) jobs.push(saveSession(tab));
    }
    if (state._settingsSavePromise) jobs.push(state._settingsSavePromise);
    else if (state._saveSettingsTimer || (!pass && state._pendingSettingsPatch)) jobs.push(sendSettingsSave());
    if (!jobs.length) break;
    await Promise.all(jobs);
  }
  return !state._settingsSavePromise && !state._pendingSettingsPatch &&
    !Object.values(state.tabs).some(t => !t.closed && (t.savePromise || t.dirtySave));
}
