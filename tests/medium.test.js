const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { setImmediate: tick } = require('node:timers/promises');

const load = name => fs.readFileSync(path.join(__dirname, '../ui/js', name + '.js'), 'utf8');

test('large IPC payloads fetched from the host are dispatched like inline payloads', async () => {
  const dispatched = [];
  const sandbox = {
    fetch: async (url, opts) => {
      assert.match(url, /^\/__payload\/payload-1$/);
      assert.equal(opts.cache, 'no-store');
      return { ok: true, status: 200, json: async () => ({ kind: 'ipc', reqId: 7, ok: true, data: { big: 1 } }) };
    },
    dbg: () => {}, encodeURIComponent, setTimeout, clearTimeout,
  };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(load('state'), context);
  context.window.__ccsDispatch = payload => dispatched.push(payload);
  await context.window.__ccsFetchPayload('payload-1');
  assert.deepEqual(dispatched, [{ kind: 'ipc', reqId: 7, ok: true, data: { big: 1 } }]);
});

test('an unanswered interrupt escalates to a forced close so stopping never stays stuck', async () => {
  const timers = []; const calls = [];
  const tab = {
    id: 't1', closed: false, items: [{ kind: 'user', text: 'hi' }], permissions: [], queue: [], pendingControls: {},
    runtimeAlive: true, turnActive: true, status: 'busy', stopping: false,
  };
  const ui = vm.createContext({
    state: { activeId: 't1', settings: {}, tabs: { t1: tab } },
    activeTab: () => tab,
    hostCall: (cmd) => { calls.push(cmd); return Promise.resolve({ ok: true }); },
    toast: () => {}, chromeSoon: () => {}, renderPermissionHost: () => {}, renderTimeline: () => {}, renderAllChrome: () => {},
    saveSessionSoon: () => {}, finishStream: () => false, shortId: () => 'x',
    clearTimeout: () => {}, setTimeout: (fn) => { timers.push(fn); return timers.length; },
  });
  vm.runInContext(load('claude'), ui);
  await ui.stopGeneration();
  assert.equal(tab.stopping, true);
  assert.ok(calls.includes('claude_interrupt'));
  timers[timers.length - 1]();
  await tick();
  assert.ok(calls.includes('claude_close'));
  assert.equal(tab.stopping, false);
  assert.equal(tab.turnActive, false);
  assert.equal(tab.runtimeAlive, false);
  assert.equal(tab.items.at(-1).kind, 'turn');
  // A second Esc while stopping forces the close immediately.
  tab.runtimeAlive = true; tab.turnActive = true; tab.stopping = true; tab.status = 'busy';
  calls.length = 0;
  await ui.stopGeneration();
  assert.ok(calls.includes('claude_close'));
  assert.equal(tab.stopping, false);
});

test('load more sessions appends the next page without duplicating already loaded ones', async () => {
  const state = { sessions: [{ id: 'a' }], sessionsTotal: 3, sessionsHasMore: true, sessionsLoading: false, projects: [] };
  const requests = []; let rendered = 0;
  const context = vm.createContext({
    state,
    hostCall: async (cmd, args) => {
      requests.push([cmd, args]);
      return { sessions: [{ id: 'a' }, { id: 'b' }], total: 3, hasMore: true, projects: [] };
    },
    toast: () => {}, renderSidebar: () => { rendered++; }, renderProjectSwitch: () => {}, dbg: () => {},
  });
  vm.runInContext(load('actions'), context);
  await context.loadMoreSessions();
  assert.deepEqual(Array.from(state.sessions, s => s.id), ['a', 'b']);
  assert.equal(requests[0][0], 'list_sessions');
  assert.equal(requests[0][1].offset, 1);
  assert.equal(rendered, 1);
  assert.equal(state.sessionsHasMore, true);
  assert.equal(state.sessionsLoading, false);
});

test('opening a modal makes the background inert, focuses the dialog and restores focus on close', () => {
  let focused = 'initial';
  const trigger = { focus() { focused = 'trigger'; } };
  const app = { inert: false, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; } };
  const box = {
    querySelectorAll: () => [], querySelector: () => null, hasAttribute: () => true, setAttribute() {},
    contains: () => false, focus() { focused = 'box'; },
  };
  const host = { innerHTML: '', onkeydown: null, querySelector: () => box };
  const document = { activeElement: trigger, contains: el => el === trigger || el === box, querySelector: () => null };
  const ui = vm.createContext({
    document, dbg: () => {}, esc: v => String(v), state: {}, icon: () => '',
    closePopovers: () => {}, $: sel => (sel === '#modal-root' ? host : sel === '#app' ? app : null),
  });
  vm.runInContext(load('overlays'), ui);
  ui.openModal({ html: '<p>x</p>' });
  assert.equal(app.inert, true);
  assert.equal(app.attrs['aria-hidden'], 'true');
  assert.equal(ui.state.modalOpen.dismissible, true);
  assert.equal(focused, 'box');
  assert.equal(typeof host.onkeydown, 'function');
  ui.closeModal(true);
  assert.equal(app.inert, false);
  assert.equal(app.attrs['aria-hidden'], undefined);
  assert.equal(host.onkeydown, null);
  assert.equal(focused, 'trigger');
});
