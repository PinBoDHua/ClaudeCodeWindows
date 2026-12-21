/* Popovers, custom selects, modal framework, permission dialogs, workspace picker, settings, usage and command palette. */
const POPOVER_TRIGGER_SEL = '[data-action="project-menu"],[data-action="mode-menu"],[data-action="model-menu"],[data-action="effort-menu"],[data-action="context-menu"],[data-action="select-open"]';
let _popCleanup = null;
function closePopovers() {
  if (_popCleanup) { try { _popCleanup(); } catch (e) {} _popCleanup = null; }
  const host = $('#popover-root'); if (host) host.innerHTML = '';
  const anchor = state.popover && state.popover.anchor;
  if (anchor && anchor.setAttribute) anchor.setAttribute('aria-expanded', 'false');
  state.popover = null;
}
function placePopover(pop, anchor, opts) {
  opts = opts || {};
  const r = anchor.getBoundingClientRect();
  const vw = window.innerWidth, vh = window.innerHeight, edge = 8, gap = opts.gap == null ? 6 : opts.gap, maxH = 400;
  pop.style.width = ''; pop.style.minWidth = ''; pop.style.maxWidth = ''; pop.style.maxHeight = '';
  if (opts.matchWidth) {
    const w = Math.max(1, Math.min(Math.round(r.width), vw - edge * 2));
    pop.style.width = w + 'px'; pop.style.minWidth = w + 'px'; pop.style.maxWidth = w + 'px';
  } else {
    if (opts.width) pop.style.width = Math.round(opts.width) + 'px';
    if (opts.minWidth) pop.style.minWidth = Math.round(opts.minWidth) + 'px';
    if (opts.maxWidth) pop.style.maxWidth = Math.round(opts.maxWidth) + 'px';
  }
  const pw = pop.offsetWidth;
  let ph = pop.offsetHeight;
  const spaceBelow = vh - r.bottom - gap - edge, spaceAbove = r.top - gap - edge;
  let place = 'bottom';
  if (ph > spaceBelow && ph > spaceAbove) {
    // Neither side fits the full menu: cap it to the roomier side rather than covering the trigger.
    place = spaceAbove > spaceBelow ? 'top' : 'bottom';
    const avail = Math.max(96, place === 'top' ? spaceAbove : spaceBelow);
    pop.style.maxHeight = Math.min(maxH, avail) + 'px';
    ph = pop.offsetHeight;
  } else if (ph > spaceBelow && spaceAbove > spaceBelow) {
    place = 'top';
  }
  let left = opts.align === 'right' ? r.right - pw : opts.align === 'center' ? r.left + (r.width - pw) / 2 : r.left;
  left = Math.max(edge, Math.min(vw - pw - edge, left));
  let top = place === 'top' ? r.top - ph - gap : r.bottom + gap;
  top = Math.max(edge, Math.min(vh - ph - edge, top));
  pop.style.left = Math.round(left) + 'px'; pop.style.top = Math.round(top) + 'px';
  pop.dataset.place = place;
  const ox = Math.max(10, Math.min(pw - 10, (r.left + r.width / 2) - left));
  pop.style.transformOrigin = `${Math.round(ox)}px ${place === 'top' ? ph : 0}px`;
}
function openPopover(anchor, html, opts) {
  opts = opts || {}; const host = $('#popover-root'); if (!host || !anchor) return;
  closePopovers();
  host.innerHTML = `<div class="popover ${opts.className || ''}" id="active-popover"${opts.role ? ` role="${esc(opts.role)}"` : ''}>${html}</div>`;
  const pop = $('#active-popover');
  pop.style.visibility = 'hidden'; pop.style.animation = 'none';
  placePopover(pop, anchor, opts);
  pop.style.visibility = ''; void pop.offsetWidth; pop.style.animation = '';
  if (anchor.setAttribute) anchor.setAttribute('aria-expanded', 'true');
  const items = $$('.pop-item:not([disabled])', pop);
  let kb = items.findIndex(el => el.classList.contains('active'));
  if (kb < 0 && items.length) kb = 0;
  state.popover = { anchor, kb: items.length ? kb : -1 };
  if (items.length && kb >= 0 && items[kb].classList.contains('active')) { try { items[kb].scrollIntoView({ block: 'nearest' }); } catch (e) {} }
  const onScroll = (e) => {
    const t = e.target;
    if (t && t.closest && t.closest('#active-popover')) return;
    closePopovers();
  };
  const onFocusIn = (e) => {
    const t = e.target;
    if (!t || t === anchor) return;
    if (t.closest && t.closest('#active-popover')) return;
    closePopovers();
  };
  window.addEventListener('scroll', onScroll, true);
  document.addEventListener('focusin', onFocusIn, true);
  _popCleanup = () => { window.removeEventListener('scroll', onScroll, true); document.removeEventListener('focusin', onFocusIn, true); };
}
function setPopoverKb(idx) {
  if (!state.popover) return;
  const pop = $('#active-popover'); if (!pop) return;
  const items = $$('.pop-item:not([disabled])', pop); if (!items.length) return;
  idx = Math.max(0, Math.min(items.length - 1, idx));
  items.forEach((el, i) => el.classList.toggle('kb', i === idx));
  state.popover.kb = idx;
  try { items[idx].scrollIntoView({ block: 'nearest' }); } catch (e) {}
}
function movePopoverKb(dir) {
  if (!state.popover) return;
  const pop = $('#active-popover'); if (!pop) return;
  const items = $$('.pop-item:not([disabled])', pop); if (!items.length) return;
  const cur = typeof state.popover.kb === 'number' ? state.popover.kb : -1;
  const idx = cur < 0 ? (dir > 0 ? 0 : items.length - 1) : (cur + dir + items.length) % items.length;
  setPopoverKb(idx);
}
function showPopoverKb(fromEnd) {
  if (!state.popover) return;
  const pop = $('#active-popover'); if (!pop) return;
  const items = $$('.pop-item:not([disabled])', pop); if (!items.length) return;
  let idx = typeof state.popover.kb === 'number' ? state.popover.kb : -1;
  if (idx < 0 || idx >= items.length) idx = fromEnd ? items.length - 1 : 0;
  setPopoverKb(idx);
}
function handlePopoverKeyDown(e) {
  if (!state.popover) return false;
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  const t = e.target;
  if (t && t !== state.popover.anchor && t.closest && t.closest('input, textarea, select, [contenteditable="true"]')) return false;
  const key = e.key;
  if (key === 'Escape') {
    const anchor = state.popover.anchor; closePopovers();
    if (anchor && document.body.contains(anchor)) { try { anchor.focus({ preventScroll: true }); } catch (err) {} }
    e.preventDefault(); return true;
  }
  if (key === 'ArrowDown') { movePopoverKb(1); e.preventDefault(); return true; }
  if (key === 'ArrowUp') { movePopoverKb(-1); e.preventDefault(); return true; }
  if (key === 'Home' || key === 'End') {
    const pop = $('#active-popover'); const items = pop ? $$('.pop-item:not([disabled])', pop) : [];
    if (items.length) { setPopoverKb(key === 'Home' ? 0 : items.length - 1); e.preventDefault(); return true; }
    return false;
  }
  if (key === 'Enter' || key === ' ') {
    const pop = $('#active-popover'); const items = pop ? $$('.pop-item:not([disabled])', pop) : [];
    const idx = state.popover.kb;
    if (items.length && idx >= 0 && idx < items.length) { e.preventDefault(); items[idx].click(); return true; }
    return false;
  }
  if (key === 'Tab') { closePopovers(); return false; }
  return false;
}

/* ---------- Unified custom select (button trigger + layered listbox menu) ---------- */
const SELECT_REGISTRY = Object.create(null);
function selectOptionOf(cfg, value) {
  const val = String(value == null ? '' : value);
  const options = cfg.options || [];
  return options.find(o => String(o.value == null ? '' : o.value) === val) || options[0] || { value: '', label: '' };
}
function selectLabelOf(cfg, opt) {
  if (typeof cfg.triggerLabel === 'function') return cfg.triggerLabel(opt);
  if (cfg.triggerLabel != null) return cfg.triggerLabel;
  return opt.label != null ? opt.label : (opt.title != null ? opt.title : String(opt.value == null ? '' : opt.value));
}
function selectFieldHtml(cfg) {
  SELECT_REGISTRY[cfg.id] = cfg;
  const opt = selectOptionOf(cfg, cfg.value);
  const label = selectLabelOf(cfg, opt);
  const inputId = cfg.inputId || cfg.id;
  const cls = ('dd-trigger ' + (cfg.className || '')).trim();
  return `<input type="hidden" id="${esc(inputId)}" value="${esc(cfg.value == null ? '' : cfg.value)}"><button type="button" class="${esc(cls)}" id="${esc(inputId)}-trigger" data-action="select-open" data-select-id="${esc(cfg.id)}" aria-haspopup="listbox" aria-expanded="false" aria-label="${esc((cfg.title ? cfg.title + '：' : '') + label)}" title="${esc(opt.desc ? label + ' · ' + opt.desc : label)}"><span class="dd-value">${esc(label)}</span><span class="dd-chev">${icon('chevron-down', 14)}</span></button>`;
}
function syncSelectValue(id, value) {
  const cfg = SELECT_REGISTRY[id]; if (!cfg) return;
  cfg.value = value;
  const opt = selectOptionOf(cfg, value);
  const label = selectLabelOf(cfg, opt);
  const input = cfg.inputId ? document.getElementById(cfg.inputId) : null;
  if (input) input.value = String(value == null ? '' : value);
  const triggers = []; $$('[data-select-id]').forEach(el => { if (el.dataset.selectId === id) triggers.push(el); });
  triggers.forEach(el => {
    const val = el.querySelector('.dd-value'); if (val) val.textContent = label;
    el.title = opt.desc ? label + ' · ' + opt.desc : label;
    el.setAttribute('aria-label', (cfg.title ? cfg.title + '：' : '') + label);
  });
}
function selectMenuHtml(cfg) {
  const current = selectOptionOf(cfg, cfg.value);
  const cur = String(current.value == null ? '' : current.value);
  const items = (cfg.options || []).map((o, i) => {
    const val = String(o.value == null ? '' : o.value);
    const active = val === cur;
    const title = o.title != null ? o.title : (o.label != null ? o.label : val);
    const ic = o.icon ? `<span class="pi-ic">${icon(o.icon, 15)}</span>` : '';
    const sub = o.desc ? `<span class="pi-sub">${esc(o.desc)}</span>` : '';
    return `<button type="button" class="pop-item${o.icon ? '' : ' simple'}${active ? ' active' : ''}" role="option" aria-selected="${active ? 'true' : 'false'}" data-action="select-pick" data-select-id="${esc(cfg.id)}" data-value="${esc(val)}" data-idx="${i}">${ic}<span class="pi-main"><span class="pi-title">${esc(title)}</span>${sub}</span><span class="pi-check">${active ? icon('check', 15) : ''}</span></button>`;
  }).join('');
  const head = cfg.title ? `<div class="pop-head">${esc(cfg.title)}</div>` : '';
  const hint = cfg.menuHint ? `<div class="pop-note">${icon('info', 12)}<span>${esc(cfg.menuHint)}</span></div>` : '';
  return `${head}<div class="pop-options" role="listbox" aria-label="${esc(cfg.title || '')}">${items}</div>${hint}`;
}
function openSelectMenu(anchor) {
  const cfg = SELECT_REGISTRY[anchor.dataset.selectId]; if (!cfg) return;
  openPopover(anchor, selectMenuHtml(cfg), {
    className: 'select-menu ' + (cfg.menuClass || ''), align: cfg.align || 'right',
    matchWidth: !!cfg.matchWidth, width: cfg.menuWidth || null, minWidth: cfg.menuMinWidth || null, maxWidth: cfg.menuMaxWidth || null,
  });
}
function pickSelectOption(id, value) {
  const cfg = SELECT_REGISTRY[id]; if (!cfg) { closePopovers(); return; }
  const prev = String(cfg.value == null ? '' : cfg.value), next = String(value == null ? '' : value);
  const anchor = state.popover && state.popover.anchor;
  closePopovers();
  if (anchor && document.body.contains(anchor)) { try { anchor.focus({ preventScroll: true }); } catch (e) {} }
  if (prev === next) return;
  syncSelectValue(id, value);
  if (typeof cfg.onSelect === 'function') { try { cfg.onSelect(value, cfg); } catch (e) { dbg('select onSelect failed', e); } }
}

function popCheck(active) { return `<span class="pi-check">${active ? icon('check', 15) : ''}</span>`; }
function popNote(html, withIcon) { return `<div class="pop-note">${withIcon ? icon('info', 12) : ''}<span>${html}</span></div>`; }
function openProjectMenu(anchor) {
  const projects = state.projects || []; const ws = state.workspace;
  const items = projects.map(p => { const active = samePath(p.path, ws); return `<button type="button" class="pop-item ${active ? 'active' : ''}" role="menuitemradio" aria-checked="${active ? 'true' : 'false'}" data-action="pick-project" data-path="${esc(p.path)}" title="${esc(p.path)}"><span class="pi-ic">${icon('folder', 15)}</span><span class="pi-main"><span class="pi-title">${esc(p.name)}</span><span class="pi-sub">${esc(p.path)}</span></span>${popCheck(active)}</button>`; }).join('');
  openPopover(anchor, `<div class="pop-head">切换工作区</div>${items || '<div class="mp-empty">还没有添加项目</div>'}<div class="pop-sep"></div><div class="pop-foot"><button type="button" class="pop-item" role="menuitem" data-action="open-workspace-picker"><span class="pi-ic">${icon('folder-open', 15)}</span><span class="pi-main"><span class="pi-title">打开其他文件夹…</span><span class="pi-sub">浏览磁盘并添加新工作区</span></span>${popCheck(false)}</button></div>`, { matchWidth: true, className: 'project-menu', role: 'menu' });
}
function modeMenuHtml(tab) {
  return `<div class="pop-head">权限模式</div>` + PERM_MODES.map(m => { const active = tab.permissionMode === m.id; return `<button type="button" class="pop-item ${active ? 'active' : ''}" role="menuitemradio" aria-checked="${active ? 'true' : 'false'}" data-action="pick-mode" data-mode="${m.id}"><span class="pi-ic">${icon(m.icon, 15)}</span><span class="pi-main"><span class="pi-title">${esc(m.label)}</span><span class="pi-sub">${esc(m.desc)}</span></span>${popCheck(active)}</button>`; }).join('') + (tab.runtimeAlive && tab.initSeen ? `<div class="pop-sep"></div>${popNote('切换会立即作用于当前会话，并在下一次工具调用时生效。')}` : '');
}
function shortActualModel(m) { if (!m) return ''; return String(m).length > 42 ? String(m).slice(0, 41) + '…' : String(m); }
function modelMenuHtml(tab) {
  const cur = tab.model || '';
  let html = `<div class="pop-head">模型</div><button type="button" class="pop-item ${cur === '' ? 'active' : ''}" role="menuitemradio" aria-checked="${cur === '' ? 'true' : 'false'}" data-action="pick-model" data-model=""><span class="pi-ic">${icon('sparkles', 15)}</span><span class="pi-main"><span class="pi-title">跟随设置</span><span class="pi-sub">${esc((state.settings.defaultModel || state.defaultModel) ? modelShortName(state.settings.defaultModel || state.defaultModel) + (state.settings.defaultModel ? ' · Studio 默认' : ' · 当前默认') : '使用 Claude Code 默认模型')}</span></span>${popCheck(cur === '')}</button><div class="pop-sep"></div>`;
  html += (state.modelPicker || []).map(o => {
    const active = cur === o.model; const sub = o.model === state.defaultModel ? '当前默认 · ' + (o.description || '') : (o.description || o.model);
    return `<button type="button" class="pop-item ${active ? 'active' : ''}" role="menuitemradio" aria-checked="${active ? 'true' : 'false'}" data-action="pick-model" data-model="${esc(o.model)}"><span class="pi-ic">${icon('cpu', 15)}</span><span class="pi-main"><span class="pi-title">${esc(o.label)}</span><span class="pi-sub">${esc(sub)}</span></span>${popCheck(active)}</button>`;
  }).join('');
  html += `<div class="pop-sep"></div>${popNote('实际模型：' + esc(shortActualModel(tab.modelResolved || state.settings.defaultModel || state.defaultModel) || '由 Claude Code 决定'))}`;
  return html;
}

function effortMenuHtml(tab) {
  const cur = tab.effort || 'default';
  return `<div class="pop-head">模型思考强度</div>` + EFFORT_LEVELS.map(o => { const active = cur === o.id; return `<button type="button" class="pop-item ${active ? 'active' : ''}" role="menuitemradio" aria-checked="${active ? 'true' : 'false'}" data-action="pick-effort" data-effort="${o.id}"><span class="pi-ic">${icon(o.id === 'default' ? 'sparkles' : 'brain', 15)}</span><span class="pi-main"><span class="pi-title">${esc(o.long)}</span><span class="pi-sub">${esc(o.desc)}</span></span>${popCheck(active)}</button>`; }).join('') + `<div class="pop-sep"></div>${popNote('只影响当前会话：运行中会通过控制协议立即切换；否则在下一条消息启动时生效。', true)}`;
}
function contextMenuHtml(tab) {
  const cur = tab.contextLength || '';
  const curWin = (typeof contextWindowForTab === 'function') ? contextWindowForTab(tab) : 0;
  return `<div class="pop-head">上下文长度（有效窗口）</div>` + CONTEXT_LENGTHS.map(o => { const active = cur === o.id; return `<button type="button" class="pop-item ${active ? 'active' : ''}" role="menuitemradio" aria-checked="${active ? 'true' : 'false'}" data-action="pick-context" data-context="${o.id}"><span class="pi-ic">${icon(o.id === '' ? 'sparkles' : 'layers', 15)}</span><span class="pi-main"><span class="pi-title">${esc(o.long)}</span><span class="pi-sub">${esc(o.desc)}${o.window ? ' · ' + fmtFull(o.window) + ' tokens' : ''}</span></span>${popCheck(active)}</button>`; }).join('') + `<div class="pop-sep"></div>${popNote('通过 Claude Code 的 --autocompact 设定有效窗口（当前 ' + fmtFull(curWin) + ' tokens），上下文占用环按此窗口计算；运行中修改将在下一条消息生效。', true)}`;
}

/* ---------- Modal framework ---------- */
function modalFocusables(box) {
  if (!box) return [];
  return Array.from(box.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
    .filter(el => !el.hidden && (typeof el.getClientRects !== 'function' || el.getClientRects().length > 0));
}
function openModal(opts) {
  closePopovers();
  const prevFocus = document.activeElement && typeof document.activeElement.focus === 'function' ? document.activeElement : null;
  closeModal(true);
  const host = $('#modal-root'); if (!host) return null;
  const dismissible = opts.dismissible !== false;
  const inner = opts.raw ? opts.html : `<div class="modal ${opts.className || ''}" role="dialog" aria-modal="true">${opts.html}</div>`;
  host.innerHTML = `<div class="modal-backdrop" data-modal-backdrop="1">${inner}</div>`;
  state.modalOpen = { dismissible, beforeClose: opts.beforeClose || null, onClose: opts.onClose || null, prevFocus };
  const box = host.querySelector('.modal, .palette');
  const app = $('#app'); if (app) { try { app.inert = true; } catch (e) {} app.setAttribute('aria-hidden', 'true'); }
  // Keep keyboard focus inside the dialog while it is open.
  host.onkeydown = (e) => {
    if (e.key !== 'Tab') return;
    const items = modalFocusables(box);
    if (!items.length) { e.preventDefault(); return; }
    const first = items[0], last = items[items.length - 1];
    if (!box.contains(document.activeElement)) { e.preventDefault(); first.focus(); return; }
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  if (box) {
    if (!box.hasAttribute('tabindex')) box.setAttribute('tabindex', '-1');
    const bodyTarget = box.querySelector('.modal-body input:not([disabled]):not([type="hidden"]), .modal-body textarea:not([disabled]), .modal-body select:not([disabled])');
    const target = box.querySelector('[autofocus]') || bodyTarget || modalFocusables(box)[0] || box;
    try { target.focus({ preventScroll: true }); } catch (e) {}
  }
  if (opts.onMount) { try { opts.onMount(box); } catch (e) { dbg('modal mount error', e); } }
  return box;
}
function closeModal(force) {
  const m = state.modalOpen; const h = $('#modal-root');
  if (!m) { closePopovers(); if (force && h) h.innerHTML = ''; return; }
  if (!force && !m.dismissible) return;
  if (!force && m.beforeClose) { try { if (m.beforeClose() === false) return; } catch (e) { dbg('beforeClose error', e); } }
  state.modalOpen = null;
  closePopovers();
  if (h) { h.innerHTML = ''; h.onkeydown = null; }
  const app = $('#app'); if (app) { try { app.inert = false; } catch (e) {} app.removeAttribute('aria-hidden'); }
  if (m.prevFocus && document.contains && document.contains(m.prevFocus)) {
    try { m.prevFocus.focus({ preventScroll: true }); } catch (e) {}
  }
  if (m.onClose) { try { m.onClose(); } catch (e) {} }
}
function modalHeadHtml(title, sub, ic, tone, closable) {
  return `<div class="modal-head"><div class="mh-icon ${tone || ''}">${icon(ic || 'sparkles', 18)}</div><div class="mh-text"><div class="mh-title">${esc(title)}</div>${sub ? `<div class="mh-sub">${sub}</div>` : ''}</div>${closable === false ? '' : `<button class="modal-x" data-action="modal-close" title="关闭 (Esc)">${icon('x', 16)}</button>`}</div>`;
}
function confirmDialog(opts) {
  return new Promise(resolve => {
    let done = false; const finish = (v) => { if (done) return; done = true; closeModal(true); resolve(v); };
    openModal({
      className: 'slim',
      onClose: () => { if (!done) { done = true; resolve(false); } },
      html: `<div class="modal-head"><div class="mh-icon ${opts.danger ? 'danger' : ''}">${icon(opts.iconName || (opts.danger ? 'alert' : 'info'), 18)}</div><div class="mh-text"><div class="mh-title">${esc(opts.title || '确认操作')}</div></div></div><div class="modal-body"><div class="confirm-msg">${opts.messageHtml || esc(opts.message || '')}</div></div><div class="modal-foot"><button class="btn btn-ghost" data-role="cancel">${esc(opts.cancelLabel || '取消')}</button><button class="btn ${opts.danger ? 'btn-danger' : 'btn-primary'}" data-role="ok">${esc(opts.confirmLabel || '确定')}</button></div>`,
      onMount: (root) => {
        root.querySelector('[data-role="cancel"]').onclick = () => finish(false);
        root.querySelector('[data-role="ok"]').onclick = () => finish(true);
        setTimeout(() => { try { root.querySelector(opts.danger ? '[data-role="cancel"]' : '[data-role="ok"]').focus(); } catch (e) {} }, 30);
      },
    });
  });
}
function promptDialog(opts) {
  return new Promise(resolve => {
    let done = false; const finish = (v) => { if (done) return; done = true; closeModal(true); resolve(v); };
    openModal({
      className: 'slim',
      onClose: () => { if (!done) { done = true; resolve(null); } },
      html: `${modalHeadHtml(opts.title || '输入', opts.sub || '', opts.iconName || 'pencil', '', true)}<div class="modal-body"><div class="field"><label>${esc(opts.label || '')}</label><input type="text" id="prompt-input" value="${esc(opts.value || '')}" placeholder="${esc(opts.placeholder || '')}" maxlength="${opts.maxlength || 200}" autocomplete="off" spellcheck="false">${opts.hint ? `<div class="hint">${esc(opts.hint)}</div>` : ''}</div></div><div class="modal-foot"><button class="btn btn-ghost" data-role="cancel">取消</button><button class="btn btn-primary" data-role="ok">${esc(opts.confirmLabel || '保存')}</button></div>`,
      onMount: (root) => {
        const input = root.querySelector('#prompt-input');
        const submit = () => { const v = input.value.trim(); if (!v && !opts.allowEmpty) { input.focus(); return; } finish(v); };
        root.querySelector('[data-role="cancel"]').onclick = () => finish(null);
        root.querySelector('[data-role="ok"]').onclick = submit;
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
        setTimeout(() => { input.focus(); input.select(); }, 40);
      },
    });
  });
}

/* ---------- Permission dialog ---------- */
function permSuggestText(p) {
  if (!p.suggestions || !p.suggestions.length) return '';
  const bits = [];
  for (const s of p.suggestions) {
    if (s.type === 'addRules') (s.rules || []).forEach(r => bits.push(`允许 <code>${esc(r.toolName)}${r.ruleContent ? '(' + esc(r.ruleContent) + ')' : ''}</code>`));
    else if (s.type === 'addDirectories') bits.push(`信任目录 <code>${esc((s.directories || []).join('、'))}</code>`);
    else if (s.type === 'setMode') bits.push(`切换模式为 <code>${esc(s.mode || '')}</code>`);
  }
  if (!bits.length) return '';
  return `「始终允许」会把以下规则写入项目本地设置，之后同类操作不再询问：${bits.join('；')}。`;
}
function permPreviewHtml(p, d) {
  const input = p.input || {}; const tl = String(p.toolName || '').toLowerCase(); const fp = input.file_path || input.path || input.notebook_path || '';
  if (tl === 'bash') {
    const c = clamp(String(input.command || ''), 5000);
    return `<div class="perm-preview"><div class="pp-bar">${icon('terminal', 13)}<span>终端命令</span></div><pre class="perm-cmd"><span class="prompt">$</span>${esc(c.text)}${c.truncated ? '\n…（命令过长，已截断）' : ''}</pre></div>`;
  }
  if (tl === 'edit' || tl === 'multiedit' || tl === 'notebookedit') {
    const list = Array.isArray(input.edits) && input.edits.length ? input.edits : [{ old_string: input.old_string, new_string: input.new_string }];
    return list.slice(0, 3).map((e, i) => {
      const rows = lineDiffRows(e.old_string, e.new_string); const st = diffStats(rows);
      return `<div class="perm-preview"><div class="pp-bar">${icon('file-pen', 13)}<span>${esc(fp || '文件')}</span>${list.length > 1 ? `<span>· 修改 ${i + 1}</span>` : ''}<span style="margin-left:auto" class="diff-stat-add">+${st.plus}</span><span class="diff-stat-del">−${st.minus}</span></div><div class="diff-lines" style="max-height:210px">${diffRowsHtml(rows, 80)}</div></div>`;
    }).join('') + (list.length > 3 ? `<div class="perm-suggest">另有 ${list.length - 3} 处修改未在预览中展开。</div>` : '');
  }
  if (tl === 'write') {
    const content = typeof input.content === 'string' ? input.content : ''; const c = clamp(content, 3500);
    return `<div class="perm-preview"><div class="pp-bar">${icon('file-plus', 13)}<span>${esc(fp || '新文件')}</span><span style="margin-left:auto">${content ? content.split('\n').length + ' 行' : '空文件'}</span></div><pre>${esc(c.text) || '（空文件）'}${c.truncated ? '\n…（内容过长，仅展示前 3,500 个字符）' : ''}</pre></div>`;
  }
  if (tl === 'read') return `<div class="perm-preview"><div class="pp-bar">${icon('file-text', 13)}<span>${esc(fp || '文件')}</span></div><pre>${esc(JSON.stringify(input, null, 2).slice(0, 2500))}</pre></div>`;
  const preview = tl === 'webfetch' ? String(input.url || '') : tl === 'websearch' ? String(input.query || '') : tl === 'task' || tl === 'agent' ? String(input.prompt || '') : JSON.stringify(input, null, 2);
  return `<div class="perm-preview"><div class="pp-bar">${icon(d.ic, 13)}<span>${esc(d.label)} · 调用参数</span></div><pre>${esc(String(preview).slice(0, 4000))}</pre></div>`;
}
function renderPermissionHost() {
  const host = $('#permission-host'); if (!host) return;
  const tab = activeTab();
  if (tab && tab.permissions && tab.permissions.length) {
    closePopovers();
    const p = tab.permissions[0]; const total = tab.permissions.length; const d = describeTool({ name: p.toolName, input: p.input || {} });
    const desc = p.description || d.sub || d.title;
    const sugg = permSuggestText(p);
    host.innerHTML = `<div class="perm-backdrop"><div class="perm-modal" role="alertdialog" aria-modal="true">
      <div class="perm-topline"></div>
      <div class="perm-head"><div class="perm-shield">${icon('shield', 21)}</div><div style="flex:1;min-width:0"><div class="perm-title">需要你的批准</div><div class="perm-sub">Claude Code 请求使用 <b>${esc(p.displayName || p.toolName)}</b>${desc ? '：' + esc(truncate(desc, 110)) : ''}</div></div>${total > 1 ? `<div class="perm-queue">还有 ${total - 1} 个待处理</div>` : ''}</div>
      <div class="perm-body">
        <div class="perm-tool"><span class="tool-ic ${d.color}">${icon(d.ic, 16)}</span><div style="flex:1;min-width:0"><div class="pt-name">${esc(d.label)}</div><div class="pt-desc">${esc(d.title)}</div></div><span class="pt-tag">${esc(p.toolName)}</span></div>
        ${permPreviewHtml(p, d)}
        ${p.blockedPath ? `<div class="perm-why">${icon('info', 15)}<div>该操作涉及受保护路径：<code>${esc(p.blockedPath)}</code></div></div>` : ''}
        ${sugg ? `<div class="perm-suggest">${sugg}</div>` : ''}
      </div>
      <div class="perm-foot"><span class="pf-hint"><kbd>Enter</kbd> 仅本次允许 · <kbd>Esc</kbd> 拒绝</span><button class="perm-btn deny" data-action="perm-deny" data-id="${esc(p.requestId)}">拒绝</button><button class="perm-btn once" data-action="perm-once" data-id="${esc(p.requestId)}">仅本次允许</button>${sugg ? `<button class="perm-btn always" data-action="perm-always" data-id="${esc(p.requestId)}">${icon('shield-check', 15)}始终允许</button>` : ''}</div>
    </div></div>`;
    return;
  }
  const others = state.tabOrder.map(id => state.tabs[id]).filter(t => t && t.permissions && t.permissions.length);
  if (others.length) {
    const t = others[0]; const n = others.reduce((a, x) => a + x.permissions.length, 0);
    host.innerHTML = `<button class="perm-other" data-action="goto-permission" data-id="${esc(t.id)}">${icon('shield', 16)}<span>「${esc(truncate(t.title, 18))}」有 ${n} 个操作等待批准</span>${icon('chevron-right', 14)}</button>`;
    return;
  }
  host.innerHTML = '';
}

/* ---------- Workspace folder picker ---------- */
function samePath(a, b) { const norm = (p) => { let s = String(p || '').split('/').join(BS); while (s.length > 1 && s.endsWith(BS)) s = s.slice(0, -1); return s.toLowerCase(); }; return norm(a) === norm(b); }
async function openWorkspacePicker(opts) {
  opts = opts || {};
  let info = { drives: [], home: '', places: [] };
  try { info = await hostCall('list_drives', {}); } catch (e) { dbg('list_drives failed', e && e.message); }
  const init = opts.initialPath || state.workspace || info.home || ('C:' + BS);
  openModal({
    className: 'wide',
    html: `<div class="modal-head"><div class="mh-icon">${icon('folder-open', 18)}</div><div class="mh-text"><div class="mh-title">选择项目文件夹</div><div class="mh-sub">Claude Code 将在这个目录中读取代码、运行命令并保存修改。</div></div><button class="modal-x" data-action="modal-close" title="关闭 (Esc)">${icon('x', 16)}</button></div><div class="modal-body" style="padding-bottom:0"><div class="ws-picker"><div class="ws-pathbar"><input type="text" id="ws-path-input" spellcheck="false" autocomplete="off" value="${esc(init)}" placeholder="输入或粘贴文件夹路径，例如 D:/Projects"><button data-role="go">前往</button><button data-role="up" title="上一级文件夹">${icon('arrow-up', 14)}</button></div><div class="ws-cols"><div class="ws-side" id="ws-side"></div><div class="ws-main" id="ws-main"></div></div></div></div><div class="modal-foot"><div class="foot-left">${icon('folder', 13)}<span class="ws-foot-path" id="ws-foot-path">${esc(init)}</span></div><button class="btn btn-ghost" data-action="modal-close">取消</button><button class="btn btn-primary" data-role="choose">${icon('check', 14)}选择此文件夹</button></div>`,
    onMount: (box) => {
      let cur = init; let listing = null; let error = ''; let busy = false;
      const pathInput = box.querySelector('#ws-path-input'), sideEl = box.querySelector('#ws-side'), mainEl = box.querySelector('#ws-main'), footPath = box.querySelector('#ws-foot-path'), chooseBtn = box.querySelector('[data-role="choose"]'), upBtn = box.querySelector('[data-role="up"]');
      const render = () => {
        pathInput.value = cur; footPath.textContent = cur; footPath.title = cur;
        sideEl.innerHTML = `<div class="ws-side-title">快速位置</div>` + (info.places || []).map(p => `<button class="ws-place ${samePath(p.path, cur) ? 'active' : ''}" data-role="place" data-path="${esc(p.path)}">${icon(p.label === '主目录' ? 'home' : 'folder', 14)}${esc(p.label)}</button>`).join('') + `<div class="ws-side-title" style="margin-top:8px">磁盘</div>` + (info.drives || []).map(d => `<button class="ws-place ${samePath(d.path, cur) ? 'active' : ''}" data-role="place" data-path="${esc(d.path)}">${icon('hard-drive', 14)}${esc(d.name)} 磁盘</button>`).join('');
        if (error) mainEl.innerHTML = `<div class="ws-dirs-empty">${icon('alert', 22)}<br>${esc(error)}</div>`;
        else if (busy && !listing) mainEl.innerHTML = `<div class="ws-dirs-empty">${icon('refresh', 20, 'spin')}<br>正在读取文件夹…</div>`;
        else if (!listing || !listing.dirs.length) mainEl.innerHTML = `<div class="ws-dirs-empty">这个文件夹里没有子文件夹。<br>可以直接选择当前文件夹。</div>`;
        else mainEl.innerHTML = listing.dirs.map(d => `<button class="ws-dir" data-role="dir" data-path="${esc(d.path)}">${icon('folder', 16)}<span class="ws-dir-name">${esc(d.name)}</span><span class="ws-go">${icon('chevron-right', 14)}</span></button>`).join('');
        upBtn.disabled = !(listing && listing.parent);
        chooseBtn.disabled = !listing;
      };
      const go = async (p) => {
        if (busy) return; busy = true; error = '';
        try { listing = await hostCall('list_dir_dirs', { path: p }); cur = listing.path; }
        catch (e) { error = String(e && e.message || e); }
        busy = false; render();
      };
      box.addEventListener('click', (e) => {
        const el = e.target.closest('[data-role]'); if (!el) return;
        const role = el.dataset.role;
        if (role === 'go') { e.preventDefault(); go(pathInput.value); }
        else if (role === 'up') { if (listing && listing.parent) go(listing.parent); }
        else if (role === 'place' || role === 'dir') { e.preventDefault(); go(el.dataset.path); }
        else if (role === 'choose') { e.preventDefault(); if (!listing) return; const chosen = cur; closeModal(true); if (opts.onSelect) opts.onSelect(chosen); }
      });
      pathInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(pathInput.value); } });
      render(); go(init);
    },
  });
}

/* ---------- Settings ---------- */
function settingRowHtml(title, desc, control) { return `<div class="set-row"><div class="sr-text"><div class="sr-title">${esc(title)}</div>${desc ? `<div class="sr-desc">${esc(desc)}</div>` : ''}</div>${control}</div>`; }
function switchHtml(key, on) { return `<button class="switch ${on ? 'on' : ''}" data-toggle-setting="${esc(key)}" role="switch" aria-checked="${on ? 'true' : 'false'}" title="切换"></button>`; }
function segSettingHtml(setting, options, current) { return `<div class="seg">${options.map(o => `<button class="${o[0] === current ? 'active' : ''}" data-set-${setting}="${esc(o[0])}">${o[2] ? icon(o[2], 13) : ''}${esc(o[1])}</button>`).join('')}</div>`; }
const SHORTCUTS = [
  ['Ctrl N', '新建会话'], ['Ctrl K', '打开命令面板'], ['Ctrl B', '显示 / 隐藏侧边栏'], ['Ctrl J', '显示 / 隐藏右侧面板'], ['Ctrl Shift M', '进入 / 退出专注模式'], ['Ctrl ,', '打开设置'], ['F1', '快捷键速查'],
  ['Ctrl F', '在当前对话中查找'], ['Ctrl Shift K', '全局内容搜索'], ['Ctrl Shift P', '打开提示词库'],
  ['Ctrl W', '关闭当前标签页'], ['Ctrl Tab', '切换到下一个标签页'], ['Ctrl 1-9', '跳到第 N 个标签页'], ['Ctrl L', '聚焦输入框'], ['Ctrl Shift S', '导出 Markdown'], ['Ctrl Shift E', '导出会话 JSON'], ['Ctrl Shift F', '分叉当前会话'],
  ['Enter', '发送消息（可改为 Ctrl Enter）'], ['Shift Enter', '输入换行'], ['Ctrl Enter', '任务进行中：加入排队队列'], ['Esc', '停止生成 / 拒绝审批 / 关闭弹层'],
  ['Ctrl S', '保存记忆或提示词编辑器'], ['Ctrl + = / - / 0', '放大 / 缩小 / 重置界面缩放'], ['Ctrl `', '打开 / 收起内置终端'], ['Ctrl V', '在输入框粘贴剪贴板图片'],
];
function cliDescription(cli) {
  if (cli.detecting) return '正在检测 Claude Code…';
  return cli.found ? 'v' + (cli.version || '未知版本') + ' · ' + truncate(cli.path, 46) : '未检测到，请先安装 Claude Code';
}
function openSettings(initialTab) {
  const s = state.settings; const cli = state.claude || {}; const paths = state.paths || {};
  const zoomOptions = [0.8, 0.9, 1.0, 1.1, 1.2, 1.3].map(z => ({ value: String(z), label: Math.round(z * 100) + '%' }));
  const modeOptions = PERM_MODES.map(m => ({ value: m.id, label: m.label, title: m.label, desc: m.desc, icon: m.icon }));
  const modelOptions = [{ value: '', label: '跟随 Claude Code 设置', title: '跟随 Claude Code 设置', desc: state.defaultModel ? '使用 Claude Code 配置（' + modelShortName(state.defaultModel) + '）' : '使用 Claude Code 自身的默认模型', icon: 'sparkles' }]
    .concat((state.modelPicker || []).map(o => ({ value: o.model, label: o.label, title: o.label, desc: (o.model === state.defaultModel ? '当前默认 · ' : '') + (o.description || o.model), icon: 'cpu' })));
  const effortOptions = EFFORT_LEVELS.map(o => ({ value: o.id, label: o.id === 'default' ? '跟随 Claude 设置' : o.long, title: o.long, desc: o.desc, icon: o.id === 'default' ? 'sparkles' : 'brain' }));
  const contextOptions = CONTEXT_LENGTHS.map(o => ({ value: o.id, label: o.long, title: o.long, desc: o.desc + (o.window ? ' · ' + fmtFull(o.window) + ' tokens' : ''), icon: o.id === '' ? 'sparkles' : 'layers' }));
  const zoomSelect = selectFieldHtml({ id: 'set-zoom', inputId: 'set-zoom', title: '界面缩放', options: zoomOptions, value: String(s.zoom || 1), className: 'set-select', align: 'right', matchWidth: true, onSelect: (v) => applyZoom(parseFloat(v)) });
  const modeSelect = selectFieldHtml({ id: 'set-default-mode', inputId: 'set-default-mode', title: '默认权限模式', options: modeOptions, value: s.defaultPermissionMode, className: 'set-select', align: 'right', menuWidth: 320, onSelect: (v) => { saveSettingsNow({ defaultPermissionMode: v }); const tab = activeTab(); if (tab && !tab.items.length && !tab.runtimeAlive) { tab.permissionMode = v; renderAllChrome(); } } });
  const modelSelect = selectFieldHtml({ id: 'set-default-model', inputId: 'set-default-model', title: '默认模型', options: modelOptions, value: s.defaultModel, className: 'set-select', align: 'right', menuWidth: 320, triggerLabel: (o) => o.value ? modelShortName(o.value) : '跟随 Claude Code 设置', onSelect: (v) => { saveSettingsNow({ defaultModel: v }); renderAllChrome(); } });
  const effortSelect = selectFieldHtml({ id: 'set-effort', inputId: 'set-effort', title: '默认思考强度', options: effortOptions, value: s.effort, className: 'set-select', align: 'right', menuWidth: 320, onSelect: (v) => { saveSettingsNow({ effort: v }); const tab = activeTab(); if (tab && !tab.effortExplicit) { tab.effort = v; if (tab.runtimeAlive) tab.needsRestart = true; renderAllChrome(); } } });
  const contextSelect = selectFieldHtml({ id: 'set-context-length', inputId: 'set-context-length', title: '默认上下文长度', options: contextOptions, value: s.contextLength, className: 'set-select', align: 'right', menuWidth: 320, onSelect: (v) => { saveSettingsNow({ contextLength: v }); const tab = activeTab(); if (tab && !tab.contextLengthExplicit) { tab.contextLength = v; if (tab.runtimeAlive) tab.needsRestart = true; renderAllChrome(); } } });
  const shortcuts = SHORTCUTS;
  const html = `${modalHeadHtml('设置', '个性化你的 Claude Code Studio', 'sliders', '', true)}
    <div class="settings-tabs"><button class="stab active" data-stab="look">${icon('sun', 14)}外观</button><button class="stab" data-stab="chat">${icon('message', 14)}对话</button><button class="stab" data-stab="about">${icon('info', 14)}关于与快捷键</button></div>
    <div class="modal-body">
      <div class="set-pane" data-pane="look">
        ${settingRowHtml('主题', '三套主题：暖色黑曜石、静谧深海与暖纸浅色，一键切换。', segSettingHtml('theme', [['dark', '黑曜石', 'moon'], ['midnight', '深海', 'waves'], ['light', '暖纸', 'sun']], s.theme))}
        ${settingRowHtml('界面缩放', 'Ctrl + = 放大、Ctrl + - 缩小、Ctrl + 0 重置；只影响本机显示。', zoomSelect)}
        ${settingRowHtml('侧边栏', '显示会话历史与工作区切换。快捷键 Ctrl+B。', switchHtml('sidebarVisible', s.sidebarVisible !== false))}
        ${settingRowHtml('右侧检查器', '实时查看上下文用量、项目文件与 Git 变更。快捷键 Ctrl+J。', switchHtml('inspectorVisible', s.inspectorVisible !== false))}
        ${settingRowHtml('检查器默认页', '打开右侧面板时优先显示的标签。', `<div class="seg">${[['overview', '概览', 'layers'], ['files', '文件', 'folder'], ['changes', '变更', 'git-branch']].map(o => `<button class="${s.inspectorTab === o[0] ? 'active' : ''}" data-set-inspector-tab="${o[0]}">${icon(o[2], 13)}${o[1]}</button>`).join('')}</div>`)}
      </div>
      <div class="set-pane hidden" data-pane="chat">
        ${settingRowHtml('显示思考过程', '展示 Claude 在回答前的推理摘要（可展开查看全文）。', switchHtml('showThinking', s.showThinking !== false))}
        ${settingRowHtml('默认展开思考内容', '思考卡片出现时自动展开，适合观察推理过程。', switchHtml('expandThinking', !!s.expandThinking))}
        ${settingRowHtml('自动跟随最新输出', '当时间线位于底部时，新内容到达后自动滚动。', switchHtml('autoScroll', s.autoScroll !== false))}
        ${settingRowHtml('显示每轮完成摘要', '在每轮结束时显示轮次、耗时与成本。', switchHtml('showTurnSummary', s.showTurnSummary !== false))}
        ${settingRowHtml('权限提示音', '收到权限审批请求时播放一声轻提示。', switchHtml('soundOnPermission', !!s.soundOnPermission))}
        ${settingRowHtml('默认权限模式', '新会话的初始权限策略，可在会话中随时切换。', modeSelect)}
        ${settingRowHtml('默认模型', '“跟随设置”使用 Claude Code 自身配置；新会话默认使用这里选择的模型。', modelSelect)}
        ${settingRowHtml('默认思考强度', '新会话的初始思考强度（低 / 中 / 高 / 超高 / 最高）；也可在输入框随时切换。', effortSelect)}
        ${settingRowHtml('默认上下文长度', '新会话的有效上下文窗口（通过 --autocompact 设定）；也可在输入框随时切换。', contextSelect)}
        ${settingRowHtml('发送快捷键', '选择 Enter 或 Ctrl+Enter 发送消息；Shift+Enter 始终换行。', segSettingHtml('send-key', [['enter', 'Enter 发送'], ['ctrl-enter', 'Ctrl+Enter 发送']], s.sendKey || 'enter'))}
      </div>
      <div class="set-pane hidden" data-pane="about">
        <div class="about-card"><div class="about-logo">${sparkLogo(58)}</div><div class="about-name">Claude Code Studio</div><div class="about-ver">v${esc(state.appVersion || '1.0.0')} · Rust + WebView2 原生桌面版</div><div class="about-desc">把 Claude Code 的强大能力装进一扇为 Windows 精心打磨的窗口：流式对话、工具调用可视化、逐次权限审批、会话恢复、文件与 Git 检查器，尽在掌控。</div></div>
        <div class="about-grid">
          <div class="about-tile"><b>Claude Code CLI</b><span id="about-cli">${esc(cliDescription(cli))}</span></div>
          <div class="about-tile"><b>数据目录</b><span>${esc(paths.appDir || '')}</span></div>
          <div class="about-tile"><b>Claude 会话记录</b><span>${esc(paths.claudeProjects || '')}</span></div>
          <div class="about-tile"><b>当前默认模型</b><span>${esc(state.defaultModel ? shortActualModel(state.defaultModel) : '由 Claude Code 设置决定')}</span></div>
        </div>
        <div class="insp-sec-title" style="margin-top:16px"><span>快捷键</span></div>
        <div class="shortcut-grid">${shortcuts.map(k => `<div class="shortcut-row"><span>${esc(k[1])}</span><kbd>${esc(k[0])}</kbd></div>`).join('')}</div>
        <div class="tool-actions" style="margin-top:12px"><button class="btn btn-ghost" data-settings-action="open-app-dir">${icon('folder-open', 14)}打开数据目录</button><button class="btn btn-ghost" data-settings-action="copy-diag">${icon('copy', 14)}复制诊断报告</button><button class="btn btn-ghost" data-settings-action="refresh-cli">${icon('refresh', 14)}重新检测 CLI</button><button class="btn btn-ghost" data-settings-action="show-shortcuts">${icon('keyboard', 14)}快捷键速查</button><button class="btn btn-ghost" data-settings-action="open-archive">${icon('archive', 14)}回收站</button><button class="btn btn-ghost" data-settings-action="open-memory">${icon('book', 14)}项目记忆</button><button class="btn btn-ghost" data-settings-action="open-prompts">${icon('sparkles', 14)}提示词库</button></div>
      </div>
    </div>
    <div class="modal-foot"><div class="foot-left">${icon('check-circle', 13)}设置会自动保存</div><button class="btn btn-primary" data-action="modal-close">完成</button></div>`;
  openModal({
    className: 'wide', html,
    onMount: (box) => {
      const showTab = (name) => { $$('.stab', box).forEach(b => b.classList.toggle('active', b.dataset.stab === name)); $$('.set-pane', box).forEach(p => p.classList.toggle('hidden', p.dataset.pane !== name)); };
      box.addEventListener('click', (e) => {
        const stab = e.target.closest('.stab'); if (stab) { showTab(stab.dataset.stab); return; }
        const sw = e.target.closest('[data-toggle-setting]'); if (sw) {
          const key = sw.dataset.toggleSetting; const next = !state.settings[key]; saveSettingsNow({ [key]: next });
          sw.classList.toggle('on', next); sw.setAttribute('aria-checked', next ? 'true' : 'false'); applyLayout(); applyTheme();
          const t = activeTab(); if (t && (key === 'showThinking' || key === 'expandThinking')) renderTimeline(t, false);
          return;
        }
        const seg = e.target.closest('[data-set-theme],[data-set-mode],[data-set-send-key],[data-set-inspector-tab]'); if (seg) {
          const ds = seg.dataset;
          if (ds.setTheme) { saveSettingsNow({ theme: ds.setTheme }); applyTheme(); }
          else if (ds.setMode) { saveSettingsNow({ defaultPermissionMode: ds.setMode }); const t = activeTab(); if (t && !t.items.length && !t.runtimeAlive) { t.permissionMode = ds.setMode; renderAllChrome(); } }
          else if (ds.setSendKey) { saveSettingsNow({ sendKey: ds.setSendKey }); }
          else if (ds.setInspectorTab) { saveSettingsNow({ inspectorTab: ds.setInspectorTab }); renderInspector(); }
          $$('button', seg.parentElement).forEach(b => b.classList.toggle('active', b === seg));
          return;
        }
        const sa = e.target.closest('[data-settings-action]'); if (sa) {
          if (sa.dataset.settingsAction === 'open-app-dir') hostCall('open_path', { path: (state.paths || {}).appDir || '' }).catch(err => toast(String(err.message || err), 'error'));
          else if (sa.dataset.settingsAction === 'copy-diag') {
            hostCall('diagnostics', {}).then(report => copyWithToast(JSON.stringify(report, null, 2), '诊断报告已复制')).catch(err => toast('生成诊断报告失败：' + (err.message || err), 'error'));
          }
          else if (sa.dataset.settingsAction === 'refresh-cli') refreshClaudeInfo(true);
          else if (sa.dataset.settingsAction === 'show-shortcuts') openShortcuts();
          else if (sa.dataset.settingsAction === 'open-archive') openArchiveModal();
          else if (sa.dataset.settingsAction === 'open-memory') openMemoryEditor('project');
          else if (sa.dataset.settingsAction === 'open-prompts') openPromptVault();
        }
      });
      showTab(initialTab || 'look');
    },
  });
}

function openShortcuts() {
  const html = `${modalHeadHtml('快捷键速查', '记住这些组合，让双手尽量不离开键盘', 'keyboard', '', true)}<div class="modal-body"><div class="shortcut-grid">${SHORTCUTS.map(k => `<div class="shortcut-row"><span>${esc(k[1])}</span><kbd>${esc(k[0])}</kbd></div>`).join('')}</div><div class="mp-head" style="padding:14px 2px 0;text-transform:none;letter-spacing:0;font-weight:400;line-height:1.65">${icon('info', 12)} 审批弹窗出现时：<b>Enter</b> 仅本次允许，<b>Esc</b> 拒绝。输入框里按 <b>Tab</b> 可接受斜杠命令或 @ 文件建议；任务进行中按 <b>Ctrl+Enter</b> 可把消息加入队列。</div></div><div class="modal-foot"><div class="foot-left">${icon('keyboard', 13)}按 F1 可随时打开本页</div><button class="btn btn-primary" data-action="modal-close">知道了</button></div>`;
  openModal({ className: 'wide', html });
}
