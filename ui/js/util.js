/* Shared helpers, icons, formatting and markdown rendering. */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const BS = String.fromCharCode(92);
function esc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
function uid() {
  try { if (window.crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
  const b = new Uint8Array(16);
  try { crypto.getRandomValues(b); } catch (e) { for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256); }
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b).map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
function shortId() { return Math.random().toString(36).slice(2, 10); }
function debounce(fn, ms) { let t; return function (...a) { clearTimeout(t); t = setTimeout(() => fn.apply(this, a), ms); }; }
function clamp(s, max = 60000) { const str = String(s == null ? '' : s); if (str.length <= max) return { text: str, truncated: false }; return { text: str.slice(0, max), truncated: true }; }
function truncate(str, n) { str = String(str == null ? '' : str); return str.length > n ? str.slice(0, n - 1) + '…' : str; }
function basename(p) { if (!p) return ''; let s = String(p); while (s.length > 1 && (s.endsWith('/') || s.endsWith(BS))) s = s.slice(0, -1); const i = Math.max(s.lastIndexOf(BS), s.lastIndexOf('/')); return i >= 0 ? s.slice(i + 1) : s; }
function dirname(p) { if (!p) return ''; let s = String(p); while (s.length > 1 && (s.endsWith('/') || s.endsWith(BS))) s = s.slice(0, -1); const i = Math.max(s.lastIndexOf(BS), s.lastIndexOf('/')); return i > 0 ? s.slice(0, i) : ''; }
function pathKey(p) { let s = String(p || '').split('/').join(BS); while (s.length > 1 && s.endsWith(BS)) s = s.slice(0, -1); return s.toLowerCase(); }
function extOf(p) { const b = basename(p); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i + 1).toLowerCase() : ''; }
function cleanTitle(text, max = 38) { const t = String(text || '').replace(/\s+/g, ' ').replace(/^[#>\-*\s]+/, '').trim(); return t.length > max ? t.slice(0, max - 1) + '…' : (t || '新会话'); }
function fmtTime(ts) { if (!ts) return ''; const d = new Date(ts); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }
function fmtRel(ts) {
  if (!ts) return ''; const d = new Date(ts), now = new Date();
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= day0) return fmtTime(ts);
  if (ts >= day0 - 86400000) return '昨天';
  if (ts >= day0 - 6 * 86400000) return `${Math.floor((day0 - ts) / 86400000) + 1} 天前`;
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}
function fmtSessionCost(u) { return (!u || u.cost == null) ? '—' : fmtCost(u.cost); }
function fmtCost(c, fixed) {
  const v = Number(c) || 0;
  if (v === 0) return fixed === false ? '$0' : '$0.0000';
  if (v < 1) return '$' + v.toFixed(4);
  return '$' + v.toFixed(2);
}
function fmtNum(n) {
  n = Number(n) || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'k';
  return String(Math.round(n));
}
function fmtTokens(n) { n = Number(n) || 0; if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M'; if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k'; return String(Math.round(n)); }
function fmtFull(n) { return (Number(n) || 0).toLocaleString('zh-CN'); }
function fmtDuration(ms) {
  ms = Math.max(0, Number(ms) || 0);
  if (ms < 1000) return Math.round(ms) + 'ms';
  if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + 's';
  const m = Math.floor(ms / 60000), s = Math.round((ms % 60000) / 1000);
  return `${m}m ${s}s`;
}
function fmtSize(b) { b = Number(b) || 0; if (b < 1024) return b + ' B'; if (b < 1048576) return (b / 1024).toFixed(b < 10240 ? 1 : 0) + ' KB'; return (b / 1048576).toFixed(1) + ' MB'; }

async function copyText(text) {
  try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return true; } } catch (e) {}
  try {
    const ta = document.createElement('textarea'); ta.value = text; ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta); ta.focus(); ta.select(); const ok = document.execCommand('copy'); ta.remove(); return ok;
  } catch (e) { return false; }
}
function copyWithToast(text, label = '已复制到剪贴板') { copyText(text).then(ok => toast(ok ? label : '复制失败，请手动选择文本复制', ok ? 'ok' : 'error')); }

/* Icons (stroke style, 24x24 viewBox) */
const ICON_PATHS = {
  spark: '<path class="sp-fill" d="M12 2v20M2 12h20M4.9 4.9l14.2 14.2M19.1 4.9 4.9 19.1"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  'folder-open': '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1H3z"/><path d="M3 10h18l-2 8a2 2 0 0 1-2 1.6H5A2 2 0 0 1 3 18z"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>', 'chevron-right': '<path d="m9 6 6 6-6 6"/>', 'chevron-left': '<path d="m15 6-6 6 6 6"/>', 'chevron-up': '<path d="m6 15 6-6 6 6"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
  'panel-left': '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M9 4v16"/>',
  'panel-right': '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M15 4v16"/>',
  'arrow-up': '<path d="M12 19V5M5 12l7-7 7 7"/>', 'arrow-right': '<path d="M5 12h14M12 5l7 7-7 7"/>',
  stop: '<rect class="fill" x="6.5" y="6.5" width="11" height="11" rx="2.2" fill="currentColor" stroke="none"/>',
  paperclip: '<path d="M21.4 11.05 12.25 20.2a6 6 0 0 1-8.49-8.49l9.2-9.19a4 4 0 0 1 5.65 5.66l-9.2 9.19a2 2 0 0 1-2.82-2.83l8.49-8.48"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
  'file-code': '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M10 13l-2 2 2 2M14 17l2-2-2-2"/>',
  'file-text': '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h5"/>',
  'file-plus': '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M12 12v6M9 15h6"/>',
  'file-pen': '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h7"/><path d="M14 2v6h6M20.5 13.5a2.1 2.1 0 0 1 3 3L15 25l-4 1 1-4z" transform="translate(-4 -4) scale(.86)"/>',
  terminal: '<path d="m4 17 6-5-6-5M12 19h8"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18"/>',
  bot: '<rect x="3" y="8" width="18" height="12" rx="3"/><path d="M12 8V4M8.5 14h.01M15.5 14h.01M9 17h6"/>',
  wrench: '<path d="M14.7 6.3a4 4 0 0 0-5.3 5.3L3 18l3 3 6.4-6.4a4 4 0 0 0 5.3-5.3l-2.9 2.9-2.4-2.4z"/>',
  brain: '<path d="M12 3l1.8 4.8L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.7z"/><path d="M19 15l.7 1.8 1.8.7-1.8.7L19 20l-.7-1.8-1.8-.7 1.8-.7z"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  'check-circle': '<circle cx="12" cy="12" r="9"/><path d="m8.5 12 2.4 2.4 4.6-4.8"/>',
  alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/>',
  pencil: '<path d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6"/>',
  'git-branch': '<path d="M6 3v12"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  layers: '<path d="M12 2 2 7l10 5 10-5-10-5z"/><path d="m2 17 10 5 10-5M2 12l10 5 10-5"/>',
  book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/>',
  'hard-drive': '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M7 15h.01M11 15h2"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  dollar: '<path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>',
  external: '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  'shield-check': '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>',
  zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2"/>',
  message: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  sparkles: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
  bug: '<rect x="8" y="6" width="8" height="14" rx="4"/><path d="M12 6V3M19 10h-3M8 10H5M19 15h-3M8 15H5M18 5l-2.5 2.5M6 5l2.5 2.5"/>',
  flask: '<path d="M9 3h6M10 3v6l-5 9a2 2 0 0 0 1.8 3h10.4a2 2 0 0 0 1.8-3l-5-9V3"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  'eye-off': '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 19c-6.4 0-10-7-10-7a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 5c6.4 0 10 7 10 7a18.5 18.5 0 0 1-2.16 3.190m-6.72-1.07a3 3 0 1 1-4.24-4.24M1 1l22 22"/>',
  plug: '<path d="M12 22v-5M9 8V2M15 8V2M6 8h12v4a6 6 0 0 1-12 0z"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  star: '<path d="m12 2.5 2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4l-5.9 3.1 1.2-6.5L2.5 9.4l6.6-.9z"/>',
  'corner-down-left': '<path d="M20 4v7a4 4 0 0 1-4 4H4M9 10l-5 5 5 5"/>',
  circle: '<circle cx="12" cy="12" r="8"/>',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
  home: '<path d="m3 10 9-7 9 7v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 22V12h6v10"/>',
  download: '<path d="M12 3v12M7 10l5 5 5-5M4 21h16"/>',
  keyboard: '<rect x="2" y="5" width="20" height="14" rx="2.5"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M7 13h.01M11 13h.01M15 13h.01M8 16h8"/>',
  'git-commit': '<circle cx="12" cy="12" r="3.5"/><path d="M2 12h6.5M15.5 12H22"/>',
  sidebar: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M9 4v16"/>',
  play: '<path d="M6 4l14 8-14 8z"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  archive: '<rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M5 9v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M10 13h4"/>',
  waves: '<path d="M2 6c2.5 0 2.5 2 5 2s2.5-2 5-2 2.5 2 5 2 2.5-2 5-2M2 12c2.5 0 2.5 2 5 2s2.5-2 5-2 2.5 2 5 2 2.5-2 5-2M2 18c2.5 0 2.5 2 5 2s2.5-2 5-2 2.5 2 5 2 2.5-2 5-2"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2.5"/><circle cx="9" cy="9" r="2"/><path d="m21 15-4.5-4.5L5 21"/>',
  'arrow-down': '<path d="M12 5v14M5 12l7 7 7-7"/>',
  pin: '<path d="M12 17v5M9 3h6l1 8 3 3H5l3-3z"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
  maximize: '<rect x="4" y="4" width="16" height="16" rx="2.5"/>',
  minimize: '<path d="M5 12h14"/>',
};
function icon(name, size = 18, cls = '') {
  const body = ICON_PATHS[name] || ICON_PATHS.wrench;
  return `<svg class="${cls}" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}
function sparkLogo(size = 28) {
  return `<svg viewBox="0 0 64 64" width="${size}" height="${size}" aria-hidden="true"><defs><linearGradient id="lgs${size}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#E88A6C"/><stop offset="1" stop-color="#B94F38"/></linearGradient></defs><rect x="2" y="2" width="60" height="60" rx="15" fill="url(#lgs${size})"/><g stroke="#FFF6EA" stroke-width="5.2" stroke-linecap="round"><path d="M32 11v42M11 32h42M17 17l30 30M47 17 17 47" opacity=".96"/></g><circle cx="32" cy="32" r="7" fill="#FFF6EA"/></svg>`;
}

/* Markdown + syntax highlighting */
const EXT_LANG = { js:'javascript', mjs:'javascript', cjs:'javascript', jsx:'javascript', ts:'typescript', tsx:'typescript', rs:'rust', py:'python', json:'json', jsonc:'json', html:'xml', htm:'xml', xml:'xml', svg:'xml', css:'css', scss:'scss', less:'less', md:'markdown', markdown:'markdown', sh:'bash', bash:'bash', zsh:'bash', ps1:'powershell', toml:'ini', ini:'ini', cfg:'ini', yml:'yaml', yaml:'yaml', c:'c', h:'c', cpp:'cpp', cc:'cpp', hpp:'cpp', cs:'csharp', go:'go', java:'java', sql:'sql', vue:'xml', bat:'dos', cmd:'dos', rb:'ruby', php:'php', swift:'swift', kt:'kotlin', lua:'lua', r:'r', diff:'diff', patch:'diff', dockerfile:'dockerfile', graphql:'graphql', dart:'dart', scala:'scala' };
function langFromExt(ext) { return EXT_LANG[String(ext || '').toLowerCase()] || 'plaintext'; }
function highlightCode(code, lang) {
  try {
    const l = String(lang || '').toLowerCase();
    if (hljs && l && l !== 'plaintext' && hljs.getLanguage(l)) return hljs.highlight(code, { language: l, ignoreIllegals: true }).value;
  } catch (e) {}
  return null;
}
function safeMarkdownHref(href) {
  if (!/^https?:\/\//i.test(href)) return '';
  try { return new URL(href).href; } catch (e) { return ''; }
}
function renderMarkdown(text, opts) {
  const src = String(text == null ? '' : text);
  if (opts && opts.streaming) return esc(src);
  try {
    const html = marked.parse(src, { gfm: true, breaks: true });
    const tpl = document.createElement('div');
    // Only application code may create controls with delegated data-action handlers.
    tpl.appendChild(DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true, ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
      ALLOWED_TAGS: ['a', 'b', 'blockquote', 'br', 'code', 'del', 'details', 'div', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'input', 'kbd', 'li', 'ol', 'p', 'pre', 's', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'u', 'ul'],
      ALLOWED_ATTR: ['align', 'alt', 'checked', 'class', 'colspan', 'disabled', 'href', 'rowspan', 'src', 'start', 'title', 'type'],
    }));
    tpl.querySelectorAll('[class]').forEach(el => {
      const lang = el.tagName === 'CODE' && Array.from(el.classList).find(c => /^language-[\w.+#-]+$/.test(c));
      if (lang) el.className = lang; else el.removeAttribute('class');
    });
    tpl.querySelectorAll('input').forEach(input => {
      if (input.type === 'checkbox') input.disabled = true; else input.remove();
    });
    tpl.querySelectorAll('a[href]').forEach(a => {
      const href = safeMarkdownHref(a.getAttribute('href'));
      if (!href) a.removeAttribute('href');
      else { a.setAttribute('href', href); a.classList.add('md-link'); }
    });
    tpl.querySelectorAll('pre').forEach(pre => {
      const code = pre.querySelector('code'); if (!code) return;
      const lang = code.className.slice(9);
      if (lang && lang !== 'plaintext') {
        const hi = highlightCode(code.textContent, lang);
        if (hi != null) { code.innerHTML = hi; code.classList.add('hljs'); }
      }
      const wrap = document.createElement('div'); wrap.className = 'md-code';
      const bar = document.createElement('div'); bar.className = 'md-code-bar';
      const label = document.createElement('span'); label.className = 'md-code-lang'; label.textContent = lang || 'text';
      const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'md-code-copy'; btn.setAttribute('data-action', 'copy-code'); btn.textContent = '复制';
      bar.appendChild(label); bar.appendChild(btn);
      pre.parentNode.insertBefore(wrap, pre); wrap.appendChild(bar); wrap.appendChild(pre);
    });
    return tpl.innerHTML;
  } catch (e) {
    return '<p>' + esc(src).replace(/\n/g, '<br>') + '</p>';
  }
}
function codeBlockHtml(code, lang) {
  const hi = highlightCode(code, lang);
  return `<pre class="code-block"><code class="${hi != null ? 'hljs' : ''}">${hi != null ? hi : esc(code)}</code></pre>`;
}

/* Compact line diff for Edit / MultiEdit previews */
function lineDiffRows(oldStr, newStr, ctx = 2) {
  const a = String(oldStr == null ? '' : oldStr).split('\n');
  const b = String(newStr == null ? '' : newStr).split('\n');
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let ea = a.length - 1, eb = b.length - 1;
  while (ea >= pre && eb >= pre && a[ea] === b[eb]) { ea--; eb--; }
  if (ea < pre && eb < pre) return [];
  const rows = [];
  const from = Math.max(0, pre - ctx);
  for (let i = from; i < pre; i++) rows.push({ t: 'ctx', s: a[i] });
  for (let i = pre; i <= ea; i++) rows.push({ t: 'minus', s: a[i] });
  for (let i = pre; i <= eb; i++) rows.push({ t: 'plus', s: b[i] });
  const to = Math.min(a.length - 1, ea + ctx);
  for (let i = ea + 1; i <= to; i++) rows.push({ t: 'ctx', s: a[i] });
  return rows;
}
function diffRowsHtml(rows, maxRows = 160) {
  const shown = rows.slice(0, maxRows);
  const cls = (t) => t === 'plus' ? 'add' : t === 'minus' ? 'del' : 'ctx';
  const sign = (t) => t === 'plus' ? '+' : t === 'minus' ? '−' : ' ';
  let html = shown.map(r => `<div class="dl ${cls(r.t)}"><span class="sign">${sign(r.t)}</span><span>${esc(r.s) || ' '}</span></div>`).join('');
  if (rows.length > maxRows) html += `<div class="dl ctx"><span class="sign"></span><span>… 其余 ${rows.length - maxRows} 行已折叠</span></div>`;
  return html;
}
function diffStats(rows) { let plus = 0, minus = 0; rows.forEach(r => { if (r.t === 'plus') plus++; else if (r.t === 'minus') minus++; }); return { plus, minus }; }

/* Toasts */
function toast(message, type = 'info', opts = {}) {
  const host = $('#toast-root'); if (!host) return;
  while (host.children.length >= 4) { host.firstElementChild.remove(); }
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  const ic = type === 'ok' ? 'check-circle' : type === 'error' ? 'alert' : type === 'warn' ? 'alert' : 'info';
  el.innerHTML = `${icon(ic, 17)}<div class="toast-msg">${esc(message)}</div>${opts.action ? `<span class="toast-act">${esc(opts.action.label)}</span>` : ''}`;
  host.appendChild(el);
  const kill = () => { el.classList.add('out'); setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 220); };
  if (opts.action) el.querySelector('.toast-act').addEventListener('click', () => { try { opts.action.fn(); } catch (e) {} kill(); });
  setTimeout(kill, opts.duration || (type === 'error' ? 5200 : 3200));
}

/* Small fuzzy scorer for the command palette */
function fuzzyScore(q, text) {
  q = q.toLowerCase().trim(); text = String(text || '').toLowerCase();
  if (!q) return 1;
  if (text === q) return 100;
  const idx = text.indexOf(q);
  if (idx >= 0) return 70 - Math.min(idx, 20) + (idx === 0 ? 20 : 0);
  let pos = 0, score = 0;
  for (const ch of q) {
    const i = text.indexOf(ch, pos);
    if (i < 0) return 0;
    score += i === pos ? 6 : 2; pos = i + 1;
  }
  return Math.max(1, score - text.length * 0.1);
}
