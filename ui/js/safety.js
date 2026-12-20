/* v0.3 safety-first features: Recycle Bin (archived sessions) and the CLAUDE.md memory editor.
   Nothing in this module deletes data: archived sessions are restorable and memory saves keep backups. */
async function openArchiveModal() {
  let list = []; let err = '';
  try { const res = await hostCall('list_archived', {}); list = res.archived || []; } catch (e) { err = String(e && e.message || e); }
  const archiveDir = (state.paths || {}).archiveDir || '';
  let body;
  if (err) body = `<div class="insp-empty"><div class="ie-ic">${icon('alert', 19)}</div><b>无法读取回收站</b>${esc(err)}</div>`;
  else if (!list.length) body = `<div class="insp-empty"><div class="ie-ic">${icon('archive', 19)}</div><b>回收站是空的</b>归档的会话会出现在这里，随时可以一键恢复。<br>这里没有“永久删除”按钮，你的记录只会被收起，不会被丢弃。</div>`;
  else {
    const rows = list.map(a => {
      const studio = a.scope === 'studio';
      const badge = studio ? '<span class="archive-badge studio">Studio 副本</span>' : '<span class="archive-badge native">Claude 终端记录</span>';
      const bits = [badge];
      if (a.cwd) bits.push(esc(basename(a.cwd) || a.cwd));
      bits.push(a.archivedAt ? ('归档于 ' + fmtRel(a.archivedAt)) : '较早归档');
      return `<div class="archive-row"><div class="archive-ic">${icon(studio ? 'archive' : 'history', 16)}</div><div class="archive-main"><div class="archive-title">${esc(a.title || '未命名会话')}</div><div class="archive-meta">${bits.join('<span class="si-sep">·</span>')}</div></div><button class="btn btn-primary archive-restore-btn" data-action="archive-restore" data-id="${esc(a.id)}">${icon('undo', 13)}恢复</button></div>`;
    }).join('');
    body = `<div class="archive-list">${rows}</div>`;
  }
  const html = `${modalHeadHtml('回收站', '归档只是把会话从列表里收起来，不会删除对话、文件或 Claude 原始记录', 'archive', '', true)}
    <div class="modal-body">
      <div class="archive-safety">${icon('shield-check', 16)}<div><b>安全承诺</b> · 这里没有“永久删除”。Studio 副本保存在本机归档目录；Claude 终端记录仅做隐藏，<code>~/.claude</code> 下的原始转录从未被修改。</div></div>
      ${body}
    </div>
    <div class="modal-foot"><div class="foot-left">${icon('folder', 13)}<span class="ws-foot-path" title="${esc(archiveDir)}">${esc(archiveDir || '归档目录')}</span></div>${archiveDir ? `<button class="btn btn-ghost" data-action="open-archive-dir">${icon('external', 14)}打开归档目录</button>` : ''}<button class="btn btn-primary" data-action="modal-close">完成</button></div>`;
  openModal({ className: 'wide', html });
}

/* ---------- CLAUDE.md memory editor (project / user) ---------- */
function shortenMiddle(s, n) {
  s = String(s || ''); if (s.length <= n) return s;
  const head = Math.ceil((n - 1) / 2), tail = Math.floor((n - 1) / 2);
  return s.slice(0, head) + '…' + s.slice(-tail);
}
function memoryTemplateText() {
  return ['# 项目记忆', '', '## 项目概览', '- 项目名称：', '- 技术栈：', '', '## 常用命令', '- 安装依赖：', '- 开发运行：', '- 运行测试：', '', '## 代码约定', '- ', '', '## 注意事项', '- 修改前先阅读相关文件，避免破坏现有行为。', ''].join('\n');
}
async function openMemoryEditor(initialScope, cwdOverride) {
  const tab = activeTab(); const cwd = cwdOverride !== undefined ? cwdOverride : (tab ? tab.cwd : '');
  const scope = initialScope === 'user' ? 'user' : 'project';
  if (scope === 'project' && !cwd) { toast('请先选择工作区，再编辑项目 CLAUDE.md', 'warn'); return; }
  try {
    const data = await hostCall('read_memory', { scope, cwd });
    state.memoryEditor = { scope, cwd, data, content: data.content || '', original: data.content || '', dirty: false, backup: '' };
    renderMemoryEditor();
  } catch (e) { toast('读取记忆失败：' + (e && e.message || e), 'error'); }
}
function renderMemoryEditor() {
  const mem = state.memoryEditor; if (!mem) return;
  const d = mem.data || {}; const exists = !!d.exists; const path = d.path || '';
  const html = `${modalHeadHtml('CLAUDE.md 记忆编辑器', '让 Claude 在后续会话中记住项目约定、常用命令与注意事项', 'book', '', true)}
    <div class="modal-body">
      <div class="memory-scope-row"><div class="seg"><button class="${mem.scope === 'project' ? 'active' : ''}" data-memory-scope="project">${icon('folder', 13)}项目记忆 <span class="memory-path-hint">CLAUDE.md</span></button><button class="${mem.scope === 'user' ? 'active' : ''}" data-memory-scope="user">${icon('home', 13)}用户全局 <span class="memory-path-hint">~/.claude/CLAUDE.md</span></button></div><span class="memory-state" id="memory-state">${exists ? '已有文件' : '尚未创建 · 保存后自动创建'}</span></div>
      <div class="memory-path" title="${esc(path)}">${icon('file-text', 13)}<span>${esc(path)}</span></div>
      <textarea id="memory-text" class="memory-editor" spellcheck="false" placeholder="在这里编写 CLAUDE.md 内容…">${esc(mem.content)}</textarea>
      <div class="memory-foot-row"><span class="memory-note" id="memory-note">${icon('shield-check', 13)} 保存前会自动把原文件备份到数据目录的 backups/memory；内容为空时不会保存，避免误清空。</span><span class="memory-count" id="memory-count">${mem.content.length} 字符</span></div>
    </div>
    <div class="modal-foot"><div class="foot-left">${icon('book', 13)}Markdown · Ctrl+S 保存</div><button class="btn btn-ghost" data-memory-action="template">${icon('sparkles', 14)}插入模板</button><button class="btn btn-ghost" data-action="modal-close">关闭</button><button class="btn btn-primary" data-memory-action="save">${icon('check', 14)}保存 CLAUDE.md</button></div>`;
  openModal({
    className: 'wide', html,
    beforeClose: () => {
      const draft = mem.draft !== undefined ? mem.draft : mem.content;
      if (draft === mem.original) return true;
      mem.draft = draft; confirmLeaveMemoryEditor(mem); return false;
    },
    onClose: () => {
      if (state._memSwitching) { state._memSwitching = false; return; }
      state.memoryEditor = null;
    },
    onMount: (box) => bindMemoryEditor(box, mem),
  });
}
function confirmLeaveMemoryEditor(mem) {
  const draft = mem.draft !== undefined ? mem.draft : mem.content;
  confirmDialog({ title: '放弃未保存的修改？', messageHtml: 'CLAUDE.md 里还有未保存的修改。<br><b>磁盘上的文件不会被改动，已保存的内容保持不变。</b>', confirmLabel: '放弃修改并关闭', cancelLabel: '继续编辑', iconName: 'alert' }).then(ok => {
    if (ok) { mem.draft = mem.original; state.memoryEditor = null; }
    else { mem.content = draft; mem.draft = draft; state.memoryEditor = mem; renderMemoryEditor(); }
  });
}

function bindMemoryEditor(box, mem) {
  const ta = box.querySelector('#memory-text'), count = box.querySelector('#memory-count'), stateEl = box.querySelector('#memory-state'), note = box.querySelector('#memory-note'), saveBtn = box.querySelector('[data-memory-action="save"]');
  mem.draft = ta.value;
  const refreshDirty = () => {
    mem.dirty = ta.value !== mem.original;
    count.textContent = ta.value.length + ' 字符';
    stateEl.textContent = mem.dirty ? '有未保存的修改' : (mem.original ? '已保存 · 与磁盘一致' : '尚未创建 · 保存后自动创建');
    stateEl.classList.toggle('dirty', mem.dirty);
  };
  const doSave = async () => {
    mem.content = ta.value;
    if (!mem.content.trim()) { toast('内容为空：为防止误清空 CLAUDE.md，本次未保存', 'warn', { duration: 3000 }); ta.focus(); return; }
    saveBtn.disabled = true;
    try {
      const res = await hostCall('save_memory', { scope: mem.scope, cwd: mem.cwd, content: mem.content });
      mem.original = mem.content; mem.draft = mem.content; mem.dirty = false; mem.backup = res.backup || '';
      mem.data = Object.assign({}, mem.data || {}, { exists: true, path: res.path, size: res.bytes, modified: Date.now() });
      refreshDirty();
      if (res.backup) note.innerHTML = `${icon('shield-check', 13)} 已保存 ${res.lines} 行。原文件已备份：<code title="${esc(res.backup)}">${esc(shortenMiddle(res.backup, 54))}</code>`;
      else note.innerHTML = `${icon('shield-check', 13)} 已创建并保存 ${res.lines} 行。下次保存前会自动备份旧版本。`;
      toast(res.backup ? '已保存 CLAUDE.md（原文件已备份）' : '已创建并保存 CLAUDE.md', 'ok', { duration: 3400, action: res.backup ? { label: '打开备份目录', fn: () => hostCall('open_path', { path: (state.paths || {}).backupsDir || '' }).catch(() => {}) } : undefined });
    } catch (e) { toast('保存失败：' + (e && e.message || e), 'error', { duration: 5200 }); }
    finally { saveBtn.disabled = false; }
  };
  ta.addEventListener('input', () => { mem.content = ta.value; mem.draft = ta.value; refreshDirty(); });
  ta.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 's') { e.preventDefault(); e.stopPropagation(); doSave(); } });
  saveBtn.addEventListener('click', doSave);
  const tplBtn = box.querySelector('[data-memory-action="template"]');
  tplBtn.addEventListener('click', () => {
    if (ta.value.trim() !== '') { toast('编辑器已有内容：模板只会在空白编辑器中插入，避免覆盖你的草稿', 'info', { duration: 2600 }); ta.focus(); return; }
    ta.value = memoryTemplateText(); mem.content = ta.value; refreshDirty(); ta.focus();
    try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch (e) {}
    toast('已插入模板，按需修改后点击“保存 CLAUDE.md”', 'info', { duration: 2400 });
  });
  box.querySelectorAll('[data-memory-scope]').forEach(btn => btn.addEventListener('click', async () => {
    const next = btn.dataset.memoryScope; if (next === mem.scope) return;
    const dirty = ta.value !== mem.original;
    if (dirty) {
      state._memSwitching = true; mem.content = ta.value; mem.draft = ta.value;
      const ok = await confirmDialog({ title: '切换记忆作用域？', messageHtml: '当前有未保存的修改，切换后将丢弃这些修改。<br><b>磁盘上的 CLAUDE.md 文件不会被改动。</b>', confirmLabel: '丢弃修改并切换', cancelLabel: '继续编辑', iconName: 'alert' });
      if (!ok) { state._memSwitching = false; renderMemoryEditor(); return; }
      state.memoryEditor = null;
    }
    await openMemoryEditor(next, mem.cwd);
  }));
  refreshDirty(); ta.focus();
  try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch (e) {}
}
