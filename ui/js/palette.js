/* Local usage analytics modal and the Ctrl+K command palette. */
function openUsage() {
  const saved = state.sessions.filter(s => s.source !== 'claude');
  let cost = 0, turns = 0, totalTokens = 0;
  saved.forEach(s => { cost += Number(s.cost) || 0; turns += Number(s.turns) || 0; const tk = s.tokens || {}; totalTokens += (tk.input || 0) + (tk.output || 0) + (tk.cacheRead || 0) + (tk.cacheWrite || 0); });
  const now = new Date(); const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const start = day0 - i * 86400000, end = start + 86400000; const items = saved.filter(s => (s.updatedAt || 0) >= start && (s.updatedAt || 0) < end);
    let c = 0; items.forEach(s => c += Number(s.cost) || 0);
    const d = new Date(start);
    days.push({ label: `${d.getMonth() + 1}/${d.getDate()}`, count: items.length, cost: c });
  }
  const maxCount = Math.max(1, ...days.map(d => d.count));
  const proj = {};
  saved.forEach(s => { const k = s.cwd || '未知工作区'; if (!proj[k]) proj[k] = { name: basename(k) || k, path: k, cost: 0, count: 0, tokens: 0 }; const tk = s.tokens || {}; proj[k].cost += Number(s.cost) || 0; proj[k].count++; proj[k].tokens += (tk.input || 0) + (tk.output || 0) + (tk.cacheRead || 0) + (tk.cacheWrite || 0); });
  const projects = Object.values(proj).sort((a, b) => b.count - a.count || b.cost - a.cost).slice(0, 7);
  const maxProj = Math.max(1, ...projects.map(p => p.count));
  const html = `${modalHeadHtml('本地用量统计', '所有数据都来自保存在本机的 Studio 会话记录，不会上传到任何地方', 'zap', '', true)}
    <div class="modal-body">
      <div class="usage-hero">
        <div class="uh-tile"><div class="uh-label">${icon('dollar', 13)}累计成本</div><div class="uh-val">${fmtCost(cost)}</div><div class="uh-sub">${saved.length ? '平均 ' + fmtCost(saved.length ? cost / saved.length : 0) + ' / 会话' : '开始对话后统计'}</div></div>
        <div class="uh-tile"><div class="uh-label">${icon('message', 13)}会话总数</div><div class="uh-val">${saved.length}</div><div class="uh-sub">${projects.length} 个工作区</div></div>
        <div class="uh-tile"><div class="uh-label">${icon('refresh', 13)}总对话轮次</div><div class="uh-val">${turns}</div><div class="uh-sub">${saved.length ? (turns / saved.length).toFixed(1) + ' 轮 / 会话' : '—'}</div></div>
        <div class="uh-tile"><div class="uh-label">${icon('cpu', 13)}累计 Tokens</div><div class="uh-val">${fmtTokens(totalTokens)}</div><div class="uh-sub">输入、缓存与输出合计</div></div>
      </div>
      <div class="chart-card"><div class="chart-title">最近 14 天活跃度<span>柱高 = 当日会话数</span></div><div class="bar-chart">${days.map(d => { const h = d.count ? Math.max(6, Math.round(d.count / maxCount * 72)) : 2; return `<div class="bar-col ${d.count ? '' : 'zero'}" title="${esc(d.label)}：${d.count} 个会话${d.cost ? '，' + fmtCost(d.cost) : ''}"><span class="bar-val">${d.count || ''}</span><div class="bar" style="height:${h}%"></div><span class="bar-lab">${esc(d.label)}</span></div>`; }).join('')}</div></div>
      <div class="insp-sec-title"><span>项目分布</span><span>${saved.length} 个会话</span></div>
      ${projects.length ? projects.map(p => `<div class="proj-usage-row"><span class="pu-name" title="${esc(p.path)}">${esc(p.name)}</span><span class="pu-bar"><i style="width:${Math.round(p.count / maxProj * 100)}%"></i></span><span class="pu-val">${p.count} 次 · ${fmtTokens(p.tokens)}</span></div>`).join('') : `<div class="insp-empty"><div class="ie-ic">${icon('clock', 19)}</div><b>还没有用量数据</b>完成第一段对话后，这里会出现你的成本、Token 与活跃度趋势。</div>`}
      <div class="mp-head" style="padding:12px 2px 0;text-transform:none;letter-spacing:0;font-weight:400;line-height:1.5">${icon('info', 12)} 仅统计在本应用中保存的会话；终端中原生的 Claude Code 会话不会计入这里。会话记录保存在 ${esc((state.paths || {}).appDir || '本机数据目录')}。</div>
    </div>
    <div class="modal-foot"><div class="foot-left">${icon('shield', 13)}本地统计 · 隐私优先</div><button class="btn btn-primary" data-action="modal-close">关闭</button></div>`;
  openModal({ className: 'wide', html });
}

/* ---------- Command palette (Ctrl+K) ---------- */
function insertSlashCommand(name) {
  const tab = activeTab(); const input = $('#composer-input'); if (!input) return;
  input.value = '/' + name + ' '; if (tab) tab.draft = input.value;
  autoResizeComposer(); updateComposerUI(); focusComposer();
}
function buildPaletteItems() {
  const tab = activeTab(); const items = [];
  const add = (group, ic, title, sub, kbd, run) => items.push({ group, icon: ic, title, sub: sub || '', kbd: kbd || '', run });
  add('操作', 'plus', '新建会话', '打开一个全新的对话', 'Ctrl N', () => startNewSession());
  if (tab) {
    if (isBusyTab(tab)) add('操作', 'stop', '停止生成', '中断当前正在运行的任务', 'Esc', () => stopGeneration());
    add('操作', 'git-branch', '分叉当前会话', '保留现有历史，开启一条全新的分支继续对话', 'Ctrl Shift F', () => forkCurrentSession());
    const pinnedNow = (state.settings.pinnedSessions || []).includes(tab.id);
    add('操作', 'star', pinnedNow ? '取消置顶当前会话' : '置顶当前会话', '把当前会话固定在侧边栏顶部', '', () => togglePinSession(tab.id));
    add('操作', 'pencil', '重命名当前会话', '给这段对话起一个更好记的名字', '', () => renameCurrentSession());
    add('操作', 'download', '导出当前会话为 Markdown', '保存到当前工作区', '', () => exportCurrentSession());
    add('操作', 'download', '导出当前会话为 JSON', '保存可移植的完整会话快照到当前工作区', 'Ctrl Shift E', () => exportCurrentSessionJson());
    add('操作', 'x', '关闭当前标签页', '', 'Ctrl W', () => closeActiveTab());
  }
  if (!state.focusMode) {
    add('操作', 'panel-left', state.settings.sidebarVisible !== false ? '隐藏侧边栏' : '显示侧边栏', '', 'Ctrl B', () => toggleSidebar());
    add('操作', 'panel-right', state.settings.inspectorVisible ? '隐藏右侧面板' : '显示右侧面板', '', 'Ctrl J', () => toggleInspector());
  }
  add('操作', 'maximize', state.focusMode ? '退出专注模式' : '进入专注模式', '暂时收起左右面板，把空间留给当前对话', '', () => toggleFocusMode());
  add('操作', 'folder-open', '切换工作区…', '浏览磁盘并打开项目文件夹', '', () => openWorkspacePicker({ onSelect: (p) => setWorkspace(p, true) }));
  const themeMeta = { dark: '深海', midnight: '暖纸', light: '黑曜石' };
  add('操作', 'moon', '切换到' + (themeMeta[state.settings.theme] || '深海') + '主题', '循环切换三套界面主题', '', () => cycleTheme());
  add('操作', 'zap', '查看本地用量统计', '成本、Tokens 与活跃度', '', () => openUsage());
  add('操作', 'archive', '打开回收站', '查看并恢复已归档的会话 · 不会删除任何数据', '', () => openArchiveModal());
  add('操作', 'copy', '复制诊断报告', '生成不含会话正文的运行状态摘要，便于提交问题反馈', '', () => copyDiagnosticsReport());
  add('操作', 'book', '编辑项目记忆 (CLAUDE.md)', '写入项目约定，Claude 在后续会话中自动读取', '', () => openMemoryEditor('project'));
  add('操作', 'home', '编辑用户全局记忆', '~/.claude/CLAUDE.md，对所有项目生效', '', () => openMemoryEditor('user'));
  add('操作', 'sliders', '打开设置', '外观、对话行为与快捷键', 'Ctrl ,', () => openSettings());
  add('操作', 'keyboard', '快捷键速查', '查看全部键盘快捷键', 'F1', () => openShortcuts());
  add('操作', 'search', '全局搜索会话内容', '在全部 Studio 会话与 Claude 终端记录中全文检索', 'Ctrl Shift K', () => openGlobalSearch());
  add('操作', 'book', '打开提示词库', '内置模板与你的常用提示词', 'Ctrl Shift P', () => openPromptVault());
  add('操作', 'terminal', state.terminal && state.terminal.open ? '收起内置终端' : '打开内置终端', '在工作区内直接运行 PowerShell（不经 Claude 审批）', 'Ctrl `', () => toggleTerminal());
  const curInput = ($('#composer-input') || {}).value || '';
  if (curInput.trim()) add('操作', 'plus', '把当前输入存为提示词', '将输入框内容保存到“我的提示词”', '', () => openPromptEditor({ title: '', category: '通用', content: curInput }));
  const allPrompts = [...(state.prompts || []).filter(p => p.hidden !== true), ...BUILTIN_PROMPTS];
  allPrompts.slice(0, 36).forEach(p => add('提示词库', 'book', '使用提示词：' + p.title, (p.category ? p.category + ' · ' : '') + truncate(String(p.content || '').replace(/\s+/g, ' '), 64), '', () => insertPromptText(p.content)));
  if (tab) {
    PERM_MODES.forEach(m => { if (tab.permissionMode !== m.id) add('权限模式', m.icon, '切换为「' + m.label + '」', m.desc, '', () => setPermissionMode(tab, m.id)); });
    (state.modelPicker || []).slice(0, 8).forEach(o => { if (tab.model !== o.model) add('模型', 'cpu', '切换模型：' + o.label, o.description || o.model, '', () => setModel(tab, o.model)); });
    EFFORT_LEVELS.forEach(o => { if ((tab.effort || 'default') !== o.id) add('思考强度', o.id === 'default' ? 'sparkles' : 'brain', '切换思考强度：' + o.long, o.desc, '', () => setEffort(tab, o.id)); });
    CONTEXT_LENGTHS.forEach(o => { if ((tab.contextLength || '') !== o.id) add('上下文长度', o.id === '' ? 'sparkles' : 'layers', '切换上下文长度：' + o.long, o.desc, '', () => setContextLength(tab, o.id)); });
    slashItems(tab).slice(0, 24).forEach(s => add('斜杠命令', s.icon, '/' + s.name, s.desc, '', () => insertSlashCommand(s.name)));
  }
  state.sessions.slice(0, 30).forEach(s => add('会话', s.source === 'claude' ? 'history' : 'message', s.title || '未命名会话', (s.cwd ? basename(s.cwd) + ' · ' : '') + fmtRel(s.updatedAt), '', () => openSession(s.id)));
  return items;
}

async function copyDiagnosticsReport() {
  try {
    const report = await hostCall('diagnostics', {});
    copyWithToast(JSON.stringify(report, null, 2), '诊断报告已复制');
  } catch (e) {
    toast('生成诊断报告失败：' + (e.message || e), 'error');
  }
}
function openPalette(prefill) {
  closePopovers();
  const host = $('#modal-root'); if (!host) return;
  const all = buildPaletteItems(); let filtered = []; let active = 0;
  host.innerHTML = `<div class="modal-backdrop" data-modal-backdrop="1"><div class="palette" role="dialog" aria-modal="true"><div class="palette-input">${icon('search', 18)}<input id="palette-q" type="text" spellcheck="false" autocomplete="off" placeholder="搜索操作、会话、模型或斜杠命令…" value="${esc(prefill || '')}"><kbd>Esc</kbd></div><div class="palette-list" id="palette-list"></div></div></div>`;
  state.modalOpen = { dismissible: true, onClose: () => { state.palette = null; } };
  state.palette = true;
  const input = $('#palette-q'), list = $('#palette-list');
  const closePalette = () => { if (state.modalOpen) closeModal(true); state.palette = null; };
  const filter = () => {
    const q = input.value.trim();
    if (!q) filtered = all.slice(0, 34);
    else filtered = all.map(it => ({ it, score: Math.max(fuzzyScore(q, it.title), fuzzyScore(q, it.sub) * 0.55, fuzzyScore(q, it.group) * 0.3) })).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 34).map(x => x.it);
    if (active >= filtered.length) active = 0;
  };
  const render = () => {
    let last = '';
    list.innerHTML = filtered.length ? filtered.map((it, i) => {
      let h = ''; if (it.group !== last) { last = it.group; h = `<div class="pal-group">${esc(it.group)}</div>`; }
      return h + `<div class="pal-item ${i === active ? 'active' : ''}" data-idx="${i}"><span class="pal-ic">${icon(it.icon, 15)}</span><span class="pal-main"><span class="pal-title">${esc(it.title)}</span>${it.sub ? `<span class="pal-sub">${esc(it.sub)}</span>` : ''}</span>${it.kbd ? `<span class="pal-kbd">${esc(it.kbd)}</span>` : ''}</div>`;
    }).join('') : `<div class="pal-empty">没有找到匹配的操作，换个关键词试试。</div>`;
    const act = list.querySelector('.pal-item.active'); if (act) { try { act.scrollIntoView({ block: 'nearest' }); } catch (e) {} }
  };
  const runItem = (idx) => {
    const it = filtered[idx]; if (!it) return;
    closePalette();
    setTimeout(() => { try { it.run(); } catch (e) { toast(String(e && e.message || e), 'error'); } }, 35);
  };
  input.addEventListener('input', () => { active = 0; filter(); render(); });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); if (filtered.length) { active = (active + 1) % filtered.length; render(); } }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (filtered.length) { active = (active - 1 + filtered.length) % filtered.length; render(); } }
    else if (e.key === 'Enter') { e.preventDefault(); runItem(active); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePalette(); }
  });
  list.addEventListener('click', (e) => { const row = e.target.closest('.pal-item'); if (row) runItem(parseInt(row.dataset.idx, 10)); });
  filter(); render();
  setTimeout(() => { input.focus(); const v = input.value; try { input.setSelectionRange(v.length, v.length); } catch (e) {} }, 30);
}
