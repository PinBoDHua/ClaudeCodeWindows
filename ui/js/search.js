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
  await openSession(sessionId);
  if (state.activeId === sessionId) focusSearchHitInActiveTab(match || {});
}
function focusSearchHitInActiveTab(match) {
  const tab = activeTab(); if (!tab) return;
  let item = null;
  if (match.itemId) item = findItem(tab, match.itemId);
  if (!item && match.needle) item = tab.items.find(it => (it.kind === 'user' || it.kind === 'assistant') && String(it.text || '').includes(match.needle));
  if (!item && match.needle) { const n = match.needle.slice(0, 14); item = tab.items.find(it => (it.kind === 'user' || it.kind === 'assistant') && String(it.text || '').includes(n)); }
  if (item && tab.el) {
    const el = revealTimelineItem(tab, tab.items.indexOf(item));
    if (el) { tab._pinned = false; el.scrollIntoView({ block: 'center', behavior: 'instant' }); el.classList.add('find-flash'); setTimeout(() => el.classList.remove('find-flash'), 2400); updateScrollButton(); return; }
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
  runFind(input.value, false);
}
function closeFindBar(restoreFocus) {
  const bar = $('#find-bar'); if (!bar || !bar.classList.contains('show')) return;
  bar.classList.remove('show'); runFind('', false);
  if (restoreFocus !== false) { const c = $('#composer-input'); if (c) c.focus(); }
}
const FIND_LIMIT = 400;
function findItemMatches(el, needle) {
  const matches = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const low = node.nodeValue.toLowerCase();
    let idx = low.indexOf(needle);
    if (idx < 0) continue;
    const p = node.parentElement;
    if (!p || p.closest('button, .msg-actions, script, style, .turn-sep') || !timelineTextVisible(p)) continue;
    while (idx >= 0 && idx + needle.length <= node.nodeValue.length) {
      matches.push({ node, idx });
      if (matches.length > FIND_LIMIT) return matches;
      idx = low.indexOf(needle, idx + needle.length);
    }
  }
  return matches;
}
function mountedFindItems(tab) {
  const items = new Map();
  for (const el of tab.el.children) if (el.dataset.tlIndex != null) items.set(Number(el.dataset.tlIndex), el);
  return items;
}
function runFind(query, keepActive) {
  clearTimeout(state._findTimer); clearTimeout(state._findReTimer);
  const tab = activeTab(), q = String(query || ''), previousQuery = state.find.query;
  if (!keepActive || state.find.query !== q) {
    clearFindHighlights();
    state.find = { query: q, hits: [], active: -1, capped: false };
  }
  if (tab?.el && !!previousQuery !== !!q) observeCodePreviews(tab.el);
  if (!tab || !tab.el || !q.trim()) { updateFindBar(); return; }
  const f = state.find, needle = q.toLowerCase(), hits = [], total = tab.items.length;
  f.searching = true;
  if (!keepActive && total > TL_FULL_LIMIT) updateFindBar();
  let index = 0, capped = false;
  // Keep only item/occurrence coordinates between slices. Offscreen items use
  // the same markup and visibility rules without ever joining the live DOM.
  function scan() {
    if (state.find !== f || activeTab() !== tab) return;
    const deadline = performance.now() + 8, mounted = mountedFindItems(tab);
    let template;
    while (index < total && !capped) {
      const itemIndex = index++;
      let el = mounted.get(itemIndex);
      if (!el) {
        template ||= document.createElement('template');
        template.innerHTML = renderItemHtml(tab.items[itemIndex], tab);
        el = template.content.firstElementChild;
      }
      const count = el ? findItemMatches(el, needle).length : 0;
      for (let occurrence = 0; occurrence < count; occurrence++) {
        if (hits.length === FIND_LIMIT) { capped = true; break; }
        hits.push({ itemIndex, occurrence });
      }
      if (total > TL_FULL_LIMIT && performance.now() >= deadline) break;
    }
    if (!capped && index < total) {
      state._findTimer = setTimeout(scan, 0);
      return;
    }
    f.searching = false;
    f.hits = hits; f.capped = capped;
    f.active = Math.min(Math.max(f.active, 0), hits.length - 1);
    updateFindBar();
    if (!keepActive && hits.length) focusFindHit();
    else refreshFindHighlights(tab);
    if (f.dirty) { f.dirty = false; scheduleFindRecompute(); }
  }
  scan();
}
// Paging replaces DOM nodes. Rebuild ranges only for mounted hits, without
// moving the viewport or starting another search.
function refreshFindHighlights(tab) {
  const f = state.find;
  if (tab !== activeTab() || !f.query) return;
  clearFindHighlights();
  const mounted = mountedFindItems(tab), needle = f.query.toLowerCase(), ranges = [];
  let matches, current;
  for (const hit of f.hits) {
    const el = mounted.get(hit.itemIndex); if (!el) continue;
    if (!hit.occurrence) matches = findItemMatches(el, needle);
    const m = matches[hit.occurrence]; if (!m) continue;
    const range = document.createRange();
    range.setStart(m.node, m.idx); range.setEnd(m.node, m.idx + needle.length);
    ranges.push(range);
    if (hit === f.hits[f.active]) current = range;
  }
  try {
    if (window.Highlight && window.CSS && CSS.highlights) {
      CSS.highlights.set('ccs-find', new Highlight(...ranges));
      if (current) CSS.highlights.set('ccs-find-current', new Highlight(current));
    }
  } catch (e) {}
  if (current) current.startContainer.parentElement.closest('[data-item-id]')?.classList.add('find-current-item');
  return current;
}
function focusFindHit() {
  const f = state.find; if (!f || f.active < 0 || !f.hits.length) return;
  const tab = activeTab(); if (!tab) return;
  const itemEl = revealTimelineItem(tab, f.hits[f.active].itemIndex);
  const range = refreshFindHighlights(tab);
  const sc = $('#timeline-scroll'); if (!sc) return;
  const scRect = sc.getBoundingClientRect(), rect = range?.getBoundingClientRect();
  tab._pinned = false;
  // Reach the hit before either paging edge can fire during a smooth scroll.
  if (rect && (rect.top !== 0 || rect.height !== 0)) { const target = sc.scrollTop + (rect.top - scRect.top) - sc.clientHeight * 0.36; sc.scrollTo({ top: Math.max(0, target), behavior: 'instant' }); }
  else if (itemEl) itemEl.scrollIntoView({ block: 'center', behavior: 'instant' });
  updateFindBar();
}
function updateFindBar() {
  const f = state.find || { hits: [], active: -1 }; const count = $('#find-count'); if (!count) return;
  const disabled = !f.hits.length;
  ['find-prev', 'find-next'].forEach(id => { const b = $('#' + id); if (b) b.disabled = disabled; });
  if (f.searching && !f.hits.length) { count.textContent = '查找中…'; count.classList.remove('no-hit'); }
  else if (!f.query) { count.textContent = ''; count.classList.remove('no-hit'); }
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
  if (f.searching) { f.dirty = true; return; }
  clearTimeout(state._findReTimer);
  state._findReTimer = setTimeout(() => { const b = $('#find-bar'); const cur = state.find; if (b && b.classList.contains('show') && cur && cur.query) runFind(cur.query, true); }, 170);
}
function initFindBar() {
  const input = $('#find-input'); if (!input || input.dataset.bound) return; input.dataset.bound = '1';
  input.addEventListener('input', () => { runFind('', false); state._findTimer = setTimeout(() => runFind(input.value, false), 110); });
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
