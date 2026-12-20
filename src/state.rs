//! Shared application state and the IPC command dispatcher.
use crate::claude::{self, ClaudeInstall, Runtime};
use crate::fsapi;
use crate::native::{self, CacheEntry, DocCacheEntry};
use crate::search;
use crate::terminal::{self, TerminalRuntime};
use crate::store::{self, Store};
use crate::win;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::{Arc, Mutex};
use tao::event_loop::EventLoopProxy;

pub enum UserEvent {
    Dispatch(Value),
    Zoom(f64),
}

pub struct AppState {
    pub proxy: EventLoopProxy<UserEvent>,
    pub hwnd: AtomicIsize,
    pub store: Store,
    pub install: Mutex<ClaudeInstall>,
    pub runtimes: Mutex<HashMap<String, Arc<Runtime>>>,
    pub native_cache: Mutex<HashMap<String, CacheEntry>>,
    pub native_sessions: Mutex<HashMap<String, DocCacheEntry>>,
    pub search_cache: Mutex<HashMap<String, search::CacheEntry>>,
    pub terminals: Mutex<HashMap<String, Arc<TerminalRuntime>>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl AppState {
    pub fn new(proxy: EventLoopProxy<UserEvent>, install: ClaudeInstall) -> Self {
        AppState {
            proxy,
            hwnd: AtomicIsize::new(0),
            store: Store::load(),
            install: Mutex::new(install),
            runtimes: Mutex::new(HashMap::new()),
            native_cache: Mutex::new(HashMap::new()),
            native_sessions: Mutex::new(HashMap::new()),
            search_cache: Mutex::new(HashMap::new()),
            terminals: Mutex::new(HashMap::new()),
        }
    }

    pub fn dispatch(&self, payload: Value) {
        let _ = self.proxy.send_event(UserEvent::Dispatch(payload));
    }

    pub fn respond(&self, req_id: Value, result: Result<Value, String>) {
        match result {
            Ok(data) => self.dispatch(json!({ "kind": "ipc", "reqId": req_id, "ok": true, "data": data })),
            Err(error) => self.dispatch(json!({ "kind": "ipc", "reqId": req_id, "ok": false, "error": error })),
        }
    }
}

pub fn handle_ipc(state: &AppState, raw: &str) {
    let parsed: Result<Value, _> = serde_json::from_str(raw);
    let Ok(req) = parsed else { return; };
    let req_id = req.get("reqId").cloned().unwrap_or(Value::Null);
    let cmd = req.get("cmd").and_then(Value::as_str).unwrap_or("").to_string();
    let result = handle_command(state, &cmd, &req);
    state.respond(req_id, result);
}

/// Collects a privacy-conscious snapshot that can be pasted into a bug report.
/// The report contains runtime counts and paths, but never session message bodies,
/// prompts, credentials, or the contents of any workspace file.
fn diagnostics(state: &AppState) -> Result<Value, String> {
    let install = lock(&state.install).clone();
    let settings = state.store.settings();
    let projects = state.store.projects();
    let archived = state.store.list_archived();
    let sessions = state.store.list_index();
    let runtime_count = lock(&state.runtimes).len();
    let terminal_count = lock(&state.terminals).len();
    let native_cache_count = lock(&state.native_cache).len();
    let native_session_count = lock(&state.native_sessions).len();
    let search_cache_count = lock(&state.search_cache).len();
    Ok(json!({
        "app": {
            "name": env!("CARGO_PKG_NAME"),
            "version": env!("CARGO_PKG_VERSION"),
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "family": std::env::consts::FAMILY,
            "pid": std::process::id(),
            "timestamp": store::now_ms()
        },
        "claude": install.to_json(),
        "storage": {
            "appDir": store::app_dir().to_string_lossy(),
            "storeDir": state.store.dir.to_string_lossy(),
            "sessions": sessions.len(),
            "archived": archived.len(),
            "projects": projects.len(),
            "settingsKeys": settings.as_object().map(|o| o.len()).unwrap_or(0),
            "nativeCacheEntries": native_cache_count,
            "nativeSessionCacheEntries": native_session_count,
            "searchCacheEntries": search_cache_count
        },
        "runtime": {
            "claudeSessions": runtime_count,
            "terminals": terminal_count
        }
    }))
}

fn read_model_picker() -> (Vec<Value>, String) {
    let mut picker: Vec<Value> = Vec::new();
    let mut default_model = String::new();
    if let Ok(text) = std::fs::read_to_string(store::home_dir().join(".claude").join("settings.json")) {
        if let Ok(v) = serde_json::from_str::<Value>(&text) {
            default_model = v.get("model").and_then(Value::as_str).unwrap_or("").to_string();
            if let Some(opts) = v.pointer("/modelPicker/options").and_then(Value::as_array) {
                let mut seen = HashSet::new();
                for o in opts {
                    let Some(model) = o.get("model").and_then(Value::as_str) else { continue };
                    if !seen.insert(model.to_string()) { continue; }
                    picker.push(json!({
                        "label": o.get("label").and_then(Value::as_str).unwrap_or(model),
                        "model": model,
                        "description": o.get("description").and_then(Value::as_str).unwrap_or("")
                    }));
                }
            }
        }
    }
    if picker.is_empty() {
        picker = vec![
            json!({ "label": "Claude Sonnet", "model": "sonnet", "description": "速度与智能的平衡" }),
            json!({ "label": "Claude Opus", "model": "opus", "description": "最强推理能力" }),
            json!({ "label": "Claude Haiku", "model": "haiku", "description": "轻快响应" }),
        ];
    }
    picker.truncate(40);
    (picker, default_model)
}

fn list_sessions(state: &AppState) -> Result<Value, String> {
    let index = state.store.list_index();
    // Archived IDs are checked for every native session. Keep membership lookup
    // constant-time when a workspace contains many archived transcripts.
    let hidden: HashSet<String> = state.store.archived_ids().into_iter().collect();
    let native_list = native::scan_native_sessions(&state.native_cache);
    let mut out: Vec<Value> = Vec::new();
    let mut ids: HashSet<String> = HashSet::new();
    for mut m in index {
        if let Some(id) = m.get("id").and_then(Value::as_str).map(str::to_string) {
            ids.insert(id);
        }
        m["source"] = json!("studio");
        if m.get("title").and_then(Value::as_str).map(|t| t.trim().is_empty()).unwrap_or(true) {
            m["title"] = json!("未命名会话");
        }
        out.push(m);
    }
    for n in native_list {
        let Some(id) = n.get("id").and_then(Value::as_str).map(str::to_string) else { continue };
        if hidden.contains(&id) || ids.contains(&id) { continue; }
        out.push(n);
    }
    out.sort_by(|a, b| b["updatedAt"].as_u64().unwrap_or(0).cmp(&a["updatedAt"].as_u64().unwrap_or(0)));
    out.truncate(400);
    Ok(json!({ "sessions": out, "projects": state.store.projects() }))
}

fn bootstrap(state: &AppState) -> Result<Value, String> {
    let install = lock(&state.install).clone();
    let (picker, default_model) = read_model_picker();
    let sessions = list_sessions(state)?;
    Ok(json!({
        "appVersion": env!("CARGO_PKG_VERSION"),
        "settings": state.store.settings(),
        "projects": state.store.projects(),
        "sessions": sessions["sessions"],
        "claude": install.to_json(),
        "modelPicker": picker,
        "defaultModel": default_model,
        "prompts": state.store.prompts(),
        "paths": {
            "home": store::home_dir().to_string_lossy(),
            "appDir": store::app_dir().to_string_lossy(),
            "claudeProjects": store::claude_projects_dir().to_string_lossy(),
            "archiveDir": state.store.archive_dir().to_string_lossy(),
            "backupsDir": state.store.backups_dir().to_string_lossy(),
            "storeDir": state.store.dir.to_string_lossy()
        }
    }))
}

pub fn handle_command(state: &AppState, cmd: &str, args: &Value) -> Result<Value, String> {
    match cmd {
        "bootstrap" => bootstrap(state),
        "diagnostics" => diagnostics(state),
        "save_settings" => {
            let patch = args.get("settings").cloned().unwrap_or_else(|| json!({}));
            let settings = state.store.save_settings(&patch)?;
            Ok(json!({ "settings": settings }))
        }
        "list_sessions" => list_sessions(state),
        "get_session" => {
            let id = args.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            if state.store.saved_session_exists(&id) {
                let mut doc = state.store.get_session(&id)?;
                doc["meta"]["source"] = json!("studio");
                return Ok(doc);
            }
            if native::native_exists(&id) {
                let mut doc = native::load_native_session_cached(&state.native_sessions, &id)?;
                doc["meta"]["source"] = json!("claude");
                return Ok(doc);
            }
            Err("找不到该会话，可能已被移除".into())
        }
        "save_session" => {
            let id = args.get("id").and_then(Value::as_str).unwrap_or("");
            let meta = args.get("meta").cloned().unwrap_or_else(|| json!({}));
            let items = args.get("items").cloned().unwrap_or_else(|| json!([]));
            let saved = state.store.save_session(id, &meta, &items)?;
            Ok(json!({ "meta": saved }))
        }
        "archive_session" => {
            let id = args.get("id").and_then(Value::as_str).unwrap_or("");
            let hint = args.get("hint").cloned().unwrap_or_else(|| json!({}));
            state.store.archive_session(id, &hint)
        }
        "restore_session" => {
            let id = args.get("id").and_then(Value::as_str).unwrap_or("");
            state.store.restore_session(id)
        }
        "list_archived" => Ok(json!({ "archived": state.store.list_archived() })),
        "search_sessions" => {
            let query = args.get("query").and_then(Value::as_str).unwrap_or("");
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(30) as usize;
            Ok(search::search_sessions(&state.store, &state.search_cache, query, limit))
        }
        "save_prompt" => {
            let prompt = args.get("prompt").cloned().unwrap_or_else(|| json!({}));
            state.store.save_prompt(&prompt)
        }
        "set_prompt_hidden" => {
            let id = args.get("id").and_then(Value::as_str).unwrap_or("");
            let hidden = args.get("hidden").and_then(Value::as_bool).unwrap_or(true);
            state.store.set_prompt_hidden(id, hidden)
        }
        "add_project" => {
            let path = args.get("path").and_then(Value::as_str).unwrap_or("");
            let project = state.store.add_project(path)?;
            Ok(json!({ "project": project, "projects": state.store.projects() }))
        }
        "remove_project" => {
            let path = args.get("path").and_then(Value::as_str).unwrap_or("");
            state.store.remove_project(path)?;
            Ok(json!({ "projects": state.store.projects() }))
        }
        "claude_start" => claude::start_session(state, args),
        "claude_send" => claude::send_prompt(state, args),
        "claude_interrupt" => claude::interrupt(state, args),
        "claude_control" => claude::control(state, args),
        "claude_permission" => claude::answer_permission(state, args),
        "claude_close" => claude::close_session(state, args),
        "claude_refresh" => claude::refresh_install(state),
        "term_start" => terminal::start(state, args),
        "term_write" => terminal::write(state, args),
        "term_resize" => terminal::resize(state, args),
        "term_close" => terminal::close(state, args),
        "read_memory" => fsapi::read_memory(args),
        "save_pasted_image" => fsapi::save_pasted_image(args),
        "image_preview" => fsapi::image_preview(args),
        "save_memory" => fsapi::save_memory(args),
        "list_drives" => fsapi::list_drives(args),
        "list_dir_dirs" => fsapi::list_dir_dirs(args),
        "list_dir_entries" => fsapi::list_dir_entries(args),
        "search_files" => fsapi::search_files(args),
        "read_file" => fsapi::read_file(args),
        "export_markdown" => fsapi::export_markdown(args),
        "export_json" => fsapi::export_json(args),
        "open_path" => fsapi::open_path(args),
        "open_external" => fsapi::open_external(args),
        "debug_log" => fsapi::debug_log(args),
        "git_status" => fsapi::git_status(args),
        "git_diff" => fsapi::git_diff(args),
        "window" => win::action(state.hwnd.load(Ordering::SeqCst), args.get("action").and_then(Value::as_str).unwrap_or("")),
        "set_zoom" => {
            let factor = args.get("factor").and_then(Value::as_f64).unwrap_or(1.0).clamp(0.7, 1.5);
            let _ = state.proxy.send_event(UserEvent::Zoom(factor));
            Ok(json!({ "ok": true, "factor": factor }))
        }
        other => Err(format!("未知命令: {other}")),
    }
}


