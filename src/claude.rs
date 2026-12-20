//! Claude Code CLI discovery + long-lived stream-json process management.
use crate::fsapi::hide_console;
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use crate::state::{AppState, UserEvent};
use crate::store::{normalize_path, now_ms, valid_id};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::env;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

#[derive(Clone, Debug)]
pub struct ClaudeInstall {
    pub found: bool,
    pub program: String,
    pub cmd_mode: bool,
    pub display_path: String,
    pub version: String,
}

impl ClaudeInstall {
    pub fn to_json(&self) -> Value {
        json!({ "found": self.found, "path": self.display_path, "version": self.version, "cmdMode": self.cmd_mode })
    }
}

fn existing_file(p: &Path) -> bool { p.is_file() }

fn candidate_paths() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    if let Some(p) = env::var_os("CLAUDE_CODE_BINARY") { out.push(PathBuf::from(p)); }
    if let Some(appdata) = env::var_os("APPDATA") {
        let a = PathBuf::from(&appdata);
        out.push(a.join("npm").join("node_modules").join("@anthropic-ai").join("claude-code").join("bin").join("claude.exe"));
    }
    if let Some(local) = env::var_os("LOCALAPPDATA") {
        let l = PathBuf::from(local);
        out.push(l.join("Programs/claude/claude.exe"));
        out.push(l.join("Programs/claude-code/claude.exe"));
        out.push(l.join("Claude/claude.exe"));
    }
    if let Some(home) = env::var_os("USERPROFILE") {
        let h = PathBuf::from(home);
        out.push(h.join(".local/bin/claude.exe"));
        out.push(h.join(".claude/local/claude.exe"));
        out.push(h.join(".claude/bin/claude.exe"));
    }
    if let Some(paths) = env::var_os("PATH") {
        for dir in env::split_paths(&paths) {
            out.push(dir.join("claude.exe"));
        }
        for dir in env::split_paths(&paths) {
            out.push(dir.join("claude.cmd"));
        }
    }
    if let Some(appdata) = env::var_os("APPDATA") {
        out.push(PathBuf::from(appdata).join("npm/claude.cmd"));
    }
    out
}

fn version_of(inst: &ClaudeInstall) -> String {
    let args = vec!["--version".to_string()];
    let mut cmd = spawn_command(inst, &args);
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    hide_console(&mut cmd);
    match cmd.output() {
        Ok(out) => {
            let text = if out.stdout.is_empty() { String::from_utf8_lossy(&out.stderr).to_string() } else { String::from_utf8_lossy(&out.stdout).to_string() };
            let first = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
            first.split(" (").next().unwrap_or(first).chars().take(40).collect()
        }
        Err(_) => String::new(),
    }
}

fn cmd_quote(arg: &str) -> String {
    if arg.is_empty() { return "\"\"".into(); }
    if !arg.chars().any(|c| c.is_whitespace() || matches!(c, '"' | '&' | '|' | '<' | '>' | '^' | '(' | ')' | '%' | '!')) {
        return arg.to_string();
    }
    format!("\"{}\"", arg.replace('"', "\\\""))
}

fn spawn_command(inst: &ClaudeInstall, args: &[String]) -> Command {
    let mut cmd = Command::new(&inst.program);
    if inst.cmd_mode {
        let mut line = format!("\"{}\"", inst.display_path);
        for a in args { line.push(' '); line.push_str(&cmd_quote(a)); }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            // cmd.exe needs the raw command line: Command::args would CRT-escape the embedded quotes.
            cmd.raw_arg(format!("/d /s /c \"{line}\""));
        }
        #[cfg(not(target_os = "windows"))]
        {
            cmd.args(["/d", "/s", "/c", &format!("\"{line}\"")]);
        }
    } else {
        cmd.args(args);
    }
    cmd
}

/// Locate a Claude Code executable: native binary first, npm shim as fallback.
pub fn detect_install() -> ClaudeInstall {
    let mut exe: Option<PathBuf> = None;
    let mut shim: Option<PathBuf> = None;
    for cand in candidate_paths() {
        if !existing_file(&cand) { continue; }
        let is_cmd = matches!(cand.extension().and_then(|x| x.to_str()).map(|x| x.to_ascii_lowercase()).as_deref(), Some("cmd") | Some("bat"));
        if is_cmd { if shim.is_none() { shim = Some(cand); } }
        else if exe.is_none() { exe = Some(cand); break; }
    }
    let mut inst = if let Some(p) = exe {
        let s = p.to_string_lossy().to_string();
        ClaudeInstall { found: true, program: s.clone(), cmd_mode: false, display_path: s, version: String::new() }
    } else if let Some(p) = shim {
        let s = p.to_string_lossy().to_string();
        ClaudeInstall { found: true, program: "cmd.exe".into(), cmd_mode: true, display_path: s, version: String::new() }
    } else {
        return ClaudeInstall { found: false, program: String::new(), cmd_mode: false, display_path: String::new(), version: String::new() };
    };
    inst.version = version_of(&inst);
    inst
}

pub struct Runtime {
    pub pid: u32,
    pub stdin: Mutex<Option<ChildStdin>>,
    pub closed: AtomicBool,
    pub last_stderr: Mutex<VecDeque<String>>,
}

static CTRL_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn next_ctrl_id() -> String {
    format!("studio-{}-{}", now_ms(), CTRL_COUNTER.fetch_add(1, Ordering::Relaxed))
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn write_json(rt: &Runtime, value: &Value) -> Result<(), String> {
    let line = serde_json::to_string(value).map_err(|e| format!("序列化失败: {e}"))?;
    let mut guard = lock(&rt.stdin);
    let Some(stdin) = guard.as_mut() else { return Err("Claude 进程未在运行".into()); };
    writeln!(stdin, "{line}").and_then(|_| stdin.flush()).map_err(|e| format!("写入 Claude 进程失败: {e}"))
}

fn terminate(rt: &Runtime) {
    rt.closed.store(true, Ordering::SeqCst);
    let _ = lock(&rt.stdin).take();
    let mut cmd = Command::new("taskkill");
    cmd.args(["/PID", &rt.pid.to_string(), "/T", "/F"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    hide_console(&mut cmd);
    let _ = cmd.status();
}

pub fn start_session(state: &AppState, args: &Value) -> Result<Value, String> {
    let id = args.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
    if !valid_id(&id) { return Err("无效的会话 ID".into()); }
    let cwd = normalize_path(args.get("cwd").and_then(Value::as_str).unwrap_or(""));
    if !Path::new(&cwd).is_dir() { return Err(format!("工作目录不存在: {cwd}")); }
    let mode_raw = args.get("permissionMode").and_then(Value::as_str).unwrap_or("default");
    let mode = match mode_raw {
        "default" | "plan" | "acceptEdits" | "bypassPermissions" | "auto" | "dontAsk" | "manual" => mode_raw,
        _ => "default",
    };
    let model = args.get("model").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let effort_raw = args.get("effort").and_then(Value::as_str).unwrap_or("").trim().to_ascii_lowercase();
    let effort = match effort_raw.as_str() {
        "" | "default" => String::new(),
        "low" | "medium" | "high" | "xhigh" | "max" => effort_raw,
        other => return Err(format!("无效的思考强度：{other}（可选 low / medium / high / xhigh / max）")),
    };
    let autocompact = args.get("autocompact").and_then(Value::as_u64).unwrap_or(0);
    let resume = args.get("resume").and_then(Value::as_bool).unwrap_or(false);
    let fork_from = args.get("forkFrom").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if !fork_from.is_empty() && !valid_id(&fork_from) { return Err("无效的分叉源会话 ID".into()); }
    let is_fork = !fork_from.is_empty();
    let install = lock(&state.install).clone();
    if !install.found { return Err("未找到 Claude Code CLI。请先安装 Claude Code，并确认 claude.exe 位于 PATH 中。".into()); }
    if let Some(old) = lock(&state.runtimes).remove(&id) { terminate(&old); }

    let mut argv: Vec<String> = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--forward-subagent-text", "--permission-prompt-tool", "stdio", "--permission-mode", mode].iter().map(|s| s.to_string()).collect();
    if !fork_from.is_empty() {
        // Fork: clone the source conversation into a brand-new session id without touching the original.
        argv.push("--resume".into()); argv.push(fork_from.clone()); argv.push("--fork-session".into());
        argv.push("--session-id".into()); argv.push(id.clone());
    } else if resume { argv.push("--resume".into()); argv.push(id.clone()); }
    else { argv.push("--session-id".into()); argv.push(id.clone()); }
    if !model.is_empty() && model != "__default__" { argv.push("--model".into()); argv.push(model); }
    // 上下文长度：--autocompact 设定 CLI 真正使用的有效上下文窗口（最小 100k tokens）。
    if autocompact >= 100_000 { argv.push("--autocompact".into()); argv.push(autocompact.min(10_000_000).to_string()); }
    if !effort.is_empty() {
        argv.push("--effort".into()); argv.push(effort.clone());
        // 用户 ~/.claude/settings.json 里的 CLAUDE_CODE_EFFORT_LEVEL 会覆盖 --effort 与运行中的
        // apply_flag_settings。仅在用户为本会话明确选择思考强度时，用更高优先级的 --settings 清空它。
        let overlay = json!({ "env": { "CLAUDE_CODE_EFFORT_LEVEL": "" } }).to_string();
        if install.cmd_mode {
            let dir = crate::store::app_dir().join("runtime");
            let _ = std::fs::create_dir_all(&dir);
            let path = dir.join(format!("{id}.settings.json"));
            std::fs::write(&path, overlay.as_bytes()).map_err(|e| format!("无法写入会话设置覆盖文件: {e}"))?;
            argv.push("--settings".into()); argv.push(path.to_string_lossy().to_string());
        } else {
            argv.push("--settings".into()); argv.push(overlay);
        }
    }

    let mut cmd = spawn_command(&install, &argv);
    cmd.current_dir(&cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    hide_console(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("启动 Claude Code 失败: {e}"))?;
    let Some(stdin) = child.stdin.take() else { return Err("无法连接 Claude 进程的输入流".into()); };
    let Some(stdout) = child.stdout.take() else { return Err("无法连接 Claude 进程的输出流".into()); };
    let Some(stderr) = child.stderr.take() else { return Err("无法连接 Claude 进程的错误流".into()); };
    let pid = child.id();
    let rt = Arc::new(Runtime {
        pid, stdin: Mutex::new(Some(stdin)), closed: AtomicBool::new(false), last_stderr: Mutex::new(VecDeque::new()),
    });
    lock(&state.runtimes).insert(id.clone(), rt.clone());
    let (done_tx, done_rx) = mpsc::channel::<()>();

    let proxy_out = state.proxy.clone(); let sid_out = id.clone();
    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            let Ok(l) = line else { break };
            let t = l.trim();
            if t.is_empty() { continue; }
            let ev: Value = match serde_json::from_str::<Value>(t) {
                Ok(v) => v,
                Err(_) => json!({ "type": "__raw", "line": t.chars().take(2000).collect::<String>() }),
            };
            let _ = proxy_out.send_event(UserEvent::Dispatch(json!({ "kind": "claude", "sessionId": sid_out, "event": ev })));
        }
        let _ = done_tx.send(());
    });

    let proxy_err = state.proxy.clone(); let sid_err = id.clone(); let rt_err = rt.clone();
    thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines() {
            let Ok(l) = line else { break };
            let t = l.trim();
            if t.is_empty() || t.starts_with("[claude-code:unrecognized_model]") { continue; }
            let t: String = t.chars().take(2000).collect();
            {
                let mut buf = lock(&rt_err.last_stderr);
                if buf.len() >= 30 { buf.pop_front(); }
                buf.push_back(t.clone());
            }
            let _ = proxy_err.send_event(UserEvent::Dispatch(json!({ "kind": "claude_log", "sessionId": sid_err, "line": t })));
        }
    });

    let proxy_wait = state.proxy.clone(); let sid_wait = id.clone(); let rt_wait = rt.clone();
    thread::spawn(move || {
        let status = child.wait();
        let _ = done_rx.recv_timeout(Duration::from_secs(2));
        thread::sleep(Duration::from_millis(40));
        if rt_wait.closed.load(Ordering::SeqCst) { return; }
        let code = status.ok().and_then(|s| s.code()).unwrap_or(-1);
        let tail: Vec<String> = lock(&rt_wait.last_stderr).iter().cloned().collect();
        let _ = proxy_wait.send_event(UserEvent::Dispatch(json!({ "kind": "claude", "sessionId": sid_wait,
            "event": { "type": "__process_exit", "pid": rt_wait.pid, "code": code, "stderrTail": tail } })));
    });

    Ok(json!({ "ok": true, "pid": pid, "resume": resume, "forked": is_fork, "install": install.to_json() }))
}

fn get_runtime(state: &AppState, args: &Value) -> Result<Arc<Runtime>, String> {
    let id = args.get("sessionId").and_then(Value::as_str).unwrap_or("");
    lock(&state.runtimes).get(id).cloned().ok_or_else(|| "Claude 进程未在运行".to_string())
}

fn image_mime_for(path: &Path) -> Option<&'static str> {
    let ext = path.extension().and_then(|x| x.to_str()).unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"), "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"), "webp" => Some("image/webp"), _ => None,
    }
}

/// Checks a format signature before embedding an image in a Claude request.
/// Extensions are user-controlled and do not establish the bytes' type.
fn image_mime_matches_magic(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.len() >= 8 && bytes[..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A],
        "image/jpeg" => bytes.len() >= 3 && bytes[..3] == [0xFF, 0xD8, 0xFF],
        "image/gif" => bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}

fn read_image_block(path_str: &str) -> Result<Value, String> {
    let path = PathBuf::from(crate::store::normalize_path(path_str));
    let mime = image_mime_for(&path).ok_or_else(|| format!("不支持的图片格式（仅支持 PNG / JPEG / GIF / WebP）：{}", path.display()))?;
    let md = std::fs::metadata(&path).map_err(|e| format!("无法读取图片 {}：{e}", path.display()))?;
    if !md.is_file() { return Err("图片路径不是文件".into()); }
    if md.len() == 0 { return Err("图片文件为空".into()); }
    if md.len() > 5 * 1024 * 1024 { return Err(format!("图片过大（{:.1} MB），单张图片上限为 5 MB", md.len() as f64 / 1048576.0)); }
    let bytes = std::fs::read(&path).map_err(|e| format!("无法读取图片：{e}"))?;
    if !image_mime_matches_magic(mime, &bytes) {
        return Err(format!("图片内容与扩展名不匹配：{}", path.display()));
    }
    Ok(json!({ "type": "image", "source": { "type": "base64", "media_type": mime, "data": STANDARD.encode(bytes) } }))
}

#[cfg(test)]
#[allow(clippy::items_after_test_module)]
mod tests {
    use super::image_mime_matches_magic;

    #[test]
    fn image_payload_signature_must_match_extension_mime() {
        assert!(image_mime_matches_magic("image/png", &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
        assert!(image_mime_matches_magic("image/jpeg", &[0xFF, 0xD8, 0xFF, 0xE0]));
        assert!(image_mime_matches_magic("image/gif", b"GIF89a"));
        assert!(image_mime_matches_magic("image/webp", b"RIFFxxxxWEBP"));
        assert!(!image_mime_matches_magic("image/png", b"GIF89a"));
        assert!(!image_mime_matches_magic("image/webp", b"RIFFxxxxWAVE"));
    }
}

/// Removes an exited runtime while preserving a newer process that may have
/// been started for the same session before this exit event was delivered.
pub fn cleanup_runtime_after_exit(state: &AppState, session_id: &str, pid: u32) {
    let mut runtimes = state.runtimes.lock().unwrap_or_else(|e| e.into_inner());
    if runtimes.get(session_id).map(|rt| rt.pid == pid).unwrap_or(false) {
        if let Some(rt) = runtimes.remove(session_id) {
            rt.closed.store(true, Ordering::SeqCst);
            let _ = lock(&rt.stdin).take();
        }
    }
}

pub fn send_prompt(state: &AppState, args: &Value) -> Result<Value, String> {
    let rt = get_runtime(state, args)?;
    let text = args.get("text").and_then(Value::as_str).unwrap_or("").to_string();
    let images = args.get("images").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut content: Vec<Value> = Vec::new();
    if !text.trim().is_empty() { content.push(json!({ "type": "text", "text": text })); }
    let mut image_count = 0usize;
    for img in images.iter().take(10) {
        let p = img.get("path").and_then(Value::as_str).unwrap_or("");
        if p.is_empty() { continue; }
        content.push(read_image_block(p)?); image_count += 1;
    }
    if content.is_empty() { return Err("消息内容为空".into()); }
    let payload = json!({ "type": "user", "message": { "role": "user", "content": content } });
    write_json(&rt, &payload)?;
    Ok(json!({ "ok": true, "images": image_count }))
}
pub fn interrupt(state: &AppState, args: &Value) -> Result<Value, String> {
    let rt = get_runtime(state, args)?;
    let request_id = next_ctrl_id();
    write_json(&rt, &json!({ "type": "control_request", "request_id": request_id, "request": { "subtype": "interrupt" } }))?;
    Ok(json!({ "ok": true, "requestId": request_id }))
}

/// Forwards SDK control requests such as set_permission_mode / set_model to the CLI.
pub fn control(state: &AppState, args: &Value) -> Result<Value, String> {
    let rt = get_runtime(state, args)?;
    let subtype = args.get("subtype").and_then(Value::as_str).unwrap_or("");
    if !matches!(subtype, "set_permission_mode" | "set_model" | "interrupt" | "apply_flag_settings" | "set_max_thinking_tokens") {
        return Err(format!("不支持的控制请求: {subtype}"));
    }
    let request_id = args.get("requestId").and_then(Value::as_str).map(str::to_string).unwrap_or_else(next_ctrl_id);
    let mut request = args.get("params").and_then(Value::as_object).cloned().unwrap_or_default();
    request.insert("subtype".into(), json!(subtype));
    write_json(&rt, &json!({ "type": "control_request", "request_id": request_id, "request": Value::Object(request) }))?;
    Ok(json!({ "ok": true, "requestId": request_id }))
}

/// Answers a `can_use_tool` control request coming from Claude Code.
pub fn answer_permission(state: &AppState, args: &Value) -> Result<Value, String> {
    let rt = get_runtime(state, args)?;
    let request_id = args.get("requestId").and_then(Value::as_str).unwrap_or("").to_string();
    if request_id.is_empty() { return Err("缺少权限请求 ID".into()); }
    let behavior = args.get("behavior").and_then(Value::as_str).unwrap_or("deny");
    let response = if behavior == "allow" {
        let mut r = serde_json::Map::new();
        r.insert("behavior".into(), json!("allow"));
        r.insert("updatedInput".into(), args.get("updatedInput").cloned().unwrap_or_else(|| json!({})));
        if let Some(up) = args.get("updatedPermissions") {
            if up.as_array().map(|a| !a.is_empty()).unwrap_or(false) { r.insert("updatedPermissions".into(), up.clone()); }
        }
        Value::Object(r)
    } else {
        json!({ "behavior": "deny", "message": args.get("message").and_then(Value::as_str).unwrap_or("用户拒绝了此操作。") })
    };
    let payload = json!({ "type": "control_response", "response": { "subtype": "success", "request_id": request_id, "response": response } });
    write_json(&rt, &payload)?;
    Ok(json!({ "ok": true }))
}

pub fn close_session(state: &AppState, args: &Value) -> Result<Value, String> {
    let id = args.get("sessionId").and_then(Value::as_str).unwrap_or("");
    if let Some(rt) = lock(&state.runtimes).remove(id) { terminate(&rt); }
    Ok(json!({ "ok": true }))
}

pub fn shutdown_all(state: &AppState) {
    let runtimes: Vec<Arc<Runtime>> = lock(&state.runtimes).drain().map(|(_, v)| v).collect();
    for rt in runtimes { terminate(&rt); }
}

/// Re-detects the Claude Code CLI at runtime (after the user installs or moves it).
pub fn refresh_install(state: &AppState) -> Result<Value, String> {
    let inst = detect_install();
    let out = inst.to_json();
    lock(&state.install).clone_from(&inst);
    Ok(json!({ "claude": out }))
}
