/* Timeline DOM: messages, thinking, tool cards, turn dividers, streaming updates. */
// Long terminal transcripts can hold thousands of timeline items. Rendering every card
// up front builds a six-figure DOM (tens of MB of HTML) and stalls session switches for
// seconds, so big conversations render the newest slice first and pull earlier history
// in lazily when the user scrolls up to it.
const TL_TAIL_ITEMS = 60;
const TL_CHUNK_ITEMS = 80;
const TL_FULL_LIMIT = 140;
/* Streaming thinking text lives in its own 300px scroll box, so pinning the outer timeline
 * is not enough: the newest reasoning lines appear below the fold unless the inner box
 * follows them too. Follow the live tail by default; if the reader scrolls up inside the
 * box we stop following and remember their offset until they return to the bottom (or
 * collapse and reopen the card). */
function thinkingFollow(tab, id) {
  return !(tab && tab._thinkFollow && tab._thinkFollow.get(id) === false);
}
function setThinkingFollow(tab, id, follow) {
  if (!tab || !id) return;
  if (!tab._thinkFollow) tab._thinkFollow = new Map();
  tab._thinkFollow.set(id, !!follow);
}
function pinThinkingText(tab, textEl) {
  if (!textEl) return false;
  const card = textEl.closest ? textEl.closest('.thinking-card') : null;
  const id = card ? card.dataset.itemId : '';
  if (id && !thinkingFollow(tab, id)) return false;
  textEl.scrollTop = textEl.scrollHeight;
  return true;
}
function restoreThinkingScroll(tab) {
  if (!tab || !tab.el) return;
  const list = tab.el.querySelectorAll('.thinking-card.streaming.open .thinking-text');
  for (const el of list) {
    const card = el.closest('.thinking-card'); const id = card ? card.dataset.itemId : '';
    if (!pinThinkingText(tab, el) && id && tab._thinkScroll && tab._thinkScroll.has(id)) el.scrollTop = tab._thinkScroll.get(id);
  }
}
function ensureTabEl(tab) {
  if (!tab.el) {
    tab.el = document.createElement('div'); tab.el.className = 'timeline-inner'; tab._pinned = true; tab._rendered = false;
    // Scroll events do not bubble, but a capture listener on the wrapper still sees
    // every inner thinking-text scroll and can tell whether the reader is at the tail.
    tab.el.addEventListener('scroll', (e) => {
      const t = e.target;
      if (!t || !t.classList || !t.classList.contains('thinking-text')) return;
      const card = t.closest('.thinking-card'); const id = card && card.dataset.itemId; if (!id) return;
      setThinkingFollow(tab, id, t.scrollHeight - t.scrollTop - t.clientHeight < 28);
      if (!tab._thinkScroll) tab._thinkScroll = new Map();
      tab._thinkScroll.set(id, t.scrollTop);
    }, { capture: true, passive: true });
  }
  if (!tab._rendered || tab._showThinking !== state.settings.showThinking ||
      tab._expandThinking !== state.settings.expandThinking) paintTimeline(tab);
  return tab.el;
}

// Offsets refer to the original items (including hidden thinking blocks), so
// search, live updates and both paging directions use the same coordinates.
function timelineOffset(tab, start, count) {
  const n = tab.items.length;
  if (state.settings.showThinking !== false) return Math.max(0, Math.min(n, start + count));
  let i = start;
  while (count < 0 && i > 0) { if (tab.items[--i].kind !== 'thinking') count++; }
  while (count > 0 && i < n) { if (tab.items[i++].kind !== 'thinking') count--; }
  return i;
}
function timelineWindow(tab) {
  const n = tab.items.length;
  if (n <= TL_FULL_LIMIT) return { from: 0, to: n };
  const from = tab._renderFrom;
  // A new tab starts at zero. Roll the window forward as it grows, but keep
  // the reader's window fixed when newer messages arrive below it.
  if (from == null || (tab._pinned !== false && n - from > TL_FULL_LIMIT)) {
    return { from: timelineOffset(tab, n, -TL_TAIL_ITEMS), to: n };
  }
  return { from, to: Math.min(tab._renderTo ?? n, timelineOffset(tab, from, TL_FULL_LIMIT)) };
}
function earlierAnchorHtml(from) {
  if (from <= 0) return '';
  return `<div class="tl-earlier"><button type="button" class="tl-earlier-btn" data-action="load-earlier" title="加载更早的消息">${icon('history', 14)}<span>显示更早的 ${fmtFull(from)} 条消息</span><kbd>向上滚动自动加载</kbd></button></div>`;
}
function laterAnchorHtml(remaining) {
  if (remaining <= 0) return '';
  return `<div class="tl-later"><button type="button" class="tl-earlier-btn" data-action="load-later">${icon('arrow-down', 14)}<span>显示后续 ${fmtFull(remaining)} 条消息</span><kbd>向下滚动自动加载</kbd></button></div>`;
}
let timelineObserver = null;
// A single Write preview can contain thousands of syntax spans. Keep the
// escaped source available immediately, then color only visible previews.
// While finding, keep one text node per preview so token boundaries cannot
// change matches or invalidate the active DOM ranges.
let previewObserver = null;
function clearPreviewColors(code) {
  if (!code.classList.contains('hljs')) return;
  code.replaceChildren(code.textContent);
  code.classList.remove('hljs');
}
function observeCodePreviews(root) {
  if (typeof IntersectionObserver !== 'function') return;
  if (!previewObserver) {
    previewObserver = new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) {
        if (!target.isConnected || state.find.query) continue;
        if (isIntersecting && !target.classList.contains('hljs')) {
          const html = highlightCode(target.textContent, target.dataset.previewLang);
          if (html != null) { target.innerHTML = html; target.classList.add('hljs'); }
        } else if (!isIntersecting) clearPreviewColors(target);
      }
    }, { root: $('#timeline-scroll') });
  }
  previewObserver.disconnect();
  if (!root) return;
  for (const code of root.querySelectorAll('code[data-preview-lang]')) {
    if (!state.find.query) previewObserver.observe(code);
    else clearPreviewColors(code);
  }
}
function observeTimelineEdges(tab) {
  observeCodePreviews(tab?.el);
  if (typeof IntersectionObserver !== 'function') return;
  if (!timelineObserver) {
    timelineObserver = new IntersectionObserver(entries => {
      const t = activeTab();
      if (!t || state.subagentView) return;
      for (const en of entries) {
        if (!en.isIntersecting || en.target.parentNode !== t.el) continue;
        pageTimeline(t, en.target.classList.contains('tl-earlier'));
        break;
      }
    }, { root: $('#timeline-scroll'), rootMargin: '600px 0px' });
  }
  timelineObserver.disconnect();
  if (tab && tab.id === state.activeId) {
    for (const edge of tab.el.querySelectorAll(':scope > .tl-earlier, :scope > .tl-later')) timelineObserver.observe(edge);
  }
}
function timelineItemEl(tab, index) {
  return tab.el.querySelector(':scope > [data-tl-index="' + index + '"]');
}
// Absolute scrollTop is unstable when offscreen cards revert to estimated
// heights on remount. Save a visible message and its offset in the viewport.
function timelineAnchor(tab, sc) {
  const top = sc.getBoundingClientRect().top;
  const items = tab.el.children;
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].getBoundingClientRect().bottom < top) lo = mid + 1;
    else hi = mid;
  }
  const el = items[lo]?.matches('[data-tl-index]') ? items[lo] : items[lo + 1];
  return el ? { index: Number(el.dataset.tlIndex), offset: el.getBoundingClientRect().top - top } : null;
}
function restoreTimelineAnchor(tab, sc, anchor) {
  const el = anchor && timelineItemEl(tab, anchor.index);
  if (!el) { sc.scrollTop = tab.scrollTop || 0; return; }
  // The first pass uses estimated offscreen heights. Correct after layout
  // only while the reader hasn't moved or switched to another viewport.
  let top;
  const align = () => {
    sc.scrollTop += el.getBoundingClientRect().top - sc.getBoundingClientRect().top - anchor.offset;
    top = tab.scrollTop = sc.scrollTop;
  };
  align();
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (tab === activeTab() && !state.subagentView && el.isConnected && sc.scrollTop === top) align();
  }));
}
function pageTimeline(tab, earlier) {
  if (!tab || !tab.el || state.subagentView) return;
  const n = tab.items.length, from = tab._renderFrom, to = tab._renderTo ?? n;
  if (earlier ? !from : to >= n) return;
  const sc = $('#timeline-scroll');
  const anchor = timelineAnchor(tab, sc);
  const start = earlier ? timelineOffset(tab, from, -TL_CHUNK_ITEMS) : to;
  const end = earlier ? from : timelineOffset(tab, to, TL_CHUNK_ITEMS);
  const nextFrom = earlier ? start : Math.max(from, timelineOffset(tab, end, -TL_FULL_LIMIT));
  const nextTo = earlier ? Math.min(to, timelineOffset(tab, start, TL_FULL_LIMIT)) : end;
  const html = timelineItemsHtml(tab, start, end);
  // Newly mounted items already contain pending text. Overlapping items
  // retain their old DOM and still need their queued deltas.
  if (tab.streamPending?.size) {
    for (let i = start; i < end; i++) tab.streamPending.delete(tab.items[i].id);
  }
  // Reuse the overlapping cards, including their inner scroll positions.
  for (const el of Array.from(tab.el.children)) {
    const i = Number(el.dataset.tlIndex);
    if (!(i >= nextFrom && i < nextTo)) el.remove();
  }
  tab.el.insertAdjacentHTML(earlier ? 'afterbegin' : 'beforeend', html);
  if (nextFrom) tab.el.insertAdjacentHTML('afterbegin', earlierAnchorHtml(nextFrom));
  if (nextTo < n) tab.el.insertAdjacentHTML('beforeend', laterAnchorHtml(n - nextTo));
  tab._renderFrom = nextFrom;
  tab._renderTo = nextTo < n ? nextTo : null;
  tab._pinned = false;
  restoreTimelineAnchor(tab, sc, anchor);
  observeTimelineEdges(tab);
  updateScrollButton();
  if (typeof refreshFindHighlights === 'function') refreshFindHighlights(tab);
}
// History search can jump directly to a distant item without mounting all
// intervening cards. The caller positions the returned element in the viewport.
function revealTimelineItem(tab, index) {
  if (!tab.el || index < 0 || index >= tab.items.length) return null;
  if (index < tab._renderFrom || index >= (tab._renderTo ?? tab.items.length)) {
    const from = timelineOffset(tab, index, -Math.floor(TL_TAIL_ITEMS / 2));
    tab._pinned = false;
    paintTimeline(tab, { from, to: timelineOffset(tab, from, TL_TAIL_ITEMS) });
    observeTimelineEdges(tab);
    updateScrollButton();
  }
  return timelineItemEl(tab, index);
}
/** Whether text inside `el` belongs to a visible timeline card. Mirrors the CSS
 *  display:none of collapsed thinking/tool bodies by checking the card's open state
 *  instead of reading offsetParent: layout reads on every text node would force the
 *  browser to lay out offscreen (content-visibility: auto) messages, which stalls the
 *  in-conversation find bar for seconds on very long conversations. */
function timelineTextVisible(el) {
  const body = el && el.closest ? el.closest('.thinking-body, .tool-body') : null;
  if (!body) return true;
  const card = body.closest('.thinking-card, .tool-card');
  return !card || card.classList.contains('open');
}
function isNearBottom(tab, sc) {
  return tab._renderTo == null && sc.scrollHeight - sc.scrollTop - sc.clientHeight < 140;
}
function rememberTimelinePosition(tab, sc) {
  tab._pinned = isNearBottom(tab, sc) || (tab._pinned && tab._pinTop === sc.scrollTop);
  tab.scrollTop = sc.scrollTop;
  tab._anchor = tab._pinned ? null : timelineAnchor(tab, sc);
}
function scrollToBottom(tab) {
  if (!tab || tab.id !== state.activeId || state.subagentView) return;
  tab._pinned = true;
  if (tab._renderTo != null) {
    tab._renderFrom = null;
    paintTimeline(tab);
    observeTimelineEdges(tab);
    if (typeof refreshFindHighlights === 'function') refreshFindHighlights(tab);
  }
  repinTimelineBottom(tab);
}
function scrollToBottomIfPinned(tab, allowAuto) {
  if (!tab || tab.id !== state.activeId || !tab._pinned || state.subagentView) return;
  if (state.settings.autoScroll === false && !allowAuto) return;
  requestAnimationFrame(() => {
    if (tab === activeTab() && tab._pinned && !state.subagentView) pinTimelineBottom(tab);
  });
}
function syncTimelineToActive() {
  const tab = activeTab(); const timelineEl = $('#timeline'); const sc = $('#timeline-scroll');
  if (!tab) { timelineEl.replaceChildren(); observeTimelineEdges(null); return; }
  const el = ensureTabEl(tab);
  if (timelineEl.firstElementChild !== el || timelineEl.children.length !== 1) timelineEl.replaceChildren(el);
  timelineEl.classList.toggle('empty', tab.items.length === 0);
  if (sc) {
    if (tab._pinned) repinTimelineBottom(tab);
    else restoreTimelineAnchor(tab, sc, tab._anchor);
  }
  restoreThinkingScroll(tab);
  updateScrollButton();
  observeTimelineEdges(tab);
}
function updateScrollButton() {
  const btn = $('#scroll-bottom'), sc = $('#timeline-scroll'); if (!btn || !sc) return;
  const far = (!state.subagentView && activeTab()?._renderTo != null) || sc.scrollHeight - sc.scrollTop - sc.clientHeight > 260;
  btn.classList.toggle('show', far);
}
function pinTimelineBottom(tab) {
  const sc = $('#timeline-scroll'); if (!sc) return;
  sc.scrollTop = sc.scrollHeight;
  tab._pinTop = tab.scrollTop = sc.scrollTop;
  updateScrollButton();
}
// Offscreen cards initially use estimated heights. Their first layout can grow
// the scroller before the scroll event for our own write is delivered.
function repinTimelineBottom(tab) {
  pinTimelineBottom(tab);
  const pin = () => {
    if (tab !== activeTab() || !tab._pinned || state.subagentView) return;
    pinTimelineBottom(tab);
  };
  requestAnimationFrame(() => { pin(); requestAnimationFrame(pin); });
  setTimeout(pin, 90);
}
function jumpToBottom() {
  const tab = activeTab(); const sc = $('#timeline-scroll'); if (!sc || !tab) return;
  const view = state.subagentView;
  if (!view && tab._renderTo != null) { scrollToBottom(tab); return; }
  sc.scrollTo({ top: sc.scrollHeight, behavior: 'smooth' });
  setTimeout(() => {
    if (tab !== activeTab() || state.subagentView !== view) return;
    if (view) { sc.scrollTop = sc.scrollHeight; tab._subViewPinned = true; updateScrollButton(); }
    else scrollToBottom(tab);
  }, 380);
}
function paintTimeline(tab, range = timelineWindow(tab)) {
  // The snapshot includes pending deltas. Never append them a second time.
  if (tab.streamTimer) flushStreamPending(tab);
  const { from, to } = range;
  tab._renderFrom = from;
  tab._renderTo = to < tab.items.length ? to : null;
  tab._showThinking = state.settings.showThinking;
  tab._expandThinking = state.settings.expandThinking;
  tab.el.innerHTML = tab.items.length
    ? earlierAnchorHtml(from) + timelineItemsHtml(tab, from, to) + laterAnchorHtml(tab.items.length - to)
    : heroHtml(tab);
  tab.el.classList.toggle('empty-hero', tab.items.length === 0);
  tab._rendered = true;
}
function renderTimeline(tab) {
  if (!tab || !tab.el) return;
  // Background events update the model. Build their DOM just once on return,
  // without reading the shared scroller while it belongs to another tab.
  if (state.activeId != null && (tab.id !== state.activeId || state.subagentView)) {
    tab._rendered = false;
    if (tab.streamTimer) flushStreamPending(tab);
    return;
  }
  const sc = tab.id === state.activeId ? $('#timeline-scroll') : null;
  if (sc) rememberTimelinePosition(tab, sc);
  paintTimeline(tab);
  if (!sc) return;
  $('#timeline').classList.toggle('empty', tab.items.length === 0);
  if (tab._pinned && state.settings.autoScroll !== false) repinTimelineBottom(tab);
  else restoreTimelineAnchor(tab, sc, tab._anchor);
  restoreThinkingScroll(tab);
  updateScrollButton();
  observeTimelineEdges(tab);
  if (typeof scheduleFindRecompute === 'function') scheduleFindRecompute();
}
function greetingText() {
  const h = new Date().getHours();
  if (h < 5) return '夜深了'; if (h < 11) return '早上好'; if (h < 14) return '中午好'; if (h < 18) return '下午好'; return '晚上好';
}
const STARTERS = [
  { icon: 'layers', color: 'amber', title: '梳理这个项目', desc: '快速读懂代码库，理清架构与运行方式', prompt: '请梳理当前工作区的项目结构：先阅读 README 和关键配置文件，然后总结技术栈、目录结构、核心模块和运行方式。' },
  { icon: 'bug', color: 'red', title: '定位并修复 Bug', desc: '复现问题、找到根因，给出最小修复并验证', prompt: '请帮我排查这个项目中的一个问题。先运行测试或分析关键代码，定位根因后给出最小修复方案并验证。' },
  { icon: 'flask', color: 'green', title: '补齐自动化测试', desc: '为关键模块编写测试，并实际运行它们', prompt: '请为这个项目里最关键的模块补充自动化测试：先说明测试策略，再实现测试并运行验证。' },
  { icon: 'shield-check', color: 'blue', title: '做一次代码审查', desc: '检查正确性、安全性与可维护性风险', prompt: '请对当前工作区做一次代码审查，重点关注正确性、安全性、边界情况和可维护性，并按优先级列出发现与建议。' },
];
function heroHtml(tab) {
  const cli = state.claude || {};
  const ws = tab.cwd || state.workspace || '';
  const wsName = ws ? basename(ws) : '';
  const cliOk = !!cli.found;
  const detecting = cli.detecting === true;
  const cliLabel = detecting ? '正在检测 Claude Code CLI…' : cliOk ? 'Claude Code ' + esc(cli.version || '已就绪') : '未检测到 Claude Code CLI';
  const meta = `<div class="hero-meta">
      <span class="${detecting ? '' : cliOk ? 'ok' : 'bad'}">${icon(detecting ? 'refresh' : cliOk ? 'check-circle' : 'alert', 14)}${cliLabel}</span>
      <span>${icon('shield', 14)}权限由你掌控</span>
      <span>${icon('history', 14)}会话保存在本地</span>
      <span>${icon('folder', 14)}${ws ? esc(truncate(wsName, 24)) : '尚未选择工作区'}</span>
    </div>`;
  const cliWarn = cliOk || detecting ? '' : `<div class="hero-warn">${icon('alert', 15)}<span>还没有检测到 Claude Code CLI。请先安装并登录 Claude Code，然后重新检测。</span><button class="btn btn-ghost" data-action="refresh-cli">${icon('refresh', 13)}重新检测</button></div>`;
  let body;
  if (!ws) {
    body = `<div class="hero-ws-empty"><p>Claude Code 需要一个项目文件夹作为工作区，才能读取代码、运行命令并保存修改。</p><button class="btn btn-primary" data-action="pick-workspace">${icon('folder-open', 15)}选择项目文件夹</button></div>`;
  } else {
    body = `<div class="starter-grid">${STARTERS.map((s, i) => `<button class="starter" data-action="starter" data-idx="${i}"><span class="starter-ic tool-ic ${s.color}">${icon(s.icon, 17)}</span><span><span class="starter-title">${s.title}</span><span class="starter-desc">${s.desc}</span></span></button>`).join('')}</div>`;
  }
  return `<div class="hero">
      <div class="hero-logo">${sparkLogo(62)}</div>
      <h1>${greetingText()}，想一起构建什么？</h1>
      <div class="hero-sub">${ws ? (cliOk && !detecting ? `Claude Code 已就绪，正在 <code>${esc(wsName)}</code> 中待命。描述你的目标，剩下的交给它。` : `当前工作区 <code>${esc(wsName)}</code>`) : '选择工作区后，Claude Code 就可以开始工作了。'}</div>
      ${cliWarn}
      ${body}${meta}
    </div>`;
}
function renderItemHtml(it, tab) {
  switch (it.kind) {
    case 'user': {
      const atts = (it.atts || []).map(a => `<span class="user-att${a.kind === 'image' ? ' is-image' : ''}">${icon(a.kind === 'image' ? 'image' : 'file', 12)}${esc(a.name)}</span>`).join('');
      return `<div class="item msg-user" data-item-id="${esc(it.id)}"><div><div class="user-bubble"><div class="user-text">${esc(it.text)}</div>${atts ? `<div class="user-atts">${atts}</div>` : ''}</div><div class="user-meta"><button class="msg-act" data-action="quote-item" data-id="${esc(it.id)}">${icon('corner-down-left', 12)}引用</button><span>${fmtTime(it.ts)}</span></div></div></div>`;
    }
    case 'thinking': return renderThinkingHtml(it, tab);
    case 'assistant': return renderAssistantHtml(it, tab);
    case 'tool': return renderToolCard(it, tab);
    case 'turn': return renderTurnHtml(it);
    case 'system': return `<div class="item" data-item-id="${esc(it.id)}"><div class="system-item ${esc(it.tone || 'info')}">${icon(it.tone === 'error' || it.tone === 'warn' ? 'alert' : 'info', 16)}<div class="sys-body">${esc(it.text)}${it.detail ? `<div class="sys-detail">${esc(it.detail)}</div>` : ''}</div></div></div>`;
    default: return '';
  }
}

function thinkingIsOpen(tab, it) {
  if (tab.thinkingOpen && tab.thinkingOpen.has(it.id)) return tab.thinkingOpen.get(it.id);
  return !!state.settings.expandThinking;
}
function renderThinkingHtml(it, tab) {
  if (state.settings.showThinking === false) return '';
  const open = thinkingIsOpen(tab, it);
  // A live stream appends to the same text node, even while the card is closed.
  const text = open || it.streaming ? esc(it.text || '…') : '';
  const chars = (it.text || '').length; const tokens = Math.max(0, Math.round(chars / 3.5));
  const meta = it.streaming ? `${fmtNum(tokens)} tokens · 实时` : `${it.durationMs ? fmtDuration(it.durationMs) + ' · ' : ''}${fmtNum(tokens)} tokens`;
  return `<div class="item"><div class="thinking-card ${open ? 'open' : ''} ${it.streaming ? 'streaming' : ''}" data-item-id="${esc(it.id)}">
    <button class="thinking-head" data-action="toggle-thinking" data-id="${esc(it.id)}"><span class="th-ic">${icon('brain', 14)}</span><span class="thinking-title">${it.streaming ? '正在思考…' : '思考过程'}</span><span class="thinking-meta">${meta}</span><span class="thinking-chev">${icon('chevron-down', 15)}</span></button>
    <div class="thinking-body"><div class="thinking-text">${text}</div></div></div></div>`;
}
// The CLI may report the same text via message_stop, assistant and result.
// Reuse the formatted HTML across timeline rebuilds without persisting it.
const assistantHtmlCache = new WeakMap();
function renderAssistantHtml(it, tab) {
  const streaming = !it.done && it.streaming;
  const text = it.text || '';
  const cached = assistantHtmlCache.get(it);
  let html;
  if (streaming) html = renderMarkdown(text, { streaming: true });
  else if (cached && cached.text === text) html = cached.html;
  else {
    html = renderMarkdown(text);
    assistantHtmlCache.set(it, { text, html });
  }
  const actions = streaming ? '' : `<div class="msg-actions"><button class="msg-act" data-action="quote-item" data-id="${esc(it.id)}">${icon('corner-down-left', 13)}引用</button><button class="msg-act" data-action="copy-item" data-id="${esc(it.id)}">${icon('copy', 13)}复制</button>${it.ts ? `<span class="msg-time">${fmtTime(it.ts)}</span>` : ''}</div>`;
  return `<div class="item assistant-item msg-assistant" data-item-id="${esc(it.id)}"><div class="ai-avatar">${icon('spark', 17)}</div><div class="assistant-main ${streaming ? 'streaming' : ''}"><div class="md-body">${html || (streaming ? '' : '<p class="muted">（空响应）</p>')}</div>${actions}</div></div>`;
}
function renderTurnHtml(it) {
  if (it.stopped) return `<div class="item turn-sep"><span class="line"></span><span class="turn-pill stopped">${icon('circle', 10)}${esc(it.text || '已停止生成')}</span><span class="line"></span></div>`;
  if (it.error) return `<div class="item turn-sep"><span class="line"></span><span class="turn-pill error">${icon('alert', 11)}${esc(it.text || '本轮出错')}</span><span class="line"></span></div>`;
  const parts = [];
  if (it.turns != null) parts.push(`${it.turns} 步`);
  if (it.durationMs != null) parts.push(fmtDuration(it.durationMs));
  if (it.cost != null) parts.push(fmtCost(it.cost));
  return `<div class="item turn-sep"><span class="line"></span><span class="turn-pill">${icon('check', 11)}已完成${parts.length ? ' · ' + parts.join(' · ') : ''}</span><span class="line"></span></div>`;
}
function appendStreamText(el, it, delta) {
  if (!el) return;
  // Replace the initial placeholder, then append only new characters to a
  // single text node so in-conversation find also sees cross-batch matches.
  if (!el.firstChild || it.text.length === delta.length) el.textContent = it.text;
  else el.firstChild.appendData(delta);
}
function updateStreamingDom(el, it, tab, delta) {
  if (!el || !it.streaming || it.done) return;
  if (it.kind === 'thinking') {
    const textEl = el.querySelector('.thinking-text'); appendStreamText(textEl, it, delta);
    const meta = el.querySelector('.thinking-meta'); const tokens = Math.max(1, Math.round((it.text || '').length / 3.5));
    if (meta) meta.textContent = `${fmtNum(tokens)} tokens · 实时`;
    pinThinkingText(tab, textEl);
  } else if (it.kind === 'assistant') {
    appendStreamText(el.querySelector('.assistant-main.streaming .md-body'), it, delta);
  }
}

function compactJson(v) { try { const s = JSON.stringify(v); return s == null ? '' : (s.length > 150 ? s.slice(0, 150) + '…' : s); } catch (e) { return ''; } }
function firstLine(s, n = 96) { const l = String(s || '').split('\n').find(x => x.trim()) || ''; return l.length > n ? l.slice(0, n - 1) + '…' : l; }
function describeTool(it) {
  const name = it.name || 'Tool'; const input = it.input || {}; const tl = name.toLowerCase();
  const fp = input.file_path || input.path || input.notebook_path || '';
  if (tl === 'bash') {
    const cmd = String(input.command || ''); const desc = input.description || '';
    return { ic: 'terminal', color: 'amber', label: '终端', title: desc || firstLine(cmd) || '执行命令', sub: desc ? firstLine(cmd, 120) : (input.timeout ? `超时 ${input.timeout}ms` : ''), cmd, kind: 'bash' };
  }
  if (tl === 'bashoutput' || tl === 'killshell') return { ic: 'terminal', color: 'amber', label: '终端', title: name, sub: compactJson(input), kind: 'generic' };
  if (tl === 'read') {
    let sub = dirname(fp); const bits = []; if (input.offset != null) bits.push(`从第 ${input.offset} 行`); if (input.limit != null) bits.push(`${input.limit} 行`);
    if (bits.length) sub += (sub ? ' · ' : '') + bits.join(' · ');
    return { ic: 'file-text', color: 'blue', label: '读取文件', title: basename(fp) || '文件', sub, fp, kind: 'read' };
  }
  if (tl === 'write') {
    const content = typeof input.content === 'string' ? input.content : ''; const lines = content ? content.split('\n').length : 0;
    return { ic: 'file-plus', color: 'green', label: '写入文件', title: basename(fp) || '新文件', sub: [dirname(fp), lines ? `${lines} 行` : ''].filter(Boolean).join(' · '), fp, kind: 'write', content };
  }
  if (tl === 'edit' || tl === 'multiedit' || tl === 'notebookedit') {
    // A large edit can exceed the engine's argument limit with push(...rows).
    let rows;
    if (Array.isArray(input.edits)) rows = input.edits.flatMap(e => lineDiffRows(e.old_string, e.new_string));
    else if (tl === 'notebookedit') rows = lineDiffRows(String(input.old_source || ''), String(input.new_source || input.cell_source || ''));
    else rows = lineDiffRows(input.old_string, input.new_string);
    const st = diffStats(rows);
    return { ic: 'file-pen', color: 'amber', label: '编辑文件', title: basename(fp) || '文件', sub: dirname(fp), fp, kind: 'edit', stats: st, hasStats: rows.length > 0 };
  }
  if (tl === 'glob') {
    const pat = input.pattern || '**/*'; return { ic: 'folder-open', color: 'blue', label: '查找文件', title: pat, sub: input.path || '', fp: input.path || '', kind: 'generic' };
  }
  if (tl === 'grep') {
    const pat = input.pattern || ''; const sub = [input.path || '', input.glob ? `glob ${input.glob}` : '', input.type ? `type ${input.type}` : ''].filter(Boolean).join(' · ');
    return { ic: 'search', color: 'violet', label: '搜索代码', title: `“${truncate(pat, 46)}”`, sub, fp: input.path && input.path !== '.' ? input.path : '', kind: 'generic' };
  }
  if (tl === 'webfetch') return { ic: 'globe', color: 'blue', label: '抓取网页', title: truncate(String(input.url || '').replace(/^https?:\/\//, ''), 60), sub: truncate(input.prompt || '', 70), kind: 'generic' };
  if (tl === 'websearch') return { ic: 'globe', color: 'blue', label: '网络搜索', title: truncate(input.query || '搜索', 56), sub: '', kind: 'generic' };
  if (tl === 'task' || tl === 'agent') return { ic: 'bot', color: 'violet', label: '子代理', title: input.description || input.subagent_type || '子代理任务', sub: [input.subagent_type || 'general-purpose', input.model || ''].filter(Boolean).join(' · '), kind: 'task' };
  if (tl === 'skill') return { ic: 'book', color: 'violet', label: '技能', title: input.skill || input.command || input.name || '调用技能', sub: input.args || '', kind: 'generic' };
  if (tl === 'toolsearch') return { ic: 'search', color: 'violet', label: '工具检索', title: input.query || '查找工具', sub: input.max_results ? `最多 ${input.max_results} 个` : '', kind: 'generic' };
  if (tl === 'todowrite') return { ic: 'list', color: 'blue', label: '任务清单', title: '更新任务清单', sub: Array.isArray(input.todos) ? `${input.todos.length} 项` : '', kind: 'todo' };
  if (name.startsWith('mcp__')) { const parts = name.split('__'); return { ic: 'plug', color: 'yellow', label: 'MCP · ' + (parts[1] || '工具'), title: parts.slice(2).join('__') || name, sub: compactJson(input), kind: 'generic' }; }
  return { ic: 'wrench', color: 'gray', label: name, title: firstLine(compactJson(input), 64) || name, sub: '', kind: 'generic' };
}
function diffBlockHtml(fp, oldStr, newStr, tag) {
  const rows = lineDiffRows(oldStr, newStr); const st = diffStats(rows);
  return `<div class="diff-view"><div class="diff-head">${icon('file-pen', 12)}<span>${esc(fp || '文件')}</span>${tag ? `<span>· ${esc(tag)}</span>` : ''}<span style="margin-left:auto" class="diff-stat-add">+${st.plus}</span><span class="diff-stat-del">−${st.minus}</span></div><div class="diff-lines">${diffRowsHtml(rows) || '<div class="dl ctx"><span class="sign"></span><span>内容没有变化</span></div>'}</div></div>`;
}
function toolResultBlock(it) {
  if (it.result == null || it.result === '') {
    if (it.noResult) return `<div class="tool-note">${icon('info', 13)}原始记录中没有保存这次工具的输出</div>`;
    if (it.status === 'waiting') return `<div class="tool-note">${icon('shield', 13)}等待你的批准…</div>`;
    if (it.status === 'running') return `<div class="tool-note">${icon('refresh', 13, 'spin')}等待结果…</div>`;
    return `<div class="tool-note">${icon('info', 13)}（没有输出）</div>`;
  }
  const c = clamp(it.result, 60000);
  return `<pre class="tool-pre${it.isError ? ' err' : ''}">${esc(c.text)}${c.truncated ? '\n…（输出过长，已截断）' : ''}</pre>`;
}
function fileActionsHtml(fp) {
  if (!fp) return '';
  return `<div class="tool-actions"><button class="tool-link-btn" data-action="open-file" data-path="${esc(fp)}">${icon('eye', 12)}查看文件</button><button class="tool-link-btn" data-action="open-in-explorer" data-path="${esc(fp)}">${icon('external', 12)}在资源管理器中显示</button></div>`;
}

function toolBodyHtml(it, d, deferCode = false) {
  const input = it.input || {}; const parts = [];
  if (d.kind === 'bash') {
    const c = clamp(d.cmd || '', 8000);
    parts.push(`<div class="term"><div class="term-cmd"><span class="prompt">$</span><span>${esc(c.text)}</span></div></div>`);
    if (it.result) { const r = clamp(it.result, 60000); parts.push(`<pre class="term-out${it.isError ? ' err' : ''}">${esc(r.text)}${r.truncated ? '\n…（输出过长，已截断）' : ''}</pre>`); }
    else parts.push(`<div class="term-wait">${icon('refresh', 12, 'spin')}${it.status === 'waiting' ? '等待你的批准…' : '等待输出…'}</div>`);
    return parts.join('') + (it.result ? `<div class="tool-actions"><button class="tool-link-btn" data-action="copy-tool-result" data-id="${esc(it.id)}">${icon('copy', 12)}复制输出</button></div>` : '');
  }
  if (d.kind === 'edit') {
    const fp = d.fp; const edits = Array.isArray(input.edits) ? input.edits : null;
    if (edits && edits.length) edits.forEach((e, i) => parts.push(diffBlockHtml(fp, e.old_string, e.new_string, edits.length > 1 ? `第 ${i + 1} 处修改` : '')));
    else if (String(it.name || '').toLowerCase() === 'notebookedit') parts.push(diffBlockHtml(fp, String(input.old_source || ''), String(input.new_source || input.cell_source || ''), input.cell_id ? `cell ${input.cell_id}` : ''));
    else if (input.old_string != null || input.new_string != null) parts.push(diffBlockHtml(fp, input.old_string, input.new_string));
    else parts.push(`<div class="tool-sec-title"><span>修改参数</span></div><pre class="tool-pre">${esc(JSON.stringify(input, null, 2))}</pre>`);
    if (it.isError) parts.push(`<div class="tool-sec-title"><span>执行结果</span></div>${toolResultBlock(it)}`);
    else if (it.result) parts.push(`<div class="tool-note">${icon('check-circle', 13)}${esc(firstLine(it.result, 160))}</div>`);
    else if (it.noResult) parts.push(`<div class="tool-note">${icon('info', 13)}原始记录中没有保存执行结果</div>`);
    return parts.join('') + fileActionsHtml(fp);
  }
  if (d.kind === 'write') {
    const fp = d.fp; const content = d.content || ''; const lines = content ? content.split('\n').length : 0; const lang = langFromExt(extOf(fp));
    if (content) {
      const c = clamp(content, 24000);
      const lazy = deferCode && lang !== 'plaintext' && typeof IntersectionObserver === 'function';
      const hi = lazy ? null : highlightCode(c.text, lang);
      const attrs = lazy ? ` data-preview-lang="${esc(lang)}"` : hi != null ? ' class="hljs"' : '';
      parts.push(`<div class="tool-sec-title"><span>写入内容 · ${lines} 行</span><span>${fmtSize(content.length)}</span></div><pre class="tool-pre"><code${attrs}>${hi ?? esc(c.text)}</code></pre>`);
      if (c.truncated || content.length > 24000) parts.push(`<div class="tool-note">${icon('info', 13)}仅预览前 24,000 个字符</div>`);
    } else parts.push(`<div class="tool-note">${icon('file-plus', 13)}创建一个空文件</div>`);
    if (it.isError) parts.push(`<div class="tool-sec-title"><span>执行结果</span></div>${toolResultBlock(it)}`);
    else if (it.result) parts.push(`<div class="tool-note">${icon('check-circle', 13)}${esc(firstLine(it.result, 160))}</div>`);
    return parts.join('') + fileActionsHtml(fp);
  }
  if (d.kind === 'read') {
    const bits = []; if (input.offset != null) bits.push(`起始行 ${input.offset}`); if (input.limit != null) bits.push(`最多 ${input.limit} 行`);
    if (bits.length) parts.push(`<div class="tool-note">${icon('info', 13)}${esc(bits.join(' · '))}</div>`);
    parts.push(toolResultBlock(it));
    return parts.join('') + fileActionsHtml(d.fp);
  }
  if (d.kind === 'task') {
    const sub = it.subagent || null;
    if (sub) {
      parts.push(subagentInlineHtml(sub));
    } else {
      const subs = Array.isArray(it.subLog) ? it.subLog : [];
      if (subs.length) {
        parts.push(`<div class="tool-sec-title"><span>子代理活动</span><span>${subs.length} 条</span></div><div class="sub-log">${subs.map(s => {
          if (s.type === 'tool') return `<div class="sub-line tool">${icon('wrench', 12)}<span>${esc(s.name || 'Tool')}</span><span class="muted">${esc(compactJson(s.input || {}))}</span></div>`;
          if (s.type === 'thinking') return `<div class="sub-line think">${esc(truncate(s.text || '', 700))}</div>`;
          return `<div class="sub-line"><span class="sub-tag">回复</span>${esc(truncate(s.text || '', 5000))}</div>`;
        }).join('')}</div>`);
      }
    }
    if (input.prompt) parts.push(`<div class="tool-sec-title"><span>任务说明</span></div><pre class="tool-pre">${esc(truncate(String(input.prompt), 4000))}</pre>`);
    if (sub && sub.status === 'completed' && sub.summary) {
      parts.push(`<div class="tool-sec-title"><span>最终结果</span></div><div class="md-body sub-result-inline">${renderMarkdown(sub.summary, { streaming: false })}</div>`);
    } else if (sub && sub.status === 'running') {
      parts.push(`<div class="tool-note">${icon('refresh', 12, 'spin')}子代理正在运行，完成后会在这里显示最终结果。</div>`);
    } else {
      parts.push(`<div class="tool-sec-title"><span>最终结果</span></div>${toolResultBlock(it)}`);
    }
    return parts.join('');
  }
  if (d.kind === 'todo') {
    const todos = Array.isArray(input.todos) ? input.todos : [];
    if (todos.length) parts.push(`<div class="todo-list">${todos.map(t => { const st = t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'doing' : 'todo'; const ic = st === 'done' ? 'check-circle' : st === 'doing' ? 'refresh' : 'circle'; return `<div class="todo-row ${st}">${icon(ic, 14, st === 'doing' ? 'spin' : '')}<span>${esc(t.content || t.activeForm || '')}</span></div>`; }).join('')}</div>`);
    return parts.join('') + toolResultBlock(it);
  }
  const inp = compactJson(input);
  if (inp && inp !== '{}') parts.push(`<div class="tool-sec-title"><span>调用参数</span></div><pre class="tool-pre">${esc(JSON.stringify(input, null, 2).slice(0, 20000))}</pre>`);
  parts.push(`<div class="tool-sec-title"><span>输出</span></div>${toolResultBlock(it)}`);
  if (it.result) parts.push(`<div class="tool-actions"><button class="tool-link-btn" data-action="copy-tool-result" data-id="${esc(it.id)}">${icon('copy', 12)}复制输出</button></div>`);
  return parts.join('');
}

function renderToolCard(it, tab) {
  const d = describeTool(it);
  const sub = d.kind === 'task' ? (it.subagent || null) : null;
  const status = sub ? (sub.status === 'running' ? 'running' : sub.status === 'failed' ? 'error' : sub.status === 'stopped' ? 'denied' : 'done') : (it.status || 'done');
  const defOpen = status === 'running' || status === 'waiting' || status === 'error' || status === 'denied' || d.kind === 'edit' || d.kind === 'write';
  const open = tab.toolOpen && tab.toolOpen.has(it.id) ? tab.toolOpen.get(it.id) : defOpen;
  let chip = '';
  if (sub) {
    const st = subagentStatusInfo(sub);
    if (st.cls === 'running') chip = `<span class="tool-status running">${icon('refresh', 12, 'spin')}子代理运行中${sub.startedAt ? ` · <span data-elapsed-since="${sub.startedAt}">${fmtDuration(subagentElapsedMs(sub))}</span>` : ''}</span>`;
    else if (st.cls === 'done') chip = `<span class="tool-status done">${icon('check', 13)}${subagentElapsedMs(sub) ? fmtDuration(subagentElapsedMs(sub)) : '已完成'}</span>`;
    else if (st.cls === 'error') chip = `<span class="tool-status error">${icon('alert', 12)}子代理失败</span>`;
    else chip = `<span class="tool-status denied">${icon('shield', 12)}已停止</span>`;
  }
  else if (status === 'running') chip = `<span class="tool-status running">${icon('refresh', 12, 'spin')}${it.streamingArgs ? '准备参数' : (it.permissionDecision && it.permissionDecision !== 'deny' ? '已批准 · 执行中' : '运行中')}</span>`;
  else if (status === 'waiting') chip = `<span class="tool-status waiting">${icon('shield', 12)}等待批准</span>`;
  else if (status === 'denied') chip = `<span class="tool-status denied">${icon('shield', 12)}已拒绝</span>`;
  else if (status === 'error') chip = `<span class="tool-status error">${icon('alert', 12)}失败</span>`;
  else chip = `<span class="tool-status done">${icon('check', 13)}${it.durationMs != null ? fmtDuration(it.durationMs) : '完成'}</span>`;
  const statsHtml = d.hasStats ? `<span class="tool-label"><span class="diff-stat-add">+${d.stats.plus}</span> <span class="diff-stat-del">−${d.stats.minus}</span></span>` : '';
  let subLine = d.sub;
  if (sub) {
    const extra = [sub.background ? '后台' : '', sub.progress || sub.description || ''].filter(Boolean);
    subLine = [d.sub].concat(extra).filter(Boolean).join(' · ');
  }
  const openBtn = d.kind === 'task' ? `<button class="subagent-open-btn ${sub && sub.status === 'running' ? 'running' : ''}" data-action="open-subagent" data-id="${esc(it.id)}" title="进入子代理，查看它的实时思考、回复和工具调用">${sub && sub.status === 'running' ? icon('refresh', 13, 'spin') : icon('bot', 13)}<span>${sub && sub.status === 'running' ? '子代理进度' : '进入子代理'}</span>${icon('chevron-right', 12)}</button>` : '';
  return `<div class="item"><div class="tool-card ${sub ? 'subagent-card' : ''} status-${esc(status)} ${open ? 'open' : ''}" data-item-id="${esc(it.id)}">
    <div class="tool-head-row">
      <button class="tool-head" data-action="toggle-tool" data-id="${esc(it.id)}">
        <span class="tool-ic ${d.color}">${icon(d.ic, 16)}</span>
        <span class="tool-titles"><span class="tool-title-row"><span class="tool-title">${esc(d.title)}</span><span class="tool-label">${esc(d.label)}</span>${statsHtml}</span>${subLine ? `<span class="tool-sub">${esc(subLine)}</span>` : ''}</span>
        ${chip}<span class="tool-chev">${icon('chevron-down', 15)}</span>
      </button>
      ${openBtn}
    </div>
    <div class="tool-body">${open ? toolBodyHtml(it, d, tab.items.length > TL_FULL_LIMIT) : ''}</div>
  </div></div>`;
}
// Index the outer wrapper too, including turn separators and nested tool cards.
function timelineItemsHtml(tab, from, to) {
  if (!tab._seenIds) tab._seenIds = new Set();
  const items = tab.items || []; const start = Math.max(0, from || 0); const end = Math.min(items.length, to == null ? items.length : to);
  const out = [];
  for (let i = start; i < end; i++) {
    const it = items[i];
    let h = renderItemHtml(it, tab);
    if (!h) continue;
    const fresh = tab._seenIds.has(it.id) ? '' : ' fresh';
    out.push(h.replace('<div class="item', `<div data-tl-index="${i}" class="item${fresh}`));
    tab._seenIds.add(it.id);
  }
  return out.join('');
}
