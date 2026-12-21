//! Shared application state and the IPC command dispatcher.
use crate::claude::{self, ClaudeInstall, Runtime};
use crate::fsapi;
use crate::native::{self, CacheEntry, DocCacheEntry};
use crate::search;
use crate::store::{self, Store};
use crate::terminal::{self, TerminalRuntime};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, LazyLock, Mutex, OnceLock};
use std::thread;
use tao::event_loop::EventLoopProxy;

pub enum UserEvent {
    Dispatch(Value),
    Response(String),
    Window { req_id: Value, action: String },
    ShutdownComplete,
    Zoom(f64),
}

/// One-shot large IPC responses served to the page over the ccs:// protocol.
pub type PayloadMap = Arc<Mutex<HashMap<String, (String, std::time::Instant)>>>;

/// Responses larger than this skip evaluate_script and are fetched as JSON.
const INLINE_IPC_LIMIT: usize = 512 * 1024;

pub struct AppState {
    pub proxy: EventLoopProxy<UserEvent>,
    pub store: LazyLock<Store>,
    pub install: OnceLock<Mutex<ClaudeInstall>>,
    pub runtimes: Arc<Mutex<HashMap<String, Arc<Runtime>>>>,
    pub native_cache: Mutex<HashMap<String, CacheEntry>>,
    pub native_sessions: Mutex<HashMap<String, DocCacheEntry>>,
    pub search_cache: Mutex<HashMap<String, search::CacheEntry>>,
    pub terminals: Arc<Mutex<HashMap<String, Arc<TerminalRuntime>>>>,
    pub payloads: PayloadMap,
    stopping: AtomicBool,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl AppState {
    pub fn new(proxy: EventLoopProxy<UserEvent>) -> Self {
        AppState {
            proxy,
            store: LazyLock::new(Store::load),
            install: OnceLock::new(),
            runtimes: Arc::default(),
            native_cache: Mutex::new(HashMap::new()),
            native_sessions: Mutex::new(HashMap::new()),
            search_cache: Mutex::new(HashMap::new()),
            terminals: Arc::default(),
            payloads: Arc::default(),
            stopping: AtomicBool::new(false),
        }
    }

    pub fn respond(&self, req_id: Value, result: Result<Value, String>) {
        // Serialize large transcripts on the worker that loaded them.
        let mut response = json!({ "kind": "ipc", "reqId": req_id, "ok": result.is_ok() });
        match result {
            Ok(data) => {
                response["data"] = data;
            }
            Err(error) => response["error"] = Value::String(error),
        }
        let json = response.to_string();
        let js = if json.len() > INLINE_IPC_LIMIT {
            let id = stash_payload(&self.payloads, json);
            format!(
                "window.__ccsFetchPayload && window.__ccsFetchPayload({});",
                serde_json::to_string(&id).unwrap_or_default()
            )
        } else {
            format!("window.__ccsDispatch && window.__ccsDispatch({json});")
        };
        let _ = self.proxy.send_event(UserEvent::Response(js));
    }
}

/// Stores a serialized response for the page to fetch once (old entries expire).
pub fn stash_payload(payloads: &PayloadMap, json: String) -> String {
    let id = store::unique_token();
    let mut map = lock(payloads);
    let cutoff = std::time::Instant::now() - std::time::Duration::from_secs(120);
    map.retain(|_, (_, at)| *at >= cutoff);
    while map.len() >= 32 {
        let Some(oldest) = map
            .iter()
            .min_by_key(|(_, (_, at))| *at)
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        map.remove(&oldest);
    }
    map.insert(id.clone(), (json, std::time::Instant::now()));
    id
}

pub fn dispatch_script(payload: &Value) -> String {
    format!("window.__ccsDispatch && window.__ccsDispatch({payload});")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Worker {
    Detection,
    Claude,
    Terminal,
    Storage,
    Sessions,
    Search,
    Git,
    Files,
}

// All mutations of a given store, CLI or PTY stay FIFO. Slow read-only work
// must not delay a user's stop/permission request, terminal input or saves.
fn worker_for(cmd: &str) -> Worker {
    match cmd {
        "claude_refresh" => Worker::Detection,
        c if c.starts_with("claude_") => Worker::Claude,
        c if c.starts_with("term_") => Worker::Terminal,
        "bootstrap" | "get_session" | "list_sessions" | "diagnostics" => Worker::Sessions,
        "search_sessions" => Worker::Search,
        "git_status" | "git_diff" => Worker::Git,
        "save_session" | "archive_session" | "restore_session" | "list_archived"
        | "save_settings" | "save_prompt" | "set_prompt_hidden" | "add_project"
        | "remove_project" => Worker::Storage,
        _ => Worker::Files,
    }
}

fn run_worker(state: Arc<AppState>, worker: Worker, requests: mpsc::Receiver<Value>) {
    for req in requests {
        if !matches!(worker, Worker::Storage | Worker::Files)
            && state.stopping.load(Ordering::Acquire)
        {
            break;
        }
        let cmd = req["cmd"].as_str().unwrap_or("");
        let result = handle_command(&state, cmd, &req);
        state.respond(req["reqId"].clone(), result);
    }
    // Run cleanup after the last start/write, including any in flight when
    // close was confirmed. Neither taskkill nor joining workers blocks tao.
    match worker {
        Worker::Claude => claude::shutdown_all(&state),
        Worker::Terminal => terminal::close_all(&state),
        _ => {}
    }
}

pub enum Ipc {
    Request(String),
    Shutdown,
}

/// The WebView callback only checks the sender and transfers the owned string.
/// Parse on one router thread to preserve delivery order, including huge saves.
pub fn start_ipc(state: Arc<AppState>) -> (mpsc::Sender<Ipc>, mpsc::Receiver<()>) {
    let (tx, rx) = mpsc::channel();
    let (storage_done, storage_drained) = mpsc::channel();
    thread::spawn(move || {
        let mut workers = HashMap::new();
        let mut joins = Vec::new();
        for worker in [
            Worker::Detection,
            Worker::Claude,
            Worker::Terminal,
            Worker::Storage,
            Worker::Sessions,
            Worker::Search,
            Worker::Git,
            Worker::Files,
        ] {
            let (send, recv) = mpsc::channel();
            workers.insert(worker, send);
            let shared = state.clone();
            let done = (worker == Worker::Storage).then(|| storage_done.clone());
            let join = thread::spawn(move || {
                run_worker(shared, worker, recv);
                if let Some(done) = done {
                    let _ = done.send(());
                }
            });
            // Searches, transcript reads and git cannot mutate application data.
            if matches!(
                worker,
                Worker::Detection
                    | Worker::Claude
                    | Worker::Terminal
                    | Worker::Storage
                    | Worker::Files
            ) {
                joins.push(join);
            }
        }
        while let Ok(Ipc::Request(raw)) = rx.recv() {
            let Ok(req) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let Some(cmd) = req["cmd"].as_str() else {
                continue;
            };
            match cmd {
                "window" => {
                    let _ = state.proxy.send_event(UserEvent::Window {
                        req_id: req["reqId"].clone(),
                        action: req["action"].as_str().unwrap_or("").to_owned(),
                    });
                }
                "set_zoom" => {
                    state.respond(req["reqId"].clone(), handle_command(&state, cmd, &req))
                }
                _ => {
                    if let Err(err) = workers[&worker_for(cmd)].send(req) {
                        state.respond(err.0["reqId"].clone(), Err("后台任务已停止".into()));
                    }
                }
            }
        }
        state.stopping.store(true, Ordering::Release);
        drop(workers);
        // A process that stopped reading its pipe can have a worker stuck in
        // write_all. Unblock it before joining. Each worker also drains any
        // late start that completed after its process map was emptied here.
        thread::scope(|scope| {
            scope.spawn(|| claude::shutdown_all(&state));
            terminal::close_all(&state);
        });
        for join in joins {
            let _ = join.join();
        }
        let _ = state.proxy.send_event(UserEvent::ShutdownComplete);
    });
    (tx, storage_drained)
}

/// Collects a privacy-conscious snapshot that can be pasted into a bug report.
/// The report contains runtime counts and paths, but never session message bodies,
/// prompts, credentials, or the contents of any workspace file.
fn diagnostics(state: &AppState) -> Result<Value, String> {
    let install = state
        .install
        .get()
        .map(|slot| lock(slot).clone())
        .unwrap_or_default();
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
            "storeRecovery": state.store.recovery(),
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
    if let Ok(text) =
        std::fs::read_to_string(store::home_dir().join(".claude").join("settings.json"))
    {
        if let Ok(v) = serde_json::from_str::<Value>(&text) {
            default_model = v
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if let Some(opts) = v.pointer("/modelPicker/options").and_then(Value::as_array) {
                let mut seen = HashSet::new();
                for o in opts {
                    let Some(model) = o.get("model").and_then(Value::as_str) else {
                        continue;
                    };
                    if !seen.insert(model.to_string()) {
                        continue;
                    }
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

const SESSION_PAGE_LIMIT: usize = 400;

fn list_sessions(state: &AppState, offset: usize, limit: usize) -> Result<Value, String> {
    let index = state.store.list_index();
    // Archived IDs are checked for every native session. Keep membership lookup
    // constant-time when a workspace contains many archived transcripts.
    let hidden: HashSet<String> = state.store.archived_ids().into_iter().collect();
    let native_list = native::scan_native_sessions(&state.native_cache);
    let native_ids: HashSet<String> = native_list
        .iter()
        .filter_map(|n| n.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    let mut out: Vec<Value> = Vec::new();
    let mut ids: HashSet<String> = HashSet::new();
    for mut m in index {
        let id = m
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let resumable = !id.is_empty() && native_ids.contains(&id);
        if !id.is_empty() {
            ids.insert(id);
        }
        m["source"] = json!("studio");
        // Whether a native CLI transcript exists for this id (unsent forks have none).
        m["resumable"] = json!(resumable);
        if m.get("title")
            .and_then(Value::as_str)
            .map(|t| t.trim().is_empty())
            .unwrap_or(true)
        {
            m["title"] = json!("未命名会话");
        }
        out.push(m);
    }
    for n in native_list {
        let Some(id) = n.get("id").and_then(Value::as_str).map(str::to_string) else {
            continue;
        };
        if hidden.contains(&id) || ids.contains(&id) {
            continue;
        }
        out.push(n);
    }
    out.sort_by(|a, b| {
        b["updatedAt"]
            .as_u64()
            .unwrap_or(0)
            .cmp(&a["updatedAt"].as_u64().unwrap_or(0))
    });
    let total = out.len();
    let page: Vec<Value> = out.into_iter().skip(offset).take(limit).collect();
    Ok(json!({
        "sessions": page,
        "projects": state.store.projects(),
        "total": total,
        "hasMore": offset + page.len() < total
    }))
}

fn bootstrap(state: &AppState) -> Result<Value, String> {
    let (picker, default_model) = read_model_picker();
    let sessions = list_sessions(state, 0, SESSION_PAGE_LIMIT)?;
    Ok(json!({
        "appVersion": env!("CARGO_PKG_VERSION"),
        "settings": state.store.settings(),
        "projects": state.store.projects(),
        "sessions": sessions["sessions"],
        "sessionsTotal": sessions["total"],
        "sessionsHasMore": sessions["hasMore"],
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

fn handle_command(state: &AppState, cmd: &str, args: &Value) -> Result<Value, String> {
    match cmd {
        "bootstrap" => bootstrap(state),
        "diagnostics" => diagnostics(state),
        "save_settings" => {
            let patch = args.get("settings").cloned().unwrap_or_else(|| json!({}));
            let settings = state.store.save_settings(&patch)?;
            Ok(json!({ "settings": settings }))
        }
        "list_sessions" => {
            let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(SESSION_PAGE_LIMIT as u64)
                .clamp(1, 500) as usize;
            list_sessions(state, offset, limit)
        }
        "get_session" => {
            let id = args
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if state.store.saved_session_exists(&id) {
                let mut doc = state.store.get_session(&id)?;
                doc["meta"]["source"] = json!("studio");
                doc["meta"]["resumable"] = json!(native::native_exists(&id));
                return Ok(doc);
            }
            if native::native_exists(&id) {
                let mut doc = native::load_native_session_cached(&state.native_sessions, &id)?;
                doc["meta"]["source"] = json!("claude");
                doc["meta"]["resumable"] = json!(true);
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
            let max_native =
                args.get("maxNative")
                    .and_then(Value::as_u64)
                    .unwrap_or(search::DEFAULT_NATIVE_SEARCH_LIMIT as u64) as usize;
            Ok(search::search_sessions(
                &state.store,
                &state.search_cache,
                query,
                limit,
                max_native,
            ))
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
        "set_zoom" => {
            let factor = args
                .get("factor")
                .and_then(Value::as_f64)
                .unwrap_or(1.0)
                .clamp(0.7, 1.5);
            let _ = state.proxy.send_event(UserEvent::Zoom(factor));
            Ok(json!({ "ok": true, "factor": factor }))
        }
        other => Err(format!("未知命令: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocking_jobs_do_not_share_queues_with_interactive_commands_or_saves() {
        for cmd in [
            "claude_start",
            "claude_send",
            "claude_interrupt",
            "claude_control",
            "claude_permission",
            "claude_close",
        ] {
            assert_eq!(worker_for(cmd), Worker::Claude);
        }
        for cmd in ["term_start", "term_write", "term_resize", "term_close"] {
            assert_eq!(worker_for(cmd), Worker::Terminal);
        }
        for cmd in [
            "save_settings",
            "save_session",
            "archive_session",
            "restore_session",
        ] {
            assert_eq!(worker_for(cmd), Worker::Storage);
        }
        let queues = [
            "claude_refresh",
            "claude_send",
            "term_write",
            "save_session",
            "get_session",
            "search_sessions",
            "git_diff",
            "read_file",
        ]
        .map(worker_for);
        assert_eq!(
            queues.into_iter().collect::<HashSet<_>>().len(),
            queues.len()
        );
    }
}
