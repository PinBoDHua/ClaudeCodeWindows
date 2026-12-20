/* v0.4 Prompt Vault: built-in + local user prompts. Prompts are never deleted; users can hide/restore them. */
const PROMPT_CATEGORIES = ['通用', '审查', '调试', '测试', '理解', '安全', '重构', '性能', '协作'];
const BUILTIN_PROMPTS = [
  { id: 'builtin-review', title: '严格代码审查', category: '审查', builtin: true, content: '请对当前工作区的改动做一次严格的代码审查：先查看 git diff 与相关上下文，再按正确性、边界情况、安全性、性能与可维护性逐项检查。按严重程度列出问题，说明原因并给出具体的修改建议；先不要直接改代码。' },
  { id: 'builtin-bug', title: '定位并修复 Bug', category: '调试', builtin: true, content: '请帮我定位并修复一个问题：先用最小步骤复现或从报错/相关代码中找到根因，再给出最小修复方案，补充回归测试并实际运行验证。修复前先说明你的判断依据。' },
  { id: 'builtin-tests', title: '补齐自动化测试', category: '测试', builtin: true, content: '请为这个项目里最关键的模块补充自动化测试：先说明测试策略与要覆盖的边界情况，再实现测试并运行验证。不要为了覆盖率写没有意义的断言。' },
  { id: 'builtin-explain', title: '读懂这个代码库', category: '理解', builtin: true, content: '请快速梳理当前项目：阅读 README 与关键配置文件，总结技术栈、目录结构、核心模块、数据流和本地运行方式，并用一个简明的结构图帮助我建立整体认知。' },
  { id: 'builtin-security', title: '安全审计', category: '安全', builtin: true, content: '请对这个项目做一次安全审计：重点检查输入验证、认证与授权、命令/脚本执行、文件路径处理、密钥与敏感信息泄露、依赖风险。按风险等级列出发现、攻击路径与修复建议。' },
  { id: 'builtin-refactor', title: '重构与简化', category: '重构', builtin: true, content: '请审视最近改动或指定模块的代码，找出重复、过度复杂或难以测试的部分，在不改变外部行为的前提下进行小步重构，并运行现有测试确认没有回归。' },
  { id: 'builtin-perf', title: '性能分析与优化', category: '性能', builtin: true, content: '请分析这个项目或指定功能的性能瓶颈：先测量或定位热点，再给出有数据支撑的优化方案，实施最值得做的改动，并对比优化前后的结果。' },
  { id: 'builtin-commit', title: '写一份清晰的提交信息', category: '协作', builtin: true, content: '请查看当前工作区的改动，按 Conventional Commits 风格起草一份清晰的提交信息：第一行简明概括，正文说明动机与主要变化，并列出需要提醒审查者注意的点。先不要执行 git commit。' },
  { id: 'builtin-docs', title: '更新项目文档', category: '协作', builtin: true, content: '请根据当前实现更新相关文档（README、使用说明或注释），确保安装、运行、配置和示例与实际行为一致，删除已经过时的描述前先确认没有其他引用。' },
  { id: 'builtin-claudemd', title: '起草 CLAUDE.md 项目记忆', category: '协作', builtin: true, content: '请根据当前项目生成一份简洁实用的 CLAUDE.md 草稿：包含项目概览、技术栈、常用命令（安装/运行/测试）、代码约定和容易踩坑的注意事项。先以建议形式给出内容，不要直接写入文件。' },
  { id: 'builtin-release', title: '发布前检查清单', category: '审查', builtin: true, content: '请为这次发布做一次检查：运行测试与构建，检查未提交改动、调试残留、配置与依赖风险、文档是否同步，并给出是否可以发布的结论和剩余风险清单。' },
];
function promptById(id) {
  const custom = (state.prompts || []).find(p => p.id === id); if (custom) return custom;
  return BUILTIN_PROMPTS.find(p => p.id === id) || null;
}
function insertPromptText(text) {
  const tab = activeTab(); const input = $('#composer-input'); if (!input) { toast('输入框尚未就绪', 'warn'); return; }
  const add = String(text || '').trim(); if (!add) return;
  const existing = input.value.trim();
  input.value = existing ? (input.value.replace(/\s+$/, '') + '\n\n' + add) : add;
  if (tab) tab.draft = input.value;
  closeMentionPopup(); closeSlashPopup(); autoResizeComposer(); updateComposerUI(); focusComposer();
  try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) {}
  toast('已填入提示词，可直接发送或按需修改', 'ok', { duration: 1900 });
}

function upsertPrompt(p) {
  if (!p || !p.id) return;
  const list = (state.prompts || []).filter(x => x.id !== p.id); list.push(p);
  list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)); state.prompts = list;
}
function vaultMatches(p, q, cat) {
  if (cat && (p.category || '通用') !== cat) return false;
  if (!q) return true;
  const hay = ((p.title || '') + ' ' + (p.category || '') + ' ' + (p.content || '')).toLowerCase();
  const terms = String(q).trim().toLowerCase().split(' ').filter(Boolean);
  return terms.every(t => hay.includes(t));
}
function vaultCardHtml(p, builtin) {
  const isHidden = !builtin && p.hidden === true; const cat = esc(p.category || '通用');
  const preview = esc(truncate(String(p.content || '').replace(/\s+/g, ' '), 170));
  let actions = '';
  if (isHidden) actions = `<button class="vault-btn primary" data-vault-action="restore" data-id="${esc(p.id)}">${icon('undo', 12)}恢复显示</button><button class="vault-btn" data-vault-action="edit" data-id="${esc(p.id)}">${icon('pencil', 12)}编辑</button>`;
  else if (builtin) actions = `<button class="vault-btn primary" data-vault-action="use" data-id="${esc(p.id)}">${icon('corner-down-left', 12)}使用</button><button class="vault-btn" data-vault-action="use-edit" data-id="${esc(p.id)}">${icon('copy', 12)}复制为新提示词</button>`;
  else actions = `<button class="vault-btn primary" data-vault-action="use" data-id="${esc(p.id)}">${icon('corner-down-left', 12)}使用</button><button class="vault-btn" data-vault-action="edit" data-id="${esc(p.id)}">${icon('pencil', 12)}编辑</button><button class="vault-btn" data-vault-action="hide" data-id="${esc(p.id)}">${icon('eye-off', 12)}隐藏</button>`;
  return `<div class="vault-card ${isHidden ? 'is-hidden' : ''}"><div class="vault-card-top"><span class="vault-cat">${cat}</span><span class="vault-title">${esc(p.title)}</span><span class="vault-badge ${builtin ? '' : 'custom'}">${builtin ? '内置' : '我的'}</span>${isHidden ? '<span class="vault-badge hiddenb">已隐藏</span>' : ''}</div><div class="vault-preview">${preview}</div><div class="vault-actions">${actions}</div></div>`;
}
function renderVaultList() {
  const v = state.vault || { query: '', category: '', showHidden: false };
  const catsEl = $('#pv-cats'), listEl = $('#pv-list'); if (!catsEl || !listEl) return;
  const customAll = (state.prompts || []).slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const cats = Array.from(new Set(['全部', ...PROMPT_CATEGORIES, ...customAll.map(p => p.category || '通用')]));
  catsEl.innerHTML = cats.map(c => `<button class="vault-chip ${(((v.category || '') === '' && c === '全部') || v.category === c) ? 'active' : ''}" data-vault-cat="${c === '全部' ? '' : esc(c)}">${esc(c)}</button>`).join('');
  const q = v.query || '';
  const custom = customAll.filter(p => v.showHidden || p.hidden !== true).filter(p => vaultMatches(p, q, v.category));
  const builtins = BUILTIN_PROMPTS.filter(p => vaultMatches(p, q, v.category));
  let html = '';
  if (custom.length) html += `<div class="vault-sec-title"><span>我的提示词</span><span>${custom.length}</span></div>` + custom.map(p => vaultCardHtml(p, false)).join('');
  else if (!q && !v.category) html += `<div class="vault-empty-custom">${icon('sparkles', 15)}<span>还没有自己的提示词。点击右上角“新建提示词”，把常用指令存下来随时复用；隐藏的提示词也会一直保留在这里。</span></div>`;
  if (builtins.length) html += `<div class="vault-sec-title"><span>内置模板</span><span>${builtins.length}</span></div>` + builtins.map(p => vaultCardHtml(p, true)).join('');
  if (!custom.length && !builtins.length) html = `<div class="gs-empty">${icon('book', 26)}<b>没有找到匹配的提示词</b><span>换个关键词或切换分类试试。</span></div>`;
  listEl.innerHTML = html;
}
function openPromptVault(opts) {
  opts = opts || {}; const prev = state.vault || {};
  state.vault = { query: opts.query !== undefined ? opts.query : (prev.query || ''), category: opts.category !== undefined ? opts.category : (prev.category || ''), showHidden: opts.showHidden !== undefined ? !!opts.showHidden : !!prev.showHidden };
  const v = state.vault;
  const html = `${modalHeadHtml('提示词库', '内置模板 + 你的常用提示词；全部保存在本机，不会上传', 'book', '', true)}
    <div class="modal-body vault-body">
      <div class="vault-toolbar"><div class="vault-search">${icon('search', 14)}<input id="pv-q" type="text" spellcheck="false" autocomplete="off" placeholder="搜索标题、分类或内容…" value="${esc(v.query)}"></div><button class="btn btn-ghost" data-vault-action="new">${icon('plus', 14)}新建提示词</button><button class="btn btn-ghost" id="pv-hidden-toggle" data-vault-action="toggle-hidden">${icon(v.showHidden ? 'eye-off' : 'eye', 14)}${v.showHidden ? '不显示已隐藏' : '查看已隐藏'}</button></div>
      <div class="vault-cats" id="pv-cats"></div>
      <div class="vault-list" id="pv-list"></div>
    </div>
    <div class="modal-foot"><div class="foot-left">${icon('shield-check', 13)}隐藏的提示词仍保留在本机，可随时恢复；这里没有永久删除</div><button class="btn btn-primary" data-action="modal-close">完成</button></div>`;
  openModal({
    className: 'wide', html,
    onMount: (box) => {
      const q = box.querySelector('#pv-q'); q.addEventListener('input', () => { state.vault.query = q.value; renderVaultList(); });
      box.addEventListener('click', async (e) => {
        const cat = e.target.closest('[data-vault-cat]'); if (cat) { state.vault.category = cat.dataset.vaultCat || ''; renderVaultList(); return; }
        const btn = e.target.closest('[data-vault-action]'); if (!btn) return;
        const act = btn.dataset.vaultAction; const id = btn.dataset.id || '';
        if (act === 'new') { openPromptEditor(null); return; }
        if (act === 'toggle-hidden') { state.vault.showHidden = !state.vault.showHidden; const tb = box.querySelector('#pv-hidden-toggle'); if (tb) tb.innerHTML = `${icon(state.vault.showHidden ? 'eye-off' : 'eye', 14)}${state.vault.showHidden ? '不显示已隐藏' : '查看已隐藏'}`; renderVaultList(); return; }
        const p = promptById(id); if (!p) return;
        if (act === 'use') { closeModal(true); insertPromptText(p.content); return; }
        if (act === 'use-edit') { openPromptEditor({ title: p.title, category: p.category, content: p.content, builtin: true }); return; }
        if (act === 'edit') { openPromptEditor(p); return; }
        if (act === 'hide') { try { const res = await hostCall('set_prompt_hidden', { id, hidden: true }); upsertPrompt(res); renderVaultList(); toast('已隐藏提示词（仍保留在本机，可随时恢复）', 'ok', { duration: 2300 }); } catch (err) { toast('隐藏失败：' + (err.message || err), 'error'); } return; }
        if (act === 'restore') { try { const res = await hostCall('set_prompt_hidden', { id, hidden: false }); upsertPrompt(res); renderVaultList(); toast('已恢复显示提示词', 'ok', { duration: 1800 }); } catch (err) { toast('恢复失败：' + (err.message || err), 'error'); } return; }
      });
      renderVaultList();
    },
  });
}

function openPromptEditor(prompt, baseline) {
  const back = state.vault ? { query: state.vault.query, category: state.vault.category, showHidden: state.vault.showHidden } : {};
  const isBuiltinCopy = !!(prompt && prompt.builtin);
  const existing = (prompt && !isBuiltinCopy && prompt.id) ? ((state.prompts || []).find(p => p.id === prompt.id) || null) : null;
  const draft = { id: existing ? existing.id : ('p-' + uid()), title: (prompt && prompt.title) || '', category: (prompt && prompt.category) || '通用', content: (prompt && prompt.content) || '' };
  const customCats = Array.from(new Set([...PROMPT_CATEGORIES, ...(state.prompts || []).map(p => p.category || '通用'), draft.category]));
  const catSelect = selectFieldHtml({ id: 'vault-category', inputId: 'pv-cat', title: '分类', options: customCats.map(c => ({ value: c, label: c })), value: draft.category, className: 'dd-block', align: 'left', matchWidth: true });
  const editorTitle = existing ? '编辑提示词' : (isBuiltinCopy ? '复制为新提示词' : '新建提示词');
  const baseSaved = existing ? { title: existing.title || '', category: existing.category || '通用', content: existing.content || '' } : null;
  const html = `${modalHeadHtml(editorTitle, '保存后会出现在“我的提示词”中；提示词只保存在本机', 'book', '', true)}
    <div class="modal-body">
      <div class="field"><label>标题</label><input type="text" id="pv-title" maxlength="80" value="${esc(draft.title)}" placeholder="例如：发布前检查" autocomplete="off"></div>
      <div class="field"><label>分类</label>${catSelect}</div>
      <div class="field"><label>提示词内容</label><textarea id="pv-content" class="vault-editor" placeholder="写下你希望 Claude 执行的内容…">${esc(draft.content)}</textarea><div class="hint">写清楚目标、约束与期望的输出形式，效果会更稳定。保存后可以在命令面板中直接搜索并使用。</div></div>
    </div>
    <div class="modal-foot"><div class="foot-left">${icon('book', 13)}Ctrl+S 保存 · 最多 20,000 字符</div><button class="btn btn-ghost" id="pv-cancel">取消</button><button class="btn btn-primary" id="pv-save">${icon('check', 14)}保存提示词</button></div>`;
  openModal({
    className: 'wide', html,
    beforeClose: () => (state._promptEditorGuard ? state._promptEditorGuard() : true),
    onClose: () => { state._promptEditorGuard = null; },
    onMount: (box) => {
      const t = box.querySelector('#pv-title'), c = box.querySelector('#pv-cat'), ct = box.querySelector('#pv-content'), sv = box.querySelector('#pv-save'), cn = box.querySelector('#pv-cancel');
      const init = baseline ? { title: baseline.title || '', category: baseline.category || '通用', content: baseline.content || '' } : (baseSaved || { title: draft.title, category: draft.category || '通用', content: draft.content });
      const current = () => ({ title: t.value, category: c.value, content: ct.value });
      const isDirty = () => { const cur = current(); return cur.title !== init.title || cur.category !== init.category || cur.content !== init.content; };
      const reopenWithDraft = (cur) => {
        const base = baseSaved || { title: '', category: '通用', content: '' };
        const p = existing ? { id: existing.id, title: cur.title, category: cur.category, content: cur.content, builtin: false } : { title: cur.title, category: cur.category, content: cur.content };
        openPromptEditor(p, base);
      };
      const leave = (toVault) => {
        if (!isDirty()) { if (toVault) openPromptVault(back); else closeModal(); return; }
        const cur = current();
        confirmDialog({ title: '放弃未保存的提示词？', messageHtml: '当前提示词有未保存的修改。<br><b>已保存的提示词与内置模板都不会被改动。</b>', confirmLabel: '放弃修改', cancelLabel: '继续编辑', iconName: 'alert' }).then(ok => {
          if (ok) { if (toVault) openPromptVault(back); return; }
          reopenWithDraft(cur);
        });
      };
      state._promptEditorGuard = () => { if (!isDirty()) return true; leave(false); return false; };
      const doSave = async () => {
        const title = t.value.trim(), content = ct.value.trim();
        if (!title) { toast('请填写提示词标题', 'warn'); t.focus(); return; }
        if (!content) { toast('请填写提示词内容', 'warn'); ct.focus(); return; }
        if (content.length > 20000) { toast('提示词内容过长（最多 20,000 个字符）', 'warn'); ct.focus(); return; }
        sv.disabled = true; const now = Date.now();
        const obj = { id: draft.id, title, category: c.value || '通用', content, hidden: existing ? existing.hidden === true : false, builtin: false, createdAt: existing ? (existing.createdAt || now) : now, updatedAt: now };
        try {
          const saved = await hostCall('save_prompt', { prompt: obj }); upsertPrompt(saved);
          toast(existing ? '已保存提示词修改' : '已添加到我的提示词', 'ok', { duration: 2300 });
          openPromptVault(Object.assign({}, back, { category: '' }));
        } catch (e) { toast('保存失败：' + (e.message || e), 'error', { duration: 4400 }); sv.disabled = false; }
      };
      sv.addEventListener('click', doSave); cn.addEventListener('click', () => leave(true));
      box.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 's') { e.preventDefault(); e.stopPropagation(); doSave(); } });
      setTimeout(() => { if (!t.value) t.focus(); else ct.focus(); }, 40);
    },
  });
}
