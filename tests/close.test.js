const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { setImmediate: tick } = require('node:timers/promises');

// Run the actual event bindings, dispatcher and IPC bridge. Only the host
// replies and user confirmation are driven by the test. Debounce timers stay idle.
function setup() {
  const requests = [], confirmations = [];
  const button = { addEventListener: (name, fn) => { button[name] = fn; } };
  const window = { addEventListener() {}, ipc: { postMessage: msg => requests.push(JSON.parse(msg)) } };
  const context = vm.createContext({
    window, document: { addEventListener() {} }, $: sel => sel === '#win-close' ? button : null,
    uid: () => 'id', applyTheme() {}, refreshClaudeInfo() {}, debounce: fn => fn, setTimeout: () => 1, clearTimeout() {},
    confirmDialog: () => new Promise(resolve => confirmations.push(resolve)),
  });
  for (const name of ['state', 'app']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../ui/js', name + '.js'), 'utf8'), context);
  }
  assert.equal(requests.shift().cmd, 'bootstrap'); // Keep boot pending and supply session data directly.
  const state = vm.runInContext('state', context);
  state.ready = true;
  function tab(id, items = [{ kind: 'user', text: 'first' }]) {
    state.tabOrder.push(id);
    return state.tabs[id] = context.makeTab({ id, items });
  }
  async function reply(request, ok = true) {
    window.__ccsDispatch({ kind: 'ipc', reqId: request.reqId, ok, data: { meta: request.meta }, error: 'disk full' });
    await tick();
  }
  return {
    state, tab, requests, confirmations, reply, click: button.click,
    close: () => window.__ccsDispatch({ kind: 'closeRequested' }),
    checkpoint: () => window.__ccsDispatch({ kind: 'checkpoint' }),
    save: context.saveSession, edit: context.saveSessionSoon,
    settings: context.saveSettingsSoon, settingsNow: context.saveSettingsNow,
  };
}

test('native and titlebar close share one flush and wait for both saves', async () => {
  const h = setup();
  h.edit(h.tab('chat'));
  h.settings({ zoom: 1.2 });
  h.close();
  h.click();
  assert.deepEqual(h.requests.map(r => r.cmd).sort(), ['save_session', 'save_settings']);
  await h.reply(h.requests[1]);
  assert.equal(h.requests.length, 2);
  await h.reply(h.requests[0]);
  assert.deepEqual(h.requests.slice(2).map(r => r.action), ['close']);
  assert.equal(h.confirmations.length, 0);
});

test('Windows end-session query saves changes without closing if logoff is cancelled', async () => {
  const h = setup();
  h.edit(h.tab('chat'));
  h.settings({ theme: 'light' });
  h.checkpoint();
  await h.reply(h.requests[0]);
  await h.reply(h.requests[1]);
  assert.deepEqual(h.requests.map(r => r.cmd).sort(), ['save_session', 'save_settings']);
  assert.equal(h.state.closing, false);
  assert.equal(h.confirmations.length, 0);
});

test('a save in progress cannot clear later changes or skip another tab', async () => {
  const h = setup();
  const tab = h.tab('chat');
  h.save(tab);
  h.settingsNow({ theme: 'light' });
  h.click();
  tab.items[0].text = 'latest';
  h.edit(tab);
  await h.reply(h.requests[0]);
  assert.equal(tab.dirtySave, true);
  h.edit(h.tab('another'));
  h.settings({ theme: 'dark' });
  assert.equal(h.requests.length, 2);
  await h.reply(h.requests[1]);
  const writes = h.requests.slice(2);
  assert.equal(writes.length, 3);
  assert.equal(writes.find(r => r.id === 'chat').items[0].text, 'latest');
  assert.ok(writes.some(r => r.id === 'another'));
  assert.deepEqual(writes.find(r => r.cmd === 'save_settings').settings, { theme: 'dark' });
  for (const write of writes) await h.reply(write);
  assert.equal(tab.dirtySave, false);
  assert.equal(h.requests[5].action, 'close');
});

test('failed writes can be cancelled and retried without reverting newer settings', async () => {
  const h = setup();
  const tab = h.tab('chat');
  h.settingsNow({ theme: 'light', zoom: 1.1 });
  h.edit(tab);
  h.close();
  h.settings({ theme: 'midnight' });
  await h.reply(h.requests[0], false);
  await h.reply(h.requests[1], false);
  assert.equal(h.confirmations.length, 0);
  assert.deepEqual(h.requests[2].settings, { theme: 'midnight', zoom: 1.1 });
  await h.reply(h.requests[2], false);
  h.close();
  assert.equal(h.requests.length, 3);
  assert.equal(h.confirmations.length, 1);
  h.confirmations[0](false);
  await tick();
  assert.equal(h.requests[3].action, 'cancelClose');
  await h.reply(h.requests[3]);
  assert.equal(tab.dirtySave, true);
  h.click();
  const retry = h.requests.slice(4);
  assert.deepEqual(retry.find(r => r.cmd === 'save_settings').settings, { theme: 'midnight', zoom: 1.1 });
  assert.ok(retry.some(r => r.cmd === 'save_session'));
  for (const write of retry) await h.reply(write);
  assert.equal(h.requests.at(-1).action, 'close');
});

test('successive immediate writes are serialized and only the latest snapshot decides exit', async () => {
  const h = setup();
  const tab = h.tab('chat');
  h.settingsNow({ theme: 'light', zoom: 1.2 });
  h.save(tab);
  h.settingsNow({ theme: 'midnight' });
  tab.items[0].text = 'new';
  h.save(tab);
  h.close();
  assert.equal(h.requests.length, 2);
  await h.reply(h.requests[0], false);
  await h.reply(h.requests[1], false);
  assert.equal(h.confirmations.length, 0);
  assert.deepEqual(h.requests[2].settings, { theme: 'midnight', zoom: 1.2 });
  assert.equal(h.requests[3].items[0].text, 'new');
  await h.reply(h.requests[2]);
  await h.reply(h.requests[3]);
  assert.equal(h.requests[4].action, 'close');
});

test('an immediate settings write still requires confirmation if it fails', async () => {
  const h = setup();
  h.settingsNow({ theme: 'light' });
  h.close();
  await h.reply(h.requests[0], false);
  assert.equal(h.requests.length, 1);
  h.confirmations[0](true);
  await tick();
  assert.equal(h.requests[1].action, 'close');
});

test('snapshot an active stream even when no debounce timer is pending', async () => {
  const h = setup();
  h.tab('stream', [{ kind: 'assistant', streaming: true, text: 'partial' }]).turnActive = true;
  h.edit(h.tab('empty', []));
  h.close();
  assert.equal(h.requests[0].items[0].text, 'partial');
  await h.reply(h.requests[0]);
  assert.equal(h.requests[1].action, 'close');
});

test('continuous edits cannot silently exhaust the shutdown save budget', async () => {
  const h = setup();
  const tab = h.tab('chat');
  h.edit(tab);
  h.close();
  for (let i = 0; i < 3; i++) {
    tab.items[0].text += 'x';
    h.edit(tab);
    await h.reply(h.requests[i]);
  }
  assert.equal(h.confirmations.length, 1);
  assert.equal(tab.dirtySave, true);
  assert.ok(h.requests.every(r => r.cmd === 'save_session'));
});

test('failed session save leaves the tab open and prevents archiving', async () => {
  const tab = { id: 'chat', items: [{ kind: 'user' }], title: 'chat' };
  const env = vm.createContext({
    state: { tabs: { chat: tab }, sessions: [] },
    isBusyTab: () => false, cancelRuntimeStart() {}, confirmDialog: async () => true,
    saveSession: async () => false, icon: () => '', esc: s => s, truncate: s => s,
    hostCall: () => assert.fail('must not archive on save failure'),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../ui/js/actions.js'), 'utf8'), env);
  assert.equal(await env.closeTab('chat'), false);
  await env.archiveSession('chat');
  assert.equal(env.state.tabs.chat, tab);
  assert.ok(!tab.closed);
});
