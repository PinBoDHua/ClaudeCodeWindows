//! Filesystem, workspace picker, Git and export helpers exposed to the WebView.
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use crate::store::{app_dir, atomic_replace, home_dir, next_free_path, normalize_path, now_ms, unique_token};
use serde_json::{json, Value};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

pub fn hide_console(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    { cmd.creation_flags(CREATE_NO_WINDOW); }
}

pub fn arg_str(args: &Value, key: &str) -> Result<String, String> {
    args.get(key).and_then(Value::as_str).map(str::to_string).ok_or_else(|| format!("缺少参数 {key}"))
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max { s.to_string() } else { s.chars().take(max).collect::<String>() + "\n…（已截断）" }
}

const HEAVY_DIRS: [&str; 13] = [
    ".git", "node_modules", "target", "dist", "build", ".next", ".nuxt", ".venv", "venv",
    "__pycache__", ".cache", ".idea", "vendor",
];

fn is_heavy_dir(name: &str) -> bool { HEAVY_DIRS.iter().any(|h| h.eq_ignore_ascii_case(name)) }

/// Native folder picker data: mounted drives plus common user folders.
pub fn list_drives(_args: &Value) -> Result<Value, String> {
    let mut drives = Vec::new();
    for c in b'A'..=b'Z' {
        let root = format!("{}:\\", c as char);
        if Path::new(&root).exists() {
            drives.push(json!({ "name": format!("{}:", c as char), "path": root }));
        }
    }
    let home = home_dir();
    let quick = [
        ("主目录", home.clone()),
        ("桌面", home.join("Desktop")),
        ("文档", home.join("Documents")),
        ("下载", home.join("Downloads")),
    ];
    let mut places = Vec::new();
    for (label, p) in quick {
        if p.is_dir() { places.push(json!({ "label": label, "path": p.to_string_lossy() })); }
    }
    Ok(json!({ "drives": drives, "home": home.to_string_lossy(), "places": places,
        "desktop": home.join("Desktop").to_string_lossy() }))
}

/// Lists sub-directories of a folder for the in-app workspace picker.
pub fn list_dir_dirs(args: &Value) -> Result<Value, String> {
    let raw = args.get("path").and_then(Value::as_str).unwrap_or("");
    let path = if raw.trim().is_empty() { home_dir() } else { PathBuf::from(normalize_path(raw)) };
    if !path.is_dir() { return Err(format!("无法打开文件夹: {}", path.display())); }
    let mut dirs: Vec<(String, String)> = Vec::new();
    if let Ok(rd) = fs::read_dir(&path) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || name.starts_with('$') { continue; }
            let Ok(ft) = e.file_type() else { continue };
            if !ft.is_dir() { continue; }
            if ft.is_symlink() { continue; }
            let p = e.path().to_string_lossy().to_string();
            dirs.push((name, p));
        }
    }
    dirs.sort_by_key(|a| a.0.to_lowercase());
    dirs.truncate(400);
    let dirs: Vec<Value> = dirs.into_iter().map(|(n, p)| json!({ "name": n, "path": p })).collect();
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).map(|p| normalize_path(&p.to_string_lossy()));
    Ok(json!({ "path": normalize_path(&path.to_string_lossy()), "parent": parent, "dirs": dirs }))
}

/// Lists one directory level for the inspector file tree.
pub fn list_dir_entries(args: &Value) -> Result<Value, String> {
    let path = PathBuf::from(normalize_path(&arg_str(args, "path")?));
    if !path.is_dir() { return Err(format!("目录不存在: {}", path.display())); }
    let mut dirs: Vec<Value> = Vec::new();
    let mut files: Vec<Value> = Vec::new();
    let rd = fs::read_dir(&path).map_err(|e| format!("读取目录失败: {e}"))?;
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Ok(ft) = e.file_type() else { continue };
        let is_dir = ft.is_dir();
        if is_dir && is_heavy_dir(&name) { continue; }
        if name == ".DS_Store" || name == "Thumbs.db" { continue; }
        let p = e.path().to_string_lossy().to_string();
        let size = if is_dir { 0 } else { e.metadata().map(|m| m.len()).unwrap_or(0) };
        let ext = if is_dir { String::new() } else { Path::new(&name).extension().and_then(|x| x.to_str()).unwrap_or("").to_lowercase() };
        let item = json!({ "name": name, "path": p, "isDir": is_dir, "size": size, "ext": ext });
        if is_dir { dirs.push(item); } else { files.push(item); }
    }
    dirs.sort_by(|a, b| a["name"].as_str().unwrap_or("").to_lowercase().cmp(&b["name"].as_str().unwrap_or("").to_lowercase()));
    files.sort_by(|a, b| a["name"].as_str().unwrap_or("").to_lowercase().cmp(&b["name"].as_str().unwrap_or("").to_lowercase()));
    let mut entries = dirs;
    entries.extend(files);
    entries.truncate(500);
    Ok(json!({ "path": path.to_string_lossy(), "entries": entries }))
}

/// Fuzzy-ish workspace file search used by the composer's @ mention popup.
pub fn search_files(args: &Value) -> Result<Value, String> {
    let cwd = PathBuf::from(normalize_path(&arg_str(args, "cwd")?));
    if !cwd.is_dir() { return Ok(json!({ "files": [] })); }
    let q = args.get("query").and_then(Value::as_str).unwrap_or("").trim().to_lowercase();
    if q.is_empty() { return Ok(json!({ "files": [] })); }
    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(40).min(80) as usize;
    let mut stack: Vec<(PathBuf, String, u32)> = vec![(cwd.clone(), String::new(), 0)];
    let mut visited = 0usize;
    let mut results: Vec<(f32, Value)> = Vec::new();
    'walk: while let Some((dir, rel, depth)) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            visited += 1;
            if visited > 12_000 { break 'walk; }
            let name = e.file_name().to_string_lossy().to_string();
            let Ok(ft) = e.file_type() else { continue };
            let child_rel = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if ft.is_dir() {
                if is_heavy_dir(&name) || name.starts_with('.') { continue; }
                if depth < 7 { stack.push((e.path(), child_rel, depth + 1)); }
                continue;
            }
            if !ft.is_file() { continue; }
            let nl = name.to_lowercase();
            let rl = child_rel.to_lowercase();
            let mut score: f32 = 0.0;
            if nl == q { score = 100.0; }
            else if nl.starts_with(&q) { score = 84.0; }
            else if nl.contains(&q) { score = 68.0; }
            else if rl.contains(&q) { score = 48.0; }
            if score > 0.0 {
                score -= (depth as f32) * 1.5 + (child_rel.len() as f32) * 0.02;
                results.push((score, json!({ "name": name, "rel": child_rel, "path": e.path().to_string_lossy() })));
            }
        }
    }
    results.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let files: Vec<Value> = results.into_iter().take(limit).map(|(_, v)| v).collect();
    Ok(json!({ "files": files }))
}

/// Reads a text file for the preview modal. Large files are truncated; binaries are flagged.
pub fn read_file(args: &Value) -> Result<Value, String> {
    let path = PathBuf::from(normalize_path(&arg_str(args, "path")?));
    let md = fs::metadata(&path).map_err(|e| format!("无法读取文件: {e}"))?;
    if md.is_dir() { return Err("这是一个文件夹".into()); }
    let size = md.len();
    let limit = args.get("maxBytes").and_then(Value::as_u64).unwrap_or(800_000).min(1_500_000) as usize;
    let mut buf: Vec<u8> = Vec::new();
    File::open(&path).and_then(|f| f.take(limit as u64).read_to_end(&mut buf)).map_err(|e| format!("无法读取文件: {e}"))?;
    let binary = buf.iter().take(8192).any(|&b| b == 0);
    if binary {
        return Ok(json!({ "path": path.to_string_lossy(), "name": path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
            "size": size, "content": "", "truncated": size > limit as u64, "binary": true,
            "ext": path.extension().and_then(|x| x.to_str()).unwrap_or("").to_lowercase() }));
    }
    let truncated = size > limit as u64;
    let mut text = String::from_utf8_lossy(&buf).to_string();
    if text.starts_with('\u{feff}') { text.remove(0); }
    let ext = path.extension().and_then(|x| x.to_str()).unwrap_or("").to_lowercase();
    Ok(json!({ "path": path.to_string_lossy(), "name": path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        "size": size, "content": text, "truncated": truncated, "binary": false, "ext": ext }))
}

fn is_reserved_device_name(stem: &str) -> bool {
    let upper = stem.trim_end_matches([' ', '.']).to_ascii_uppercase();
    let base = upper.split('.').next().unwrap_or("");
    matches!(base, "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || (base.len() == 4
            && (base.starts_with("COM") || base.starts_with("LPT"))
            && base.as_bytes()[3].is_ascii_digit())
}

fn safe_export_name(raw_name: &str, fallback: &str, extension: &str) -> String {
    let mut safe: String = raw_name.trim().chars().map(|c| {
        if c.is_alphanumeric() || c == '-' || c == '_' || c == '.' { c } else { '-' }
    }).collect();
    while safe.contains("..") { safe = safe.replace("..", "-"); }
    let safe = safe.trim_matches('.').trim_matches('-').to_string();
    let mut name = if safe.is_empty() { fallback.to_string() } else { safe };
    if !name.to_ascii_lowercase().ends_with(extension) { name.push_str(extension); }
    let stem = &name[..name.len() - extension.len()];
    if is_reserved_device_name(stem) {
        name = format!("{stem}-file{extension}");
    }
    name
}

fn next_export_path(cwd: &Path, raw_name: &str, fallback: &str, extension: &str) -> Result<PathBuf, String> {
    let name = safe_export_name(raw_name, fallback, extension);
    let mut target = cwd.join(&name);
    let stem = &name[..name.len().saturating_sub(extension.len())];
    let mut n = 2;
    while target.exists() {
        target = cwd.join(format!("{stem}-{n}{extension}"));
        n += 1;
        if n > 999 { return Err("无法生成导出文件名".into()); }
    }
    Ok(target)
}

/// Writes a Markdown transcript into the workspace and returns the created path.
pub fn export_markdown(args: &Value) -> Result<Value, String> {
    let cwd = PathBuf::from(normalize_path(&arg_str(args, "cwd")?));
    if !cwd.is_dir() { return Err("工作目录不存在".into()); }
    let markdown = arg_str(args, "markdown")?;
    let raw_name = args.get("filename").and_then(Value::as_str).unwrap_or("claude-session.md");
    let target = next_export_path(&cwd, raw_name, "claude-session.md", ".md")?;
    let bytes = markdown.len();
    fs::write(&target, &markdown).map_err(|e| format!("导出失败: {e}"))?;
    Ok(json!({ "path": target.to_string_lossy(), "bytes": bytes }))
}

/// Writes a clean, portable JSON snapshot of a Studio session into the workspace.
pub fn export_json(args: &Value) -> Result<Value, String> {
    let cwd = PathBuf::from(normalize_path(&arg_str(args, "cwd")?));
    if !cwd.is_dir() { return Err("工作目录不存在".into()); }
    let document = args.get("document").ok_or_else(|| "缺少参数 document".to_string())?;
    if !document.is_object() { return Err("会话快照必须是 JSON 对象".into()); }
    let text = serde_json::to_string_pretty(document).map_err(|e| format!("JSON 序列化失败: {e}"))?;
    if text.len() > 20_000_000 { return Err("会话快照过大（超过 20 MB），未导出".into()); }
    let raw_name = args.get("filename").and_then(Value::as_str).unwrap_or("claude-session.json");
    let target = next_export_path(&cwd, raw_name, "claude-session.json", ".json")?;
    fs::write(&target, text.as_bytes()).map_err(|e| format!("导出失败: {e}"))?;
    Ok(json!({ "path": target.to_string_lossy(), "bytes": text.as_bytes().len() }))
}

pub fn open_path(args: &Value) -> Result<Value, String> {
    let p = PathBuf::from(normalize_path(&arg_str(args, "path")?));
    if !p.exists() { return Err(format!("路径不存在: {}", p.display())); }
    let mut cmd = if p.is_dir() {
        let mut c = Command::new("explorer.exe");
        c.arg(&p);
        c
    } else {
        let mut c = Command::new("explorer.exe");
        c.arg(format!("/select,{}", p.to_string_lossy()));
        c
    };
    hide_console(&mut cmd);
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    cmd.spawn().map_err(|e| format!("无法打开资源管理器: {e}"))?;
    Ok(json!({ "ok": true }))
}

pub fn open_external(args: &Value) -> Result<Value, String> {
    let url = arg_str(args, "url")?;
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("只允许打开 http/https 链接".into());
    }
    let mut cmd = Command::new("rundll32.exe");
    cmd.arg("url.dll,FileProtocolHandler").arg(&url);
    hide_console(&mut cmd);
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    cmd.spawn().map_err(|e| format!("无法打开链接: {e}"))?;
    Ok(json!({ "ok": true }))
}

/// Diagnostic log written by the frontend; handy for debugging WebView issues.
pub fn debug_log(args: &Value) -> Result<Value, String> {
    let line = args.get("line").and_then(Value::as_str).unwrap_or("");
    let dir = app_dir();
    let _ = fs::create_dir_all(&dir);
    let base = dir.join("debug.log");
    // Never delete old logs: once debug.log grows beyond ~2 MB, start a new timestamped log file instead.
    let mut path = base.clone();
    if let Ok(md) = fs::metadata(&base) {
        if md.len() > 2_000_000 { path = dir.join(format!("debug-{}.log", unique_token())); }
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "[{}] {}", now_ms(), truncate_chars(line, 4000));
    }
    Ok(json!({ "ok": true }))
}

fn git_raw(cwd: &Path, args: &[&str]) -> Result<(bool, Vec<u8>, String), String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(cwd).arg("-c").arg("core.quotepath=false").arg("-c").arg("core.fsmonitor=false").args(args);
    hide_console(&mut cmd);
    cmd.stdin(Stdio::null());
    let out = cmd.output().map_err(|e| format!("无法启动 git: {e}"))?;
    Ok((out.status.success(), out.stdout, String::from_utf8_lossy(&out.stderr).to_string()))
}

/// Validates a path reported by Git before joining it to the repository root.
/// Git status paths are relative, but this endpoint is also callable from the
/// WebView, so reject absolute paths and parent-directory traversal explicitly.
fn repo_relative_path(rel: &str) -> Result<String, String> {
    let p = Path::new(rel);
    if p.is_absolute() || rel.trim().is_empty() {
        return Err("无效的 Git 文件路径".into());
    }
    let mut parts = Vec::new();
    for component in p.components() {
        match component {
            std::path::Component::Normal(value) => {
                let text = value.to_string_lossy();
                if text.is_empty() { continue; }
                parts.push(text.to_string());
            }
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir | std::path::Component::RootDir | std::path::Component::Prefix(_) => {
                return Err("Git 文件路径不能离开仓库目录".into());
            }
        }
    }
    if parts.is_empty() { return Err("无效的 Git 文件路径".into()); }
    Ok(parts.join("/"))
}

fn parse_git_header(first: &[u8]) -> (String, u64, u64) {
    let text = String::from_utf8_lossy(first);
    let mut rest = text.trim_start_matches('#').trim().to_string();
    for prefix in ["No commits yet on ", "Initial commit on "] {
        if let Some(r) = rest.strip_prefix(prefix) { return (r.trim().to_string(), 0, 0); }
    }
    let mut branch = rest.split("...").next().unwrap_or("").trim().to_string();
    if branch.is_empty() { branch = "HEAD".into(); }
    let mut ahead = 0u64; let mut behind = 0u64;
    if let Some(i) = rest.find("[") {
        let tail = &rest[i..];
        if let Some(j) = tail.find("ahead ") { ahead = tail[j + 6..].split(|c: char| !c.is_ascii_digit()).next().and_then(|n| n.parse().ok()).unwrap_or(0); }
        if let Some(j) = tail.find("behind ") { behind = tail[j + 7..].split(|c: char| !c.is_ascii_digit()).next().and_then(|n| n.parse().ok()).unwrap_or(0); }
    }
    rest.clear();
    (branch, ahead, behind)
}

/// Returns repository branch and working-tree changes for the inspector's "Changes" tab.
pub fn git_status(args: &Value) -> Result<Value, String> {
    let cwd = PathBuf::from(normalize_path(&arg_str(args, "cwd")?));
    if !cwd.is_dir() { return Ok(json!({ "isRepo": false, "error": "目录不存在" })); }
    let (ok, out, err) = git_raw(&cwd, &["rev-parse", "--is-inside-work-tree"])?;
    if !ok || String::from_utf8_lossy(&out).trim() != "true" {
        return Ok(json!({ "isRepo": false, "hint": if err.contains("not a git repository") { "这个文件夹不是 Git 仓库" } else { "尚未初始化 Git 仓库" } }));
    }
    let (_, root_out, _) = git_raw(&cwd, &["rev-parse", "--show-toplevel"])?;
    let root = normalize_path(String::from_utf8_lossy(&root_out).trim());
    let root_path = if root.is_empty() { cwd.clone() } else { PathBuf::from(&root) };
    let (_, branch_out, _) = git_raw(&root_path, &["branch", "--show-current"])?;
    let mut branch = String::from_utf8_lossy(&branch_out).trim().to_string();
    if branch.is_empty() { branch = "HEAD".into(); }
    let (_, status_out, _) = git_raw(&root_path, &["status", "--porcelain=v1", "-z", "-b", "--untracked-files=all"])?;
    let segs: Vec<&[u8]> = status_out.split(|&b| b == 0).collect();
    let mut idx = 0usize;
    let mut ahead = 0u64; let mut behind = 0u64;
    if let Some(first) = segs.first() {
        if first.starts_with(b"## ") {
            let (b, a, bh) = parse_git_header(first);
            if branch == "HEAD" { branch = b; }
            ahead = a; behind = bh;
            idx = 1;
        }
    }
    let mut files: Vec<Value> = Vec::new();
    while idx < segs.len() {
        let seg = segs[idx]; idx += 1;
        if seg.len() < 4 || seg[2] != b' ' { continue; }
        let x = seg[0] as char; let y = seg[1] as char;
        if x == '!' && y == '!' { continue; }
        let path = String::from_utf8_lossy(&seg[3..]).to_string();
        let mut orig: Option<String> = None;
        if ((x == 'R' || x == 'C') || (y == 'R' || y == 'C')) && idx < segs.len() {
            orig = Some(String::from_utf8_lossy(segs[idx]).to_string()); idx += 1;
        }
        let untracked = x == '?' && y == '?';
        let staged = !untracked && x != ' ' && x != '?';
        let label = if untracked { "U".to_string() } else if y != ' ' && y != '?' { y.to_string() } else { x.to_string() };
        files.push(json!({ "path": path, "origPath": orig, "x": x.to_string(), "y": y.to_string(),
            "label": label, "staged": staged, "untracked": untracked }));
    }
    Ok(json!({ "isRepo": true, "root": root, "branch": branch, "ahead": ahead, "behind": behind, "files": files }))
}

/// Returns a unified diff (or raw content for an untracked file) for one changed file.
pub fn git_diff(args: &Value) -> Result<Value, String> {
    let root = PathBuf::from(normalize_path(&arg_str(args, "root")?));
    let rel = repo_relative_path(&arg_str(args, "path")?)?;
    let untracked = args.get("untracked").and_then(Value::as_bool).unwrap_or(false);
    if untracked {
        let full = root.join(rel.replace('/', "\\"));
        let bytes = fs::read(&full).map_err(|e| format!("无法读取新文件: {e}"))?;
        let mut text = String::from_utf8_lossy(&bytes[..bytes.len().min(400_000)]).to_string();
        text = truncate_chars(&text, 120_000);
        return Ok(json!({ "untracked": true, "content": text, "diff": "" }));
    }
    let variants: [Vec<&str>; 3] = [
        vec!["diff", "HEAD", "--no-color", "--no-ext-diff", "--", &rel],
        vec!["diff", "--cached", "--no-color", "--no-ext-diff", "--", &rel],
        vec!["diff", "--no-color", "--no-ext-diff", "--", &rel],
    ];
    let mut diff = String::new();
    for v in variants {
        if let Ok((true, bytes, _)) = git_raw(&root, &v) {
            let s = String::from_utf8_lossy(&bytes).to_string();
            if !s.trim().is_empty() { diff = s; break; }
        }
    }
    Ok(json!({ "untracked": false, "diff": truncate_chars(&diff, 120_000), "content": "" }))
}

/* ---------- Project / user memory (CLAUDE.md) with automatic backups ---------- */
fn memory_target(args: &Value) -> Result<(String, PathBuf), String> {
    let scope = args.get("scope").and_then(Value::as_str).unwrap_or("project");
    match scope {
        "user" => Ok(("user".to_string(), home_dir().join(".claude").join("CLAUDE.md"))),
        "project" => {
            let raw = args.get("cwd").and_then(Value::as_str).unwrap_or("");
            if raw.trim().is_empty() { return Err("请先选择工作区，再编辑项目记忆".into()); }
            let cwd = normalize_path(raw);
            let dir = PathBuf::from(&cwd);
            if !dir.is_dir() { return Err(format!("工作区不存在: {cwd}")); }
            Ok(("project".to_string(), dir.join("CLAUDE.md")))
        }
        _ => Err("未知的记忆作用域".into()),
    }
}

/// Reads project/user CLAUDE.md. Read-only: never creates or changes anything.
pub fn read_memory(args: &Value) -> Result<Value, String> {
    let (scope, path) = memory_target(args)?;
    let exists = path.is_file();
    let mut content = String::new(); let mut size = 0u64; let mut truncated = false; let mut modified = 0u64;
    if exists {
        let md = fs::metadata(&path).map_err(|e| format!("无法读取记忆文件: {e}"))?;
        size = md.len();
        modified = md.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
        let mut buf: Vec<u8> = Vec::new();
        File::open(&path).and_then(|f| f.take(600_000).read_to_end(&mut buf)).map_err(|e| format!("无法读取记忆文件: {e}"))?;
        truncated = size > buf.len() as u64;
        content = String::from_utf8_lossy(&buf).trim_start_matches('\u{feff}').to_string();
    }
    let backup_dir = app_dir().join("backups").join("memory");
    Ok(json!({ "scope": scope, "path": path.to_string_lossy(), "exists": exists, "content": content, "size": size, "truncated": truncated, "modified": modified, "backupDir": backup_dir.to_string_lossy() }))
}

/// Saves project/user CLAUDE.md. Always backs up an existing file first, writes through a
/// same-folder temp file with atomic replacement, refuses empty content, and never deletes backups.
pub fn save_memory(args: &Value) -> Result<Value, String> {
    let (scope, path) = memory_target(args)?;
    let content = args.get("content").and_then(Value::as_str).unwrap_or("").to_string();
    if content.trim().is_empty() {
        return Err("内容为空：为防止误清空记忆，本次未保存。请写入至少一行内容。".into());
    }
    if content.len() > 400_000 { return Err("内容过长（超过 400,000 字节），本次未保存。".into()); }
    if let Some(parent) = path.parent() { fs::create_dir_all(parent).map_err(|e| format!("无法创建目录: {e}"))?; }
    let mut backup = Value::Null;
    if path.is_file() {
        let bdir = app_dir().join("backups").join("memory");
        let bpath = next_free_path(&bdir, &format!("{}-CLAUDE", scope), "md")?;
        fs::copy(&path, &bpath).map_err(|e| format!("备份现有记忆失败，已取消保存（原文件未被修改）: {e}"))?;
        backup = json!(bpath.to_string_lossy());
    }
    let parent = path.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
    let tmp = parent.join(format!(".CLAUDE.md.tmp-{}", unique_token()));
    fs::write(&tmp, content.as_bytes()).map_err(|e| format!("写入临时文件失败，原文件未被修改: {e}"))?;
    atomic_replace(&tmp, &path).map_err(|e| format!("保存记忆失败，原文件保持不变: {e}"))?;
    Ok(json!({ "ok": true, "scope": scope, "path": path.to_string_lossy(), "backup": backup, "bytes": content.len(), "lines": content.lines().count() }))
}

/* ---------- Inline image input helpers (v0.6) ---------- */
fn image_mime_from_ext(path: &Path) -> Option<&'static str> {
    let ext = path.extension().and_then(|x| x.to_str()).unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"), "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"), "webp" => Some("image/webp"), _ => None,
    }
}

fn mime_matches_magic(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.len() >= 8 && bytes[..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A],
        "image/jpeg" => bytes.len() >= 3 && bytes[..3] == [0xFF, 0xD8, 0xFF],
        "image/gif" => bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}

#[cfg(test)]
#[allow(clippy::items_after_test_module)]
mod tests {
    use super::{image_mime_from_ext, mime_matches_magic, parse_git_header, repo_relative_path, safe_export_name};
    use std::path::Path;

    #[test]
    fn image_extensions_map_to_supported_mimes() {
        assert_eq!(image_mime_from_ext(Path::new("photo.PNG")), Some("image/png"));
        assert_eq!(image_mime_from_ext(Path::new("photo.jpeg")), Some("image/jpeg"));
        assert_eq!(image_mime_from_ext(Path::new("animation.gif")), Some("image/gif"));
        assert_eq!(image_mime_from_ext(Path::new("texture.webp")), Some("image/webp"));
        assert_eq!(image_mime_from_ext(Path::new("document.pdf")), None);
    }

    #[test]
    fn image_magic_must_match_declared_mime() {
        assert!(mime_matches_magic("image/png", &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
        assert!(mime_matches_magic("image/jpeg", &[0xFF, 0xD8, 0xFF, 0xE0]));
        assert!(mime_matches_magic("image/gif", b"GIF89a"));
        assert!(mime_matches_magic("image/webp", b"RIFFxxxxWEBP"));
        assert!(!mime_matches_magic("image/png", b"GIF89a"));
        assert!(!mime_matches_magic("image/webp", b"RIFFxxxxWAVE"));
        assert!(!mime_matches_magic("image/tiff", b"anything"));
    }

    #[test]
    fn repo_paths_are_normalized_without_traversal() {
        assert_eq!(repo_relative_path("src/main.rs").unwrap(), "src/main.rs");
        assert_eq!(repo_relative_path("./src\\main.rs").unwrap(), "src/main.rs");
        assert!(repo_relative_path("../secrets.txt").is_err());
        assert!(repo_relative_path("C:\\secrets.txt").is_err());
        assert!(repo_relative_path("").is_err());
    }

    #[test]
    fn git_status_headers_preserve_branch_and_tracking_counts() {
        assert_eq!(parse_git_header(b"## feature/0.9...origin/feature/0.9 [ahead 3, behind 2]"), ("feature/0.9".into(), 3, 2));
        assert_eq!(parse_git_header(b"## main"), ("main".into(), 0, 0));
        assert_eq!(parse_git_header(b"## No commits yet on experiment"), ("experiment".into(), 0, 0));
    }

    #[test]
    fn export_names_are_safe_and_keep_the_requested_extension() {
        assert_eq!(safe_export_name("  a/b..md  ", "claude-session.md", ".md"), "a-b-md.md");
        assert_eq!(safe_export_name("session", "claude-session.json", ".json"), "session.json");
        assert_eq!(safe_export_name("", "claude-session.json", ".json"), "claude-session.json");
        assert!(!safe_export_name("../../secrets", "claude-session.json", ".json").contains(".."));
        assert_eq!(safe_export_name("CON", "claude-session.md", ".md"), "CON-file.md");
        assert_eq!(safe_export_name("nul", "claude-session.md", ".md"), "nul-file.md");
        assert_eq!(safe_export_name("COM1.txt", "claude-session.md", ".md"), "COM1.txt-file.md");
        assert_eq!(safe_export_name("console", "claude-session.md", ".md"), "console.md");
    }

    #[test]
    fn export_json_writes_pretty_unique_snapshots() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join("test-export-json");
        std::fs::create_dir_all(&dir).unwrap();
        let cwd = dir.to_string_lossy().to_string();
        let doc = serde_json::json!({ "schema": "claude-code-studio.session", "schemaVersion": 1, "items": [{ "kind": "user", "text": "hi" }] });
        let args = serde_json::json!({ "cwd": cwd, "filename": "session", "document": doc });
        let first = super::export_json(&args).unwrap();
        let second = super::export_json(&args).unwrap();
        let p1 = first["path"].as_str().unwrap().to_string();
        let p2 = second["path"].as_str().unwrap().to_string();
        assert_ne!(p1, p2);
        assert!(p1.contains("session") && p1.ends_with(".json"));
        assert!(p2.contains("session") && p2.ends_with(".json"));
        let text = std::fs::read_to_string(&p1).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed["schema"], "claude-code-studio.session");
        assert_eq!(parsed["items"][0]["text"], "hi");
        assert!(text.contains("
  \"schema\""));
        assert_eq!(first["bytes"].as_u64().unwrap() as usize, text.len());
        assert!(super::export_json(&serde_json::json!({ "cwd": dir.to_string_lossy(), "document": [1, 2, 3] })).is_err());
        assert!(super::export_json(&serde_json::json!({ "cwd": dir.join("missing").to_string_lossy(), "document": { "a": 1 } })).is_err());
    }
}

/// Saves a pasted image (base64) into the app's own `pasted-images` folder under a fresh,
/// collision-free file name. Never overwrites or deletes anything.
pub fn save_pasted_image(args: &Value) -> Result<Value, String> {
    let b64 = args.get("data").and_then(Value::as_str).unwrap_or("");
    let mime = args.get("mime").and_then(Value::as_str).unwrap_or("");
    let ext = match mime { "image/png" => "png", "image/jpeg" => "jpg", "image/gif" => "gif", "image/webp" => "webp", _ => return Err("不支持的图片类型（仅支持 PNG / JPEG / GIF / WebP）".into()) };
    if b64.is_empty() { return Err("剪贴板图片为空".into()); }
    if b64.len() > 8_000_000 { return Err("图片过大，单张图片上限为 5 MB".into()); }
    let bytes = STANDARD.decode(b64.as_bytes()).map_err(|_| "无法解析剪贴板图片数据".to_string())?;
    if bytes.is_empty() { return Err("剪贴板图片为空".into()); }
    if bytes.len() > 5 * 1024 * 1024 { return Err(format!("图片过大（{:.1} MB），单张图片上限为 5 MB", bytes.len() as f64 / 1048576.0)); }
    if !mime_matches_magic(mime, &bytes) { return Err("图片内容与类型不匹配，已取消添加".into()); }
    let dir = app_dir().join("pasted-images");
    let path = next_free_path(&dir, "pasted", ext)?;
    fs::write(&path, &bytes).map_err(|e| format!("保存粘贴图片失败: {e}"))?;
    let stamp = now_ms();
    Ok(json!({ "ok": true, "path": path.to_string_lossy(), "name": format!("粘贴图片-{}.{}", stamp, ext), "bytes": bytes.len(), "mime": mime }))
}

/// Returns a data URL preview for an image file (read-only, 5 MB cap, whitelisted formats).
pub fn image_preview(args: &Value) -> Result<Value, String> {
    let path = PathBuf::from(normalize_path(&arg_str(args, "path")?));
    let mime = image_mime_from_ext(&path).ok_or_else(|| "不是受支持的图片格式".to_string())?;
    let md = fs::metadata(&path).map_err(|e| format!("无法读取图片: {e}"))?;
    if !md.is_file() { return Err("不是文件".into()); }
    if md.len() > 5 * 1024 * 1024 { return Err("图片超过 5 MB，无法预览".into()); }
    let bytes = fs::read(&path).map_err(|e| format!("无法读取图片: {e}"))?;
    if !mime_matches_magic(mime, &bytes) { return Err("图片内容与扩展名不匹配".into()); }
    Ok(json!({ "ok": true, "mime": mime, "dataUrl": format!("data:{};base64,{}", mime, STANDARD.encode(bytes)) }))
}

