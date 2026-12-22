const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scripts = ['util', 'timeline', 'actions'].map(name => new vm.Script(
  fs.readFileSync(path.join(__dirname, '../ui/js', name + '.js'), 'utf8'), { filename: name + '.js' }
));
const messages = n => Array.from({ length: n }, (_, i) => ({ kind: 'user', id: 'u' + i, text: 'item ' + i }));
function setup(n) {
  const tab = { id: 'chat', items: messages(n), el: { classList: { toggle() {} } }, _pinned: true };
  const state = { settings: {}, activeId: tab.id, tabs: { chat: tab }, tabOrder: [tab.id] };
  const ui = vm.createContext({ state, activeTab: () => state.tabs[state.activeId] });
  for (const script of scripts) script.runInContext(ui);
  return { ui, tab, state };
}

test('a growing conversation rolls forward at the limit and never discards history', () => {
  const { ui, tab } = setup(140);
  ui.paintTimeline(tab);
  assert.equal(tab._renderFrom, 0);
  assert.equal(tab._renderTo, null);
  const all = messages(3000);
  for (const count of [141, 220, 221, 2999, 3000]) {
    tab.items = all.slice(0, count);
    ui.paintTimeline(tab);
    assert.ok(tab._renderFrom > 0);
    assert.ok(count - tab._renderFrom <= 140);
    assert.match(tab.el.innerHTML, /data-action="load-earlier"/);
    assert.ok(tab.el.innerHTML.includes('data-tl-index="' + (count - 1) + '"'));
    assert.ok(!tab.el.innerHTML.includes('data-tl-index="0"'));
  }
  assert.equal(tab.items[0].text, 'item 0');
  assert.equal(tab.items.length, 3000);
});

test('background updates defer rendering and preserve a reader in older history', () => {
  const { ui, tab, state } = setup(3000);
  ui.paintTimeline(tab);
  assert.equal(tab._renderFrom, 2940);
  tab._pinned = false;
  ui.paintTimeline(tab, { from: 81, to: 141 });
  const old = tab.el.innerHTML;
  state.activeId = 'other';
  tab.items[100].text = 'changed';
  tab.items.push({ kind: 'user', id: 'end', text: 'new tail' });
  ui.renderTimeline(tab);
  assert.equal(tab._rendered, false);
  assert.equal(tab.el.innerHTML, old);
  ui.ensureTabEl(tab);
  assert.equal(tab._renderFrom, 81);
  assert.equal(tab._renderTo, 141);
  assert.match(tab.el.innerHTML, /changed/);
  assert.doesNotMatch(tab.el.innerHTML, /new tail/);
  assert.match(tab.el.innerHTML, /data-action="load-later"/);
  assert.equal(ui.isNearBottom(tab, { scrollHeight: 900, clientHeight: 900, scrollTop: 0 }), false);
});

test('hidden thinking does not consume the entire visible window', () => {
  const { ui, tab, state } = setup(3000);
  state.settings.showThinking = false;
  for (let i = 200; i < tab.items.length; i++) tab.items[i].kind = 'thinking';
  ui.paintTimeline(tab);
  assert.equal(tab._renderFrom, 140);
  assert.equal(tab._renderTo, null);
  assert.equal(tab.el.innerHTML.match(/data-tl-index=/g).length, 60);
  assert.equal(ui.timelineOffset(tab, 140, -80), 60);
  assert.equal(ui.timelineOffset(tab, 140, 80), 3000);
});

test('large edits do not exceed the JS call argument limit when opening a tab', () => {
  const { ui } = setup(0);
  const input = { old_string: 'line', new_string: 'line\n'.repeat(180000) };
  assert.equal(ui.describeTool({ name: 'Edit', input }).stats.plus, 180000);
});

test('paging both ways reuses overlapping cards and does not replay queued stream text', () => {
  const { ui, tab } = setup(3000);
  const nodes = [];
  tab.el.children = nodes;
  tab.el.insertAdjacentHTML = (where, html) => {
    const batch = [...html.matchAll(/data-tl-index="(\d+)"/g)].map(([, tlIndex]) => ({
      dataset: { tlIndex }, remove() { nodes.splice(nodes.indexOf(this), 1); },
    }));
    if (where === 'beforeend') nodes.push(...batch);
    else nodes.unshift(...batch);
  };
  ui.timelineAnchor = () => null;
  ui.restoreTimelineAnchor = () => {};
  ui.updateScrollButton = () => {};
  ui.document = { querySelector: () => ({}) };
  ui.paintTimeline(tab);
  tab.el.insertAdjacentHTML('beforeend', tab.el.innerHTML);
  const check = (from, to) => {
    assert.equal(tab._renderFrom, from);
    assert.equal(tab._renderTo, to === 3000 ? null : to);
    assert.deepEqual(nodes.map(el => Number(el.dataset.tlIndex)), Array.from({ length: to - from }, (_, i) => from + i));
  };
  ui.pageTimeline(tab, true);
  check(2860, 3000);
  const overlap = nodes[30];
  ui.pageTimeline(tab, true);
  check(2780, 2920);
  assert.equal(nodes[110], overlap);
  tab.streamPending = new Map([['u2890', {}], ['u2999', {}]]);
  ui.pageTimeline(tab, false);
  check(2860, 3000);
  assert.equal(nodes[30], overlap);
  assert.deepEqual([...tab.streamPending.keys()], ['u2890']);
});

test('large Write previews defer highlighting until visible and keep searchable source', () => {
  const { ui, tab, state } = setup(3000);
  let callback;
  state.find = { query: '' };
  ui.document = { querySelector: () => ({}) };
  ui.IntersectionObserver = class {
    constructor(fn) { callback = fn; }
    disconnect() {}
    observe() {}
  };
  ui.highlightCode = () => '<span>colored</span>';
  const write = { id: 'w', kind: 'tool', name: 'Write', input: { file_path: 'a.js', content: 'a < b' } };
  const html = ui.renderToolCard(write, tab);
  assert.match(html, /data-preview-lang="javascript">a &lt; b/);
  const classes = new Set();
  const code = {
    dataset: { previewLang: 'javascript' }, textContent: 'a < b', isConnected: true,
    classList: { contains: c => classes.has(c), add: c => classes.add(c), remove: c => classes.delete(c) },
    replaceChildren(text) { this.innerHTML = text; },
  };
  tab.el.querySelectorAll = () => [code];
  ui.observeCodePreviews(tab.el);
  callback([{ target: code, isIntersecting: true }]);
  assert.equal(code.innerHTML, '<span>colored</span>');
  state.find.query = 'a < b';
  ui.observeCodePreviews(tab.el);
  callback([{ target: code, isIntersecting: true }]);
  assert.equal(code.innerHTML, 'a < b');
});

test('a late session response neither steals focus nor renders its transcript', async () => {
  const { ui, state } = setup(1);
  const pending = new Map();
  ui.hostCall = (_, { id }) => new Promise(resolve => pending.set(id, resolve));
  ui.tabFromDoc = doc => ({ id: doc.meta.id, items: doc.items });
  ui.renderTabs = () => {};
  ui.activateTab = id => { state.activeId = id; state._requestedSession = null; };
  const slow = ui.openSession('slow');
  const fast = ui.openSession('fast');
  pending.get('fast')({ meta: { id: 'fast' }, items: messages(1) });
  await fast;
  pending.get('slow')({ meta: { id: 'slow' }, items: messages(3000) });
  await slow;
  assert.equal(state.activeId, 'fast');
  assert.equal(state.tabs.slow.el, undefined);
  assert.equal(state.tabs.slow.items.length, 3000);
  assert.equal(state._opening.size, 0);
});
