/* v0.4 discovery: read-only global conversation search + in-conversation find bar. */
function searchTerms(query) { return String(query || '').trim().split(' ').filter(Boolean); }
function markSearchTerms(text, query) {
  const s = String(text || ''); const terms = searchTerms(query); if (!terms.length) return esc(s);
  const lower = s.toLowerCase(); const ranges = [];
  for (const term of terms) {
    const lt = term.toLowerCase(); if (!lt) continue; let from = 0, guard = 0;
    while (guard++ < 40) { const i = lower.indexOf(lt, from); if (i < 0) break; ranges.push([i, i + lt.length]); from = i + Math.max(1, lt.length); }
  }
  if (!ranges.length) return esc(s);
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = []; for (const r of ranges) { const last = merged[merged.length - 1]; if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else merged.push([r[0], r[1]]); }
  let out = '', cur = 0;
  for (const [a, b] of merged) { if (a > cur) out += esc(s.slice(cur, a)); out += '<mark>' + esc(s.slice(a, b)) + '</mark>'; cur = b; }
  if (cur < s.length) out += esc(s.slice(cur));
  return out;
}
function openGlobalSearch(initialQuery) {
  const gs = { query: '', items: [], active: -1, seq: 0, timer: null, error: '', hint: true, total: 0, scanned: null, deep: false, nativeTotal: 0 };
  state.gs = gs;
  const html = `<div class="gs-head">${icon('search', 18)}<input id="gs-q" type="text" spellcheck="false" autocomplete="off" placeholder="搜索所有会话内容… 空格分隔多个关键词" value="${esc(initialQuery || '')}"><kbd>Esc</kbd></div>
    <div class="gs-meta" id="gs-meta"></div>
    <div class="gs-results" id="gs-results"></div>
    <div class="modal-foot"><div class="foot-left">${icon('shield-check', 13)}只读搜索：不会修改任何 Studio 会话或 Claude 终端转录</div><button class="btn btn-ghost" data-action="modal-close">关闭</button></div>`;
  openModal({ className: 'wide gs-modal', html, onClose: () => { if (state.gs === gs) state.gs = null; clearTimeout(gs.timer); } });
  const input = $('#gs-q');
  const metaEl = $('#gs-meta');
  if (metaEl) metaEl.addEventListener('click', (e) => {
    if (!e.target.closest('[data-gs-deep]')) return;
    gs.deep = true; runGlobalSearch(input.value);
  });
  input.addEventListener('input', () => { clearTimeout(gs.timer); gs.timer = setTimeout(() => runGlobalSearch(input.value), 200); });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); if (gs.items.length) { gs.active = (gs.active + 1) % gs.items.length; renderGlobalSearch(); } }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (gs.items.length) { gs.active = (gs.active - 1 + gs.items.length) % gs.items.length; renderGlobalSearch(); } }
    else if (e.key === 'Enter') { e.preventDefault(); const it = gs.items[gs.active]; if (it) openSearchHit(it.session.sessionId, it.match); }
  });
  const results = $('#gs-results');
  results.addEventListener('click', (e) => {
    const row = e.target.closest('.gs-item');
    if (row) { const it = gs.items[parseInt(row.dataset.gsIdx, 10)]; if (it) openSearchHit(it.session.sessionId, it.match); return; }
    const head = e.target.closest('.gs-session');
    if (head) { const first = gs.items.find(x => x.si === parseInt(head.dataset.gsSession, 10)); if (first) openSearchHit(first.session.sessionId, null); }
  });
  renderGlobalSearch();
  setTimeout(() => { input.focus(); try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) {} }, 35);
  if (initialQuery && initialQuery.trim()) runGlobalSearch(initialQuery);
}
async function runGlobalSearch(query) {
  const gs = state.gs; if (!gs) return;
  const q = String(query || '').trim(); gs.query = q; gs.error = ''; gs.hint = !q;
  if (!q) { gs.items = []; gs.active = -1; gs.scanned = null; renderGlobalSearch(); return; }
  const my = ++gs.seq; renderGlobalSearch();
  try {
    const res = await hostCall('search_sessions', { query: q, limit: 40, maxNative: gs.deep ? 2000 : 120 });
    if (state.gs !== gs || gs.seq !== my) return;
    const items = [];
    (res.results || []).forEach((session, si) => (session.matches || []).forEach((match, mi) => items.push({ session, match, si, mi })));
    gs.items = items; gs.active = items.length ? 0 : -1; gs.total = res.total || 0; gs.scanned = res.scanned || {}; gs.nativeTotal = Number(res.nativeTotal) || 0;
  } catch (e) { if (state.gs !== gs || gs.seq !== my) return; gs.items = []; gs.active = -1; gs.error = String(e && e.message || e); }
  renderGlobalSearch();
}
function renderGlobalSearch() {
  const gs = state.gs; const meta = $('#gs-meta'), host = $('#gs-results'); if (!gs || !meta || !host) return;
  if (gs.hint) { meta.innerHTML = `${icon('info', 13)} 输入关键词，搜索所有 Studio 会话与本机 Claude 终端会话的内容`; host.innerHTML = `<div class="gs-empty">${icon('search', 26)}<b>搜索全部对话</b><span>支持中文与英文；空格分隔多个关键词会优先展示匹配更多词的会话。<br>点击任意结果即可打开会话并定位到对应消息。</span></div>`; return; }
  if (gs.error) { meta.innerHTML = `${icon('alert', 13)} 搜索失败`; host.innerHTML = `<div class="gs-empty">${icon('alert', 26)}<b>无法完成搜索</b><span>${esc(gs.error)}</span></div>`; return; }
  if (!gs.scanned) { meta.innerHTML = `${icon('refresh', 13, 'spin')} 正在搜索全部会话…`; host.innerHTML = `<div class="gs-empty">${icon('refresh', 26, 'spin')}<b>正在只读检索…</b></div>`; return; }
  const sc = gs.scanned || {};
  const nativeShown = sc.native || 0; const nativeTotal = Math.max(gs.nativeTotal || 0, nativeShown);
  const deepHint = (!gs.deep && nativeTotal > nativeShown) ? ` <button class="link-btn gs-deep-btn" data-gs-deep="1">搜索全部原生会话（还有 ${nativeTotal - nativeShown} 条）</button>` : '';
  meta.innerHTML = `${icon('search', 13)} ${gs.items.length ? `找到 <b>${gs.total}</b> 个相关会话` : '没有找到匹配'} · 已检索 ${sc.studio || 0} 个 Studio 会话与 ${nativeShown}/${nativeTotal} 条终端会话${deepHint}`;
  if (!gs.items.length) { host.innerHTML = `<div class="gs-empty">${icon('search', 26)}<b>没有找到包含这些关键词的会话</b><span>试试更短的关键词，或检查是否启用了已归档的会话。</span></div>`; return; }
  let html = '', lastSi = -1;
  gs.items.forEach((x, idx) => {
    const s = x.session;
    if (x.si !== lastSi) {
      lastSi = x.si;
      const src = s.source === 'claude' ? '<span class="si-origin native">Claude 终端</span>' : (s.origin === 'claude' ? '<span class="si-origin">已导入</span>' : '');
      html += `<div class="gs-session" data-gs-session="${x.si}" title="打开这个会话"><div class="gs-session-title">${esc(s.title || '未命名会话')}</div><div class="gs-session-meta">${icon('folder', 12)}${esc(basename(s.cwd || '') || '未知工作区')}<span class="si-sep">·</span>${fmtRel(s.updatedAt)}<span class="si-sep">·</span>${Number(s.matchCount) || (s.matches || []).length} 处匹配${src}</div></div>`;
    }
    const role = x.match.role || 'assistant';
    const roleLabel = role === 'user' ? '你' : role === 'assistant' ? 'Claude' : role === 'title' ? '标题' : '匹配';
    const roleIc = role === 'user' ? 'message' : role === 'assistant' ? 'spark' : 'file-text';
    html += `<div class="gs-item ${idx === gs.active ? 'active' : ''}" data-gs-idx="${idx}"><span class="gs-role ${esc(role)}">${icon(roleIc, 12)}${roleLabel}</span><span class="gs-snippet">${markSearchTerms(x.match.snippet || '', gs.query)}</span><span class="gs-go">${icon('corner-down-left', 13)}</span></div>`;
  });
  host.innerHTML = html;
  const act = host.querySelector('.gs-item.active'); if (act) { try { act.scrollIntoView({ block: 'nearest' }); } catch (e) {} }
}
async function openSearchHit(sessionId, match) {
  closeModal(true);
  const existed = !!state.tabs[sessionId];
  if (!existed) { await openSession(sessionId); await sleep(760); } else { activateTab(sessionId); await sleep(260); }
  focusSearchHitInActiveTab(match || {});
}
function focusSearchHitInActiveTab(match) {
  const tab = activeTab(); if (!tab) return;
  let item = null;
  if (match.itemId) item = findItem(tab, match.itemId);
  if (!item && match.needle) item = tab.items.find(it => (it.kind === 'user' || it.kind === 'assistant') && String(it.text || '').includes(match.needle));
  if (!item && match.needle) { const n = match.needle.slice(0, 14); item = tab.items.find(it => (it.kind === 'user' || it.kind === 'assistant') && String(it.text || '').includes(n)); }
  if (item && tab.el) {
    if (typeof timelineWindowFrom === 'function' && timelineWindowFrom(tab) > 0 && typeof expandTimelineAll === 'function') expandTimelineAll(tab);
    const el = tab.el.querySelector('[data-item-id="' + attrSel(item.id) + '"]');
    if (el) { tab._pinned = false; el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.classList.add('find-flash'); setTimeout(() => el.classList.remove('find-flash'), 2400); updateScrollButton(); return; }
  }
  const sc = $('#timeline-scroll'); if (sc) { tab._pinned = false; sc.scrollTop = 0; updateScrollButton(); }
}

/* ---------- In-conversation find bar (Ctrl+F) ---------- */
function clearFindHighlights() {
  try { if (window.CSS && CSS.highlights) { CSS.highlights.delete('ccs-find'); CSS.highlights.delete('ccs-find-current'); } } catch (e) {}
  document.querySelectorAll('.find-current-item').forEach(el => el.classList.remove('find-current-item'));
}
function openFindBar() {
  if (state.modalOpen) return;
  const bar = $('#find-bar'), input = $('#find-input'); if (!bar || !input) return;
  bar.classList.add('show');
  let seed = ''; try { seed = String(window.getSelection ? window.getSelection().toString() : '').trim(); } catch (e) {}
  if (seed && seed.length <= 80 && seed.indexOf('\n') < 0) input.value = seed;
  input.focus(); input.select();
  if (input.value) runFind(input.value, false); else { state.find = { query: '', hits: [], active: -1, capped: false }; updateFindBar(); }
}
function closeFindBar(restoreFocus) {
  const bar = $('#find-bar'); if (!bar || !bar.classList.contains('show')) return;
  bar.classList.remove('show'); clearTimeout(state._findTimer); clearTimeout(state._findReTimer); clearFindHighlights();
  state.find = { query: '', hits: [], active: -1, capped: false };
  if (restoreFocus !== false) { const c = $('#composer-input'); if (c) c.focus(); }
}
function runFind(query, keepActive) {
  const tab = activeTab(); const q = String(query || ''); const prev = state.find || {};
  clearFindHighlights();
  if (!tab || !tab.el || !q.trim()) { state.find = { query: q, hits: [], active: -1, capped: false }; updateFindBar(); return; }
  // A windowed conversation only has its newest items in the DOM; materialize the rest so
  // find covers the whole conversation, not just what is currently rendered.
  if (typeof timelineWindowFrom === 'function' && timelineWindowFrom(tab) > 0 && typeof expandTimelineAll === 'function') expandTimelineAll(tab);
  const needle = q.toLowerCase(); const hits = []; let capped = false;
  const walker = document.createTreeWalker(tab.el, NodeFilter.SHOW_TEXT, { acceptNode(node) {
    if (!node.nodeValue || !node.parentElement) return NodeFilter.FILTER_REJECT;
    const p = node.parentElement;
    if (p.closest('button, .msg-actions, script, style, .turn-sep')) return NodeFilter.FILTER_REJECT;
    if (typeof timelineTextVisible === 'function' ? !timelineTextVisible(p) : !p.offsetParent) return NodeFilter.FILTER_REJECT;
    return NodeFilter.FILTER_ACCEPT;
  } });
  let node;
  while ((node = walker.nextNode())) {
    const text = node.nodeValue; const low = text.toLowerCase(); let from = 0;
    while (true) {
      const idx = low.indexOf(needle, from); if (idx < 0) break;
      if (hits.length >= 400) { capped = true; break; }
      try {
        const r = document.createRange(); r.setStart(node, idx); r.setEnd(node, idx + needle.length);
        const itemEl = node.parentElement.closest('[data-item-id]');
        hits.push({ range: r, itemId: itemEl ? itemEl.dataset.itemId : '' });
      } catch (e) {}
      from = idx + Math.max(1, needle.length);
    }
    if (capped) break;
  }
  let active = -1;
  if (hits.length) {
    if (keepActive && prev.query === q && typeof prev.active === 'number' && prev.active >= 0) active = Math.min(prev.active, hits.length - 1);
    else active = 0;
  }
  state.find = { query: q, hits, active, capped };
  try { if (window.Highlight && window.CSS && CSS.highlights) CSS.highlights.set('ccs-find', new Highlight(...hits.map(h => h.range))); } catch (e) {}
  updateFindBar(); if (active >= 0) focusFindHit();
}
function focusFindHit() {
  const f = state.find; if (!f || f.active < 0 || !f.hits.length) return;
  const h = f.hits[f.active]; const tab = activeTab();
  try { if (window.Highlight && window.CSS && CSS.highlights) CSS.highlights.set('ccs-find-current', new Highlight(h.range)); } catch (e) {}
  document.querySelectorAll('.find-current-item').forEach(el => el.classList.remove('find-current-item'));
  const p = h.range.startContainer.parentElement; const itemEl = p ? p.closest('[data-item-id]') : null; if (itemEl) itemEl.classList.add('find-current-item');
  const sc = $('#timeline-scroll'); if (!sc) return;
  const scRect = sc.getBoundingClientRect(); let rect = null; try { rect = h.range.getBoundingClientRect(); } catch (e) {}
  if (tab) tab._pinned = false;
  if (rect && (rect.top !== 0 || rect.height !== 0)) { const target = sc.scrollTop + (rect.top - scRect.top) - sc.clientHeight * 0.36; sc.scrollTo({ top: Math.max(0, target), behavior: 'smooth' }); }
  else if (itemEl) itemEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
  updateFindBar();
}
function updateFindBar() {
  const f = state.find || { hits: [], active: -1 }; const count = $('#find-count'); if (!count) return;
  const disabled = !f.hits.length;
  ['find-prev', 'find-next'].forEach(id => { const b = $('#' + id); if (b) b.disabled = disabled; });
  if (!f.query) { count.textContent = ''; count.classList.remove('no-hit'); }
  else if (!f.hits.length) { count.textContent = '无匹配'; count.classList.add('no-hit'); }
  else { count.textContent = (f.active + 1) + ' / ' + f.hits.length + (f.capped ? '+' : ''); count.classList.remove('no-hit'); }
}
function stepFind(dir) {
  const f = state.find; if (!f || !f.hits.length) return;
  f.active = (f.active + dir + f.hits.length) % f.hits.length; focusFindHit();
}
function scheduleFindRecompute() {
  const bar = $('#find-bar'); if (!bar || !bar.classList.contains('show')) return;
  const f = state.find; if (!f || !f.query) return;
  clearTimeout(state._findReTimer);
  state._findReTimer = setTimeout(() => { const b = $('#find-bar'); const cur = state.find; if (b && b.classList.contains('show') && cur && cur.query) runFind(cur.query, true); }, 170);
}
function initFindBar() {
  const input = $('#find-input'); if (!input || input.dataset.bound) return; input.dataset.bound = '1';
  input.addEventListener('input', () => { clearTimeout(state._findTimer); state._findTimer = setTimeout(() => runFind(input.value, false), 110); });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFindBar(); }
  });
  const prev = $('#find-prev'), next = $('#find-next'), close = $('#find-close');
  if (prev) prev.addEventListener('click', () => stepFind(-1));
  if (next) next.addEventListener('click', () => stepFind(1));
  if (close) close.addEventListener('click', () => closeFindBar());
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initFindBar); else initFindBar();
