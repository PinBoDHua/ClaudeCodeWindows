//! Claude Code CLI discovery + long-lived stream-json process management.
use crate::fsapi::hide_console;
use crate::state::{AppState, UserEvent};
use crate::store::{normalize_path, now_ms, valid_id};
use crate::win::{system_tool, terminate_tree, wait_until_exit};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::env;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Clone, Debug, Default)]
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

fn existing_file(p: &Path) -> bool {
    p.is_file()
}

fn candidate_paths() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    if let Some(p) = env::var_os("CLAUDE_CODE_BINARY") {
        out.push(PathBuf::from(p));
    }
    if let Some(appdata) = env::var_os("APPDATA") {
        let a = PathBuf::from(&appdata);
        out.push(
            a.join("npm")
                .join("node_modules")
                .join("@anthropic-ai")
                .join("claude-code")
                .join("bin")
                .join("claude.exe"),
        );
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

// Drain both pipes concurrently. A broken shim can write excessive output or
// leave a descendant holding a pipe open, so neither memory nor EOF is trusted.
fn read_version_pipe(pipe: impl Read + Send + 'static) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = pipe.take(4096).read_to_end(&mut bytes);
        let _ = tx.send(bytes);
    });
    rx
}

fn probe_version(mut cmd: Command, timeout: Duration) -> Option<String> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_console(&mut cmd);
    let deadline = Instant::now() + timeout;
    let mut child = cmd.spawn().ok()?;
    let stdout = read_version_pipe(child.stdout.take()?);
    let stderr = read_version_pipe(child.stderr.take()?);
    if !wait_until_exit(&mut child, deadline) {
        terminate_tree(child.id());
        let _ = child.kill();
        let _ = child.wait();
        return None;
    }
    for pipe in [stdout, stderr] {
        let bytes = pipe
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .ok()?;
        let text = String::from_utf8_lossy(&bytes);
        if let Some(first) = text.lines().map(str::trim).find(|l| !l.is_empty()) {
            return Some(first.split(" (").next()?.chars().take(40).collect());
        }
    }
    None
}

fn version_of(inst: &ClaudeInstall) -> String {
    spawn_command(inst, &["--version".into()])
        .ok()
        .and_then(|cmd| probe_version(cmd, Duration::from_secs(3)))
        .unwrap_or_default()
}

fn validate_model(model: &str) -> Result<(), String> {
    if model.len() > 128
        || model.starts_with('-')
        || !model
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._:/@[]-".contains(&c))
    {
        return Err("无效的模型标识，请检查模型名称及长度（最多 128 个字符）".into());
    }
    Ok(())
}

// cmd.exe expands %...% even inside quotes. Reject shell syntax in the shim
// path AND every argument, including the generated --settings file path.
fn cmd_quote(arg: &str) -> Result<String, String> {
    if arg.chars().any(|c| {
        c.is_control() || matches!(c, '"' | '&' | '|' | '<' | '>' | '^' | '(' | ')' | '%' | '!')
    }) {
        return Err(
            "Claude 批处理路径或参数含有不安全字符，请改用原生 claude.exe 或检查安装路径".into(),
        );
    }
    Ok(format!("\"{arg}\""))
}

fn spawn_command(inst: &ClaudeInstall, args: &[String]) -> Result<Command, String> {
    let mut cmd = Command::new(&inst.program);
    if inst.cmd_mode {
        let mut line = cmd_quote(&inst.display_path)?;
        for a in args {
            line.push(' ');
            line.push_str(&cmd_quote(a)?);
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            // cmd.exe needs the raw command line: Command::args would CRT-escape the embedded quotes.
            cmd.raw_arg(format!("/d /v:off /s /c \"{line}\""));
        }
        #[cfg(not(target_os = "windows"))]
        {
            cmd.args(["/d", "/v:off", "/s", "/c", &format!("\"{line}\"")]);
        }
    } else {
        cmd.args(args);
    }
    Ok(cmd)
}

/// Locate a Claude Code executable: native binary first, npm shim as fallback.
pub fn detect_install() -> ClaudeInstall {
    let mut exe: Option<PathBuf> = None;
    let mut shim: Option<PathBuf> = None;
    for cand in candidate_paths() {
        if !existing_file(&cand) {
            continue;
        }
        // Resolve relative PATH entries before changing cwd to the user's
        // project, so a project-local shim cannot replace the detected CLI.
        let Ok(cand) = std::path::absolute(cand) else {
            continue;
        };
        let is_cmd = matches!(
            cand.extension()
                .and_then(|x| x.to_str())
                .map(|x| x.to_ascii_lowercase())
                .as_deref(),
            Some("cmd") | Some("bat")
        );
        if is_cmd {
            if shim.is_none() {
                shim = Some(cand);
            }
        } else if exe.is_none() {
            exe = Some(cand);
            break;
        }
    }
    let mut inst = if let Some(p) = exe {
        let s = p.to_string_lossy().to_string();
        ClaudeInstall {
            found: true,
            program: s.clone(),
            cmd_mode: false,
            display_path: s,
            version: String::new(),
        }
    } else if let Some(p) = shim {
        let s = p.to_string_lossy().to_string();
        ClaudeInstall {
            found: true,
            program: system_tool("cmd.exe").to_string_lossy().into_owned(),
            cmd_mode: true,
            display_path: s,
            version: String::new(),
        }
    } else {
        return ClaudeInstall::default();
    };
    inst.version = version_of(&inst);
    inst
}

#[derive(Default)]
pub struct Runtime {
    pub pid: u32,
    pub stdin: Mutex<Option<ChildStdin>>,
    pub closed: AtomicBool,
    pub last_stderr: Mutex<VecDeque<String>>,
    exited: AtomicBool,
    pending_permissions: Mutex<HashMap<String, Value>>,
}

static CTRL_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn next_ctrl_id() -> String {
    format!(
        "studio-{}-{}",
        now_ms(),
        CTRL_COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn write_json(rt: &Runtime, value: &Value) -> Result<(), String> {
    let line = serde_json::to_string(value).map_err(|e| format!("序列化失败: {e}"))?;
    let mut guard = lock(&rt.stdin);
    let Some(stdin) = guard.as_mut() else {
        return Err("Claude 进程未在运行".into());
    };
    writeln!(stdin, "{line}")
        .and_then(|_| stdin.flush())
        .map_err(|e| format!("写入 Claude 进程失败: {e}"))
}

fn terminate(rt: &Runtime) {
    rt.closed.store(true, Ordering::SeqCst);
    // An in-flight stdin write can block indefinitely if the CLI is hung.
    if let Ok(mut stdin) = rt.stdin.try_lock() {
        stdin.take();
    }
    if !rt.exited.load(Ordering::SeqCst) {
        terminate_tree(rt.pid);
    }
}

pub fn start_session(state: &AppState, args: &Value) -> Result<Value, String> {
    let id = args
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if !valid_id(&id) {
        return Err("无效的会话 ID".into());
    }
    let cwd = normalize_path(args.get("cwd").and_then(Value::as_str).unwrap_or(""));
    if !Path::new(&cwd).is_dir() {
        return Err(format!("工作目录不存在: {cwd}"));
    }
    let mode_raw = args
        .get("permissionMode")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let mode = match mode_raw {
        "default" | "plan" | "acceptEdits" | "bypassPermissions" | "auto" | "dontAsk"
        | "manual" => mode_raw,
        _ => "default",
    };
    let model = match args.get("model") {
        Some(value) => value.as_str().ok_or("无效的模型标识")?,
        None => "",
    };
    validate_model(model)?;
    let effort_raw = args
        .get("effort")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let effort = match effort_raw.as_str() {
        "" | "default" => String::new(),
        "low" | "medium" | "high" | "xhigh" | "max" => effort_raw,
        other => {
            return Err(format!(
                "无效的思考强度：{other}（可选 low / medium / high / xhigh / max）"
            ))
        }
    };
    let autocompact = args.get("autocompact").and_then(Value::as_u64).unwrap_or(0);
    let requested_resume = args.get("resume").and_then(Value::as_bool).unwrap_or(false);
    let fork_from = args
        .get("forkFrom")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if !fork_from.is_empty() && !valid_id(&fork_from) {
        return Err("无效的分叉源会话 ID".into());
    }
    let is_fork = !fork_from.is_empty();
    // Resume only when the CLI actually has a native transcript for this id. An
    // unsent fork or a Studio-only copy has none, so start a fresh session instead.
    let resume = requested_resume && crate::native::native_exists(&id);
    let resume_skipped = requested_resume && !resume;
    let install = current_install(state);
    if !install.found {
        return Err(
            "未找到 Claude Code CLI。请先安装 Claude Code，并确认 claude.exe 位于 PATH 中。".into(),
        );
    }
    // Stop the previous process for this session before the replacement resumes the
    // same native transcript, so two CLIs never write the same session file at once.
    if let Some(old) = lock(&state.runtimes).remove(&id) {
        terminate(&old);
        let deadline = Instant::now() + Duration::from_secs(2);
        while !old.exited.load(Ordering::SeqCst) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(15));
        }
    }

    let mut argv: Vec<String> = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--forward-subagent-text",
        "--permission-prompt-tool",
        "stdio",
        "--permission-mode",
        mode,
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    if !fork_from.is_empty() {
        // Fork: clone the source conversation into a brand-new session id without touching the original.
        argv.push("--resume".into());
        argv.push(fork_from.clone());
        argv.push("--fork-session".into());
        argv.push("--session-id".into());
        argv.push(id.clone());
    } else if resume {
        argv.push("--resume".into());
        argv.push(id.clone());
    } else {
        argv.push("--session-id".into());
        argv.push(id.clone());
    }
    if !model.is_empty() && model != "__default__" {
        argv.push("--model".into());
        argv.push(model.into());
    }
    // 上下文长度：--autocompact 设定 CLI 真正使用的有效上下文窗口（最小 100k tokens）。
    if autocompact >= 100_000 {
        argv.push("--autocompact".into());
        argv.push(autocompact.min(10_000_000).to_string());
    }
    if !effort.is_empty() {
        argv.push("--effort".into());
        argv.push(effort.clone());
        // 用户 ~/.claude/settings.json 里的 CLAUDE_CODE_EFFORT_LEVEL 会覆盖 --effort 与运行中的
        // apply_flag_settings。仅在用户为本会话明确选择思考强度时，用更高优先级的 --settings 清空它。
        let overlay = json!({ "env": { "CLAUDE_CODE_EFFORT_LEVEL": "" } }).to_string();
        if install.cmd_mode {
            let dir = crate::store::app_dir().join("runtime");
            let _ = std::fs::create_dir_all(&dir);
            let path = dir.join(format!("{id}.settings.json"));
            std::fs::write(&path, overlay.as_bytes())
                .map_err(|e| format!("无法写入会话设置覆盖文件: {e}"))?;
            argv.push("--settings".into());
            argv.push(path.to_string_lossy().to_string());
        } else {
            argv.push("--settings".into());
            argv.push(overlay);
        }
    }

    let mut cmd = spawn_command(&install, &argv)?;
    cmd.current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_console(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 Claude Code 失败: {e}"))?;
    let Some(stdin) = child.stdin.take() else {
        let _ = child.kill();
        return Err("无法连接 Claude 进程的输入流".into());
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        return Err("无法连接 Claude 进程的输出流".into());
    };
    let Some(stderr) = child.stderr.take() else {
        let _ = child.kill();
        return Err("无法连接 Claude 进程的错误流".into());
    };
    let pid = child.id();
    let rt = Arc::new(Runtime {
        pid,
        stdin: Mutex::new(Some(stdin)),
        ..Default::default()
    });
    lock(&state.runtimes).insert(id.clone(), rt.clone());
    let (done_tx, done_rx) = mpsc::channel::<()>();

    let proxy_out = state.proxy.clone();
    let sid_out = id.clone();
    let rt_out = rt.clone();
    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            let Ok(l) = line else { break };
            let t = l.trim();
            if t.is_empty() {
                continue;
            }
            let ev: Value = match serde_json::from_str::<Value>(t) {
                Ok(v) => v,
                Err(_) => {
                    json!({ "type": "__raw", "line": t.chars().take(2000).collect::<String>() })
                }
            };
            if rt_out.closed.load(Ordering::SeqCst) {
                break;
            }
            track_permission(&rt_out.pending_permissions, &ev);
            let _ = proxy_out.send_event(UserEvent::Dispatch(
                json!({ "kind": "claude", "sessionId": sid_out, "event": ev }),
            ));
        }
        let _ = done_tx.send(());
    });

    let proxy_err = state.proxy.clone();
    let sid_err = id.clone();
    let rt_err = rt.clone();
    thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines() {
            let Ok(l) = line else { break };
            let t = l.trim();
            if t.is_empty() || t.starts_with("[claude-code:unrecognized_model]") {
                continue;
            }
            let t: String = t.chars().take(2000).collect();
            {
                let mut buf = lock(&rt_err.last_stderr);
                if buf.len() >= 30 {
                    buf.pop_front();
                }
                buf.push_back(t.clone());
            }
            let _ = proxy_err.send_event(UserEvent::Dispatch(
                json!({ "kind": "claude_log", "sessionId": sid_err, "line": t }),
            ));
        }
    });

    let proxy_wait = state.proxy.clone();
    let sid_wait = id.clone();
    let rt_wait = rt.clone();
    let runtimes = state.runtimes.clone();
    thread::spawn(move || {
        let status = child.wait();
        rt_wait.exited.store(true, Ordering::SeqCst);
        let _ = done_rx.recv_timeout(Duration::from_secs(2));
        thread::sleep(Duration::from_millis(40));
        if !cleanup_runtime_after_exit(&runtimes, &sid_wait, &rt_wait) {
            return;
        }
        let code = status.ok().and_then(|s| s.code()).unwrap_or(-1);
        let tail: Vec<String> = lock(&rt_wait.last_stderr).iter().cloned().collect();
        let _ = proxy_wait.send_event(UserEvent::Dispatch(json!({ "kind": "claude", "sessionId": sid_wait,
            "event": { "type": "__process_exit", "pid": rt_wait.pid, "code": code, "stderrTail": tail } })));
    });

    Ok(
        json!({ "ok": true, "pid": pid, "resume": resume, "resumeSkipped": resume_skipped, "forked": is_fork, "install": install.to_json() }),
    )
}

fn get_runtime(state: &AppState, args: &Value) -> Result<Arc<Runtime>, String> {
    let id = args.get("sessionId").and_then(Value::as_str).unwrap_or("");
    lock(&state.runtimes)
        .get(id)
        .cloned()
        .ok_or_else(|| "Claude 进程未在运行".to_string())
}

fn image_mime_for(path: &Path) -> Option<&'static str> {
    let ext = path
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

/// Checks a format signature before embedding an image in a Claude request.
/// Extensions are user-controlled and do not establish the bytes' type.
fn image_mime_matches_magic(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => {
            bytes.len() >= 8 && bytes[..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
        }
        "image/jpeg" => bytes.len() >= 3 && bytes[..3] == [0xFF, 0xD8, 0xFF],
        "image/gif" => bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}

fn read_image_block(path_str: &str) -> Result<Value, String> {
    let path = PathBuf::from(crate::store::normalize_path(path_str));
    let mime = image_mime_for(&path).ok_or_else(|| {
        format!(
            "不支持的图片格式（仅支持 PNG / JPEG / GIF / WebP）：{}",
            path.display()
        )
    })?;
    let md =
        std::fs::metadata(&path).map_err(|e| format!("无法读取图片 {}：{e}", path.display()))?;
    if !md.is_file() {
        return Err("图片路径不是文件".into());
    }
    if md.len() == 0 {
        return Err("图片文件为空".into());
    }
    if md.len() > 5 * 1024 * 1024 {
        return Err(format!(
            "图片过大（{:.1} MB），单张图片上限为 5 MB",
            md.len() as f64 / 1048576.0
        ));
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("无法读取图片：{e}"))?;
    if !image_mime_matches_magic(mime, &bytes) {
        return Err(format!("图片内容与扩展名不匹配：{}", path.display()));
    }
    Ok(
        json!({ "type": "image", "source": { "type": "base64", "media_type": mime, "data": STANDARD.encode(bytes) } }),
    )
}

#[cfg(test)]
#[allow(clippy::items_after_test_module)]
mod tests {
    use super::*;

    #[test]
    fn models_allow_provider_ids_but_not_shell_or_option_syntax() {
        for model in [
            "",
            "__default__",
            "sonnet",
            "claude-opus-4-6[1m]",
            "org/team:abc_1@x",
        ] {
            assert!(validate_model(model).is_ok(), "{model}");
        }
        assert!(validate_model(&"x".repeat(128)).is_ok());
        assert!(validate_model(&"x".repeat(129)).is_err());
        for model in [
            "--help",
            "two words",
            "x\ny",
            "x\0",
            "x\"y",
            "x%TEMP%",
            "x!y",
            "x&y",
        ] {
            assert!(validate_model(model).is_err(), "{model:?}");
        }
    }

    #[test]
    fn shim_rejects_expansion_and_control_syntax_in_all_arguments_and_paths() {
        let mut shim = ClaudeInstall {
            program: "cmd.exe".into(),
            cmd_mode: true,
            ..Default::default()
        };
        for c in "\"%!\r\n\0^&|<>()".chars() {
            shim.display_path = format!("C:\\npm{c}\\claude.cmd");
            assert!(spawn_command(&shim, &["--version".into()]).is_err());
            shim.display_path = r"C:\npm tools\claude.cmd".into();
            assert!(
                spawn_command(&shim, &["--settings".into(), format!("C:\\a{c}b.json")]).is_err()
            );
        }
        let overlay = json!({"env":{"CLAUDE_CODE_EFFORT_LEVEL":""}}).to_string();
        let bin = ClaudeInstall {
            program: "claude.exe".into(),
            ..Default::default()
        };
        let cmd = spawn_command(&bin, &["--settings".into(), overlay.clone()]).unwrap();
        assert_eq!(cmd.get_args().nth(1).unwrap(), overlay.as_str());
    }

    #[cfg(windows)]
    #[test]
    fn shim_preserves_spaces_and_version_arguments() {
        let path = env::temp_dir().join(format!(
            "studio probe {} {}.cmd",
            std::process::id(),
            now_ms()
        ));
        let mut file = std::fs::File::create_new(&path).unwrap();
        file.write_all(b"@echo off\r\nif \"%~1\"==\"--version\" echo 2.3.4 (Claude Code)\r\nif \"%~1\"==\"--settings\" echo %~2\r\n").unwrap();
        drop(file);
        let shim = ClaudeInstall {
            program: "cmd.exe".into(),
            cmd_mode: true,
            display_path: path.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let version = version_of(&shim);
        let settings = r"C:\User Name\session.json";
        let cmd = spawn_command(&shim, &["--settings".into(), settings.into()]).unwrap();
        let seen = probe_version(cmd, Duration::from_secs(3));
        std::fs::remove_file(path).unwrap();
        assert_eq!(version, "2.3.4");
        assert_eq!(seen.as_deref(), Some(settings));
    }

    #[test]
    fn version_probe_times_out() {
        // Use a child copy of the test executable, never the user's CLI.
        const MARKER: &str = "CCS_TEST_SLEEP_DURING_PROBE";
        if env::var_os(MARKER).is_some() {
            thread::sleep(Duration::from_secs(12));
            return;
        }
        let mut cmd = Command::new(env::current_exe().unwrap());
        cmd.env(MARKER, "1")
            .args(["--exact", "claude::tests::version_probe_times_out"]);
        let start = Instant::now();
        assert!(probe_version(cmd, Duration::from_millis(150)).is_none());
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn approvals_keep_the_matching_tool_input_and_forget_cancelled_requests() {
        let pending = Mutex::new(HashMap::new());
        let input = json!({"file_path":"tool.txt", "line":9_007_199_254_740_993u64});
        for (id, args) in [("first", input.clone()), ("second", json!({}))] {
            track_permission(
                &pending,
                &json!({
                    "type":"control_request", "request_id":id,
                    "request":{"subtype":"can_use_tool", "input":args}
                }),
            );
        }
        let allow = json!({"behavior":"allow"});
        let first = permission_response(&allow, &lock(&pending)["first"]).unwrap();
        assert_eq!(first, json!({"behavior":"allow", "updatedInput":input}));
        let second = permission_response(&allow, &lock(&pending)["second"]).unwrap();
        assert_eq!(second["updatedInput"], json!({}));
        track_permission(
            &pending,
            &json!({"type":"control_cancel_request", "request_id":"first"}),
        );
        assert!(!lock(&pending).contains_key("first"));
        assert!(lock(&pending).contains_key("second"));
        track_permission(&pending, &json!({"type":"result"}));
        assert!(lock(&pending).is_empty());
    }

    #[test]
    fn approvals_support_explicit_updates_and_reject_missing_or_malformed_inputs() {
        let changes = json!({"behavior":"allow", "updatedInput":{"x":2}, "updatedPermissions":[{"type":"addRules"}]});
        assert_eq!(
            permission_response(&changes, &json!({"x":1})).unwrap(),
            changes
        );
        assert!(permission_response(&json!({"behavior":"allow"}), &Value::Null).is_err());
        assert!(permission_response(
            &json!({"behavior":"allow","updatedInput":[]}),
            &json!({"x":1})
        )
        .is_err());
        let deny = json!({"behavior":"deny", "message":"no"});
        assert_eq!(permission_response(&deny, &Value::Null).unwrap(), deny);
        assert_eq!(
            permission_response(&json!({}), &Value::Null).unwrap()["behavior"],
            "deny"
        );
    }

    #[test]
    fn old_exit_cannot_remove_a_replacement_even_if_pid_was_reused() {
        let old = Arc::new(Runtime::default());
        let current = Arc::new(Runtime::default());
        let runtimes = Mutex::new(HashMap::from([("tab".to_string(), current.clone())]));
        assert!(!cleanup_runtime_after_exit(&runtimes, "tab", &old));
        assert!(!current.closed.load(Ordering::SeqCst));
        assert!(cleanup_runtime_after_exit(&runtimes, "tab", &current));
        assert!(current.closed.load(Ordering::SeqCst));
        assert!(lock(&runtimes).is_empty());
    }

    #[test]
    fn image_payload_signature_must_match_extension_mime() {
        assert!(image_mime_matches_magic(
            "image/png",
            &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
        ));
        assert!(image_mime_matches_magic(
            "image/jpeg",
            &[0xFF, 0xD8, 0xFF, 0xE0]
        ));
        assert!(image_mime_matches_magic("image/gif", b"GIF89a"));
        assert!(image_mime_matches_magic("image/webp", b"RIFFxxxxWEBP"));
        assert!(!image_mime_matches_magic("image/png", b"GIF89a"));
        assert!(!image_mime_matches_magic("image/webp", b"RIFFxxxxWAVE"));
    }
}

/// Removes an exited runtime while preserving a newer process that may have
/// been started for the same session before this exit event was delivered.
fn cleanup_runtime_after_exit(
    runtimes: &Mutex<HashMap<String, Arc<Runtime>>>,
    session_id: &str,
    exited: &Arc<Runtime>,
) -> bool {
    let mut runtimes = lock(runtimes);
    if !runtimes
        .get(session_id)
        .is_some_and(|rt| Arc::ptr_eq(rt, exited))
    {
        return false;
    }
    runtimes.remove(session_id);
    exited.closed.store(true, Ordering::SeqCst);
    true
}

pub fn send_prompt(state: &AppState, args: &Value) -> Result<Value, String> {
    let rt = get_runtime(state, args)?;
    let text = args
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let images = args
        .get("images")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut content: Vec<Value> = Vec::new();
    if !text.trim().is_empty() {
        content.push(json!({ "type": "text", "text": text }));
    }
    let mut image_count = 0usize;
    for img in images.iter().take(10) {
        let p = img.get("path").and_then(Value::as_str).unwrap_or("");
        if p.is_empty() {
            continue;
        }
        content.push(read_image_block(p)?);
        image_count += 1;
    }
    if content.is_empty() {
        return Err("消息内容为空".into());
    }
    let payload = json!({ "type": "user", "message": { "role": "user", "content": content } });
    write_json(&rt, &payload)?;
    Ok(json!({ "ok": true, "images": image_count }))
}
pub fn interrupt(state: &AppState, args: &Value) -> Result<Value, String> {
    let rt = get_runtime(state, args)?;
    let request_id = next_ctrl_id();
    write_json(
        &rt,
        &json!({ "type": "control_request", "request_id": request_id, "request": { "subtype": "interrupt" } }),
    )?;
    Ok(json!({ "ok": true, "requestId": request_id }))
}

/// Forwards SDK control requests such as set_permission_mode / set_model to the CLI.
pub fn control(state: &AppState, args: &Value) -> Result<Value, String> {
    let rt = get_runtime(state, args)?;
    let subtype = args.get("subtype").and_then(Value::as_str).unwrap_or("");
    if !matches!(
        subtype,
        "set_permission_mode"
            | "set_model"
            | "interrupt"
            | "apply_flag_settings"
            | "set_max_thinking_tokens"
    ) {
        return Err(format!("不支持的控制请求: {subtype}"));
    }
    let request_id = args
        .get("requestId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(next_ctrl_id);
    let mut request = args
        .get("params")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if subtype == "set_model" {
        let model = request
            .get("model")
            .and_then(Value::as_str)
            .ok_or("缺少模型标识")?;
        validate_model(model)?;
    }
    request.insert("subtype".into(), json!(subtype));
    write_json(
        &rt,
        &json!({ "type": "control_request", "request_id": request_id, "request": Value::Object(request) }),
    )?;
    Ok(json!({ "ok": true, "requestId": request_id }))
}

// Keep inputs on the individual process. The UI displays a copy and only
// needs to return the decision, so approval also preserves large JSON integers.
fn track_permission(pending: &Mutex<HashMap<String, Value>>, event: &Value) {
    let id = event
        .get("request_id")
        .and_then(Value::as_str)
        .unwrap_or("");
    match event.get("type").and_then(Value::as_str) {
        Some("control_request")
            if !id.is_empty() && event["request"]["subtype"] == "can_use_tool" =>
        {
            lock(pending).insert(id.into(), event["request"]["input"].clone());
        }
        Some("control_cancel_request") => {
            lock(pending).remove(id);
        }
        Some("result") => lock(pending).clear(),
        _ => {}
    }
}

fn permission_response(args: &Value, original: &Value) -> Result<Value, String> {
    if args["behavior"] != "allow" {
        return Ok(
            json!({ "behavior": "deny", "message": args.get("message").and_then(Value::as_str).unwrap_or("用户拒绝了此操作。") }),
        );
    }
    let input = args.get("updatedInput").unwrap_or(original);
    if !input.is_object() {
        return Err("缺少有效的工具调用参数，无法批准".into());
    }
    let mut response = json!({ "behavior": "allow", "updatedInput": input });
    if let Some(up) = args
        .get("updatedPermissions")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
    {
        response["updatedPermissions"] = json!(up);
    }
    Ok(response)
}

/// Answers a `can_use_tool` control request coming from Claude Code.
pub fn answer_permission(state: &AppState, args: &Value) -> Result<Value, String> {
    let rt = get_runtime(state, args)?;
    let request_id = args
        .get("requestId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or("缺少权限请求 ID")?;
    let response = {
        let pending = lock(&rt.pending_permissions);
        let original = pending.get(request_id).ok_or("权限请求不存在或已失效")?;
        permission_response(args, original)?
    };
    let payload = json!({ "type": "control_response", "response": { "subtype": "success", "request_id": request_id, "response": response } });
    // Never hold the pending lock while writing to the CLI: stdout must be
    // free to drain concurrently. Keep the request if the write fails.
    write_json(&rt, &payload)?;
    lock(&rt.pending_permissions).remove(request_id);
    Ok(json!({ "ok": true }))
}

pub fn close_session(state: &AppState, args: &Value) -> Result<Value, String> {
    let id = args.get("sessionId").and_then(Value::as_str).unwrap_or("");
    let runtime = lock(&state.runtimes).remove(id);
    if let Some(rt) = runtime {
        terminate(&rt);
    }
    Ok(json!({ "ok": true }))
}

pub fn shutdown_all(state: &AppState) {
    let runtimes: Vec<Arc<Runtime>> = lock(&state.runtimes).drain().map(|(_, v)| v).collect();
    thread::scope(|scope| {
        for rt in runtimes {
            scope.spawn(move || terminate(&rt));
        }
    });
}

// A first send racing the startup probe waits for that one probe only.
fn current_install(state: &AppState) -> ClaudeInstall {
    lock(state.install.get_or_init(|| Mutex::new(detect_install()))).clone()
}

/// Subsequent probes leave the previous install available until they finish.
pub fn refresh_install(state: &AppState) -> Result<Value, String> {
    if let Some(slot) = state.install.get() {
        let inst = detect_install();
        *lock(slot) = inst;
    }
    Ok(json!({ "claude": current_install(state).to_json() }))
}
