const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('all link gestures stay in the app and only a valid Markdown click invokes the browser', () => {
  const listeners = {}, opened = [];
  const env = vm.createContext({
    document: {
      addEventListener(type, fn, capture) {
        if (capture || type === 'contextmenu') listeners[type] = fn;
      },
      querySelector() { return null; },
    },
    URL, state: {}, window: { addEventListener() {} },
    applyTheme() {}, refreshClaudeInfo() {}, hostCall: () => new Promise(() => {}),
    openExternal: href => opened.push(href),
  });
  for (const file of ['util', 'app']) {
    vm.runInContext(readFileSync(path.join(__dirname, '../ui/js', file + '.js'), 'utf8'), env);
  }
  function fire(type, href, markdown = true) {
    const link = { matches: s => s === 'a.md-link' && markdown, getAttribute: () => href };
    const e = {
      target: { closest: s => s.includes('a[href]') && link }, type,
      preventDefault() { this.prevented = true; },
      stopImmediatePropagation() { this.stopped = true; },
    };
    listeners[type](e);
    assert.ok(e.prevented);
    if (type !== 'contextmenu') assert.ok(e.stopped);
  }
  fire('click', 'https://plain.invalid/', false);
  fire('click', 'file:///example.txt');
  fire('click', 'javascript:void(0)');
  fire('auxclick', 'https://example.invalid/');
  fire('contextmenu', 'https://example.invalid/');
  assert.deepEqual(opened, []);
  fire('click', 'HTTPS://Example.invalid/test');
  assert.deepEqual(opened, ['https://example.invalid/test']);
});
