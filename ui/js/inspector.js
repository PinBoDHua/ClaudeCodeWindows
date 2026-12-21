/* Right-hand inspector: session overview, workspace files, and git changes. */
const TOOL_ICONS = { Bash: 'terminal', Read: 'file-text', Write: 'file-plus', Edit: 'file-pen', MultiEdit: 'file-pen', NotebookEdit: 'file-pen', Glob: 'folder-open', Grep: 'search', WebFetch: 'globe', WebSearch: 'globe', Task: 'bot', Agent: 'bot', Skill: 'book', ToolSearch: 'search', TodoWrite: 'list', Workflow: 'layers', SendMessage: 'message', Monitor: 'eye', EnterWorktree: 'git-branch', ExitWorktree: 'git-branch' };
function toolIconFor(name) { if (TOOL_ICONS[name]) return TOOL_ICONS[name]; if (String(name).startsWith('mcp__')) return 'plug'; return 'wrench'; }
function renderInspector() {
  const tab = activeTab(); const head = $('#inspector-head'), body = $('#inspector-body'); if (!head || !body) return;
  if (!tab) { head.innerHTML = ''; body.innerHTML = ''; return; }
  const cur = state.settings.inspectorTab || 'overview';
  const gitCount = tab.git && tab.git.isRepo ? (tab.git.files || []).length : 0;
  head.innerHTML = `<button class="itab ${cur === 'overview' ? 'active' : ''}" data-action="inspector-tab" data-tab="overview">${icon('layers', 15)}概览</button><button class="itab ${cur === 'files' ? 'active' : ''}" data-action="inspector-tab" data-tab="files">${icon('folder', 15)}文件</button><button class="itab ${cur === 'changes' ? 'active' : ''}" data-action="inspector-tab" data-tab="changes">${icon('git-branch', 15)}变更${gitCount ? `<span class="badge">${gitCount}</span>` : ''}</button>${cur !== 'overview' ? `<button class="insp-refresh" data-action="refresh-inspector" title="刷新">${icon('refresh', 14)}</button>` : ''}`;
  let html = '';
  if (cur === 'overview') html = inspectorOverviewHtml(tab);
  else if (cur === 'files') html = inspectorFilesHtml(tab);
  else html = inspectorChangesHtml(tab);
  body.innerHTML = html;
}
function inspectorOverviewHtml(tab) {
  const ctx = contextPercent(tab); const u = tab.usage || {};
  const r = 30; const circ = 2 * Math.PI * r;
  const ringColor = ctx.pct >= 85 ? 'var(--red)' : ctx.pct >= 65 ? 'var(--yellow)' : 'var(--accent)';
  // Token composition follows the latest request (what occupies the context), not turn-cumulative totals.
  const lv = ctx.live || { input: u.input || 0, cacheRead: u.cacheRead || 0, cacheWrite: u.cacheWrite || 0, output: u.output || 0 };
  const lvIn = Number(lv.input) || 0, lvCache = (Number(lv.cacheRead) || 0) + (Number(lv.cacheWrite) || 0), lvOut = Number(lv.output) || 0;
  const total = Math.max(1, lvIn + lvCache + lvOut);
  const wIn = (lvIn / total * 100).toFixed(1), wCache = (lvCache / total * 100).toFixed(1), wOut = (lvOut / total * 100).toFixed(1);
  const mode = permModeInfo(tab.permissionMode);
  const ci = contextLengthInfo(tab.contextLength);
  const sessionTotal = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0) + (u.output || 0);
  let html = `<div class="insp-sec"><div class="insp-sec-title"><span>会话用量</span><span>${tab.canResume ? (tab.runtimeAlive ? '实时连接' : (tab.origin === 'claude' && !tab.saved ? 'Claude 终端记录' : '已保存')) : '尚未开始'}</span></div><div class="insp-card"><div class="usage-top"><div class="usage-ring" title="上下文占用 ${ctx.pct}%（${fmtFull(ctx.tokens)} / ${fmtFull(ctx.windowSize)} tokens）"><svg width="72" height="72" viewBox="0 0 72 72"><circle class="rb" cx="36" cy="36" r="${r}" fill="none" stroke-width="5.5"/><circle class="rf" cx="36" cy="36" r="${r}" fill="none" stroke-width="5.5" stroke-linecap="round" stroke="${ringColor}" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${(circ * (1 - ctx.pct / 100)).toFixed(1)}"/></svg><div class="rt"><b>${ctx.pct}%</b><span>上下文</span></div></div><div class="usage-facts"><div class="uf"${u.cost == null ? ' title="终端会话退出后由 Claude Code 写入成本，重新打开会话即可看到"' : ''}><b>${fmtSessionCost(u)}</b><span>累计成本</span></div><div class="uf"><b>${u.turns || 0} 轮</b><span>对话轮次</span></div><div class="uf"><b>${fmtTokens(ctx.tokens)}</b><span>上下文 tokens</span></div><div class="uf"><b>${u.durationMs ? fmtDuration(u.durationMs) : '—'}</b><span>最近耗时</span></div></div></div><div class="token-bar" title="当前上下文构成（最近一次请求）：输入 / 缓存 / 输出"><i class="tb-in" style="width:${wIn}%"></i><i class="tb-cache" style="width:${wCache}%"></i><i class="tb-out" style="width:${wOut}%"></i></div><div class="token-legend"><span><i style="background:var(--accent)"></i>输入 ${fmtTokens(lvIn)}</span><span><i style="background:var(--blue)"></i>缓存 ${fmtTokens(lvCache)}</span><span><i style="background:var(--green)"></i>输出 ${fmtTokens(lvOut)}</span></div><div class="token-total" title="本会话所有请求累计的 tokens">当前上下文 ${fmtTokens(ctx.tokens)} / ${fmtTokens(ctx.windowSize)} · 本会话累计 ${fmtTokens(sessionTotal)}</div></div></div>`;
  html += `<div class="insp-sec"><div class="insp-sec-title"><span>会话信息</span></div><div class="insp-card"><div class="kv-list"><div class="kv"><span class="k">模型</span><span class="v">${esc(tabModelLabel(tab))}</span></div><div class="kv"><span class="k">权限模式</span><span class="v">${esc(mode.label)}</span></div><div class="kv"><span class="k">思考强度</span><span class="v">${esc(effortInfo(tab.effort || 'default').long)}</span></div><div class="kv"><span class="k">工作区</span><span class="v mono" title="${esc(tab.cwd || '')}">${esc(tab.cwd ? truncate(tab.cwd, 34) : '未选择')}</span></div><div class="kv"><span class="k">上下文窗口</span><span class="v mono">${fmtFull(ctx.windowSize)} <span class="kv-tag">${ci.window ? esc(ci.label) : '自动'}</span></span></div>${tab.claudeVersion ? `<div class="kv"><span class="k">Claude Code</span><span class="v mono">v${esc(tab.claudeVersion)}</span></div>` : ''}<div class="kv"><span class="k">会话 ID</span><span class="v mono" title="${esc(tab.id)}">${esc(tab.id.slice(0, 8))}…${esc(tab.id.slice(-4))}</span></div></div></div></div>`;
  html += `<div class="insp-sec"><div class="insp-sec-title"><span>项目记忆</span><span>CLAUDE.md</span></div><div class="insp-card memory-card"><div class="memory-card-text">${icon('book', 15)}<span>把项目约定、常用命令写入 CLAUDE.md，Claude 会在后续会话中自动读取。保存前自动备份旧版本。</span></div><div class="tool-actions"><button class="btn btn-ghost" data-action="open-memory" data-scope="project" ${tab.cwd ? '' : 'disabled'}>${icon('pencil', 13)}编辑项目记忆</button><button class="btn btn-ghost" data-action="open-memory" data-scope="user">${icon('home', 13)}全局记忆</button></div></div></div>`;
  const subs = (typeof collectSubagents === 'function') ? collectSubagents(tab) : [];
  if (subs.length) {
    const runningSubs = subs.filter(x => x.sub.status === 'running').length;
    html += `<div class="insp-sec"><div class="insp-sec-title"><span>子代理活动</span><span>${runningSubs ? runningSubs + ' 个运行中 · ' : ''}${subs.length}</span></div><div class="sub-list compact">${subs.slice(0, 8).map(({ sub }) => {
      const st = subagentStatusInfo(sub);
      const bits = [];
      if (sub.type) bits.push(esc(sub.type));
      if (sub.usage && sub.usage.totalTokens) bits.push(esc(fmtTokens(sub.usage.totalTokens) + ' tokens'));
      if (sub.usage && sub.usage.toolUses) bits.push(esc(sub.usage.toolUses + ' 次工具'));
      if (sub.status === 'running' && sub.startedAt) bits.push(subagentLiveElapsedHtml(sub));
      else if (subagentElapsedMs(sub)) bits.push(esc(fmtDuration(subagentElapsedMs(sub))));
      return `<button class="sub-list-row" data-action="open-subagent" data-id="${esc(sub.toolUseId || sub.id)}"><span class="sub-list-ic ${st.cls}">${subagentStatusIcon(sub, 14)}</span><span class="sub-list-main"><span class="sub-list-title">${esc(sub.description || sub.type || '子代理任务')}</span><span class="sub-list-sub">${bits.join('<span class="si-sep">·</span>')}</span>${sub.status === 'running' && sub.progress ? `<span class="sub-list-progress">${esc(truncate(sub.progress, 70))}</span>` : ''}</span><span class="tool-status ${st.cls}">${st.label}</span></button>`;
    }).join('')}${subs.length > 8 ? `<div class="sub-list-more">另有 ${subs.length - 8} 个子代理</div>` : ''}</div></div>`;
  }
  const tools = tab.tools || [];
  if (tools.length) {
    const shown = tools.slice(0, 16);
    html += `<div class="insp-sec"><div class="insp-sec-title"><span>可用工具</span><span>${tools.length}</span></div><div class="chips">${shown.map(t => `<span class="chip" title="${esc(t)}">${icon(toolIconFor(t), 12)}${esc(t)}</span>`).join('')}${tools.length > shown.length ? `<span class="chip more">+${tools.length - shown.length}</span>` : ''}</div></div>`;
  }
  const skills = tab.skills || [], agents = tab.agents || [], mcps = tab.mcpServers || [];
  if (skills.length || agents.length) {
    html += `<div class="insp-sec"><div class="insp-sec-title"><span>技能与子代理</span><span>${skills.length + agents.length}</span></div><div class="chips">${skills.slice(0, 10).map(s => `<span class="chip accent" title="技能">${icon('sparkles', 12)}${esc(s)}</span>`).join('')}${skills.length > 10 ? `<span class="chip more">+${skills.length - 10}</span>` : ''}${agents.slice(0, 8).map(a => `<span class="chip" title="子代理">${icon('bot', 12)}${esc(a)}</span>`).join('')}</div></div>`;
  }
  if (mcps.length) {
    html += `<div class="insp-sec"><div class="insp-sec-title"><span>MCP 服务器</span><span>${mcps.length}</span></div><div class="chips">${mcps.slice(0, 10).map(m => { const name = typeof m === 'string' ? m : (m.name || m.server || compactJson(m)); return `<span class="chip">${icon('plug', 12)}${esc(name)}</span>`; }).join('')}</div></div>`;
  }
  if (!tab.initSeen) html += `<div class="insp-empty"><div class="ie-ic">${icon('sparkles', 19)}</div><b>等待 Claude 就绪</b>发送第一条消息后，这里会显示可用工具、技能、子代理与实时上下文占用。</div>`;
  return html;
}

/* ---------- File tree ---------- */
function loadDirEntries(path) {
  if (!path || state.fileCache.has(path) || state.dirLoading.has(path)) return;
  state.dirLoading.add(path);
  hostCall('list_dir_entries', { path }).then(res => { state.fileCache.set(path, { entries: Array.isArray(res.entries) ? res.entries : [] }); })
    .catch(e => { state.fileCache.set(path, { entries: [], error: String(e && e.message || e) }); })
    .finally(() => { state.dirLoading.delete(path); const tab = activeTab(); if (tab && tab.cwd && state.settings.inspectorTab === 'files') renderInspector(); });
}
function invalidateFilesForTab(tab) {
  state.fileCache.clear();
  if (tab && tab.id === state.activeId && state.settings.inspectorTab === 'files') { renderInspector(); }
}
function renderTreeDir(dirPath, depth, out) {
  const data = state.fileCache.get(dirPath);
  if (!data) { loadDirEntries(dirPath); out.push(`<div class="tree-loading" style="padding-left:${depth * 12 + 26}px">${icon('refresh', 12, 'spin')}正在读取…</div>`); return; }
  if (data.error) { out.push(`<div class="tree-empty" style="padding-left:${depth * 12 + 26}px">${esc(data.error)}</div>`); return; }
  if (!data.entries.length) { if (depth > 0) out.push(`<div class="tree-empty" style="padding-left:${depth * 12 + 26}px">空文件夹</div>`); return; }
  for (const e of data.entries) {
    const expanded = e.isDir && state.dirExpanded.has(e.path);
    out.push(`<div class="tree-row ${e.isDir ? 'dir' : ''}" data-action="tree-toggle" data-path="${esc(e.path)}" data-dir="${e.isDir ? 1 : 0}" style="padding-left:${depth * 12 + 2}px" title="${esc(e.path)}"><span class="tr-chev ${expanded ? 'open' : ''}">${e.isDir ? icon('chevron-right', 12) : ''}</span><span class="tr-ic">${icon(e.isDir ? (expanded ? 'folder-open' : 'folder') : fileIconFor(e.name), 15)}</span><span class="tr-name">${esc(e.name)}</span>${e.isDir ? '' : `<span class="tr-size">${fmtSize(e.size)}</span>`}</div>`);
    if (e.isDir && expanded) renderTreeDir(e.path, depth + 1, out);
  }
}
function inspEmpty(ic, title, desc) { return `<div class="insp-empty"><div class="ie-ic">${icon(ic, 19)}</div><b>${esc(title)}</b>${esc(desc || '')}</div>`; }
function inspectorFilesHtml(tab) {
  if (!tab.cwd) return inspEmpty('folder', '尚未选择工作区', '选择工作区后，可以在这里浏览项目文件。');
  loadDirEntries(tab.cwd);
  const out = [];
  out.push(`<div class="tree-head">${icon('folder-open', 14)}<span class="th-path" title="${esc(tab.cwd)}">${esc(basename(tab.cwd))}</span><button data-action="open-in-explorer" data-path="${esc(tab.cwd)}" title="在资源管理器中打开">${icon('external', 14)}</button></div>`);
  const data = state.fileCache.get(tab.cwd);
  if (!data) out.push(`<div class="tree-loading">${icon('refresh', 12, 'spin')}正在读取目录…</div>`);
  else if (data.error) out.push(`<div class="tree-empty">${esc(data.error)}</div>`);
  else if (!data.entries.length) out.push(`<div class="tree-empty">这个文件夹是空的</div>`);
  else { const rows = []; renderTreeDir(tab.cwd, 0, rows); out.push(`<div class="tree">${rows.join('')}</div>`); }
  return out.join('');
}

/* ---------- Git changes ---------- */
async function refreshGitForTab(tab) {
  if (!tab || tab.gitLoading) return;
  if (!tab.cwd) { tab.git = { isRepo: false, hint: '还没有选择工作区' }; tab.gitDirty = false; if (tab.id === state.activeId) renderInspector(); return; }
  tab.gitLoading = true; tab.gitError = null;
  try {
    const res = await hostCall('git_status', { cwd: tab.cwd });
    tab.git = res; tab.gitDirty = false;
  } catch (e) { tab.gitError = String(e && e.message || e); tab.gitDirty = false; tab.git = tab.git || { isRepo: false, hint: '无法读取 Git 状态：' + tab.gitError }; }
  finally { tab.gitLoading = false; if (tab.id === state.activeId) { renderInspector(); renderTabs(); } }
}
function scheduleGitRefresh(tab) {
  if (!tab) return; clearTimeout(tab._gitTimer);
  tab._gitTimer = setTimeout(() => { tab.gitDirty = true; if (tab.id === state.activeId && state.settings.inspectorTab === 'changes') refreshGitForTab(tab); }, 280);
}
function inspectorChangesHtml(tab) {
  if (!tab.git || (tab.gitDirty && !tab.gitLoading)) { if (!tab.gitLoading) refreshGitForTab(tab); return `<div class="tree-loading" style="padding:20px 8px">${icon('refresh', 13, 'spin')}正在检查 Git 状态…</div>`; }
  const g = tab.git;
  if (!g.isRepo) return inspEmpty('git-branch', '这里还不是 Git 仓库', g.hint || '在项目中初始化 Git 后，文件改动会显示在这里。');
  if (!g.files || !g.files.length) return `<div class="git-head">${icon('git-branch', 15)}<span class="git-branch">${esc(g.branch || 'HEAD')}</span>${g.ahead ? `<span class="git-flag">↑${g.ahead}</span>` : ''}${g.behind ? `<span class="git-flag">↓${g.behind}</span>` : ''}<span class="git-flag">干净</span></div>${inspEmpty('check-circle', '工作区很干净', '当前没有未提交的改动。Claude 修改文件后，可以在这里查看逐文件 diff。')}`;
  const counts = {}; g.files.forEach(f => { counts[f.label] = (counts[f.label] || 0) + 1; });
  return `<div class="git-head">${icon('git-branch', 15)}<span class="git-branch" title="${esc(g.root || '')}">${esc(g.branch || 'HEAD')}</span>${g.ahead ? `<span class="git-flag">↑${g.ahead}</span>` : ''}${g.behind ? `<span class="git-flag">↓${g.behind}</span>` : ''}</div><div class="git-counts"><span><b>${g.files.length}</b> 个文件有改动${g.truncated ? '（仅列出前 ' + g.files.length + ' 项）' : ''}</span>${Object.keys(counts).map(k => `<span>${esc(k)} × ${counts[k]}</span>`).join('')}</div>${g.files.map(f => `<div class="git-file" data-action="git-file" data-path="${esc(f.path)}" data-untracked="${f.untracked ? 1 : 0}" data-root="${esc(g.root || tab.cwd)}" title="${esc(f.path)}"><span class="gf-badge ${esc(f.label === '?' ? 'U' : f.label)}">${esc(f.label === '?' ? 'U' : f.label)}</span><span class="gf-name">${esc(f.path)}</span><span class="gf-arrow">${icon('chevron-right', 13)}</span></div>`).join('')}`;
}
