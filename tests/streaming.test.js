const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const modules = ['vendor/marked.js', 'js/util.js', 'js/timeline.js', 'js/claude.js'].map(filename =>
  new vm.Script(fs.readFileSync(path.join(__dirname, '../ui', filename), 'utf8'), { filename })
);
const noop = () => {};
function setup() {
  const input = { value: '' };
  const tab = {
    id: 't', cwd: 'D:/project', status: 'busy', turnActive: true, items: [], usage: {},
    queue: [], permissions: [], attachments: [],
    el: { classList: { toggle: noop }, querySelectorAll: () => [] },
  };
  const ui = vm.createContext({
    URL, state: { settings: { showTurnSummary: false } }, activeTab: () => tab,
    document: { querySelector: selector => selector === '#composer-input' ? input : null },
    setTimeout: fn => fn, clearTimeout: noop, saveSessionSoon: noop, scheduleGitRefresh: noop,
    toast: noop, autoResizeComposer: noop, updateComposerUI: noop, renderQueueBar: noop,
    focusComposer: noop, renderPermissionHost: noop, renderTabs: noop,
  });
  for (const script of modules) script.runInContext(ui);
  const stream = (type, data) => ui.onStreamEvent(tab, { event: { type, index: 0, ...data } });
  const write = text => stream('content_block_delta', { delta: { type: 'text_delta', text } });
  return { ui, input, tab, stream, write };
}

test('busy send queues the text and its attachments and preserves rejected drafts', async () => {
  const { ui, input, tab } = setup();
  const file = { path: 'notes.md' };
  tab.attachments.push(file);
  input.value = tab.draft = '  follow up  ';
  await ui.sendCurrentMessage();
  assert.equal(tab.queue.length, 1);
  assert.equal(tab.queue[0].text, 'follow up');
  assert.equal(tab.queue[0].atts[0], file);
  assert.equal(input.value, '');
  assert.equal(tab.draft, '');
  assert.equal(tab.attachments.length, 0);
  for (const text of ['   ', '/clear', '/clear now']) {
    input.value = text;
    ui.enqueueCurrentMessage();
    assert.equal(input.value, text);
    assert.equal(tab.queue.length, 1);
  }
  const sent = [];
  ui.submitPrompt = (_tab, text, atts) => sent.push([text, atts[0]]);
  await ui.flushQueue(tab);
  assert.equal(sent.length, 0);
  tab.turnActive = false; tab.status = 'idle';
  await ui.flushQueue(tab);
  assert.deepEqual(sent, [['follow up', file]]);
});

test('stream batches append text only, cancel on rebuild and format once at completion', () => {
  const { ui, tab, stream, write } = setup();
  const writes = [];
  const body = {
    set textContent(text) {
      writes.push(text);
      this.firstChild = { appendData: delta => writes.push(delta) };
    },
    set innerHTML(html) { assert.fail('stream must stay plain text'); },
  };
  tab.el.querySelector = () => ({ querySelector: () => body });
  let parses = 0;
  const parse = ui.marked.parse;
  ui.marked = { parse(...args) { parses++; return parse(...args); } };
  ui.document.createElement = () => ({ appendChild(fragment) { this.innerHTML = fragment; }, querySelectorAll: () => [] });
  ui.DOMPurify = { sanitize: () => '<p>formatted</p>' };
  stream('message_start', { message: { id: 'm' } });
  stream('content_block_start', { content_block: { type: 'text' } });
  write('<a '); write('href="https://example.org">');
  tab.streamTimer();
  write('next'); tab.streamTimer();
  assert.deepEqual(writes, ['<a href="https://example.org">', 'next']);
  write('</a>');
  ui.renderTimeline(tab);
  assert.equal(tab.streamTimer, null);
  assert.match(tab.el.innerHTML, /&lt;a .*next&lt;\/a&gt;/);
  // A long reply must only touch the new characters at each 50ms tick.
  const chunk = '字'.repeat(34);
  for (let i = 0; i < 600; ++i) { write(chunk); tab.streamTimer(); }
  assert.equal(writes.length, 602);
  assert.equal(writes.slice(2).join('').length, 20400);
  assert.equal(parses, 0);
  write(' **last**');
  stream('message_stop');
  assert.match(tab.el.innerHTML, /<p>formatted<\/p>/);
  assert.match(tab.items[0].text, /\*\*last\*\*$/);
  ui.onAssistantComplete(tab, { message: { id: 'm', content: [{ type: 'text', text: tab.items[0].text }] } });
  assert.equal(parses, 1);
  assert.equal(tab.streamTimer, null);
  tab.items[0].text += ' updated';
  ui.renderTimeline(tab);
  assert.equal(parses, 2);
});

test('thinking streams replace the placeholder, keep a single text node and follow the tail', () => {
  const { ui, tab, stream } = setup();
  const body = {
    firstChild: { data: '…' }, scrollHeight: 560,
    set textContent(text) { this.firstChild = { data: text, appendData(value) { this.data += value; } }; },
  };
  tab.el.querySelector = () => ({ querySelector: selector => selector === '.thinking-text' ? body : null });
  stream('content_block_start', { content_block: { type: 'thinking' } });
  const write = thinking => {
    stream('content_block_delta', { delta: { type: 'thinking_delta', thinking } });
    tab.streamTimer();
  };
  write('first');
  const node = body.firstChild;
  write(' second');
  assert.equal(body.firstChild, node);
  assert.equal(node.data, 'first second');
  assert.equal(body.scrollTop, body.scrollHeight);
});

test('result, interruption and process exit finalize partial streams without message_stop', () => {
  for (const end of ['result', 'interrupt', 'exit']) {
    const { ui, tab, stream, write } = setup();
    stream('content_block_start', { content_block: { type: 'text' } });
    write('partial');
    if (end === 'exit') ui.onProcessExit(tab, { code: 1 });
    else ui.onResult(tab, { is_error: end === 'interrupt', terminal_reason: end });
    assert.equal(tab.items[0].done, true);
    assert.equal(tab.items[0].streaming, false);
    assert.equal(tab.streamTimer, null);
    assert.match(tab.el.innerHTML, /partial/);
    assert.doesNotMatch(tab.el.innerHTML, /assistant-main streaming/);
  }
});

test('Markdown rejects non-web links and falls back to escaped source when sanitization fails', () => {
  const { ui } = setup();
  assert.equal(ui.safeMarkdownHref('HTTPS://Example.org/a'), 'https://example.org/a');
  assert.equal(ui.safeMarkdownHref('http://localhost:8080/'), 'http://localhost:8080/');
  for (const url of ['//example.org', '#local', 'javascript:void(0)', 'file:///x', 'https://', 'data:text/html,abc']) {
    assert.equal(ui.safeMarkdownHref(url), '');
  }
  ui.document.createElement = () => ({});
  ui.DOMPurify = { sanitize() { throw new Error('unavailable'); } };
  const text = '<a href="https://example.org">link</a>';
  for (const streaming of [true, false]) {
    const html = ui.renderMarkdown(text, { streaming });
    assert.match(html, /&lt;a href=/);
    assert.doesNotMatch(html, /<a /);
  }
});

test('approval echoes the request ID without replacing tool input and keeps permission suggestions', async () => {
  const { ui, tab } = setup();
  const suggestions = [{ type: 'addRules' }];
  const calls = [];
  ui.hostCall = (cmd, payload) => calls.push({ cmd, payload });
  for (const decision of ['allow', 'always', 'deny']) {
    tab.permissions.push({ requestId: decision, suggestions, input: { path: 'foo' } });
    await ui.resolvePermission(tab, decision, decision);
    const { cmd, payload } = calls.at(-1);
    assert.equal(cmd, 'claude_permission');
    assert.equal(payload.sessionId, tab.id);
    assert.equal(payload.requestId, decision);
    assert.equal(payload.behavior, decision === 'deny' ? 'deny' : 'allow');
    assert.equal(Object.hasOwn(payload, 'updatedInput'), false);
    assert.equal(payload.updatedPermissions, decision === 'always' ? suggestions : undefined);
  }
});

test('permission submission is single-flight, retryable and tracks CLI cancellations', async () => {
  const { ui, tab } = setup();
  const calls = [];
  ui.hostCall = (_, payload) => new Promise((resolve, reject) => calls.push({ payload, resolve, reject }));
  tab.permissions.push({ requestId: 'read' });
  tab.status = 'waiting_permission';
  const submit = ui.resolvePermission(tab, 'read', 'allow');
  await ui.resolvePermission(tab, 'read', 'allow');
  assert.equal(calls.length, 1);
  calls[0].reject(new Error('missing tool input'));
  await submit;
  assert.equal(tab.permissions.length, 1);
  const deny = ui.resolvePermission(tab, 'read', 'deny');
  assert.equal(calls[1].payload.behavior, 'deny');
  calls[1].resolve();
  await deny;
  assert.equal(tab.permissions.length, 0);
  assert.equal(tab.status, 'busy');
  ui.state.tabs = { t: tab };
  tab.permissions.push({ requestId: 'cancel' });
  ui.handleClaudeEvent('t', { type: 'control_cancel_request', request_id: 'cancel' });
  assert.equal(tab.permissions.length, 0);
});

test('stopping during CLI discovery cannot send the delayed prompt', async () => {
  const { ui, tab } = setup();
  const calls = [];
  let started;
  ui.hostCall = async cmd => {
    calls.push(cmd);
    if (cmd === 'claude_start') return new Promise(resolve => { started = resolve; });
  };
  ui.renderAllChrome = noop;
  const send = ui.ensureRuntimeAndSend(tab, 'cancelled', []);
  await ui.stopGeneration();
  started({ pid: 42 });
  await send;
  assert.deepEqual(calls, ['claude_start', 'claude_close']);
  assert.equal(tab.turnActive, false);
  assert.equal(tab.runtimeAlive, false);
});
