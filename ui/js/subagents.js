/* Subagent (Task / Agent) activity tracking, progress display and dedicated transcript view. */
function normalizeTaskStatus(st) {
  st = String(st || '').toLowerCase();
  if (st === 'completed' || st === 'success' || st === 'done') return 'completed';
  if (st === 'failed' || st === 'error') return 'failed';
  if (st === 'killed' || st === 'stopped' || st === 'cancelled' || st === 'canceled') return 'stopped';
  return 'running';
}
function subagentStatusInfo(sub) {
  switch (sub && sub.status) {
    case 'completed': return { cls: 'done', label: '已完成' };
    case 'failed': return { cls: 'error', label: '失败' };
    case 'stopped': return { cls: 'denied', label: '已停止' };
    default: return { cls: 'running', label: '运行中' };
  }
}
function subagentElapsedMs(sub) {
  if (!sub) return 0;
  if (sub.status === 'running') {
    if (sub.startedAt) return Math.max(0, Date.now() - sub.startedAt);
    return (sub.usage && sub.usage.durationMs) || sub.durationMs || 0;
  }
  if (sub.usage && sub.usage.durationMs) return sub.usage.durationMs;
  if (sub.durationMs) return sub.durationMs;
  if (sub.startedAt && sub.endedAt) return Math.max(0, sub.endedAt - sub.startedAt);
  return 0;
}
function subagentStatusIcon(sub, size) {
  const st = subagentStatusInfo(sub);
  if (st.cls === 'running') return icon('refresh', size || 12, 'spin');
  if (st.cls === 'done') return icon('check', (size || 12) + 1);
  if (st.cls === 'error') return icon('alert', size || 12);
  return icon('shield', size || 12);
}
function subagentLiveElapsedHtml(sub) {
  const dur = subagentElapsedMs(sub);
  if (sub && sub.status === 'running' && sub.startedAt) return `<span data-elapsed-since="${sub.startedAt}">${fmtDuration(dur)}</span>`;
  return fmtDuration(dur);
}

/* ---------- Lookups / indexing (storage lives on the Task tool item's `subagent` field) ---------- */
function findSubagentRecord(items, id) {
  if (!Array.isArray(items) || !id) return null;
  for (const it of items) {
    if (!it || it.kind !== 'tool' || !it.subagent) continue;
    const s = it.subagent;
    if (it.id === id || s.id === id || s.toolUseId === id || s.taskId === id) return { item: it, sub: s };
    const inner = findSubagentRecord(s.events || [], id);
    if (inner) return inner;
  }
  return null;
}
function findSubagentById(tab, id) { const rec = findSubagentRecord(tab && tab.items || [], id); return rec ? rec.sub : null; }
function findToolItemDeep(items, id) {
  if (!Array.isArray(items) || !id) return null;
  for (const it of items) {
    if (!it) continue;
    if (it.id === id) return it;
    if (it.kind === 'tool' && it.subagent) {
      const inner = findToolItemDeep(it.subagent.events || [], id);
      if (inner) return inner;
    }
  }
  return null;
}
function collectSubagents(tab) {
  const out = [];
  const walk = (items, depth, parentId) => {
    if (!Array.isArray(items)) return;
    for (const it of items) {
      if (!it || it.kind !== 'tool' || !it.subagent) continue;
      out.push({ item: it, sub: it.subagent, depth, parentId });
      walk(it.subagent.events || [], depth + 1, it.subagent.toolUseId || it.id);
    }
  };
  walk(tab && tab.items || [], 0, '');
  return out;
}
function subagentCounts(tab) {
  let total = 0, running = 0;
  for (const x of collectSubagents(tab)) { total++; if (x.sub && x.sub.status === 'running') running++; }
  return { total, running };
}
function hasRunningSubagents(tab) { return subagentCounts(tab).running > 0; }
function findSubagentByParent(tab, parentToolUseId) {
  if (!parentToolUseId) return null;
  for (const x of collectSubagents(tab)) {
    const s = x.sub || {};
    if (s.toolUseId === parentToolUseId || (x.item && x.item.id === parentToolUseId)) return s;
  }
  return null;
}
function findSubagentByTask(tab, taskId) {
  if (!taskId) return null;
  for (const x of collectSubagents(tab)) { if (x.sub && x.sub.taskId === taskId) return x.sub; }
  return null;
}

/* ---------- Event ingestion ---------- */
function applySubagentUsage(sub, u) {
  if (!sub || !u || typeof u !== 'object') return;
  if (!sub.usage) sub.usage = { totalTokens: 0, toolUses: 0, durationMs: 0 };
  const tt = Number(u.total_tokens), tu = Number(u.tool_uses), dm = Number(u.duration_ms);
  if (Number.isFinite(tt) && tt > 0) sub.usage.totalTokens = Math.max(sub.usage.totalTokens || 0, tt);
  if (Number.isFinite(tu) && tu >= 0) sub.usage.toolUses = Math.max(sub.usage.toolUses || 0, tu);
  if (Number.isFinite(dm) && dm > 0) sub.usage.durationMs = Math.max(sub.usage.durationMs || 0, dm);
}
function subagentEnsure(tab, ev) {
  const toolUseId = String(ev.tool_use_id || '');
  const taskId = String(ev.task_id || '');
  let rec = toolUseId ? findSubagentRecord(tab.items, toolUseId) : null;
  if (!rec && taskId) rec = findSubagentRecord(tab.items, taskId);
  let hostItem = rec ? rec.item : (toolUseId ? findToolItemDeep(tab.items, toolUseId) : null);
  if (!hostItem) {
    const key = toolUseId || ('task-' + (taskId || shortId()));
    hostItem = { id: key, kind: 'tool', name: 'Agent', input: { description: ev.description || '', subagent_type: ev.subagent_type || '', prompt: ev.prompt || '' }, status: 'running', ts: Date.now() };
    tab.items.push(hostItem);
  }
  if (!hostItem.subagent) {
    hostItem.subagent = {
      id: hostItem.id, toolUseId: toolUseId || hostItem.id, taskId, runId: String(ev.run_id || ''),
      type: String(ev.subagent_type || 'general-purpose'), description: String(ev.description || ''),
      prompt: String(ev.prompt || ''), background: !!ev.is_backgrounded, depth: Number(ev.spawn_depth) || 1,
      status: 'running', startedAt: Date.now(), endedAt: 0, durationMs: 0,
      usage: { totalTokens: 0, toolUses: 0, durationMs: 0 }, progress: '', lastToolName: '', summary: '',
      events: [], seen: {},
    };
  }
  const sub = hostItem.subagent;
  if (taskId) sub.taskId = taskId;
  if (ev.run_id) sub.runId = String(ev.run_id);
  if (ev.subagent_type) sub.type = String(ev.subagent_type);
  if (ev.description) sub.description = String(ev.description);
  if (ev.prompt && !sub.prompt) sub.prompt = String(ev.prompt);
  if (ev.is_backgrounded != null) sub.background = !!ev.is_backgrounded;
  if (ev.spawn_depth != null) sub.depth = Number(ev.spawn_depth) || sub.depth;
  if (!Array.isArray(sub.events)) sub.events = [];
  if (!sub.seen) sub.seen = {};
  if (!sub.usage) sub.usage = { totalTokens: 0, toolUses: 0, durationMs: 0 };
  return sub;
}
/** Applies a complete assistant message forwarded for a subagent. Returns true when something changed. */
function applySubagentAssistant(tab, ev, msg, mid, blocks) {
  const sub = findSubagentByParent(tab, ev.parent_tool_use_id);
  if (!sub) return false;
  const ts = Date.now();
  if (!Array.isArray(sub.events)) sub.events = [];
  if (!sub.seen) sub.seen = {};
  const msgId = mid || ('sm-' + shortId());
  let changed = false;
  (blocks || []).forEach((b, bi) => {
    if (!b) return;
    if (b.type === 'thinking') {
      const text = typeof b.thinking === 'string' ? b.thinking : ''; if (!text.trim()) return;
      const key = msgId + ':t' + bi;
      let item = sub.events.find(x => x.id === key);
      if (!item) { item = { id: key, kind: 'thinking', text, done: true, ts, msgId, durationMs: (ev.thinking_duration_ms != null ? Number(ev.thinking_duration_ms) || 0 : 0) }; sub.events.push(item); }
      else if (text.length >= (item.text || '').length) item.text = text;
      sub.seen[key] = 1; changed = true;
    } else if (b.type === 'text') {
      const text = typeof b.text === 'string' ? b.text : ''; if (!text.trim()) return;
      const key = msgId + ':a' + bi;
      let item = sub.events.find(x => x.id === key);
      if (!item) { item = { id: key, kind: 'assistant', text, done: true, ts, msgId }; sub.events.push(item); }
      else if (text.length >= (item.text || '').length) item.text = text;
      sub.seen[key] = 1; changed = true;
    } else if (b.type === 'tool_use') {
      const tid = b.id || ('stool-' + shortId());
      let item = sub.events.find(x => x.kind === 'tool' && x.id === tid);
      if (!item) { item = { id: tid, kind: 'tool', name: b.name || 'Tool', input: b.input || {}, status: 'running', ts, startedAt: ts, msgId }; sub.events.push(item); }
      else { item.name = b.name || item.name; item.input = b.input || item.input || {}; }
      sub.seen[tid] = 1; changed = true;
    }
  });
  if (changed) sub.lastEventAt = ts;
  return changed;
}
/** Applies a forwarded user message (prompt or tool_result) for a subagent. */
function applySubagentUser(tab, ev, content) {
  const sub = findSubagentByParent(tab, ev.parent_tool_use_id);
  if (!sub) return false;
  if (!Array.isArray(sub.events)) sub.events = [];
  if (!sub.seen) sub.seen = {};
  const ts = Date.now();
  let changed = false;
  for (const b of (Array.isArray(content) ? content : [])) {
    if (!b) continue;
    if (b.type === 'text') {
      const text = String(b.text || '').trim(); if (!text) continue;
      if (!sub.prompt) { sub.prompt = text; changed = true; continue; }
      if (text === sub.prompt) continue;
      const key = 'su-' + (ev.uuid || shortId());
      if (sub.seen[key]) continue;
      if (sub.events.some(x => x.kind === 'user' && x.text === text)) continue;
      sub.seen[key] = 1;
      sub.events.push({ id: key, kind: 'user', text, ts });
      changed = true;
    } else if (b.type === 'tool_result') {
      const tid = b.tool_use_id || '';
      const item = sub.events.find(x => x.kind === 'tool' && x.id === tid);
      if (!item) continue;
      let text = toolResultText(ev, b);
      item.result = text.length > 300000 ? text.slice(0, 300000) + '\n…（输出过长已截断）' : text;
      item.isError = !!b.is_error;
      const low = (item.result || '').slice(0, 600);
      item.denied = item.isError && /(用户拒绝|denied|was denied|permission denied|requires approval|needs approval)/i.test(low);
      item.status = item.isError ? (item.denied ? 'denied' : 'error') : 'done';
      item.completedAt = ts;
      if (item.startedAt) item.durationMs = ts - item.startedAt;
      changed = true;
    }
  }
  if (changed) sub.lastEventAt = ts;
  return changed;
}
function syncSubagentParentTool(tab, sub) {
  if (!sub) return;
  const tool = findToolItemDeep(tab.items, sub.toolUseId || sub.id);
  if (!tool) return;
  if (tool.id === (sub.toolUseId || sub.id)) {
    if (sub.status === 'completed') { if (tool.status !== 'error' && tool.status !== 'denied') tool.status = 'done'; }
    else if (sub.status === 'failed') tool.status = 'error';
  }
}
/** Handles system.task_* events. Returns true when subagent state changed. */
function onSubagentSystemEvent(tab, ev) {
  const subType = ev.subtype;
  if (ev.owned_by_subagent) return false;
  if (subType === 'task_started') {
    const isAgent = String(ev.task_type || '') === 'local_agent' || !!ev.subagent_type;
    if (!isAgent) return false;
    const sub = subagentEnsure(tab, ev);
    if (!sub) return false;
    sub.status = 'running'; if (!sub.startedAt) sub.startedAt = Date.now();
    return true;
  }
  if (subType === 'task_progress') {
    const sub = findSubagentByTask(tab, ev.task_id) || findSubagentByParent(tab, ev.tool_use_id);
    if (!sub) return false;
    sub.status = 'running';
    if (ev.description) sub.progress = String(ev.description);
    if (ev.last_tool_name) sub.lastToolName = String(ev.last_tool_name);
    applySubagentUsage(sub, ev.usage);
    return true;
  }
  if (subType === 'task_updated') {
    const sub = findSubagentByTask(tab, ev.task_id) || findSubagentByParent(tab, ev.tool_use_id);
    if (!sub || !ev.patch) return false;
    if (ev.patch.status) sub.status = normalizeTaskStatus(ev.patch.status);
    if (ev.patch.end_time) { sub.endedAt = Number(ev.patch.end_time) || Date.now(); if (sub.startedAt) sub.durationMs = Math.max(0, sub.endedAt - sub.startedAt); }
    if (sub.status === 'running') { if (ev.patch.description) sub.progress = String(ev.patch.description); }
    else { sub.progress = ''; syncSubagentParentTool(tab, sub); }
    return true;
  }
  if (subType === 'task_notification') {
    const sub = findSubagentByTask(tab, ev.task_id) || findSubagentByParent(tab, ev.tool_use_id);
    if (!sub) return false;
    sub.status = normalizeTaskStatus(ev.status || 'completed');
    if (ev.summary != null) sub.summary = String(ev.summary || '');
    applySubagentUsage(sub, ev.usage);
    if (!sub.endedAt) { sub.endedAt = Date.now(); if (sub.startedAt) sub.durationMs = Math.max(0, sub.endedAt - sub.startedAt); }
    sub.progress = '';
    syncSubagentParentTool(tab, sub);
    if (sub.background || sub.status === 'failed') {
      const name = truncate(sub.description || sub.type || '子代理', 28);
      const failed = sub.status === 'failed';
      try { toast(failed ? `后台子代理失败：${name}` : `后台子代理已完成：${name}`, failed ? 'error' : 'ok', { duration: 5200, action: { label: '查看', fn: () => openSubagentView(sub.toolUseId || sub.id) } }); } catch (e) {}
    }
    return true;
  }
  return false;
}
function subagentChanged(tab, opts) {
  opts = opts || {};
  if (!tab || tab.closed) return;
  const viewing = state.subagentView && state.subagentView.tabId === tab.id;
  if (state.activeId === tab.id) {
    if (!viewing) { renderTimeline(tab, true); if (opts.scroll !== false) scrollToBottomIfPinned(tab, true); }
    else { tab._rendered = false; scheduleSubagentViewRender(); }
  } else { renderTimeline(tab, false); }
  if (typeof chromeSoon === 'function') chromeSoon(tab);
  if (opts.save !== false) saveSessionSoon(tab, 650);
}
function normalizeSubagentLoaded(sub) {
  if (!sub || typeof sub !== 'object') return sub;
  if (sub.status === 'running') sub.status = 'stopped';
  if (sub.endedAt && sub.startedAt) sub.durationMs = Math.max(0, sub.endedAt - sub.startedAt);
  sub.events = (Array.isArray(sub.events) ? sub.events : []).map(normalizeLoadedItem);
  if (!sub.usage) sub.usage = { totalTokens: 0, toolUses: 0, durationMs: 0 };
  delete sub.seen;
  return sub;
}

/* ---------- Inline card summary ---------- */
function subagentFeedLine(ev) {
  if (!ev) return '';
  if (ev.kind === 'tool') return `<div class="sub-line tool">${icon('wrench', 12)}<span>${esc(ev.name || 'Tool')}</span><span class="muted">${esc(compactJson(ev.input || {}))}</span></div>`;
  if (ev.kind === 'thinking') return `<div class="sub-line think">${esc(truncate(ev.text || '', 260))}</div>`;
  if (ev.kind === 'user') return `<div class="sub-line"><span class="sub-tag">消息</span>${esc(truncate(ev.text || '', 400))}</div>`;
  return `<div class="sub-line"><span class="sub-tag">回复</span>${esc(truncate(ev.text || '', 700))}</div>`;
}
function subagentInlineHtml(sub) {
  if (!sub) return '';
  const st = subagentStatusInfo(sub);
  const stats = [];
  if (sub.usage && sub.usage.totalTokens) stats.push(esc(`${fmtTokens(sub.usage.totalTokens)} tokens`));
  if (sub.usage && sub.usage.toolUses) stats.push(esc(`${sub.usage.toolUses} 次工具`));
  if (sub.status === 'running' && sub.startedAt) stats.push('已运行 ' + subagentLiveElapsedHtml(sub));
  else if (subagentElapsedMs(sub)) stats.push(esc(fmtDuration(subagentElapsedMs(sub))));
  if (sub.lastToolName) stats.push(esc(`最近：${sub.lastToolName}`));
  const recent = Array.isArray(sub.events) ? sub.events.slice(-4) : [];
  return `<div class="sub-overview">
    <div class="sub-ov-head">
      <span class="sub-ov-ic">${icon('bot', 14)}</span>
      <div class="sub-ov-main"><div class="sub-ov-title">${esc(sub.type || 'general-purpose')}${sub.background ? ' · 后台' : ''}</div><div class="sub-ov-sub">${esc(sub.progress || sub.description || '子代理任务')}</div></div>
      <span class="tool-status ${st.cls}">${subagentStatusIcon(sub, 12)}${st.label}</span>
    </div>
    ${stats.length ? `<div class="sub-ov-stats">${stats.map(s => `<span>${s}</span>`).join('')}</div>` : ''}
    ${recent.length ? `<div class="sub-log sub-overview-feed">${recent.map(subagentFeedLine).join('')}</div>` : (st.cls === 'running' ? `<div class="tool-note">${icon('refresh', 12, 'spin')}等待子代理开始输出…</div>` : '')}
    <div class="tool-actions"><button class="tool-link-btn sub-enter-inline" data-action="open-subagent" data-id="${esc(sub.toolUseId || sub.id)}">${icon('bot', 12)}${st.cls === 'running' ? '进入子代理查看实时进度' : '进入子代理查看完整过程'}${icon('chevron-right', 12)}</button></div>
  </div>`;
}

/* ---------- Subagent list modal ---------- */
function openSubagentList() {
  const tab = activeTab(); if (!tab) return;
  const all = collectSubagents(tab);
  if (!all.length) { toast('当前会话还没有子代理活动', 'info', { duration: 2200 }); return; }
  all.sort((a, b) => (a.sub.status === 'running' ? 0 : 1) - (b.sub.status === 'running' ? 0 : 1) || (b.sub.startedAt || 0) - (a.sub.startedAt || 0));
  const rows = all.map(({ sub }) => {
    const st = subagentStatusInfo(sub);
    const bits = [];
    if (sub.type) bits.push(esc(sub.type));
    if (sub.background) bits.push('后台运行');
    if (sub.usage && sub.usage.totalTokens) bits.push(fmtTokens(sub.usage.totalTokens) + ' tokens');
    if (sub.usage && sub.usage.toolUses) bits.push(sub.usage.toolUses + ' 次工具');
    if (subagentElapsedMs(sub)) bits.push(fmtDuration(subagentElapsedMs(sub)));
    return `<button class="sub-list-row" data-action="open-subagent" data-id="${esc(sub.toolUseId || sub.id)}"><span class="sub-list-ic ${st.cls}">${subagentStatusIcon(sub, 15)}</span><span class="sub-list-main"><span class="sub-list-title">${esc(sub.description || sub.type || '子代理任务')}</span><span class="sub-list-sub">${bits.join('<span class="si-sep">·</span>')}</span>${sub.status === 'running' && sub.progress ? `<span class="sub-list-progress">${esc(truncate(sub.progress, 90))}</span>` : ''}</span><span class="tool-status ${st.cls}">${st.label}</span>${icon('chevron-right', 14)}</button>`;
  }).join('');
  openModal({
    className: 'wide',
    html: `${modalHeadHtml('子代理活动', '查看每个子代理的进度、思考、回复与工具调用；进入后可查看实时过程与最终结果。', 'bot', '', true)}<div class="modal-body" style="padding-top:4px"><div class="sub-list">${rows}</div></div><div class="modal-foot"><div class="foot-left">${icon('info', 13)}共 ${all.length} 个子代理${all.some(x => x.sub.status === 'running') ? ' · 正在运行' : ''}</div><button class="btn btn-primary" data-action="modal-close">关闭</button></div>`,
  });
}

/* ---------- Dedicated subagent transcript view (replaces the main timeline while open) ---------- */
function openSubagentView(subId, tabId) {
  const tab = tabId ? state.tabs[tabId] : activeTab();
  if (!tab || !subId) return;
  const rec = findSubagentRecord(tab.items, subId);
  if (!rec) { toast('找不到这个子代理记录（可能尚未开始），请稍后再试', 'warn', { duration: 2600 }); return; }
  const canonical = rec.sub.toolUseId || rec.sub.id || rec.item.id;
  const cur = state.subagentView;
  let stack = [];
  if (cur && cur.tabId === tab.id) {
    if (cur.subId === canonical) { closeModal(true); renderSubagentView(); return; }
    stack = (cur.stack || []).concat([cur.subId]);
  }
  closeModal(true);
  closeFindBar(false);
  if (!cur && tab.id === state.activeId) rememberTimelinePosition(tab, $('#timeline-scroll'));
  state.subagentView = { tabId: tab.id, subId: canonical, stack };
  tab._subViewPinned = true;
  renderSubagentView();
  renderChatHead();
  updateScrollButton();
}
function closeSubagentView(all) {
  const sv = state.subagentView; if (!sv) return;
  const tab = state.tabs[sv.tabId];
  if (!all && sv.stack && sv.stack.length) {
    state.subagentView = { tabId: sv.tabId, subId: sv.stack[sv.stack.length - 1], stack: sv.stack.slice(0, -1) };
    renderSubagentView(); renderChatHead(); return;
  }
  state.subagentView = null;
  document.body.classList.remove('subagent-view-open');
  if (tab && tab.id === state.activeId) {
    tab._rendered = false;
    syncTimelineToActive();
    renderChatHead(); updateComposerUI(); if (typeof renderInspector === 'function') renderInspector();
  }
}
let _subViewTimer = null;
function scheduleSubagentViewRender() {
  if (_subViewTimer) return;
  _subViewTimer = setTimeout(() => { _subViewTimer = null; renderSubagentView(); }, 55);
}
function renderSubagentView() {
  const sv = state.subagentView; if (!sv) return;
  const tab = state.tabs[sv.tabId];
  if (!tab || tab.id !== state.activeId) { state.subagentView = null; document.body.classList.remove('subagent-view-open'); return; }
  const rec = findSubagentRecord(tab.items, sv.subId);
  if (!rec) { closeSubagentView(true); return; }
  const sub = rec.sub;
  const sc = $('#timeline-scroll'), tl = $('#timeline');
  if (!sc || !tl) return;
  document.body.classList.add('subagent-view-open');
  tl.classList.remove('empty');
  let page = tl.querySelector(':scope > .subagent-page');
  const prevTop = sc.scrollTop;
  const wasPinned = tab._subViewPinned !== false;
  if (!page) { page = document.createElement('div'); page.className = 'subagent-page'; tl.replaceChildren(page); tab._subViewPinned = true; }
  page.innerHTML = subagentPageHtml(tab, sub);
  observeCodePreviews(page);
  if (wasPinned) { sc.scrollTop = sc.scrollHeight; } else { sc.scrollTop = prevTop; }
  updateScrollButton();
}
function subagentPageHtml(tab, sub) {
  const sv = state.subagentView || {};
  const st = subagentStatusInfo(sub);
  const backLabel = (sv.stack && sv.stack.length) ? '返回上级子代理' : '返回主对话';
  const dur = subagentElapsedMs(sub);
  const events = Array.isArray(sub.events) ? sub.events : [];
  const eventsHtml = events.map(it => renderItemHtml(it, tab)).filter(Boolean).join('');
  let bodyHtml;
  if (eventsHtml) bodyHtml = eventsHtml;
  else if (st.cls === 'running') bodyHtml = `<div class="sub-empty">${icon('refresh', 22, 'spin')}<b>子代理正在准备中…</b><span>它的思考、回复与工具调用会实时出现在这里。</span></div>`;
  else bodyHtml = `<div class="sub-empty">${icon('bot', 22)}<b>没有记录到子代理的中间过程</b><span>${sub.summary ? '可以直接查看下方最终结果。' : '这个子代理没有返回可显示的正文。'}</span></div>`;
  let summaryHtml = '';
  if (sub.summary && st.cls !== 'running') {
    summaryHtml = `<div class="sub-result"><div class="tool-sec-title"><span>最终结果</span><span>${fmtNum(sub.summary.length)} 字符</span></div><div class="md-body sub-result-body">${renderMarkdown(sub.summary, { streaming: false })}</div></div>`;
  }
  return `<div class="sub-topbar">
      <button class="btn btn-ghost sub-back" data-action="close-subagent">${icon('chevron-left', 14)}${backLabel}</button>
      <div class="sub-crumb">${icon('bot', 15)}<span>子代理</span><span class="sub-type-chip">${esc(sub.type || 'general-purpose')}</span>${sub.background ? '<span class="sub-bg-chip">后台</span>' : ''}</div>
      <span class="tool-status ${st.cls}">${subagentStatusIcon(sub, 12)}${st.label}</span>
    </div>
    <div class="sub-hero">
      <div class="sub-hero-title">${esc(sub.description || '子代理任务')}</div>
      <div class="sub-hero-stats">
        <span>${icon('cpu', 12)}<b>${fmtTokens(sub.usage && sub.usage.totalTokens || 0)}</b> tokens</span>
        <span>${icon('wrench', 12)}<b>${(sub.usage && sub.usage.toolUses) || 0}</b> 次工具调用</span>
        <span>${icon('clock', 12)}${st.cls === 'running' && sub.startedAt ? `<span data-elapsed-since="${sub.startedAt}">${fmtDuration(dur)}</span>` : `<b>${fmtDuration(dur)}</b>`}</span>
        ${sub.lastToolName ? `<span>${icon('terminal', 12)}最近工具 <b>${esc(sub.lastToolName)}</b></span>` : ''}
      </div>
      ${st.cls === 'running' ? `<div class="sub-progress-line">${icon('refresh', 12, 'spin')}<span>${esc(sub.progress || '子代理正在思考…')}</span></div>` : ''}
      ${sub.prompt ? `<details class="sub-prompt"><summary>${icon('file-text', 12)}原始任务说明（${sub.prompt.length} 字符）</summary><pre>${esc(sub.prompt)}</pre></details>` : ''}
    </div>
    <div class="sub-events">${bodyHtml}</div>
    ${summaryHtml}`;
}
function updateSubagentTickers() {
  let els = [];
  try { els = document.querySelectorAll('[data-elapsed-since]'); } catch (e) { return; }
  for (const el of els) {
    const since = Number(el.getAttribute('data-elapsed-since')) || 0;
    if (since > 0) { const txt = fmtDuration(Math.max(0, Date.now() - since)); if (el.textContent !== txt) el.textContent = txt; }
  }
}
if (typeof window !== 'undefined') setInterval(updateSubagentTickers, 1000);
