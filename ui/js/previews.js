/* File preview, Git diff preview, workspace file picker and Markdown export. */
function langForPath(path) { const b = basename(path).toLowerCase(); if (b === 'dockerfile') return 'dockerfile'; if (b === 'makefile') return 'makefile'; return langFromExt(extOf(path)); }
function winJoin(root, rel) { let s = String(root || ''); while (s.length > 1 && (s.endsWith('/') || s.endsWith(BS))) s = s.slice(0, -1); return s + BS + String(rel || '').split('/').join(BS); }
function openPathInExplorer(path) { hostCall('open_path', { path }).catch(e => toast('无法打开资源管理器：' + (e.message || e), 'error')); }
async function openFilePreview(path) {
  let f;
  try { f = await hostCall('read_file', { path }); } catch (e) { toast('无法打开文件：' + (e.message || e), 'error'); return; }
  state._previewContent = f.content || '';
  const head = `<div class="preview-head"><div class="preview-ic">${icon(f.binary ? 'file' : fileIconFor(f.name), 16)}</div><div style="min-width:0;flex:1"><div class="preview-name">${esc(f.name)}${f.truncated ? ' <span class="muted" style="font-weight:400;font-size:11px">（已截断）</span>' : ''}</div><div class="preview-path" title="${esc(f.path)}">${esc(f.path)}</div></div><div class="preview-actions">${f.binary ? '' : `<button class="pv-btn" data-action="preview-copy">${icon('copy', 13)}复制</button><button class="pv-btn" data-action="preview-attach" data-path="${esc(f.path)}">${icon('paperclip', 13)}引用到对话</button>`}<button class="pv-btn" data-action="open-in-explorer" data-path="${esc(f.path)}">${icon('external', 13)}资源管理器</button><button class="modal-x" data-action="modal-close" title="关闭 (Esc)">${icon('x', 16)}</button></div></div>`;
  let body;
  if (f.binary) body = `<div class="preview-binary">${icon('file', 42)}<div>这是一个二进制文件（${fmtSize(f.size)}），无法以文本方式预览。</div><button class="btn btn-ghost" data-action="open-in-explorer" data-path="${esc(f.path)}">${icon('external', 14)}在资源管理器中显示</button></div>`;
  else {
    let content = f.content || ''; let note = '';
    const lines = content.split('\n');
    if (lines.length > 2600) { content = lines.slice(0, 2600).join('\n'); note = `<div class="tool-note" style="padding:8px 16px;border-bottom:1px solid var(--code-border)">${icon('info', 13)}文件较长，仅预览前 2,600 行（共 ${fmtFull(lines.length)} 行）。</div>`; }
    const lang = langForPath(f.path); const hi = highlightCode(content, lang);
    const gutter = content.split('\n').map((_, i) => `<div>${i + 1}</div>`).join('');
    body = `${note}<div class="code-view"><div class="gutter">${gutter}</div><pre><code class="${hi != null ? 'hljs' : ''}">${hi != null ? hi : esc(content)}</code></pre></div>`;
  }
  openModal({ className: 'preview-modal', html: `${head}<div class="preview-body">${body}</div>` });
}
function diffPreviewLines(res, untracked) {
  if (untracked) { const lines = String(res.content || '').split('\n'); return lines.map((s) => ({ t: 'add', s, sign: '+' })); }
  const raw = String(res.diff || '').split('\n'); const out = [];
  for (const s of raw) {
    if (s.startsWith('@@')) out.push({ t: 'hunk', s, sign: ' ' });
    else if (s.startsWith('+++') || s.startsWith('---') || s.startsWith('diff ') || s.startsWith('index ') || s.startsWith('new file') || s.startsWith('deleted file') || s.startsWith('similarity') || s.startsWith('rename ') || s.charAt(0) === BS) out.push({ t: 'meta', s, sign: ' ' });
    else if (s.startsWith('+')) out.push({ t: 'add', s: s.slice(1), sign: '+' });
    else if (s.startsWith('-')) out.push({ t: 'minus', s: s.slice(1), sign: '−' });
    else out.push({ t: 'ctx', s, sign: ' ' });
  }
  return out;
}
async function openGitPreview(root, relPath, untracked) {
  let res;
  try { res = await hostCall('git_diff', { root, path: relPath, untracked: !!untracked }); } catch (e) { toast('无法读取差异：' + (e.message || e), 'error'); return; }
  const full = winJoin(root, relPath);
  let rows = diffPreviewLines(res, untracked);
  let raw = untracked ? String(res.content || '') : String(res.diff || '');
  state._previewContent = raw;
  const shown = rows.slice(0, 3000); let bodyHtml = '';
  if (!raw.trim()) bodyHtml = `<div class="preview-binary">${icon('git-branch', 38)}<div>没有可显示的文本差异（可能是二进制文件，或改动已被撤销）。</div></div>`;
  else bodyHtml = `<div class="diff-preview">${shown.map(r => `<div class="dp-line ${r.t}"><span class="dp-sign">${r.sign}</span><span>${esc(r.s) || ' '}</span></div>`).join('')}${rows.length > 3000 ? `<div class="dp-line meta"><span class="dp-sign"> </span><span>… 其余 ${rows.length - 3000} 行未展开</span></div>` : ''}</div>`;
  const head = `<div class="preview-head"><div class="preview-ic">${icon('git-branch', 16)}</div><div style="min-width:0;flex:1"><div class="preview-name">${esc(basename(relPath))} <span class="si-origin" style="margin-left:4px">${untracked ? '新文件' : '工作区差异'}</span></div><div class="preview-path" title="${esc(full)}">${esc(relPath)}</div></div><div class="preview-actions"><button class="pv-btn" data-action="preview-copy">${icon('copy', 13)}复制差异</button><button class="pv-btn" data-action="preview-open-file" data-path="${esc(full)}">${icon('eye', 13)}查看文件</button><button class="pv-btn" data-action="open-in-explorer" data-path="${esc(full)}">${icon('external', 13)}资源管理器</button><button class="modal-x" data-action="modal-close" title="关闭 (Esc)">${icon('x', 16)}</button></div></div>`;
  openModal({ className: 'preview-modal', html: `${head}<div class="preview-body">${bodyHtml}</div>` });
}

/* Workspace file picker (used for attaching files to a prompt). */
async function openFilePicker(opts) {
  opts = opts || {}; const tab = activeTab(); const cwd = opts.cwd || (tab && tab.cwd) || state.workspace;
  if (!cwd) { toast('请先选择工作区，再引用文件', 'warn'); return; }
  openModal({
    html: `${modalHeadHtml(opts.title || '引用工作区文件', '选择文件后会添加到输入框的附件中，随下一条消息一起发送给 Claude', 'paperclip', '', true)}<div class="modal-body" style="padding-top:2px"><div class="field" style="margin-bottom:8px"><input type="text" id="fp-q" placeholder="输入文件名搜索，例如 app.ts…" autocomplete="off" spellcheck="false"></div><div id="fp-list" style="max-height:320px;overflow-y:auto;margin:0 -4px"></div></div><div class="modal-foot"><div class="foot-left">${icon('folder', 13)}<span class="ws-foot-path">${esc(basename(cwd))}</span></div><button class="btn btn-ghost" data-action="modal-close">取消</button></div>`,
    onMount: (box) => {
      const q = box.querySelector('#fp-q'), list = box.querySelector('#fp-list'); let seq = 0, current = [], timer = null;
      const pick = (f) => { if (!f) return; closeModal(true); if (opts.onPick) opts.onPick(f); else addAttachmentFromPath(f.path); };
      const render = () => {
        if (!current.length) { list.innerHTML = `<div class="mp-empty">${q.value.trim() ? '没有找到匹配的文件，换个关键词试试。' : '输入关键词搜索工作区里的文件'}</div>`; return; }
        list.innerHTML = current.map((f, i) => `<button class="pop-item" data-idx="${i}" style="width:100%"><span class="pi-ic">${icon(fileIconFor(f.name), 15)}</span><span class="pi-main"><span class="pi-title">${esc(f.name)}</span><span class="pi-sub">${esc(f.rel || basename(dirname(f.path)) + ' / ' + f.name)}</span></span><span class="pi-check" style="opacity:.55">${icon('plus', 14)}</span></button>`).join('');
      };
      const load = async () => {
        const my = ++seq;
        try {
          let res;
          if (q.value.trim()) res = await hostCall('search_files', { cwd, query: q.value.trim(), limit: 40 });
          else { const r = await hostCall('list_dir_entries', { path: cwd }); res = { files: (r.entries || []).filter(e => !e.isDir).map(e => ({ name: e.name, rel: e.name, path: e.path })) }; }
          if (my !== seq) return; current = res.files || []; render();
        } catch (e) { if (my !== seq) return; current = []; list.innerHTML = `<div class="mp-empty">${esc(String(e && e.message || e))}</div>`; }
      };
      q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(load, 150); });
      q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (current[0]) pick(current[0]); } });
      list.addEventListener('click', (e) => { const row = e.target.closest('.pop-item'); if (row && current[+row.dataset.idx]) pick(current[+row.dataset.idx]); });
      load(); setTimeout(() => q.focus(), 40);
    },
  });
}

/* Human-friendly Markdown transcript used by "export session". */
function buildSessionMarkdown(tab) {
  const F = String.fromCharCode(96, 96, 96);
  const L = [`# ${tab.title || 'Claude Code 会话'}`, '', `- 工作区：${F}${tab.cwd || '—'}${F}`, `- 模型：${tabModelLabel(tab)}`, `- 权限模式：${permModeInfo(tab.permissionMode).label}`, `- 导出时间：${new Date().toLocaleString('zh-CN')}`, `- 累计成本：${fmtSessionCost(tab.usage)} · ${tab.usage.turns || 0} 轮`, '', '---', ''];
  for (const it of tab.items) {
    if (it.kind === 'user') {
      L.push('## 用户', '', it.text || '', '');
      if (it.atts && it.atts.length) L.push(...it.atts.map(a => `> 附件：${F}${a.path}${F}`), '');
    } else if (it.kind === 'assistant') {
      L.push('## Claude', '', it.text || '', '');
    } else if (it.kind === 'thinking') {
      if (it.text) L.push('<details>', '<summary>思考过程</summary>', '', it.text.slice(0, 3000), '', '</details>', '');
    } else if (it.kind === 'tool') {
      const d = describeTool(it); L.push(`### 工具 · ${d.label}：${d.title}`, '');
      if (it.name === 'Bash' && it.input && it.input.command) L.push(F + 'bash', String(it.input.command), F, '');
      else if ((it.name === 'Edit' || it.name === 'MultiEdit') && it.input) {
        const rows = it.name === 'MultiEdit' && Array.isArray(it.input.edits) ? it.input.edits.flatMap(e => lineDiffRows(e.old_string, e.new_string)) : lineDiffRows(it.input.old_string || '', it.input.new_string || '');
        if (rows.length) L.push(F + 'diff', ...rows.map(r => (r.t === 'plus' ? '+' : r.t === 'minus' ? '-' : ' ') + r.s), F, '');
      }
      if (it.result) { const r = clamp(it.result, 4000); L.push('**输出**', '', F, r.text.split(F).join('` ` `'), F, ''); } else L.push('');
    } else if (it.kind === 'turn') {
      if (it.ok) L.push(`*✓ 已完成 · ${it.turns || 1} 步 · ${fmtDuration(it.durationMs || 0)} · ${fmtCost(it.cost || 0)}*`, '');
      else L.push(`*${it.stopped ? '已停止生成' : (it.text || '本轮出错')}*`, '');
    } else if (it.kind === 'system') {
      L.push(`> ${it.tone === 'error' ? '错误' : '提示'}：${it.text}${it.detail ? ' — ' + it.detail.split('\n').slice(0, 4).join(' ') : ''}`, '');
    }
  }
  return L.join('\n');
}
