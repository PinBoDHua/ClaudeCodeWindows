const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scripts = ['util', 'timeline', 'claude', 'actions'].map(name =>
  new vm.Script(fs.readFileSync(path.join(__dirname, '../ui/js', name + '.js'), 'utf8'), { filename: name + '.js' })
);

function setup(items) {
  const tab = { items, toolOpen: new Map(), thinkingOpen: new Map() };
  const ui = vm.createContext({
    state: { settings: {} }, activeTab: () => tab, requestAnimationFrame: fn => fn(),
    scheduleFindRecompute() { ui.findUpdates++; }, findUpdates: 0,
  });
  for (const script of scripts) script.runInContext(ui);
  return { ui, tab };
}

function makeCard(ui, item, body) {
  let open = false;
  const card = {
    classList: { contains: () => open, toggle: (_, value) => { open = value; } },
    querySelector: sel => sel === (item.kind === 'tool' ? '.tool-body' : '.thinking-text') ? body : null,
  };
  const button = { dataset: { action: 'toggle-' + item.kind, id: item.id }, closest: () => card };
  return { card, toggle: () => ui.handleAction(button) };
}

test('collapsed tool results stay out of the timeline and expand from nested subagent data', () => {
  const item = { id: 'read', kind: 'tool', name: 'Read', input: { file_path: 'a.js' }, result: '<private>' + 'x'.repeat(60000) };
  const { ui, tab } = setup([{ kind: 'tool', id: 'parent', subagent: { events: [item] } }]);
  let renders = 0;
  const render = ui.toolBodyHtml;
  ui.toolBodyHtml = (...args) => { renders++; return render(...args); };
  const html = ui.renderItemHtml(item, tab);
  assert.match(html, /a\.js/);
  assert.doesNotMatch(html, /private/);
  assert.equal(renders, 0);
  const body = { replaceChildren() { this.innerHTML = ''; } };
  const { toggle } = makeCard(ui, item, body);
  toggle();
  assert.equal(renders, 1);
  assert.match(body.innerHTML, /&lt;private&gt;/);
  assert.match(body.innerHTML, /data-action="open-file"/);
  assert.match(ui.renderItemHtml(item, tab), /&lt;private&gt;/);
  toggle();
  assert.equal(body.innerHTML, '');
  assert.doesNotMatch(ui.renderItemHtml(item, tab), /private/);
  assert.equal(ui.findUpdates, 2);
  item.result = 'new output';
  toggle();
  assert.match(body.innerHTML, /new output/);
});

test('tools open by default still show their bodies unless explicitly collapsed', () => {
  const item = { id: 'write', kind: 'tool', name: 'Write', input: { file_path: 'notes.txt', content: 'new text' } };
  const { ui, tab } = setup([item]);
  assert.match(ui.renderItemHtml(item, tab), /new text/);
  tab.toolOpen.set(item.id, false);
  assert.doesNotMatch(ui.renderItemHtml(item, tab), /new text/);
});

test('finished thinking is materialized as plain text only while expanded', () => {
  const item = { id: 'think', kind: 'thinking', text: '<result> & details', done: true };
  const { ui, tab } = setup([item]);
  const html = ui.renderItemHtml(item, tab);
  assert.doesNotMatch(html, /details/);
  assert.match(html, /tokens/);
  const body = {};
  const { toggle } = makeCard(ui, item, body);
  toggle();
  assert.equal(body.textContent, item.text);
  assert.match(ui.renderItemHtml(item, tab), /&lt;result&gt; &amp; details/);
  toggle();
  assert.equal(body.textContent, '');
  assert.equal(ui.findUpdates, 2);
});

test('opening a live thinking card leaves pending deltas to the stream batch', () => {
  const item = { id: 'live', kind: 'thinking', text: 'first', streaming: true };
  const { ui, tab } = setup([item]);
  assert.match(ui.renderItemHtml(item, tab), /first/);
  const body = {
    firstChild: { data: 'first', appendData(delta) { this.data += delta; } },
    set textContent(_) { assert.fail('stream text node must survive a toggle'); },
    scrollHeight: 250,
  };
  const { card, toggle } = makeCard(ui, item, body);
  item.text += ' second';
  toggle();
  assert.equal(body.scrollTop, body.scrollHeight);
  ui.updateStreamingDom(card, item, tab, ' second');
  assert.equal(body.firstChild.data, item.text);
  toggle();
});
