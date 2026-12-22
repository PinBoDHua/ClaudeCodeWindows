/* App chrome: titlebar tabs, sidebar, chat header, composer and popovers. */
function inferredContextWindow(model) {
  const m = String(model || '');
  const tag = /\[(\d+(?:\.\d+)?)(k|m)\]/i.exec(m);
  if (tag) { const n = parseFloat(tag[1]); return Math.round(n * (tag[2].toLowerCase() === 'm' ? 1048576 : 1000)); }
  return 200000;
}
function contextWindowForTab(tab) {
  const preset = (typeof contextLengthInfo === 'function') ? contextLengthInfo(tab && tab.contextLength) : { window: 0 };
  if (preset && preset.window) return preset.window;
  const u = (tab && tab.usage) || {};
  if (u.contextWindow) return u.contextWindow;
  const model = tab ? (tab.modelResolved || tab.model) : '';
  return inferredContextWindow(model || state.settings.defaultModel || state.defaultModel || '');
}
function contextPercent(tab) {
  const u = tab.usage || {};
  const windowSize = contextWindowForTab(tab) || 200000;
  let tokens = Number(u.contextTokens) || 0;
  if (!tokens && !(u.live && typeof u.live === 'object')) {
    // Legacy saved sessions (before live context tracking) only have turn totals; keep them bounded.
    const legacy = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0) + (u.output || 0);
    tokens = Math.min(legacy, windowSize);
  }
  const pct = Math.max(0, Math.min(100, Math.round(tokens / windowSize * 100)));
  return { tokens, windowSize, pct, live: u.live || null };
}
function modelShortName(m) {
  if (!m) return '';
  const hit = (state.modelPicker || []).find(o => o.model === m);
  if (hit) return hit.label.split(' · ')[0];
  let s = String(m).split('/').pop().replace(/\[[^\]]*\]$/, '');
  return s.length > 26 ? s.slice(0, 25) + '…' : s;
}
function tabModelLabel(tab) {
  if (tab.model) return modelShortName(tab.model);
  if (tab.modelResolved) return modelShortName(tab.modelResolved);
  const eff = state.settings.defaultModel || state.defaultModel || '';
  if (eff) return modelShortName(eff);
  return '默认模型';
}
function renderTabs() {
  const host = $('#tb-tabs'); if (!host) return;
  host.innerHTML = state.tabOrder.map(id => {
    const t = state.tabs[id]; if (!t) return '';
    const st = tabStatusClass(t); const active = id === state.activeId;
    const saveHint = t.dirtySave ? ' · 尚未保存' : '';
    return `<div class="tab ${active ? 'active' : ''}" data-action="tab-activate" data-id="${esc(id)}" title="${esc(t.title + saveHint)}" aria-label="${esc(t.title + saveHint)}"><span class="tab-dot ${st}"></span><span class="tab-title">${esc(t.title)}</span>${t.dirtySave ? `<span class="tab-unsaved" title="会话尚未保存" aria-label="会话尚未保存"></span>` : ''}<button class="tab-close" data-action="tab-close" data-id="${esc(id)}" title="关闭标签页">${icon('x', 12)}</button></div>`;
  }).join('') + `<button class="tab-new" data-action="new-tab" title="新建会话 (Ctrl+N)">${icon('plus', 15)}</button>`;
  const activeEl = host.querySelector('.tab.active');
  if (activeEl && typeof activeEl.scrollIntoView === 'function') { try { activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) {} }
}
function renderProjectSwitch() {
  const host = $('#project-switch'); if (!host) return;
  if (state.popover && state.popover.anchor && host.contains(state.popover.anchor)) return;
  const ws = state.workspace; const name = ws ? basename(ws) : '选择工作区';
  host.innerHTML = `<button class="project-switch" data-action="project-menu" aria-haspopup="menu" aria-expanded="false" title="${esc(ws || '选择项目文件夹')}"><span class="ps-icon">${icon(ws ? 'folder-open' : 'folder', 15)}</span><span class="ps-text"><span class="ps-label">当前工作区</span><span class="ps-name">${esc(name)}</span></span><span class="ps-chev">${icon('chevron-down', 14)}</span></button>`;
}
function groupSessions(list) {
  const now = new Date(); const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const groups = [{ key: 'today', label: '今天', items: [] }, { key: 'yesterday', label: '昨天', items: [] }, { key: 'week', label: '最近 7 天', items: [] }, { key: 'older', label: '更早', items: [] }];
  for (const s of list) {
    const t = s.updatedAt || 0;
    if (t >= day0) groups[0].items.push(s);
    else if (t >= day0 - 86400000) groups[1].items.push(s);
    else if (t >= day0 - 6 * 86400000) groups[2].items.push(s);
    else groups[3].items.push(s);
  }
  return groups.filter(g => g.items.length);
}
function renderSessionFilter() {
  const host = $('#session-filter'); if (!host) return;
  const paths = []; const seen = new Set();
  const add = (p) => { if (!p) return; const k = pathKey(p); if (seen.has(k)) return; seen.add(k); paths.push(p); };
  (state.projects || []).forEach(p => add(p.path));
  (state.sessions || []).forEach(s => { if (s.cwd) add(s.cwd); });
  const cur = state.settings.sessionFilter || '';
  if (paths.length <= 1 && !cur) { host.innerHTML = ''; host.classList.remove('show'); return; }
  host.classList.add('show');
  host.innerHTML = `<button class="sl-fchip ${!cur ? 'active' : ''}" data-action="filter-sessions" data-path="">全部项目</button>` + paths.slice(0, 10).map(p => `<button class="sl-fchip ${cur && samePath(cur, p) ? 'active' : ''}" data-action="filter-sessions" data-path="${esc(p)}" title="${esc(p)}">${esc(basename(p))}</button>`).join('');
}
function renderSessionItem(s) {
  const tab = state.tabs[s.id];
  const active = s.id === state.activeId;
  const st = tab ? tabStatusClass(tab) : '';
  const pinned = (state.settings.pinnedSessions || []).includes(s.id);
  const ws = s.cwd ? basename(s.cwd) : '';
  const bits = [];
  if (ws) bits.push(`<span class="si-ws">${esc(ws)}</span>`);
  if (s.turns) bits.push(`${Number(s.turns)} 轮`);
  if (s.cost) bits.push(fmtCost(s.cost));
  let origin = '';
  if (s.source === 'claude') origin = '<span class="si-origin native">Claude 终端</span>';
  else if (s.origin === 'claude') origin = '<span class="si-origin">已导入</span>';
  return `<div class="session-item ${active ? 'active' : ''}" data-action="open-session" data-id="${esc(s.id)}" title="${esc(s.cwd || '')}"><div class="si-top"><span class="si-title">${pinned ? `<span class="si-pinmark">${icon('star', 11)}</span>` : ''}${esc(s.title || '未命名会话')}</span>${st && st !== 'idle' && st !== 'empty' ? `<span class="tab-dot ${st}" style="flex-shrink:0"></span>` : ''}<span class="si-time">${fmtRel(s.updatedAt)}</span></div><div class="si-sub">${origin}${bits.join('<span class="si-sep">·</span>')}</div><div class="si-actions"><button class="${pinned ? 'pinned' : ''}" data-action="pin-session" data-id="${esc(s.id)}" title="${pinned ? '取消置顶' : '置顶会话'}">${icon('star', 13)}</button><button data-action="fork-session" data-id="${esc(s.id)}" title="分叉会话">${icon('git-branch', 13)}</button><button data-action="rename-session" data-id="${esc(s.id)}" title="重命名">${icon('pencil', 13)}</button><button data-action="archive-session" data-id="${esc(s.id)}" title="归档会话（可恢复，不删除数据）">${icon('archive', 13)}</button></div></div>`;
}
// Switching tabs only changes the selection. Rebuilding hundreds of session
// rows here also discards the sidebar's focused controls.
function syncSidebarSelection() {
  const host = $('#session-list'); if (!host) return;
  host.querySelector('.session-item.active')?.classList.remove('active');
  host.querySelector('.session-item[data-id="' + attrSel(state.activeId) + '"]')?.classList.add('active');
}
function renderSidebar() {
  renderProjectSwitch(); renderSideFoot(); renderSessionFilter();
  const host = $('#session-list'); if (!host) return;
  const filter = state.settings.sessionFilter || '';
  const q = state.sidebarQuery.trim().toLowerCase();
  let list = state.sessions.slice();
  if (filter) list = list.filter(s => samePath(s.cwd || '', filter));
  if (q) list = list.filter(s => (s.title || '').toLowerCase().includes(q) || (s.cwd || '').toLowerCase().includes(q));
  if (!list.length) {
    let hint;
    if (q) hint = `没有匹配的会话标题。<br><button class="link-btn" data-action="search-all-content">${icon('search', 12)} 在全部会话内容中搜索「${esc(truncate(state.sidebarQuery.trim(), 18))}」</button>` + (filter ? `<br><button class="link-btn ghost" data-action="clear-session-filter">清除筛选条件</button>` : '');
    else if (filter) hint = `这个工作区还没有会话。<br><button class="link-btn" data-action="clear-session-filter">清除筛选条件</button>`;
    else hint = '还没有历史会话。<br>开始第一段对话吧。';
    host.innerHTML = `<div class="sl-empty">${hint}</div>`; return;
  }
  const pinned = state.settings.pinnedSessions || [];
  const pinnedList = list.filter(s => pinned.includes(s.id));
  const rest = list.filter(s => !pinned.includes(s.id));
  let html = '';
  if (pinnedList.length) html += `<div class="sl-group"><span>置顶</span><span class="count">${pinnedList.length}</span></div>` + pinnedList.map(renderSessionItem).join('');
  html += groupSessions(rest).map(g => `<div class="sl-group"><span>${g.label}</span><span class="count">${g.items.length}</span></div>` + g.items.map(renderSessionItem).join('')).join('');
  if (state.sessionsHasMore) {
    const shown = state.sessions.length; const total = state.sessionsTotal || shown;
    html += `<button class="sl-more-sessions" data-action="load-more-sessions" title="加载更早的历史会话"><span>${icon('history', 13)}加载更早的会话</span><span class="muted">已显示 ${shown} / ${total}</span></button>`;
  }
  html += `<button class="sl-more-search" data-action="search-all-content" title="在全部 Studio 会话与 Claude 终端记录中搜索内容">${icon('search', 13)}<span>${q ? `在全部会话内容中搜索「${esc(truncate(state.sidebarQuery.trim(), 16))}」` : '搜索全部会话内容'}</span>${q ? '' : '<kbd>Ctrl Shift K</kbd>'}</button>`;
  host.innerHTML = html;
}
function renderSideFoot() {
  const host = $('#side-foot'); if (!host) return;
  const saved = state.sessions.filter(s => s.source !== 'claude');
  let cost = 0; saved.forEach(s => { cost += Number(s.cost) || 0; });
  const cli = state.claude || {};
  host.innerHTML = `<button class="side-usage" data-action="open-usage" title="查看本地用量统计"><span class="su-ic">${icon('zap', 15)}</span><span class="su-text"><span class="su-label">本地用量统计</span><span class="su-value">${fmtCost(cost)} <span class="muted" style="font-size:10.5px;font-weight:500">· ${saved.length} 个会话</span></span></span><span class="su-chev">${icon('chevron-right', 15)}</span></button><div class="side-status ${cli.found || cli.detecting ? '' : 'error'}"><span class="dot"></span><span class="grow">${cli.detecting ? '正在检测 Claude Code…' : cli.found ? 'Claude Code ' + (cli.version ? esc(cli.version) : 'CLI 已就绪') : '未检测到 Claude Code'}</span><button data-action="open-archive" title="回收站（已归档会话）">${icon('archive', 14)}</button><button data-action="open-settings" title="设置">${icon('sliders', 14)}</button></div>`;
}
function renderChatHead() {
  const host = $('#chat-head'); if (!host) return;
  if (state.popover && state.popover.anchor && state.popover.anchor.closest && state.popover.anchor.closest('#chat-head')) closePopovers();
  const tab = activeTab(); if (!tab) { host.innerHTML = ''; return; }
  const mode = permModeInfo(tab.permissionMode); const st = tabStatusClass(tab);
  const ws = tab.cwd ? basename(tab.cwd) : '未选择工作区';
  const ctx = contextPercent(tab); const r = 12; const circ = 2 * Math.PI * r;
  const ringColor = ctx.pct >= 85 ? 'var(--red)' : ctx.pct >= 65 ? 'var(--yellow)' : 'var(--accent)';
  const subs = (typeof subagentCounts === 'function') ? subagentCounts(tab) : { total: 0, running: 0 };
  const subChip = subs.total ? `<button class="h-chip subagent-chip ${subs.running ? 'running' : ''}" data-action="open-subagent-list" title="查看本会话的子代理活动（${subs.running} 个运行中 / 共 ${subs.total} 个）">${subs.running ? icon('refresh', 14, 'spin') : icon('bot', 14)}<span class="chip-long">子代理${subs.running ? ' ' + subs.running + '/' + subs.total : ' ' + subs.total}</span></button>` : '';
  host.innerHTML = `<div class="ch-left"><button class="icon-btn" data-action="toggle-sidebar" title="切换侧边栏 (Ctrl+B)">${icon('panel-left', 17)}</button><div class="ch-titles"><div class="ch-title" data-action="rename-current" title="点击重命名会话">${esc(tab.title)}</div><div class="ch-sub"><button class="ws-chip" data-action="pick-workspace" title="${esc(tab.cwd || '选择工作区')}">${icon('folder', 12)}${esc(ws)}</button><span class="status-pill ${st}"><span class="sdot"></span>${esc(statusLabel(tab))}</span></div></div></div><div class="ch-right"><button class="h-chip ${mode.id === 'bypassPermissions' ? 'danger' : mode.id === 'plan' ? 'plan' : ''}" data-action="mode-menu" aria-haspopup="menu" aria-expanded="false" title="${esc(mode.hint)}">${icon(mode.icon, 14)}<span class="chip-long">${esc(mode.label)}</span></button><button class="h-chip" data-action="model-menu" aria-haspopup="menu" aria-expanded="false" title="切换模型（当前：${esc(tabModelLabel(tab))}）">${icon('cpu', 14)}<span class="chip-long">${esc(tabModelLabel(tab))}</span></button>${subChip}<div class="context-meter" title="上下文占用 ${ctx.pct}%（${fmtFull(ctx.tokens)} / ${fmtFull(ctx.windowSize)} tokens）"><svg width="30" height="30" viewBox="0 0 30 30"><circle class="ring-bg" cx="15" cy="15" r="${r}" fill="none" stroke-width="3"/><circle class="ring-fg" cx="15" cy="15" r="${r}" fill="none" stroke-width="3" stroke-linecap="round" stroke="${ringColor}" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${(circ * (1 - ctx.pct / 100)).toFixed(1)}"/></svg><span>${ctx.pct}%</span></div><div class="cost-chip" title="${tab.usage.cost == null ? '本会话累计成本 · 终端会话退出后由 Claude Code 写入成本，重新打开即可看到' : '本会话累计成本'}">${icon('dollar', 12)}${fmtSessionCost(tab.usage)}</div><button class="icon-btn ${state.terminal && state.terminal.open ? 'active' : ''}" data-action="toggle-terminal" title="内置终端 (Ctrl+&#96;)">${icon('terminal', 16)}</button><button class="icon-btn" data-action="fork-current" title="分叉会话（保留历史并开启新分支）">${icon('git-branch', 16)}</button><button class="icon-btn ${state.focusMode ? 'active' : ''}" data-action="toggle-focus" title="${state.focusMode ? '退出专注模式' : '进入专注模式'}">${icon('maximize', 16)}</button><button class="icon-btn ${state.settings.inspectorVisible && !state.focusMode ? 'active' : ''}" data-action="toggle-inspector" title="切换右侧面板 (Ctrl+J)">${icon('panel-right', 17)}</button></div>`;
}

/* ---------- Composer ---------- */
function mountComposer() {
  const zone = $('#composer-zone'); if (!zone) return;
  zone.innerHTML = `<div class="composer-wrap">
    <div id="mention-popup" class="mention-popup"></div>
    <div id="slash-popup" class="mention-popup"></div>
    <div id="queue-bar" class="queue-bar"></div>
    <div class="composer" id="composer">
      <div class="composer-atts" id="composer-atts"></div>
      <textarea id="composer-input" rows="1" spellcheck="false" placeholder="给 Claude Code 发消息…"></textarea>
      <div class="composer-bar">
        <div class="c-left">
          <button class="c-icon-btn" data-action="attach-file" title="引用工作区文件">${icon('plus', 17)}</button>
          <button class="c-icon-btn" data-action="open-prompts" title="提示词库 (Ctrl+Shift+P)">${icon('book', 16)}</button>
          <button class="c-chip" id="chip-mode" data-action="mode-menu" aria-haspopup="menu" aria-expanded="false"></button>
          <button class="c-chip" id="chip-model" data-action="model-menu" aria-haspopup="menu" aria-expanded="false"></button>
          <button class="c-chip" id="chip-effort" data-action="effort-menu" aria-haspopup="menu" aria-expanded="false"></button>
          <button class="c-chip" id="chip-context" data-action="context-menu" aria-haspopup="menu" aria-expanded="false"></button>
        </div>
        <div class="c-right"><button class="queue-send-btn" id="btn-queue" data-action="queue-add" title="加入排队队列 (Ctrl+Enter)">${icon('corner-down-left', 13)}<span>排队</span></button><span class="c-hint" id="composer-hint"></span><button class="send-btn" id="btn-send" data-action="send" title="发送 (Enter)"></button></div>
      </div>
    </div>
    <div class="composer-footnote" id="composer-footnote"></div>
  </div>`;
  const input = $('#composer-input');
  input.addEventListener('input', onComposerInput);
  input.addEventListener('keydown', onComposerKeyDown);
  input.addEventListener('click', () => updateMentionFromInput());
  input.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== input) { closeSlashPopup(); } }, 120));
  input.addEventListener('paste', onComposerPaste);
}
function autoResizeComposer() {
  const input = $('#composer-input'); if (!input) return;
  input.style.height = 'auto';
  input.style.height = Math.max(46, Math.min(220, input.scrollHeight)) + 'px';
}
function onComposerInput() {
  const tab = activeTab(); const input = $('#composer-input'); if (!tab || !input) return;
  tab.draft = input.value; autoResizeComposer(); updateComposerUI();
  updateSlashPopup(); updateMentionFromInput();
}
function updateComposerUI() {
  const tab = activeTab(); const input = $('#composer-input'); if (!tab || !input) return;
  const busy = isBusyTab(tab); const waiting = tab.permissions.length > 0; const mode = permModeInfo(tab.permissionMode);
  const comp = $('#composer'); if (comp) comp.classList.toggle('waiting', waiting);
  const atts = $('#composer-atts');
  if (atts) atts.innerHTML = (tab.attachments || []).map((a, i) => `<span class="att-chip ${a.kind === 'image' ? 'is-image' : ''}">${a.kind === 'image' && a.preview ? `<img class="att-thumb" src="${a.preview}" alt="">` : icon(a.kind === 'image' ? 'image' : 'file', 13)}<span class="att-name" title="${esc(a.path)}">${esc(a.name)}</span><button data-action="remove-att" data-idx="${i}" title="移除附件">${icon('x', 11)}</button></span>`).join('');
  const mchip = $('#chip-mode');
  if (mchip) { mchip.className = 'c-chip ' + (mode.id === 'bypassPermissions' ? 'danger' : mode.id === 'plan' ? 'plan' : ''); mchip.innerHTML = `${icon(mode.icon, 14)}<span class="chip-t">${esc(mode.label)}</span>`; mchip.title = mode.hint; }
  const modchip = $('#chip-model'); if (modchip) { modchip.innerHTML = `${icon('cpu', 14)}<span class="chip-t">${esc(tabModelLabel(tab))}</span>`; modchip.title = '切换模型（当前：' + tabModelLabel(tab) + '）'; }
  const echip = $('#chip-effort');
  if (echip) { const eff = tab.effort || 'default'; const info = effortInfo(eff); echip.className = 'c-chip' + (eff !== 'default' ? ' active' : ''); echip.innerHTML = `${icon('brain', 14)}<span class="chip-pre">思考</span><span class="chip-t">${esc(info.label)}</span>`; echip.title = '模型思考强度：' + info.long + '（点击切换，当前会话内生效）'; }
  const cchip = $('#chip-context');
  if (cchip) { const ci = contextLengthInfo(tab.contextLength); cchip.className = 'c-chip' + (ci.window ? ' active' : ''); cchip.innerHTML = `${icon('layers', 14)}<span class="chip-pre">上下文</span><span class="chip-t">${esc(ci.label)}</span>`; cchip.title = '上下文长度：' + ci.long + '（当前有效窗口 ' + fmtFull(contextWindowForTab(tab)) + ' tokens，点击切换）'; }
  const btn = $('#btn-send');
  if (btn) {
    if (busy) { btn.className = 'send-btn stop'; btn.innerHTML = icon('stop', 16); btn.title = '停止生成 (Esc)'; btn.disabled = false; btn.dataset.intent = 'stop'; }
    else { btn.className = 'send-btn'; btn.innerHTML = icon('arrow-up', 17); btn.title = '发送 (Enter)'; btn.disabled = !input.value.trim() && !(tab.attachments && tab.attachments.length); btn.dataset.intent = 'send'; }
  }
  const qbtn = $('#btn-queue');
  if (qbtn) { const showQ = busy && !waiting && !!input.value.trim(); qbtn.classList.toggle('show', showQ); qbtn.disabled = !showQ; }
  input.placeholder = waiting ? '请先在弹窗中处理权限请求…' : busy ? 'Claude 正在工作，输入下一条消息后可排队…' : (tab.cwd ? '给 Claude Code 发消息…  / 命令 · @ 文件 · 可直接粘贴图片' : '先选择项目文件夹，然后开始对话…');
  const foot = $('#composer-footnote');
  if (foot) {
    if (waiting) foot.innerHTML = `<span class="warn">${icon('shield', 12)} 有 ${tab.permissions.length} 个操作等待你的批准</span><span class="sep">·</span><span>${esc(tabModelLabel(tab))}</span>`;
    else if (busy) foot.innerHTML = `<span>${icon('refresh', 12, 'spin')} ${esc(statusLabel(tab))}</span><span class="sep">·</span><span><kbd>Ctrl Enter</kbd> 或“排队”加入队列</span><span class="sep">·</span><span><kbd>Esc</kbd> 停止</span>`;
    else if (tab.cwd) foot.innerHTML = `<span><kbd>Enter</kbd> 发送</span><span class="sep">·</span><span><kbd>Shift Enter</kbd> 换行</span><span class="sep">·</span><span><kbd>/</kbd> 命令</span><span class="sep">·</span><span><kbd>@</kbd> 引用文件</span><span class="sep">·</span><span><kbd>Ctrl F</kbd> 查找</span>`;
    else foot.innerHTML = `<span>选择工作区后即可开始对话</span>`;
  }
  renderQueueBar();
}
function renderQueueBar() {
  const bar = $('#queue-bar'); const tab = activeTab(); if (!bar) return;
  const q = tab && tab.queue ? tab.queue : [];
  if (!q.length) { bar.classList.remove('show'); bar.innerHTML = ''; return; }
  bar.classList.add('show');
  bar.innerHTML = `<div class="qb-head"><span class="qb-title">${icon(tab.queuePaused ? 'pause' : 'list', 13)} ${tab.queuePaused ? '队列已暂停' : '待发送队列'} <b>${q.length}</b></span><span class="qb-actions">${tab.queuePaused ? `<button data-action="queue-resume">${icon('play', 11)}继续发送</button>` : ''}<button data-action="queue-clear">清空</button></span></div>` + q.map((item, i) => `<div class="q-item"><span class="q-num">${i + 1}</span><span class="q-text" title="${esc(item.text)}">${esc(truncate(item.text.replace(/\s+/g, ' '), 110))}</span>${item.atts && item.atts.length ? `<span class="q-att" title="含 ${item.atts.length} 个附件">${icon('paperclip', 11)}${item.atts.length}</span>` : ''}<button class="q-x" data-action="queue-remove" data-id="${esc(item.id)}" title="移除">${icon('x', 11)}</button></div>`).join('');
}
function loadComposerForTab(tab) {
  const input = $('#composer-input'); if (!input || !tab) return;
  input.value = tab.draft || ''; closeSlashPopup(); closeMentionPopup(); autoResizeComposer(); updateComposerUI();
}
function focusComposer() { const i = $('#composer-input'); if (i) { i.focus(); try { i.setSelectionRange(i.value.length, i.value.length); } catch (e) {} } }

/* ---------- Slash command popup ---------- */
const SLASH_INFO = {
  clear: ['清空当前对话并开始一个新会话', 'plus'], compact: ['压缩对话上下文，释放上下文窗口', 'layers'], context: ['查看当前上下文占用情况', 'eye'],
  init: ['分析项目并生成 CLAUDE.md 项目记忆', 'book'], review: ['审查当前改动或指定代码', 'shield-check'], 'code-review': ['对代码改动进行代码审查', 'shield-check'],
  'security-review': ['对安全风险进行专项审查', 'shield'], model: ['查看或切换当前模型', 'cpu'], usage: ['查看用量与额度信息', 'zap'], agents: ['管理子代理', 'bot'],
  mcp: ['管理 MCP 服务器', 'plug'], doctor: ['诊断 Claude Code 配置与环境', 'flask'], help: ['查看帮助', 'info'], simplify: ['简化与重构最近改动的代码', 'sparkles'],
  verify: ['验证改动是否正确', 'check-circle'], debug: ['调试问题', 'bug'], batch: ['批量处理任务', 'list'], 'deep-research': ['深入研究一个主题', 'search'],
  goal: ['设定或查看长期目标', 'star'], loop: ['循环执行任务', 'refresh'], run: ['运行项目或工作流', 'play'], 'reload-skills': ['重新加载技能', 'refresh'],
  'reload-plugins': ['重新加载插件', 'plug'], fast: ['切换快速模式', 'zap'], effort: ['调整推理强度', 'brain'], rename: ['重命名当前会话', 'pencil'],
  config: ['打开配置', 'sliders'], 'output-style': ['设置输出风格', 'file-text'], 'list-agents': ['列出可用子代理', 'bot'], 'workflow-authoring': ['编写工作流', 'layers'],
  dataviz: ['制作数据可视化', 'layers'], 'design-sync': ['同步设计规范', 'sparkles'], 'run-skill-generator': ['生成可复用技能', 'book'],
};
const SLASH_BUILTIN = ['clear', 'compact', 'context', 'init', 'review', 'security-review', 'model', 'usage', 'agents', 'mcp', 'doctor', 'help'];
function slashItems(tab) {
  const names = []; const seen = new Set();
  const add = (n) => { if (n && !seen.has(n)) { seen.add(n); names.push(n); } };
  SLASH_BUILTIN.forEach(add);
  (tab.slashCommands || []).forEach(add);
  if (!tab.initSeen) ['simplify', 'verify', 'debug', 'batch', 'deep-research', 'goal', 'loop', 'run', 'effort', 'fast', 'config', 'rename'].forEach(add);
  return names.map(n => { const info = SLASH_INFO[n] || ['Claude Code 斜杠命令', 'terminal']; return { name: n, desc: info[0], icon: info[1] }; });
}
function updateSlashPopup() {
  const input = $('#composer-input'), pop = $('#slash-popup'); if (!input || !pop) return;
  const tab = activeTab(); const val = input.value;
  if (!tab || !val.startsWith('/') || /\s/.test(val) || isBusyTab(tab)) { closeSlashPopup(); return; }
  const q = val.slice(1).toLowerCase();
  const items = slashItems(tab).filter(it => it.name.toLowerCase().includes(q)).sort((a, b) => (b.name.startsWith(q) ? 1 : 0) - (a.name.startsWith(q) ? 1 : 0)).slice(0, 10);
  if (!items.length) { closeSlashPopup(); return; }
  if (state.mention) closeMentionPopup();
  if (!state.slash) state.slash = { active: 0, items };
  state.slash.items = items; if (state.slash.active >= items.length) state.slash.active = 0;
  renderSlashPopup();
}
function renderSlashPopup() {
  const pop = $('#slash-popup'); const s = state.slash; if (!pop || !s) return;
  pop.innerHTML = `<div class="mp-head"><span>斜杠命令</span><span>↑↓ 选择 · Enter 填入 · Esc 关闭</span></div>` + s.items.map((it, i) => `<div class="mp-item ${i === s.active ? 'active' : ''}" data-action="slash-pick" data-idx="${i}"><span class="mp-ic">${icon(it.icon, 14)}</span><span class="mp-main"><span class="mp-name">/${esc(it.name)}</span><span class="mp-desc">${esc(it.desc)}</span></span>${it.name === 'clear' ? '<span class="mp-sub">立即执行</span>' : ''}</div>`).join('');
  pop.classList.add('show');
}
function closeSlashPopup() { state.slash = null; const pop = $('#slash-popup'); if (pop) { pop.classList.remove('show'); pop.innerHTML = ''; } }
function selectSlashItem(idx) {
  const s = state.slash; if (!s || !s.items[idx]) return;
  const input = $('#composer-input'); const tab = activeTab(); if (!input) return;
  input.value = '/' + s.items[idx].name + ' '; closeSlashPopup();
  if (tab) tab.draft = input.value;
  input.focus(); try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) {}
  autoResizeComposer(); updateComposerUI();
}

/* ---------- @ file mention popup ---------- */
function fileIconFor(name) {
  const e = extOf(name);
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg'].includes(e)) return 'image';
  if (['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'rs', 'py', 'go', 'java', 'c', 'cpp', 'h', 'hpp', 'cs', 'rb', 'php', 'swift', 'kt', 'lua', 'dart', 'scala'].includes(e)) return 'file-code';
  if (['md', 'markdown', 'txt', 'rst'].includes(e)) return 'file-text';
  if (['json', 'jsonc', 'yml', 'yaml', 'toml', 'ini', 'xml', 'html', 'htm', 'css', 'scss', 'less', 'vue', 'svelte', 'sh', 'bash', 'ps1', 'sql', 'bat', 'cmd', 'dockerfile'].includes(e)) return 'file-code';
  return 'file';
}

function updateMentionFromInput() {
  const input = $('#composer-input'); const tab = activeTab(); if (!input || !tab) return;
  const val = input.value; const pos = input.selectionStart == null ? val.length : input.selectionStart;
  const before = val.slice(0, pos); const m = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (!m || !tab.cwd || isBusyTab(tab)) { closeMentionPopup(); return; }
  const query = m[1]; const start = pos - query.length - 1, end = pos;
  const prev = state.mention;
  if (prev && prev.open && prev.query === query && prev.start === start) return;
  const seq = (prev && prev.seq || 0) + 1;
  state.mention = { open: true, query, start, end, items: [], active: 0, loading: true, seq };
  if (state.slash) closeSlashPopup();
  renderMentionPopup();
  clearTimeout(state._mentionTimer);
  state._mentionTimer = setTimeout(async () => {
    try {
      const res = await hostCall('search_files', { cwd: tab.cwd, query, limit: 20 });
      if (state.mention && state.mention.seq === seq) { state.mention.items = res.files || []; state.mention.loading = false; state.mention.active = 0; renderMentionPopup(); }
    } catch (e) { if (state.mention && state.mention.seq === seq) { state.mention.loading = false; state.mention.items = []; renderMentionPopup(); } }
  }, 140);
}
function renderMentionPopup() {
  const pop = $('#mention-popup'); const m = state.mention; if (!pop || !m) return;
  let html = `<div class="mp-head"><span>引用工作区文件</span><span>${m.query ? '@' + esc(m.query) : '输入文件名搜索'}</span></div>`;
  if (m.loading && !m.items.length) html += `<div class="mp-empty">正在搜索文件…</div>`;
  else if (!m.items.length) html += `<div class="mp-empty">没有找到匹配的文件</div>`;
  else html += m.items.map((f, i) => `<div class="mp-item ${i === m.active ? 'active' : ''}" data-action="mention-pick" data-idx="${i}"><span class="mp-ic">${icon(fileIconFor(f.name), 15)}</span><span class="mp-main"><span class="mp-name">${esc(f.name)}</span><span class="mp-desc">${esc(dirname(f.rel) || '工作区根目录')}</span></span><span class="mp-sub">${esc(truncate(f.rel, 32))}</span></div>`).join('');
  pop.innerHTML = html; pop.classList.add('show');
}
function closeMentionPopup() {
  state.mention = null; clearTimeout(state._mentionTimer);
  const pop = $('#mention-popup'); if (pop) { pop.classList.remove('show'); pop.innerHTML = ''; }
}
function selectMentionItem(idx) {
  const m = state.mention; const input = $('#composer-input'); const tab = activeTab(); if (!m || !input || !m.items[idx]) return;
  const f = m.items[idx]; const val = input.value; const insert = '@' + f.rel + ' ';
  input.value = val.slice(0, m.start) + insert + val.slice(m.end);
  const caret = m.start + insert.length; closeMentionPopup();
  input.focus(); try { input.setSelectionRange(caret, caret); } catch (e) {}
  if (tab) tab.draft = input.value;
  autoResizeComposer(); updateComposerUI();
}
function onComposerKeyDown(e) {
  if (e.isComposing || e.keyCode === 229) return;
  const ptab = activeTab();
  if (ptab && ptab.permissions && ptab.permissions.length && !state.modalOpen) {
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); resolvePermission(ptab, ptab.permissions[0].requestId, 'allow'); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); resolvePermission(ptab, ptab.permissions[0].requestId, 'deny'); return; }
  }
  const mention = state.mention, slash = state.slash;
  if (mention && mention.open) {
    const n = mention.items.length;
    if (e.key === 'ArrowDown') { e.preventDefault(); if (n) { mention.active = (mention.active + 1) % n; renderMentionPopup(); } return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); if (n) { mention.active = (mention.active - 1 + n) % n; renderMentionPopup(); } return; }
    if ((e.key === 'Enter' || e.key === 'Tab') && n) { e.preventDefault(); selectMentionItem(mention.active); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMentionPopup(); return; }
  }
  if (slash && slash.open) {
    const n = slash.items.length;
    if (e.key === 'ArrowDown') { e.preventDefault(); if (n) { slash.active = (slash.active + 1) % n; renderSlashPopup(); } return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); if (n) { slash.active = (slash.active - 1 + n) % n; renderSlashPopup(); return; } }
    if ((e.key === 'Enter' || e.key === 'Tab') && n) { e.preventDefault(); selectSlashItem(slash.active); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSlashPopup(); return; }
  }
  if (e.key === 'Enter') {
    const ctrlMode = state.settings.sendKey === 'ctrl-enter';
    if (ctrlMode && !(e.ctrlKey || e.metaKey)) return;
    if (!ctrlMode && (e.shiftKey || e.altKey)) return;
    e.preventDefault();
    const tabNow = activeTab();
    if (tabNow && isBusyTab(tabNow)) { enqueueCurrentMessage(); return; }
    triggerSendButton();
  }
}
function triggerSendButton() {
  const btn = $('#btn-send'); if (!btn) return;
  if (btn.dataset.intent === 'stop') { stopGeneration(); return; }
  if (btn.disabled) return;
  sendCurrentMessage();
}
function isImagePath(path) { return ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(extOf(path)); }
function loadAttachmentPreview(att, tabId) {
  if (!att || att.kind !== 'image' || att.preview) return;
  hostCall('image_preview', { path: att.path }).then(res => { if (res && res.dataUrl) { att.preview = res.dataUrl; const tab = state.tabs[tabId]; if (tab && tab.id === state.activeId) updateComposerUI(); } }).catch(() => {});
}
function addAttachmentFromPath(path) {
  const tab = activeTab(); if (!tab || !path) return;
  tab.attachments = tab.attachments || [];
  if (tab.attachments.some(a => a.path === path)) { toast('这个文件已经在附件中了', 'info'); return; }
  const att = { name: basename(path), path, kind: isImagePath(path) ? 'image' : 'file' };
  tab.attachments.push(att); loadAttachmentPreview(att, tab.id);
  updateComposerUI(); focusComposer();
}
function onComposerPaste(e) {
  const items = e.clipboardData && e.clipboardData.items; if (!items) return;
  let imageFile = null;
  for (const it of items) { if (it.kind === 'file' && it.type && it.type.indexOf('image/') === 0) { imageFile = it.getAsFile(); break; } }
  if (!imageFile) { setTimeout(() => { autoResizeComposer(); onComposerInput(); }, 0); return; }
  e.preventDefault();
  if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(imageFile.type)) { toast('仅支持粘贴 PNG / JPEG / GIF / WebP 图片', 'warn'); return; }
  if (imageFile.size > 5 * 1024 * 1024) { toast('图片过大（超过 5 MB），未添加', 'warn'); return; }
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const dataUrl = String(reader.result || ''); const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      const res = await hostCall('save_pasted_image', { data: b64, mime: imageFile.type });
      const tab = activeTab(); if (!tab) return; tab.attachments = tab.attachments || [];
      if (tab.attachments.some(a => a.path === res.path)) return;
      tab.attachments.push({ name: res.name || '粘贴图片', path: res.path, kind: 'image', preview: dataUrl });
      updateComposerUI(); focusComposer(); toast('已添加粘贴的图片，将随下一条消息发给 Claude', 'ok', { duration: 1900 });
    } catch (err) { toast('添加图片失败：' + (err.message || err), 'error', { duration: 4200 }); }
  };
  reader.onerror = () => toast('读取剪贴板图片失败', 'error');
  reader.readAsDataURL(imageFile);
}
