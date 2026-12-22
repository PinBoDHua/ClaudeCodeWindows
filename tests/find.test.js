const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = new vm.Script(fs.readFileSync(path.join(__dirname, '../ui/js/search.js'), 'utf8'));
function setup(items) {
  const classes = new Set(['show']);
  const classList = { contains: c => classes.has(c), remove: c => classes.delete(c), add: c => classes.add(c) };
  const bar = { classList }, count = { classList }, highlights = new Map();
  const scroller = {
    scrollTop: 0, clientHeight: 100, getBoundingClientRect: () => ({ top: 0 }),
    scrollTo(opts) { assert.equal(opts.behavior, 'instant'); this.scrollTop = opts.top; },
  };
  const tab = { items, el: {} }, reveals = [], pending = new Set();
  function card(i) {
    const el = { dataset: { tlIndex: String(i) }, classList };
    const node = (text, hidden, button) => ({
      nodeValue: text, parentElement: { hidden, closest: s => s === '[data-item-id]' || button ? el : null },
    });
    el.nodes = [node(items[i]), node('hidden', true), node('button', false, true)];
    return el;
  }
  const mount = i => { tab.el.children = [card(i)]; };
  mount(items.length - 1);
  let clock = 0;
  const ui = vm.createContext({
    state: { find: {} }, activeTab: () => tab, TL_FULL_LIMIT: 140,
    CSS: { highlights }, Highlight: class { constructor(...ranges) { this.ranges = ranges; } },
    $: s => ({ '#find-bar': bar, '#find-count': count, '#timeline-scroll': scroller })[s],
    document: {
      readyState: 'loading', addEventListener() {}, querySelectorAll: () => [],
      createTreeWalker(el) { let i = 0; return { nextNode: () => el.nodes[i++] }; },
      createRange: () => ({
        setStart(node, offset) { this.startContainer = node; this.offset = offset; }, setEnd() {},
        getBoundingClientRect: () => ({ top: 100, height: 20 }),
      }),
      createElement(tag) {
        assert.equal(tag, 'template');
        return { content: {}, set innerHTML(i) { this.content.firstElementChild = card(i); } };
      },
    },
    NodeFilter: { SHOW_TEXT: 4 }, timelineTextVisible: p => !p.hidden,
    renderItemHtml: item => items.indexOf(item), observeCodePreviews() {},
    revealTimelineItem(_, i) { reveals.push(i); mount(i); return tab.el.children[0]; },
    performance: { now: () => ++clock },
    setTimeout(fn) { pending.add(fn); return fn; }, clearTimeout: fn => pending.delete(fn),
  });
  ui.window = ui;
  script.runInContext(ui);
  function drain() {
    let remaining = 100;
    for (const fn of pending) { assert.ok(--remaining > 0); pending.delete(fn); fn(); }
  }
  return { ui, tab, count, pending, highlights, reveals, mount, drain };
}

test('find uses the visible text of a small conversation synchronously and caps at 400', () => {
  const { ui, count, highlights, pending } = setup(['abc'.repeat(401)]);
  for (const query of ['hidden', 'button']) {
    ui.runFind(query);
    assert.equal(count.textContent, '无匹配');
  }
  ui.runFind('ABC');
  assert.equal(count.textContent, '1 / 400+');
  assert.equal(highlights.get('ccs-find').ranges.length, 400);
  assert.equal(pending.size, 0);
});

test('find scans offscreen cards in slices, reveals only the selected hit and rebinds after paging', () => {
  const items = Array.from({ length: 180 }, (_, i) => i === 2 ? 'hit HIT' : i === 179 ? 'hit' : String(i));
  const { ui, tab, count, pending, highlights, reveals, mount, drain } = setup(items);
  ui.runFind('hit');
  assert.equal(pending.size, 1);
  ui.scheduleFindRecompute();
  drain();
  assert.equal(count.textContent, '1 / 3');
  assert.deepEqual(reveals, [2]);
  assert.equal(highlights.get('ccs-find').ranges.length, 2);
  ui.stepFind(1);
  assert.equal(highlights.get('ccs-find-current').ranges[0].offset, 4);
  mount(179);
  ui.refreshFindHighlights(tab);
  assert.deepEqual(reveals, [2, 2]);
  assert.equal(highlights.get('ccs-find').ranges.length, 1);
  assert.equal(highlights.has('ccs-find-current'), false);
  ui.stepFind(1);
  assert.equal(reveals.at(-1), 179);
  assert.equal(tab.el.children.length, 1);
});

test('changing the query or closing find cancels stale scans before they can navigate', () => {
  const { ui, pending, reveals, highlights, drain } = setup(Array.from({ length: 180 }, (_, i) => String(i)));
  ui.runFind('123');
  const old = [...pending][0];
  ui.runFind('124');
  old();
  drain();
  assert.deepEqual(reveals, [124]);
  ui.runFind('125');
  ui.closeFindBar(false);
  assert.equal(pending.size, 0);
  assert.equal(highlights.size, 0);
  assert.equal(ui.state.find.hits.length, 0);
});
