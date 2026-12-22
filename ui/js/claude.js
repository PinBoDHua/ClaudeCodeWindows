/* Claude Code stream-json protocol handling and conversation actions. */
function isBusyTab(tab) { return !!tab && (tab.turnActive || ['busy', 'starting', 'waiting_permission'].includes(tab.status)); }
function statusLabel(tab) {
  if (!tab) return '';
  switch (tab.status) {
    case 'empty': return '等待开始';
    case 'starting': return '正在启动 Claude…';
    case 'busy': return tab.waitingFirstToken ? '正在思考…' : '正在工作…';
    case 'waiting_permission': return tab.permissions.length > 1 ? `等待你批准 ${tab.permissions.length} 个操作` : '等待你的批准';
    case 'idle': {
      const base = tab.runtimeAlive ? '就绪' : (tab.canResume ? '已就绪 · 可继续' : '就绪');
      const sc = (typeof subagentCounts === 'function') ? subagentCounts(tab) : { running: 0 };
      return sc.running ? `${base} · ${sc.running} 个子代理运行中` : base;
    }
    case 'error': return '出现错误';
    default: return tab.status || '';
  }
}
function tabStatusClass(tab) { return !tab ? 'idle' : (tab.status || 'idle'); }
function findSubagentEventItem(items, id) {
  if (!Array.isArray(items)) return null;
  for (const it of items) {
    if (!it || it.kind !== 'tool' || !it.subagent) continue;
    for (const ev of (it.subagent.events || [])) { if (ev.id === id) return ev; }
    const inner = findSubagentEventItem(it.subagent.events || [], id);
    if (inner) return inner;
  }
  return null;
}
function findItem(tab, id) { return tab.items.find(it => it.id === id) || findSubagentEventItem(tab.items, id); }
function usageNum(v) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; }
function ensureLiveUsage(tab) {
  if (!tab.usage) tab.usage = { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, contextWindow: 0, contextTokens: 0, live: null, turns: 0, durationMs: 0 };
  if (!tab.usage.live || typeof tab.usage.live !== 'object') tab.usage.live = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, hasPrompt: false };
  return tab.usage.live;
}
function sumLiveTokens(live) { return usageNum(live.input) + usageNum(live.cacheRead) + usageNum(live.cacheWrite) + usageNum(live.output); }
/** Records the prompt-side usage of the latest API request (what actually occupies the context window). */
function applyPromptUsage(tab, usage) {
  if (!usage || typeof usage !== 'object') return;
  const live = ensureLiveUsage(tab);
  live.input = usageNum(usage.input_tokens); live.cacheRead = usageNum(usage.cache_read_input_tokens); live.cacheWrite = usageNum(usage.cache_creation_input_tokens);
  const out = usageNum(usage.output_tokens);
  if (out > usageNum(live.output)) live.output = out; else if (!live.hasPrompt) live.output = out;
  live.hasPrompt = true;
  tab.usage.contextTokens = sumLiveTokens(live);
}
/** message_delta only reliably carries the final output_tokens; keep prompt tokens from message_start. */
function applyDeltaUsage(tab, usage) {
  if (!usage || typeof usage !== 'object') return;
  const live = ensureLiveUsage(tab);
  const inTok = usageNum(usage.input_tokens), cr = usageNum(usage.cache_read_input_tokens), cw = usageNum(usage.cache_creation_input_tokens), outTok = usageNum(usage.output_tokens);
  if (!live.hasPrompt && (inTok || cr || cw)) { live.input = inTok; live.cacheRead = cr; live.cacheWrite = cw; live.hasPrompt = true; }
  if (outTok > usageNum(live.output)) live.output = outTok;
  tab.usage.contextTokens = sumLiveTokens(live);
}
/** Claude Code can start a new main turn by itself (e.g. a background subagent finishes and reports back). */
function ensureMainTurnActive(tab) {
  if (tab.turnActive) return;
  if (tab.status === 'idle' || tab.status === 'empty') {
    tab.turnActive = true; tab.turnStartedAt = Date.now(); tab.status = 'busy'; tab.stopping = false; tab.waitingFirstToken = true;
    chromeSoon(tab);
  }
}
function toolResultText(ev, b) {
  let text = flattenResultContent(b.content);
  if (!text && typeof ev.toolUseResult === 'string') text = ev.toolUseResult;
  if (ev.toolUseResult && typeof ev.toolUseResult === 'object') {
    const tur = ev.toolUseResult;
    if (!text && tur.stdout) text = String(tur.stdout);
    if (!text && tur.stderr) text = String(tur.stderr);
    if (!text && tur.file && typeof tur.file.content === 'string') text = tur.file.content;
  }
  return text;
}
function attrSel(id) { return String(id).split(BS).join(BS + BS).split('"').join(BS + '"'); }
function chromeSoon(tab) {
  clearTimeout(tab._chromeTimer);
  tab._chromeTimer = setTimeout(() => { renderTabs(); if (tab.id === state.activeId) { renderChatHead(); updateComposerUI(); renderInspector(); } renderPermissionHost(); }, 40);
}
function scheduleStreamUpdate(tab, item, delta) {
  if (!tab.streamPending) tab.streamPending = new Map();
  const batch = tab.streamPending.get(item.id);
  if (batch) batch.delta += delta;
  else tab.streamPending.set(item.id, { item, delta });
  if (tab.streamTimer) return;
  tab.streamTimer = setTimeout(() => {
    tab.streamTimer = null;
    const pending = Array.from(tab.streamPending.values()); tab.streamPending.clear();
    for (const { item: it, delta } of pending) {
      if (!tab.el || tab._rendered === false || !it.streaming) continue;
      const el = tab.el.querySelector(`[data-item-id="${attrSel(it.id)}"]`);
      if (el) updateStreamingDom(el, it, tab, delta);
    }
    if (state.activeId === tab.id) scrollToBottomIfPinned(tab);
  }, 50);
}
function flushStreamPending(tab) {
  if (tab.streamTimer) { clearTimeout(tab.streamTimer); tab.streamTimer = null; }
  if (tab.streamPending) tab.streamPending.clear();
}
// A failed/interrupted turn may end without message_stop. Finalize the same
// items on every exit path so the last batched text and formatting survive.
function finishStream(tab) {
  flushStreamPending(tab);
  if (!tab.stream) return false;
  let changed = false;
  for (const blk of Object.values(tab.stream.blocks)) {
    const item = findItem(tab, blk.itemId);
    if (!item) continue;
    if (blk.type === 'tool_use' && item.streamingArgs) {
      item.streamingArgs = false;
      try { if (item.inputJson) item.input = JSON.parse(item.inputJson); } catch (err) {}
      changed = true;
    } else if (item.streaming) { item.streaming = false; item.done = true; changed = true; }
  }
  tab.stream = null;
  return changed;
}
function handleClaudeLog(sid, line) {
  const tab = state.tabs[sid]; if (!tab) return;
  tab.lastLog = line;
  if (/error|failed|invalid|not found|denied|refused/i.test(line)) tab.lastErrorLog = line;
  try { console.debug('[claude stderr]', line); } catch (e) {}
}
function handleClaudeEvent(sid, ev) {
  const tab = state.tabs[sid]; if (!tab || tab.closed || !ev) return;
  switch (ev.type) {
    case 'system': onSystemEvent(tab, ev); break;
    case 'stream_event': onStreamEvent(tab, ev); break;
    case 'assistant': onAssistantComplete(tab, ev); break;
    case 'user': onUserToolResults(tab, ev); break;
    case 'result': onResult(tab, ev); break;
    case 'control_request': onControlRequest(tab, ev); break;
    case 'control_cancel_request': finishPermission(tab, ev.request_id, 'cancelled'); break;
    case 'control_response': onControlResponse(tab, ev); break;
    case '__process_exit': onProcessExit(tab, ev); break;
    case '__raw': dbg('claude raw output:', ev.line); break;
    default: break;
  }
}
function onSystemEvent(tab, ev) {
  switch (ev.subtype) {
    case 'init': onInit(tab, ev); break;
    case 'status':
      if (ev.status === 'requesting' && tab.status !== 'waiting_permission') { tab.status = 'busy'; chromeSoon(tab); }
      break;
    case 'thinking_tokens':
      if (tab.stream) { tab.thinkingTokens = ev.estimated_tokens || tab.thinkingTokens; }
      break;
    case 'compact_boundary': {
      const pre = ev.compact_metadata && ev.compact_metadata.pre_tokens;
      addItem(tab, { id: 'sys-' + shortId(), kind: 'system', tone: 'info', text: pre ? `上下文已自动压缩（压缩前 ${fmtTokens(pre)} tokens），对话可以继续。` : '上下文已自动压缩，对话可以继续。', ts: Date.now() });
      break;
    }
    case 'permission_denied': break;
    case 'task_started': case 'task_progress': case 'task_updated': case 'task_notification': case 'background_tasks_changed':
      if (typeof onSubagentSystemEvent === 'function' && onSubagentSystemEvent(tab, ev)) subagentChanged(tab);
      break;
    case 'local_command_output': break;
    default: break;
  }
}
function onInit(tab, ev) {
  const first = !tab.initSeen;
  tab.initSeen = true; tab.canResume = true;
  if (Array.isArray(ev.tools)) tab.tools = ev.tools;
  if (Array.isArray(ev.slash_commands)) tab.slashCommands = ev.slash_commands;
  if (Array.isArray(ev.skills)) tab.skills = ev.skills;
  if (Array.isArray(ev.agents)) tab.agents = ev.agents;
  if (Array.isArray(ev.mcp_servers)) tab.mcpServers = ev.mcp_servers;
  if (ev.model) tab.modelResolved = ev.model;
  if (ev.output_style) tab.outputStyle = ev.output_style;
  if (ev.claude_code_version) tab.claudeVersion = ev.claude_code_version;
  if (ev.permissionMode) tab.serverPermissionMode = ev.permissionMode;
  if (first) {
    // If the user flipped permission mode while the process was starting, sync it now.
    if (tab.runtimeAlive && ev.permissionMode && ev.permissionMode !== tab.permissionMode) {
      quietControl(tab, 'set_permission_mode', { mode: tab.permissionMode });
    }
    if (tab.runtimeAlive && tab.effort && tab.effort !== 'default' && tab.effort !== (tab.runtimeEffort || 'default')) {
      quietControl(tab, 'apply_flag_settings', { settings: { effortLevel: tab.effort } });
    }
    dbg('session init', tab.id, ev.model || '');
  }
  chromeSoon(tab);
}
function quietControl(tab, subtype, params) {
  const requestId = 'ctl-' + uid();
  tab.pendingControls[requestId] = { kind: 'quiet', subtype };
  hostCall('claude_control', { sessionId: tab.id, requestId, subtype, params: params || {} }).catch(() => { delete tab.pendingControls[requestId]; });
}
function addItem(tab, item) {
  tab.items.push(item);
  if (state.activeId === tab.id) { renderTimeline(tab, true); }
  else { renderTimeline(tab, false); }
  tab.updatedAt = Date.now();
}

function onStreamEvent(tab, ev) {
  const e = ev.event; if (!e) return;
  if (ev.parent_tool_use_id) return; // forwarded sub-agent chunks are aggregated from complete assistant messages
  switch (e.type) {
    case 'message_start': {
      const mid = (e.message && e.message.id) || ('m-' + shortId());
      ensureMainTurnActive(tab);
      if (finishStream(tab)) renderTimeline(tab, state.activeId === tab.id);
      tab.stream = { id: mid, blocks: {}, startedAt: Date.now() };
      tab.thinkingTokens = 0; tab.waitingFirstToken = true;
      if (e.message && e.message.usage) { applyPromptUsage(tab, e.message.usage); chromeSoon(tab); }
      break;
    }
    case 'content_block_start': {
      if (!tab.stream) tab.stream = { id: 'm-' + shortId(), blocks: {} };
      const idx = e.index == null ? 0 : e.index; const cb = e.content_block || {}; const mid = tab.stream.id;
      if (cb.type === 'thinking') {
        const item = { id: mid + ':t' + idx, kind: 'thinking', text: '', done: false, streaming: true, ts: Date.now(), msgId: mid };
        tab.items.push(item); tab.stream.blocks[idx] = { type: 'thinking', itemId: item.id };
        renderTimeline(tab, state.activeId === tab.id); scrollToBottomIfPinned(tab, true);
      } else if (cb.type === 'text') {
        tab.waitingFirstToken = false;
        const item = { id: mid + ':a' + idx, kind: 'assistant', text: '', done: false, streaming: true, ts: Date.now(), msgId: mid, model: tab.modelResolved || '' };
        tab.items.push(item); tab.stream.blocks[idx] = { type: 'text', itemId: item.id };
        renderTimeline(tab, state.activeId === tab.id); scrollToBottomIfPinned(tab, true);
      } else if (cb.type === 'tool_use') {
        tab.waitingFirstToken = false;
        const tid = cb.id || ('tool-' + shortId());
        let item = tab.items.find(it => it.kind === 'tool' && it.id === tid);
        if (!item) { item = { id: tid, kind: 'tool', name: cb.name || 'Tool', input: cb.input || {}, inputJson: '', status: 'running', ts: Date.now(), streamingArgs: true, msgId: mid, startedAt: Date.now() }; tab.items.push(item); }
        tab.stream.blocks[idx] = { type: 'tool_use', itemId: item.id };
        renderTimeline(tab, state.activeId === tab.id); scrollToBottomIfPinned(tab, true);
      }
      break;
    }
    case 'content_block_delta': {
      const blk = tab.stream && tab.stream.blocks[e.index]; if (!blk) break;
      const item = findItem(tab, blk.itemId); if (!item) break;
      const d = e.delta || {};
      if (d.type === 'text_delta' && d.text && item.streaming) { item.text += d.text; tab.waitingFirstToken = false; scheduleStreamUpdate(tab, item, d.text); }
      else if (d.type === 'thinking_delta' && d.thinking && item.streaming) { item.text += d.thinking; scheduleStreamUpdate(tab, item, d.thinking); }
      else if (d.type === 'input_json_delta' && d.partial_json) { item.inputJson = (item.inputJson || '') + d.partial_json; }
      break;
    }
    case 'content_block_stop': break;
    case 'message_delta': {
      if (e.usage) { applyDeltaUsage(tab, e.usage); chromeSoon(tab); }
      break;
    }
    case 'message_stop': {
      if (finishStream(tab)) renderTimeline(tab, state.activeId === tab.id);
      break;
    }
    default: break;
  }
}

function onAssistantComplete(tab, ev) {
  const msg = ev.message || {};
  const mid = msg.id || (tab.stream && tab.stream.id) || ('m-' + shortId());
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  if (ev.parent_tool_use_id) {
    // Keep the compact legacy log too (useful on old saved sessions and inside the Task card).
    const parent = tab.items.find(it => it.kind === 'tool' && it.id === ev.parent_tool_use_id);
    if (parent) {
      parent.subLog = parent.subLog || [];
      let added = false;
      for (const b of blocks) {
        if (b.type === 'text' && b.text && b.text.trim()) { parent.subLog.push({ type: 'text', text: b.text.trim(), ts: Date.now() }); added = true; }
        else if (b.type === 'thinking' && b.thinking && b.thinking.trim()) { parent.subLog.push({ type: 'thinking', text: b.thinking.trim(), ts: Date.now() }); added = true; }
        else if (b.type === 'tool_use') { parent.subLog.push({ type: 'tool', name: b.name || 'Tool', input: b.input || {}, ts: Date.now() }); added = true; }
      }
      if (added && parent.subLog.length > 80) parent.subLog = parent.subLog.slice(-80);
    }
    const changed = (typeof applySubagentAssistant === 'function') ? applySubagentAssistant(tab, ev, msg, mid, blocks) : false;
    if (changed) {
      if (typeof subagentChanged === 'function') subagentChanged(tab);
      else { renderTimeline(tab, state.activeId === tab.id); scrollToBottomIfPinned(tab, true); }
    }
    return;
  }
  ensureMainTurnActive(tab);
  if (msg.usage) { applyPromptUsage(tab, msg.usage); chromeSoon(tab); }
  let structural = false;
  const ord = {};
  const pick = (kind) => {
    const z = ord[kind] || 0; ord[kind] = z + 1;
    const cands = tab.items.filter(it => it.kind === kind && it.msgId === mid);
    return cands[z] || null;
  };
  blocks.forEach((b, bi) => {
    if (b.type === 'thinking') {
      const text = typeof b.thinking === 'string' ? b.thinking : ''; if (!text.trim()) return;
      let item = pick('thinking');
      if (!item) { item = { id: mid + ':hc' + bi, kind: 'thinking', text: '', ts: Date.now(), msgId: mid }; tab.items.push(item); }
      item.text = text; item.done = true; item.streaming = false;
      if (ev.thinking_duration_ms != null) item.durationMs = ev.thinking_duration_ms;
      structural = true;
    } else if (b.type === 'text') {
      const text = typeof b.text === 'string' ? b.text : ''; if (!text.trim()) return;
      let item = pick('assistant');
      if (!item) { item = { id: mid + ':ha' + bi, kind: 'assistant', text: '', ts: Date.now(), msgId: mid }; tab.items.push(item); }
      item.text = text; item.done = true; item.streaming = false; item.model = msg.model || item.model || tab.modelResolved || '';
      structural = true;
    } else if (b.type === 'tool_use') {
      const tid = b.id || ('tool-' + shortId());
      let item = tab.items.find(it => it.kind === 'tool' && it.id === tid);
      if (!item) { item = { id: tid, kind: 'tool', name: b.name || 'Tool', input: {}, status: 'running', ts: Date.now(), msgId: mid }; tab.items.push(item); }
      item.name = b.name || item.name; item.input = b.input || item.input || {}; item.streamingArgs = false; item.msgId = mid; item.startedAt = item.startedAt || Date.now();
      structural = true;
    }
  });
  if (structural) { flushStreamPending(tab); renderTimeline(tab, state.activeId === tab.id); scrollToBottomIfPinned(tab, true); chromeSoon(tab); }
}

function flattenResultContent(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(x => { if (typeof x === 'string') return x; if (x && x.type === 'text') return x.text || ''; if (x && x.type === 'image') return '[图片]'; return JSON.stringify(x); }).join('\n');
  if (typeof v === 'object') { if (typeof v.text === 'string') return v.text; if (typeof v.stdout === 'string' || typeof v.stderr === 'string') return [v.stdout, v.stderr].filter(Boolean).join('\n'); return JSON.stringify(v, null, 2); }
  return String(v);
}
function onUserToolResults(tab, ev) {
  if (ev.parent_tool_use_id) {
    const subContent = ev.message && ev.message.content;
    const subChanged = (typeof applySubagentUser === 'function') ? applySubagentUser(tab, ev, subContent) : false;
    if (subChanged && typeof subagentChanged === 'function') subagentChanged(tab);
    return;
  }
  const content = ev.message && ev.message.content;
  if (!Array.isArray(content)) return;
  let changed = false, filesTouched = false, gitTouched = false;
  for (const b of content) {
    if (!b || b.type !== 'tool_result') continue;
    const tid = b.tool_use_id || '';
    const item = tab.items.find(it => it.kind === 'tool' && it.id === tid);
    if (!item) continue;
    let text = toolResultText(ev, b);
    item.result = text.length > 300000 ? text.slice(0, 300000) + '\n…（输出过长已截断）' : text;
    item.isError = !!b.is_error;
    const low = (item.result || '').slice(0, 600);
    item.denied = item.isError && /(用户拒绝|denied|was denied|permission denied|requires approval|needs approval)/i.test(low);
    item.status = item.isError ? (item.denied ? 'denied' : 'error') : 'done';
    item.completedAt = Date.now();
    if (item.startedAt) item.durationMs = item.completedAt - item.startedAt;
    item.noResult = false; changed = true;
    if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(item.name)) filesTouched = true;
    if (['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(item.name)) gitTouched = true;
  }
  if (changed) {
    flushStreamPending(tab); renderTimeline(tab, state.activeId === tab.id); scrollToBottomIfPinned(tab, true);
    if (filesTouched) invalidateFilesForTab(tab);
    if (gitTouched) { tab.gitDirty = true; scheduleGitRefresh(tab); }
    chromeSoon(tab);
  }
}
function onResult(tab, ev) {
  clearTimeout(tab._stopTimer); tab._stopTimer = null;
  const subtype = ev.subtype || '';
  const interrupted = !!ev.is_error && (subtype === 'error_during_execution' || /interrupt|abort/i.test(String(ev.terminal_reason || '')));
  tab.turnActive = false; tab.stopping = false; tab.status = 'idle'; tab.waitingFirstToken = false;
  tab.permissions = [];
  const finalized = finishStream(tab);
  const u = ev.usage || {};
  // total_cost_usd is cumulative for the current CLI process only; add the baseline captured at process start.
  if (ev.total_cost_usd != null) tab.usage.cost = (Number(tab.costBase) || 0) + (Number(ev.total_cost_usd) || 0);
  // ev.usage covers every API request in this turn; accumulate it into the session totals.
  tab.usage.input = (Number(tab.usage.input) || 0) + usageNum(u.input_tokens);
  tab.usage.output = (Number(tab.usage.output) || 0) + usageNum(u.output_tokens);
  tab.usage.cacheRead = (Number(tab.usage.cacheRead) || 0) + usageNum(u.cache_read_input_tokens);
  tab.usage.cacheWrite = (Number(tab.usage.cacheWrite) || 0) + usageNum(u.cache_creation_input_tokens);
  tab.usage.turns = (tab.usage.turns || 0) + 1;
  tab.usage.durationMs = ev.duration_ms || Math.max(0, Date.now() - (tab.turnStartedAt || Date.now()));
  // Context occupancy = the latest single API request, never the cumulative turn total.
  if (!tab.usage.contextTokens) {
    const live = { input: usageNum(u.input_tokens), cacheRead: usageNum(u.cache_read_input_tokens), cacheWrite: usageNum(u.cache_creation_input_tokens), output: usageNum(u.output_tokens), hasPrompt: true };
    tab.usage.live = live; tab.usage.contextTokens = sumLiveTokens(live);
  } else if (tab.usage.live) { tab.usage.live.hasPrompt = true; }
  const mu = ev.modelUsage && typeof ev.modelUsage === 'object' ? ev.modelUsage : null;
  if (mu) {
    const keys = Object.keys(mu);
    if (keys.length) {
      const first = mu[keys[0]];
      const preset = (typeof contextLengthInfo === 'function') ? contextLengthInfo(tab.contextLength) : { window: 0 };
      if (first && first.contextWindow && !preset.window) tab.usage.contextWindow = Number(first.contextWindow) || 0;
      if (keys[0]) tab.modelResolved = keys[0];
    }
  }
  const resultText = typeof ev.result === 'string' ? ev.result : '';
  if (ev.is_error) {
    if (interrupted) {
      addItem(tab, { id: 'turn-' + shortId(), kind: 'turn', stopped: true, text: '已停止生成', ts: Date.now() });
    } else {
      const detail = [resultText].concat(Array.isArray(ev.errors) ? ev.errors.map(String) : []).filter(Boolean).join('\n').slice(0, 5000);
      addItem(tab, { id: 'sys-' + shortId(), kind: 'system', tone: 'error', text: 'Claude 执行出错' + (subtype ? `（${subtype}）` : ''), detail: detail || tab.lastErrorLog || '', ts: Date.now() });
    }
  } else if (state.settings.showTurnSummary !== false) {
    addItem(tab, { id: 'turn-' + shortId(), kind: 'turn', ok: true, turns: ev.num_turns, durationMs: ev.duration_ms, cost: ev.total_cost_usd, ts: Date.now() });
  } else if (finalized) renderTimeline(tab, state.activeId === tab.id);
  tab.updatedAt = Date.now(); tab.turnStartedAt = 0;
  if (state.activeId === tab.id) scrollToBottomIfPinned(tab, true);
  chromeSoon(tab); renderPermissionHost();
  saveSessionSoon(tab, 300);
  tab.gitDirty = true; scheduleGitRefresh(tab);
  if (tab.queue && tab.queue.length) {
    if (!ev.is_error && !tab.queuePaused) setTimeout(() => { flushQueue(tab); }, 280);
    else { tab.queuePaused = true; renderQueueBar(); }
  }
}

function onControlRequest(tab, ev) {
  const req = ev.request || {}; const reqId = ev.request_id || '';
  if (req.subtype === 'can_use_tool') {
    const entry = {
      requestId: reqId, toolName: req.tool_name || req.display_name || 'Tool', displayName: req.display_name || req.tool_name || 'Tool',
      input: req.input || {}, description: req.description || '', suggestions: Array.isArray(req.permission_suggestions) ? req.permission_suggestions : [],
      blockedPath: req.blocked_path || '', toolUseId: req.tool_use_id || '', receivedAt: Date.now(),
    };
    tab.permissions.push(entry);
    if (tab.status !== 'waiting_permission') { tab.statusBeforePermission = tab.status; tab.status = 'waiting_permission'; }
    const tool = tab.items.find(it => it.kind === 'tool' && it.id === entry.toolUseId);
    if (tool) { tool.status = 'waiting'; tool.needsPermission = true; }
    renderTimeline(tab, state.activeId === tab.id); chromeSoon(tab); renderPermissionHost();
    if (tab.id !== state.activeId) toast(`「${truncate(tab.title, 22)}」正在等待权限批准`, 'warn', { action: { label: '前往处理', fn: () => activateTab(tab.id) }, duration: 6500 });
    if (state.settings.soundOnPermission) playChime();
  } else {
    dbg('unhandled control_request:', req.subtype);
  }
}
function playChime() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
    const ctx = new AC(); const o = ctx.createOscillator(); const g = ctx.createGain();
    o.type = 'sine'; o.frequency.value = 660; g.gain.value = 0.035; o.connect(g); g.connect(ctx.destination); o.start();
    o.frequency.setValueAtTime(880, ctx.currentTime + 0.12); g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.38); o.stop(ctx.currentTime + 0.4);
    setTimeout(() => { try { ctx.close(); } catch (e) {} }, 700);
  } catch (e) {}
}
function onControlResponse(tab, ev) {
  const resp = ev.response || {}; const id = resp.request_id || '';
  const p = tab.pendingControls[id]; delete tab.pendingControls[id];
  if (!p) return;
  const ok = resp.subtype === 'success';
  if (p.kind === 'quiet') { if (!ok) dbg('quiet control failed', p.subtype, resp.error); chromeSoon(tab); return; }
  if (!ok) {
    if (p.kind === 'model') { tab.model = p.prev || ''; toast('切换模型失败：' + (resp.error || '未知错误'), 'error'); }
    else if (p.kind === 'permission_mode') { tab.permissionMode = p.prev || 'default'; toast('切换权限模式失败：' + (resp.error || '未知错误'), 'error'); }
    else if (p.kind === 'effort') { tab.effort = p.prev || 'default'; toast('切换思考强度失败：' + (resp.error || '未知错误'), 'error'); }
    chromeSoon(tab); return;
  }
  if (p.kind === 'model') {
    const m = resp.response && resp.response.model;
    if (m) tab.modelResolved = m; else if (p.target) tab.modelResolved = p.target;
    tab.usage.contextWindow = 0;
    chromeSoon(tab);
  } else if (p.kind === 'permission_mode') {
    const mode = resp.response && resp.response.mode; if (mode) tab.permissionMode = mode;
    chromeSoon(tab);
  } else if (p.kind === 'effort') {
    chromeSoon(tab);
  }
}
function onProcessExit(tab, ev) {
  // A replacement runtime can be started before the old process's queued
  // events reach the WebView. Ignore that stale exit so it cannot mark the new
  // conversation as dead.
  const eventPid = Number(ev && ev.pid) || 0;
  if (eventPid && tab.runtimePid && Number(tab.runtimePid) !== eventPid) return;
  clearTimeout(tab._stopTimer); tab._stopTimer = null; tab.stopping = false;
  tab.runtimeAlive = false; tab.runtimePid = null; tab.runtimeEffort = ''; finishStream(tab);
  tab.permissions = []; tab.pendingControls = {}; tab.waitingFirstToken = false;
  if (typeof collectSubagents === 'function') {
    for (const x of collectSubagents(tab)) {
      if (x.sub && x.sub.status === 'running') {
        x.sub.status = 'stopped';
        if (!x.sub.endedAt) { x.sub.endedAt = Date.now(); if (x.sub.startedAt) x.sub.durationMs = Math.max(0, x.sub.endedAt - x.sub.startedAt); }
        x.sub.progress = '';
      }
    }
  }
  const wasActive = tab.turnActive; tab.turnActive = false;
  const tail = Array.isArray(ev.stderrTail) && ev.stderrTail.length ? ev.stderrTail.slice(-5).join('\n') : (tab.lastErrorLog || '');
  if (wasActive) {
    tab.status = 'error';
    addItem(tab, { id: 'sys-' + shortId(), kind: 'system', tone: 'error', text: `Claude 进程意外退出（退出码 ${ev.code}）`, detail: tail, ts: Date.now() });
    addItem(tab, { id: 'turn-' + shortId(), kind: 'turn', error: true, text: '本轮已中断', ts: Date.now() });
    saveSessionSoon(tab, 500);
  } else if (ev.code && ev.code !== 0) {
    tab.status = 'error';
    addItem(tab, { id: 'sys-' + shortId(), kind: 'system', tone: 'error', text: `Claude 进程已退出（退出码 ${ev.code}）`, detail: tail, ts: Date.now() });
  } else {
    tab.status = tab.items.some(it => it.kind === 'user') ? 'idle' : 'empty';
  }
  renderTimeline(tab, state.activeId === tab.id); chromeSoon(tab); renderPermissionHost();
}

function finishPermission(tab, requestId, decision) {
  const idx = tab.permissions.findIndex(p => p.requestId === requestId);
  if (idx < 0) return;
  const [p] = tab.permissions.splice(idx, 1);
  const tool = tab.items.find(it => it.kind === 'tool' && it.id === p.toolUseId);
  if (tool) {
    tool.needsPermission = false;
    if (tool.status === 'waiting') tool.status = 'running';
    tool.permissionDecision = decision;
  }
  if (!tab.permissions.length && tab.status === 'waiting_permission') {
    tab.status = tab.turnActive ? 'busy' : 'idle';
    delete tab.statusBeforePermission;
  }
  renderPermissionHost(); updatePermissionUiState(tab);
}
async function resolvePermission(tab, requestId, decision) {
  const p = tab.permissions.find(entry => entry.requestId === requestId);
  if (!p || p.submitting) return;
  p.submitting = true;
  const payload = { sessionId: tab.id, requestId: p.requestId };
  if (decision === 'allow' || decision === 'always') {
    // No edits were made. Let the host echo the original input for this request.
    payload.behavior = 'allow';
    if (decision === 'always' && p.suggestions && p.suggestions.length) payload.updatedPermissions = p.suggestions;
  } else { payload.behavior = 'deny'; payload.message = '用户拒绝了此操作。'; }
  try {
    await hostCall('claude_permission', payload);
    if (tab.permissions.includes(p)) finishPermission(tab, requestId, decision);
  } catch (e) {
    // An invalid approval or a write error must leave the user able to deny.
    p.submitting = false;
    if (tab.permissions.includes(p)) toast('提交审批结果失败：' + (e.message || e), 'error');
  }
}
function updatePermissionUiState(tab) {
  if (tab.id === state.activeId) { renderChatHead(); updateComposerUI(); }
  renderTabs();
}
function setPermissionMode(tab, mode) {
  if (!tab || tab.permissionMode === mode || !PERM_MODES.some(m => m.id === mode)) return;
  const prev = tab.permissionMode; tab.permissionMode = mode;
  if (tab.runtimeAlive && tab.initSeen) {
    const requestId = 'ctl-' + uid();
    tab.pendingControls[requestId] = { kind: 'permission_mode', value: mode, prev };
    hostCall('claude_control', { sessionId: tab.id, requestId, subtype: 'set_permission_mode', params: { mode } })
      .catch(e => { delete tab.pendingControls[requestId]; tab.permissionMode = prev; toast('切换权限模式失败：' + (e.message || e), 'error'); chromeSoon(tab); });
  }
  chromeSoon(tab);
}
function setModel(tab, model) {
  if (!tab) return;
  const next = model || '';
  if (tab.model === next) return;
  const prev = tab.model; tab.model = next;
  tab.usage.contextWindow = 0;
  if (!tab.runtimeAlive) tab.modelResolved = next || '';
  if (tab.runtimeAlive && tab.initSeen) {
    const target = next || state.settings.defaultModel || state.defaultModel || '';
    if (target) {
      const requestId = 'ctl-' + uid();
      tab.pendingControls[requestId] = { kind: 'model', value: next, prev, target };
      hostCall('claude_control', { sessionId: tab.id, requestId, subtype: 'set_model', params: { model: target } })
        .catch(e => { delete tab.pendingControls[requestId]; tab.model = prev; toast('切换模型失败：' + (e.message || e), 'error'); chromeSoon(tab); });
    } else {
      toast('当前环境没有配置默认模型，新设置将在下个会话生效', 'info');
    }
  } else if (!tab.runtimeAlive && !next) { tab.modelResolved = ''; }
  chromeSoon(tab);
}
function setEffort(tab, level) {
  if (!tab) return;
  if (!EFFORT_LEVELS.some(x => x.id === level)) level = 'default';
  const prev = tab.effort || 'default';
  if (prev === level) return;
  tab.effort = level; tab.effortExplicit = true;
  // Hot-switch only works when the running process was started with our effort overlay
  // (otherwise CLAUDE_CODE_EFFORT_LEVEL from the user's settings.json wins); otherwise
  // relaunch with --effort on the next message.
  const hot = tab.runtimeAlive && tab.initSeen && prev !== 'default' && level !== 'default';
  if (hot) {
    const requestId = 'ctl-' + uid();
    tab.pendingControls[requestId] = { kind: 'effort', value: level, prev };
    hostCall('claude_control', { sessionId: tab.id, requestId, subtype: 'apply_flag_settings', params: { settings: { effortLevel: level } } })
      .catch(e => { delete tab.pendingControls[requestId]; tab.effort = prev; toast('切换思考强度失败：' + (e.message || e), 'error'); chromeSoon(tab); });
  } else if (tab.runtimeAlive) {
    tab.needsRestart = true;
  }
  const info = effortInfo(level);
  const when = hot ? '，对当前任务立即生效' : (tab.needsRestart ? '，将在下一条消息生效' : '');
  toast(`思考强度已设为「${info.long}」${when}`, 'ok', { duration: 2300 });
  chromeSoon(tab);
  saveSessionSoon(tab, 120);
}
function setContextLength(tab, id) {
  if (!tab) return;
  const preset = contextLengthInfo(id);
  if ((tab.contextLength || '') === preset.id) return;
  tab.contextLength = preset.id; tab.contextLengthExplicit = true;
  if (tab.runtimeAlive) tab.needsRestart = true;
  const busySubs = (typeof hasRunningSubagents === 'function') && hasRunningSubagents(tab);
  const when = !tab.runtimeAlive ? '' : busySubs ? '，将在后台子代理结束后的下一条消息生效' : '，将在下一条消息生效';
  toast(preset.id ? `上下文长度已设为 ${preset.long}${when}` : `上下文长度已恢复为「自动（跟随模型）」${when}`, 'ok', { duration: 2800 });
  chromeSoon(tab);
  saveSessionSoon(tab, 120);
}
function buildPromptText(text, atts) {
  let t = String(text || '').trim();
  if (atts && atts.length) t += '\n\n' + atts.map(a => `[附件文件] ${a.path}`).join('\n') + '\n（请按需使用 Read 等工具查看这些附件）';
  return t;
}
// A first launch can wait for CLI discovery. A stop or tab close during
// that wait must prevent the delayed start response from sending a prompt.
function cancelRuntimeStart(tab) {
  clearTimeout(tab._stopTimer); tab._stopTimer = null;
  if (!tab.pendingStart) return;
  tab.pendingStart = null;
  tab.runtimeAlive = false; tab.runtimePid = null;
  tab.turnActive = false; tab.waitingFirstToken = false; tab.status = 'idle';
  hostCall('claude_close', { sessionId: tab.id }).catch(() => {});
}
async function startRuntimeForTab(tab, resume) {
  if (tab.closed || !tab.turnActive) return false;
  const forkFrom = tab.forkFrom || '';
  const effort = (tab.effort && tab.effort !== 'default') ? tab.effort : '';
  const autocompact = tab.contextLength ? (Number(tab.contextLength) || 0) : 0;
  const pending = tab.pendingStart = hostCall('claude_start', { sessionId: tab.id, cwd: tab.cwd, permissionMode: tab.permissionMode, model: tab.model || state.settings.defaultModel || '', effort, autocompact, resume: !!resume, forkFrom });
  let res;
  try {
    res = await pending;
    if (tab.pendingStart !== pending || tab.closed) return false;
  } catch (e) {
    if (tab.pendingStart !== pending) return false;
    throw e;
  } finally {
    if (tab.pendingStart === pending) tab.pendingStart = null;
  }
  tab.runtimeAlive = true; tab.runtimePid = res.pid;
  tab.runtimeEffort = tab.effort || 'default'; tab.needsRestart = false;
  tab.costBase = Number(tab.usage.cost) || 0;
  if (forkFrom) { tab.forkFrom = ''; tab.forked = true; tab.canResume = true; }
  if (res && res.resumeSkipped) toast('原会话的 Claude 原生记录不可用，已作为新会话开始', 'info', { duration: 3600 });
  return res;
}
async function ensureRuntimeAndSend(tab, text, images) {
  const payload = { sessionId: tab.id, text };
  if (images && images.length) payload.images = images.map(a => ({ path: a.path }));
  // Reuse the live stream-json process: keeps background subagents alive and lets Claude Code
  // resume the main agent automatically when they report back.
  if (tab.runtimeAlive && !tab.needsRestart) {
    try { await hostCall('claude_send', payload); return; }
    catch (e) { dbg('reuse runtime send failed:', e && e.message); tab.runtimeAlive = false; }
  }
  // Settings such as context length need a fresh CLI process, but never kill running background subagents.
  if (tab.runtimeAlive && tab.needsRestart && typeof hasRunningSubagents === 'function' && hasRunningSubagents(tab)) {
    try { await hostCall('claude_send', payload); return; }
    catch (e) { dbg('send while subagents running failed:', e && e.message); tab.runtimeAlive = false; }
  }
  if (!await startRuntimeForTab(tab, !!tab.canResume)) return;
  try { await hostCall('claude_send', payload); return; }
  catch (firstErr) {
    await sleep(180);
    if (!await startRuntimeForTab(tab, !!tab.canResume)) return;
    await hostCall('claude_send', payload);
  }
}
/** Appends a user message and sends it to Claude; shared by the composer and the prompt queue. */
async function submitPrompt(tab, text, atts, opts) {
  opts = opts || {};
  if (!tab || tab.closed) return;
  const attsSafe = Array.isArray(atts) ? atts.map(a => ({ name: a.name || basename(a.path), path: a.path, kind: a.kind === 'image' ? 'image' : 'file' })) : [];
  const item = { id: 'u-' + uid(), kind: 'user', text, atts: attsSafe, ts: Date.now() };
  const isFirstUser = !tab.items.some(it => it.kind === 'user');
  tab.items.push(item);
  if (tab.kind === 'pristine') tab.kind = 'chat';
  if (tab.autoTitle && (isFirstUser || opts.titleFromPrompt)) { tab.title = cleanTitle(text, 38); tab.autoTitle = false; }
  clearTimeout(tab._stopTimer); tab._stopTimer = null;
  tab.updatedAt = Date.now(); tab.turnActive = true; tab.turnStartedAt = Date.now(); tab.status = 'starting'; tab.stopping = false;
  tab.waitingFirstToken = true; tab.lastErrorLog = ''; tab.stream = null; tab.thinkingTokens = 0;
  renderTimeline(tab, tab.id === state.activeId);
  if (tab.id === state.activeId) scrollToBottom(tab, true);
  renderAllChrome(); saveSessionSoon(tab, 80);
  try {
    const imageAtts = attsSafe.filter(a => a.kind === 'image'); const fileAtts = attsSafe.filter(a => a.kind !== 'image');
    await ensureRuntimeAndSend(tab, buildPromptText(text, fileAtts), imageAtts);
    if (tab.turnActive && tab.status === 'starting') { tab.status = 'busy'; chromeSoon(tab); }
  } catch (e) {
    const emsg = String(e && e.message || e); const isImageErr = emsg.indexOf('图片') >= 0;
    tab.turnActive = false; tab.status = 'error'; tab.runtimeAlive = false; tab.waitingFirstToken = false; finishStream(tab);
    addItem(tab, { id: 'sys-' + shortId(), kind: 'system', tone: 'error', text: isImageErr ? '无法发送图片' : '无法启动或连接 Claude Code', detail: emsg, ts: Date.now() });
    renderTimeline(tab, tab.id === state.activeId);
    if (tab.id === state.activeId) scrollToBottom(tab, true);
    renderAllChrome(); saveSessionSoon(tab, 500);
    toast(isImageErr ? emsg : 'Claude Code 启动失败，请检查设置中的 CLI 状态', 'error');
    if (tab.queue && tab.queue.length) { tab.queuePaused = true; renderQueueBar(); }
  }
}
async function sendCurrentMessage() {
  const tab = activeTab(); if (!tab) return;
  if (isBusyTab(tab)) { enqueueCurrentMessage(); return; }
  const input = $('#composer-input'); if (!input) return;
  const rawText = input.value.trim(); const pendingAtts = (tab.attachments || []).slice();
  if (!rawText && !pendingAtts.length) { toast('先输入一些内容，或添加图片 / 附件吧', 'info'); return; }
  if (!tab.cwd) {
    toast('请先选择一个项目文件夹', 'warn', { action: { label: '选择文件夹', fn: () => openWorkspacePicker({ onSelect: (p) => { setWorkspace(p, true); const i = $('#composer-input'); if (i) i.focus(); } }) }, duration: 4500 });
    return;
  }
  if (rawText && /^\/clear(\s|$)/.test(rawText)) { input.value = ''; tab.draft = ''; autoResizeComposer(); startNewSession(); toast('已开始新会话', 'ok'); return; }
  closeMentionPopup(); closeSlashPopup();
  const atts = pendingAtts; tab.attachments = []; tab.draft = '';
  input.value = ''; autoResizeComposer(); updateComposerUI();
  const promptText = rawText || (atts.some(a => a.kind === 'image') ? '请查看这张图片。' : '请查看这些附件。');
  await submitPrompt(tab, promptText, atts, { titleFromPrompt: true });
}
/** Force-closes the CLI process for a tab and resets its turn state (stop timeout / second Esc). */
async function forceStopTab(tab, note) {
  if (!tab || tab.closed) return;
  clearTimeout(tab._stopTimer); tab._stopTimer = null;
  try { await hostCall('claude_close', { sessionId: tab.id }); } catch (e) {}
  tab.runtimeAlive = false; tab.runtimePid = null; tab.turnActive = false; tab.stopping = false;
  tab.status = tab.items.some(i => i.kind === 'user') ? 'idle' : 'empty';
  tab.waitingFirstToken = false; tab.permissions = []; tab.pendingControls = {};
  finishStream(tab);
  addItem(tab, { id: 'turn-' + shortId(), kind: 'turn', stopped: true, text: note || '已强制停止', ts: Date.now() });
  if (tab.queue && tab.queue.length) tab.queuePaused = true;
  renderTimeline(tab, tab.id === state.activeId); renderAllChrome(); renderPermissionHost(); saveSessionSoon(tab, 400);
}
async function stopGeneration() {
  const tab = activeTab(); if (!tab) return;
  if (tab.queue && tab.queue.length && isBusyTab(tab)) { tab.queuePaused = true; renderQueueBar(); }
  const pending = tab.permissions.slice();
  for (const p of pending) { try { await resolvePermission(tab, p.requestId, 'deny'); } catch (e) {} }
  cancelRuntimeStart(tab);
  if (!tab.runtimeAlive) {
    tab.turnActive = false; tab.stopping = false; tab.status = tab.items.some(i => i.kind === 'user') ? 'idle' : 'empty'; tab.waitingFirstToken = false;
    if (finishStream(tab)) renderTimeline(tab, state.activeId === tab.id);
    renderAllChrome(); return;
  }
  if (!tab.turnActive) { toast('Claude 当前空闲', 'info'); return; }
  // A second Esc/stop while the CLI ignores interrupt escalates to a forced close.
  if (tab.stopping) { await forceStopTab(tab, '已强制停止'); return; }
  tab.stopping = true;
  try {
    await hostCall('claude_interrupt', { sessionId: tab.id });
    toast('正在停止生成…（再次按 Esc 可强制结束）', 'info', { duration: 1800 }); chromeSoon(tab);
    clearTimeout(tab._stopTimer);
    tab._stopTimer = setTimeout(() => {
      tab._stopTimer = null;
      if (tab.stopping && tab.turnActive && tab.runtimeAlive) {
        toast('Claude 未及时响应停止请求，正在强制结束进程…', 'warn', { duration: 3200 });
        forceStopTab(tab, '已强制停止（超时）');
      }
    }, 10000);
  } catch (e) { await forceStopTab(tab, '已强制停止'); }
}

/* ---------- Prompt queue: keep working while Claude is busy ---------- */
function enqueueCurrentMessage() {
  const tab = activeTab(); if (!tab) return;
  if (!isBusyTab(tab)) { triggerSendButton(); return; }
  if (tab.permissions && tab.permissions.length) { renderPermissionHost(); return; }
  const input = $('#composer-input'); if (!input) return;
  const text = input.value.trim();
  if (!text) { toast('输入一条消息后按 Ctrl+Enter 或点“排队”即可加入队列', 'info', { duration: 2000 }); return; }
  if (/^\/clear(\s|$)/.test(text)) { toast('/clear 不能加入队列，请先等待当前任务完成', 'warn'); return; }
  if (!tab.cwd) { toast('请先选择工作区', 'warn'); return; }
  if (!tab.queue) tab.queue = [];
  if (tab.queue.length >= 20) { toast('队列已满（最多 20 条）', 'warn'); return; }
  const atts = (tab.attachments || []).slice();
  tab.queue.push({ id: 'q-' + shortId(), text, atts, ts: Date.now() });
  tab.queuePaused = false; tab.attachments = []; tab.draft = ''; input.value = '';
  autoResizeComposer(); updateComposerUI(); renderQueueBar(); focusComposer();
  toast('已加入队列，当前任务结束后自动发送', 'ok', { duration: 1700 });
}
async function flushQueue(tab) {
  if (!tab || tab.closed) return;
  if (!tab.queue || !tab.queue.length || tab.queuePaused) { if (tab.id === state.activeId) renderQueueBar(); return; }
  if (isBusyTab(tab) || (tab.permissions && tab.permissions.length)) return;
  if (!tab.cwd) { tab.queuePaused = true; if (tab.id === state.activeId) renderQueueBar(); return; }
  const next = tab.queue.shift();
  if (tab.id === state.activeId) renderQueueBar();
  await submitPrompt(tab, next.text, next.atts || [], { titleFromPrompt: false });
}
