//! Filesystem, workspace picker, Git and export helpers exposed to the WebView.
use crate::store::{
    app_dir, atomic_replace, home_dir, next_free_path, normalize_path, now_ms, unique_token,
};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde_json::{json, Value};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

pub fn hide_console(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

pub fn arg_str(args: &Value, key: &str) -> Result<String, String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| format!("缺少参数 {key}"))
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        s.chars().take(max).collect::<String>() + "\n…（已截断）"
    }
}

const HEAVY_DIRS: [&str; 13] = [
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".venv",
    "venv",
    "__pycache__",
    ".cache",
    ".idea",
    "vendor",
];

fn is_heavy_dir(name: &str) -> bool {
    HEAVY_DIRS.iter().any(|h| h.eq_ignore_ascii_case(name))
}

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
        if p.is_dir() {
            places.push(json!({ "label": label, "path": p.to_string_lossy() }));
        }
    }
    Ok(
        json!({ "drives": drives, "home": home.to_string_lossy(), "places": places,
        "desktop": home.join("Desktop").to_string_lossy() }),
    )
}

/// Lists sub-directories of a folder for the in-app workspace picker.
pub fn list_dir_dirs(args: &Value) -> Result<Value, String> {
    let raw = args.get("path").and_then(Value::as_str).unwrap_or("");
    let path = if raw.trim().is_empty() {
        home_dir()
    } else {
        PathBuf::from(normalize_path(raw))
    };
    if !path.is_dir() {
        return Err(format!("无法打开文件夹: {}", path.display()));
    }
    let mut dirs: Vec<(String, String)> = Vec::new();
    if let Ok(rd) = fs::read_dir(&path) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || name.starts_with('$') {
                continue;
            }
            let Ok(ft) = e.file_type() else { continue };
            if !ft.is_dir() {
                continue;
            }
            if ft.is_symlink() {
                continue;
            }
            let p = e.path().to_string_lossy().to_string();
            dirs.push((name, p));
        }
    }
    dirs.sort_by_key(|a| a.0.to_lowercase());
    dirs.truncate(400);
    let dirs: Vec<Value> = dirs
        .into_iter()
        .map(|(n, p)| json!({ "name": n, "path": p }))
        .collect();
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(|p| normalize_path(&p.to_string_lossy()));
    Ok(json!({ "path": normalize_path(&path.to_string_lossy()), "parent": parent, "dirs": dirs }))
}

/// Lists one directory level for the inspector file tree.
pub fn list_dir_entries(args: &Value) -> Result<Value, String> {
    let path = PathBuf::from(normalize_path(&arg_str(args, "path")?));
    if !path.is_dir() {
        return Err(format!("目录不存在: {}", path.display()));
    }
    let mut dirs: Vec<Value> = Vec::new();
    let mut files: Vec<Value> = Vec::new();
    let rd = fs::read_dir(&path).map_err(|e| format!("读取目录失败: {e}"))?;
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Ok(ft) = e.file_type() else { continue };
        let is_dir = ft.is_dir();
        if is_dir && is_heavy_dir(&name) {
            continue;
        }
        if name == ".DS_Store" || name == "Thumbs.db" {
            continue;
        }
        let p = e.path().to_string_lossy().to_string();
        let size = if is_dir {
            0
        } else {
            e.metadata().map(|m| m.len()).unwrap_or(0)
        };
        let ext = if is_dir {
            String::new()
        } else {
            Path::new(&name)
                .extension()
                .and_then(|x| x.to_str())
                .unwrap_or("")
                .to_lowercase()
        };
        let item = json!({ "name": name, "path": p, "isDir": is_dir, "size": size, "ext": ext });
        if is_dir {
            dirs.push(item);
        } else {
            files.push(item);
        }
    }
    dirs.sort_by(|a, b| {
        a["name"]
            .as_str()
            .unwrap_or("")
            .to_lowercase()
            .cmp(&b["name"].as_str().unwrap_or("").to_lowercase())
    });
    files.sort_by(|a, b| {
        a["name"]
            .as_str()
            .unwrap_or("")
            .to_lowercase()
            .cmp(&b["name"].as_str().unwrap_or("").to_lowercase())
    });
    let mut entries = dirs;
    entries.extend(files);
    entries.truncate(500);
    Ok(json!({ "path": path.to_string_lossy(), "entries": entries }))
}

/// Workspace file search used by the composer's @ mention popup. Breadth-first so
/// shallow files win ties deterministically; matches substrings first and falls
/// back to an ordered subsequence (fuzzy) match on the file name.
pub fn search_files(args: &Value) -> Result<Value, String> {
    use std::collections::VecDeque;
    let cwd = PathBuf::from(normalize_path(&arg_str(args, "cwd")?));
    if !cwd.is_dir() {
        return Ok(json!({ "files": [] }));
    }
    let q = args
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(40)
        .min(80) as usize;
    if q.is_empty() {
        // Empty query: list workspace-root files so "@" shows suggestions immediately.
        let mut top: Vec<Value> = Vec::new();
        if let Ok(rd) = fs::read_dir(&cwd) {
            for e in rd.flatten() {
                let Ok(ft) = e.file_type() else { continue };
                if !ft.is_file() {
                    continue;
                }
                let name = e.file_name().to_string_lossy().to_string();
                if name.starts_with('.') {
                    continue;
                }
                top.push(json!({ "name": name, "rel": name, "path": e.path().to_string_lossy() }));
            }
        }
        top.sort_by(|a, b| {
            a["name"]
                .as_str()
                .unwrap_or("")
                .to_lowercase()
                .cmp(&b["name"].as_str().unwrap_or("").to_lowercase())
        });
        top.truncate(limit);
        return Ok(json!({ "files": top }));
    }
    const VISIT_BUDGET: usize = 12_000;
    let mut queue: VecDeque<(PathBuf, String, u32)> = VecDeque::new();
    queue.push_back((cwd.clone(), String::new(), 0));
    let mut visited = 0usize;
    let mut results: Vec<(f32, Value)> = Vec::new();
    'walk: while let Some((dir, rel, depth)) = queue.pop_front() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name().to_string_lossy().to_lowercase());
        for e in entries {
            if visited >= VISIT_BUDGET {
                break 'walk;
            }
            visited += 1;
            let name = e.file_name().to_string_lossy().to_string();
            let Ok(ft) = e.file_type() else { continue };
            let child_rel = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            if ft.is_dir() {
                if is_heavy_dir(&name) || name.starts_with('.') {
                    continue;
                }
                if depth < 7 {
                    queue.push_back((e.path(), child_rel, depth + 1));
                }
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let nl = name.to_lowercase();
            let rl = child_rel.to_lowercase();
            let mut score: f32 = 0.0;
            if nl == q {
                score = 100.0;
            } else if nl.starts_with(&q) {
                score = 84.0;
            } else if nl.contains(&q) {
                score = 68.0;
            } else if rl.contains(&q) {
                score = 48.0;
            } else if let Some(fuzzy) = fuzzy_subsequence(&q, &nl) {
                score = fuzzy;
            }
            if score > 0.0 {
                score -= (depth as f32) * 1.5 + (child_rel.len() as f32) * 0.02;
                results.push((
                    score,
                    json!({ "name": name, "rel": child_rel, "path": e.path().to_string_lossy() }),
                ));
            }
        }
    }
    results.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                a.1["rel"]
                    .as_str()
                    .unwrap_or("")
                    .cmp(b.1["rel"].as_str().unwrap_or(""))
            })
    });
    let files: Vec<Value> = results.into_iter().take(limit).map(|(_, v)| v).collect();
    Ok(json!({ "files": files }))
}

/// Ordered-subsequence match on a lowercased file name (1.0..=20.0, compact
/// matches score higher). Returns None when the query is not a subsequence.
fn fuzzy_subsequence(q: &str, name: &str) -> Option<f32> {
    let qc: Vec<char> = q.chars().filter(|c| !c.is_whitespace()).collect();
    if qc.is_empty() {
        return None;
    }
    let chars: Vec<char> = name.chars().collect();
    let mut pos = 0usize;
    let mut first = 0usize;
    let mut last = 0usize;
    for (i, want) in qc.iter().enumerate() {
        let found = chars.get(pos..)?.iter().position(|c| c == want)?;
        let at = pos + found;
        if i == 0 {
            first = at;
        }
        last = at;
        pos = at + 1;
    }
    let span = (last - first + 1) as f32;
    let compactness = (qc.len() as f32 / span).clamp(0.0, 1.0) * 12.0;
    let depth_penalty = (first as f32 * 0.05).min(8.0);
    Some((compactness + 8.0 - depth_penalty).max(1.0))
}

/// Reads a text file for the preview modal. Large files are truncated; binaries are flagged.
pub fn read_file(args: &Value) -> Result<Value, String> {
    let path = PathBuf::from(normalize_path(&arg_str(args, "path")?));
    let md = fs::metadata(&path).map_err(|e| format!("无法读取文件: {e}"))?;
    if md.is_dir() {
        return Err("这是一个文件夹".into());
    }
    let size = md.len();
    let limit = args
        .get("maxBytes")
        .and_then(Value::as_u64)
        .unwrap_or(800_000)
        .min(1_500_000) as usize;
    let mut buf: Vec<u8> = Vec::new();
    File::open(&path)
        .and_then(|f| f.take(limit as u64).read_to_end(&mut buf))
        .map_err(|e| format!("无法读取文件: {e}"))?;
    let binary = buf.iter().take(8192).any(|&b| b == 0);
    if binary {
        return Ok(
            json!({ "path": path.to_string_lossy(), "name": path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
            "size": size, "content": "", "truncated": size > limit as u64, "binary": true,
            "ext": path.extension().and_then(|x| x.to_str()).unwrap_or("").to_lowercase() }),
        );
    }
    let truncated = size > limit as u64;
    let mut text = String::from_utf8_lossy(&buf).to_string();
    if text.starts_with('\u{feff}') {
        text.remove(0);
    }
    let ext = path
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or("")
        .to_lowercase();
    Ok(
        json!({ "path": path.to_string_lossy(), "name": path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        "size": size, "content": text, "truncated": truncated, "binary": false, "ext": ext }),
    )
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
    let mut safe: String = raw_name
        .trim()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '-'
            }
        })
        .collect();
    while safe.contains("..") {
        safe = safe.replace("..", "-");
    }
    let safe = safe.trim_matches('.').trim_matches('-').to_string();
    let mut name = if safe.is_empty() {
        fallback.to_string()
    } else {
        safe
    };
    if !name.to_ascii_lowercase().ends_with(extension) {
        name.push_str(extension);
    }
    let stem = &name[..name.len() - extension.len()];
    if is_reserved_device_name(stem) {
        name = format!("{stem}-file{extension}");
    }
    name
}

/// Creates an export file without ever replacing an existing path. create_new
/// makes the no-overwrite guarantee atomic; when another export grabbed the same
/// name in between, advance to the next free suffix instead of failing.
fn write_export_new(
    cwd: &Path,
    raw_name: &str,
    fallback: &str,
    extension: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    let name = safe_export_name(raw_name, fallback, extension);
    let stem = &name[..name.len() - extension.len()];
    for n in 1..=999u32 {
        let target = if n == 1 {
            cwd.join(&name)
        } else {
            cwd.join(format!("{stem}-{n}{extension}"))
        };
        let mut file = match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
        {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("导出失败，无法创建新文件: {e}")),
        };
        file.write_all(bytes)
            .map_err(|e| format!("导出失败，写入文件时出错: {e}"))?;
        file.flush()
            .map_err(|e| format!("导出失败，刷新文件时出错: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("导出失败，无法完成文件保存: {e}"))?;
        return Ok(target);
    }
    Err("导出失败：同名文件过多（已有 999 个）".into())
}

/// Writes a Markdown transcript into the workspace and returns the created path.
pub fn export_markdown(args: &Value) -> Result<Value, String> {
    let cwd = PathBuf::from(normalize_path(&arg_str(args, "cwd")?));
    if !cwd.is_dir() {
        return Err("工作目录不存在".into());
    }
    let markdown = arg_str(args, "markdown")?;
    if markdown.len() > 20_000_000 {
        return Err("会话导出过大（超过 20 MB），未导出".into());
    }
    let raw_name = args
        .get("filename")
        .and_then(Value::as_str)
        .unwrap_or("claude-session.md");
    let bytes = markdown.len();
    let target = write_export_new(
        &cwd,
        raw_name,
        "claude-session.md",
        ".md",
        markdown.as_bytes(),
    )?;
    Ok(json!({ "path": target.to_string_lossy(), "bytes": bytes }))
}

/// Writes a clean, portable JSON snapshot of a Studio session into the workspace.
pub fn export_json(args: &Value) -> Result<Value, String> {
    let cwd = PathBuf::from(normalize_path(&arg_str(args, "cwd")?));
    if !cwd.is_dir() {
        return Err("工作目录不存在".into());
    }
    let document = args
        .get("document")
        .ok_or_else(|| "缺少参数 document".to_string())?;
    if !document.is_object() {
        return Err("会话快照必须是 JSON 对象".into());
    }
    let text =
        serde_json::to_string_pretty(document).map_err(|e| format!("JSON 序列化失败: {e}"))?;
    if text.len() > 20_000_000 {
        return Err("会话快照过大（超过 20 MB），未导出".into());
    }
    let raw_name = args
        .get("filename")
        .and_then(Value::as_str)
        .unwrap_or("claude-session.json");
    let bytes = text.len();
    let target = write_export_new(
        &cwd,
        raw_name,
        "claude-session.json",
        ".json",
        text.as_bytes(),
    )?;
    Ok(json!({ "path": target.to_string_lossy(), "bytes": bytes }))
}

#[cfg(target_os = "windows")]
fn reveal_in_explorer(p: &Path) -> Result<(), String> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "shell32")]
    extern "system" {
        fn ILCreateFromPathW(psz_path: *const u16) -> *mut c_void;
        fn ILFree(pidl: *mut c_void);
        fn SHOpenFolderAndSelectItems(
            pidl_folder: *const c_void,
            cidl: u32,
            apidl: *const *const c_void,
            flags: u32,
        ) -> i32;
        fn ShellExecuteW(
            hwnd: *mut c_void,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show_cmd: i32,
        ) -> *mut c_void;
    }
    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(reserved: *mut c_void, coinit: u32) -> i32;
    }
    let wide: Vec<u16> = p
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        if p.is_dir() {
            let verb: Vec<u16> = "open".encode_utf16().chain(std::iter::once(0)).collect();
            let r = ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                wide.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
            );
            if (r as isize) <= 32 {
                return Err(format!("无法打开资源管理器（错误码 {}）", r as isize));
            }
            return Ok(());
        }
        // Shell item selection needs an initialized COM apartment on this worker thread.
        let _ = CoInitializeEx(std::ptr::null_mut(), 0x2);
        let pidl = ILCreateFromPathW(wide.as_ptr());
        if pidl.is_null() {
            return Err(format!("无法在资源管理器中定位: {}", p.display()));
        }
        let hr = SHOpenFolderAndSelectItems(pidl, 0, std::ptr::null(), 0);
        ILFree(pidl);
        if hr < 0 {
            return Err(format!(
                "无法在资源管理器中显示该文件（错误 0x{:08X}）",
                hr as u32
            ));
        }
        Ok(())
    }
}

#[cfg(not(target_os = "windows"))]
fn reveal_in_explorer(p: &Path) -> Result<(), String> {
    Err(format!("当前平台无法在文件管理器中显示: {}", p.display()))
}

/// Opens a folder in Explorer, or reveals and selects a file (Shell API, so
/// commas and spaces in paths are not misinterpreted by explorer.exe parsing).
pub fn open_path(args: &Value) -> Result<Value, String> {
    let p = PathBuf::from(normalize_path(&arg_str(args, "path")?));
    if !p.exists() {
        return Err(format!("路径不存在: {}", p.display()));
    }
    reveal_in_explorer(&p)?;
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
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd.spawn().map_err(|e| format!("无法打开链接: {e}"))?;
    Ok(json!({ "ok": true }))
}

/// Never delete old logs. Append to debug.log until it exceeds ~2 MB, then keep
/// appending to the newest rotated debug-*.log until that one fills up too. A new
/// rotated file is created only when the newest one is also full, so the number of
/// files grows with total log volume instead of with the number of log calls.
fn debug_log_path(dir: &Path, limit: u64) -> PathBuf {
    let base = dir.join("debug.log");
    let size_of = |p: &Path| fs::metadata(p).map(|m| m.len()).unwrap_or(0);
    if size_of(&base) <= limit {
        return base;
    }
    let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if !(name.starts_with("debug-") && name.ends_with(".log")) {
                continue;
            }
            let Ok(md) = e.metadata() else { continue };
            if !md.is_file() {
                continue;
            }
            let modified = md.modified().unwrap_or(std::time::UNIX_EPOCH);
            if newest.as_ref().is_none_or(|(t, _)| modified > *t) {
                newest = Some((modified, e.path()));
            }
        }
    }
    if let Some((_, path)) = newest {
        if size_of(&path) <= limit {
            return path;
        }
    }
    dir.join(format!("debug-{}.log", unique_token()))
}

/// Diagnostic log written by the frontend; handy for debugging WebView issues.
pub fn debug_log(args: &Value) -> Result<Value, String> {
    let line = args.get("line").and_then(Value::as_str).unwrap_or("");
    let dir = app_dir();
    let _ = fs::create_dir_all(&dir);
    let path = debug_log_path(&dir, 2_000_000);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "[{}] {}", now_ms(), truncate_chars(line, 4000));
    }
    Ok(json!({ "ok": true }))
}

fn git_raw(cwd: &Path, args: &[&str]) -> Result<(bool, Vec<u8>, String), String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(cwd)
        .arg("-c")
        .arg("core.quotepath=false")
        .arg("-c")
        .arg("core.fsmonitor=false")
        .args(args);
    hide_console(&mut cmd);
    cmd.stdin(Stdio::null());
    let out = cmd.output().map_err(|e| format!("无法启动 git: {e}"))?;
    Ok((
        out.status.success(),
        out.stdout,
        String::from_utf8_lossy(&out.stderr).to_string(),
    ))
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
                if text.is_empty() {
                    continue;
                }
                parts.push(text.to_string());
            }
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_) => {
                return Err("Git 文件路径不能离开仓库目录".into());
            }
        }
    }
    if parts.is_empty() {
        return Err("无效的 Git 文件路径".into());
    }
    Ok(parts.join("/"))
}

fn parse_git_header(first: &[u8]) -> (String, u64, u64) {
    let text = String::from_utf8_lossy(first);
    let mut rest = text.trim_start_matches('#').trim().to_string();
    for prefix in ["No commits yet on ", "Initial commit on "] {
        if let Some(r) = rest.strip_prefix(prefix) {
            return (r.trim().to_string(), 0, 0);
        }
    }
    let mut branch = rest.split("...").next().unwrap_or("").trim().to_string();
    if branch.is_empty() {
        branch = "HEAD".into();
    }
    let mut ahead = 0u64;
    let mut behind = 0u64;
    if let Some(i) = rest.find("[") {
        let tail = &rest[i..];
        if let Some(j) = tail.find("ahead ") {
            ahead = tail[j + 6..]
                .split(|c: char| !c.is_ascii_digit())
                .next()
                .and_then(|n| n.parse().ok())
                .unwrap_or(0);
        }
        if let Some(j) = tail.find("behind ") {
            behind = tail[j + 7..]
                .split(|c: char| !c.is_ascii_digit())
                .next()
                .and_then(|n| n.parse().ok())
                .unwrap_or(0);
        }
    }
    rest.clear();
    (branch, ahead, behind)
}

const GIT_STATUS_FILE_LIMIT: usize = 500;

/// Parses NUL-separated git status -z records, stopping at max_files.
fn parse_git_status_files(segs: &[&[u8]], mut idx: usize, max_files: usize) -> (Vec<Value>, bool) {
    let mut files: Vec<Value> = Vec::new();
    let mut truncated = false;
    while idx < segs.len() {
        let seg = segs[idx];
        idx += 1;
        if seg.len() < 4 || seg[2] != b' ' {
            continue;
        }
        let x = seg[0] as char;
        let y = seg[1] as char;
        if x == '!' && y == '!' {
            continue;
        }
        if files.len() >= max_files {
            truncated = true;
            break;
        }
        let path = String::from_utf8_lossy(&seg[3..]).to_string();
        let mut orig: Option<String> = None;
        if ((x == 'R' || x == 'C') || (y == 'R' || y == 'C')) && idx < segs.len() {
            orig = Some(String::from_utf8_lossy(segs[idx]).to_string());
            idx += 1;
        }
        let untracked = x == '?' && y == '?';
        let staged = !untracked && x != ' ' && x != '?';
        let label = if untracked {
            "U".to_string()
        } else if y != ' ' && y != '?' {
            y.to_string()
        } else {
            x.to_string()
        };
        files.push(
            json!({ "path": path, "origPath": orig, "x": x.to_string(), "y": y.to_string(),
            "label": label, "staged": staged, "untracked": untracked }),
        );
    }
    (files, truncated)
}

/// Returns repository branch and working-tree changes for the inspector's "Changes" tab.
pub fn git_status(args: &Value) -> Result<Value, String> {
    let cwd = PathBuf::from(normalize_path(&arg_str(args, "cwd")?));
    if !cwd.is_dir() {
        return Ok(json!({ "isRepo": false, "error": "目录不存在" }));
    }
    let (ok, out, err) = git_raw(&cwd, &["rev-parse", "--is-inside-work-tree"])?;
    if !ok || String::from_utf8_lossy(&out).trim() != "true" {
        return Ok(
            json!({ "isRepo": false, "hint": if err.contains("not a git repository") { "这个文件夹不是 Git 仓库" } else { "尚未初始化 Git 仓库" } }),
        );
    }
    let (_, root_out, _) = git_raw(&cwd, &["rev-parse", "--show-toplevel"])?;
    let root = normalize_path(String::from_utf8_lossy(&root_out).trim());
    let root_path = if root.is_empty() {
        cwd.clone()
    } else {
        PathBuf::from(&root)
    };
    let (_, branch_out, _) = git_raw(&root_path, &["branch", "--show-current"])?;
    let mut branch = String::from_utf8_lossy(&branch_out).trim().to_string();
    if branch.is_empty() {
        branch = "HEAD".into();
    }
    let (_, status_out, _) = git_raw(
        &root_path,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "-b",
            "--untracked-files=all",
        ],
    )?;
    let segs: Vec<&[u8]> = status_out.split(|&b| b == 0).collect();
    let mut idx = 0usize;
    let mut ahead = 0u64;
    let mut behind = 0u64;
    if let Some(first) = segs.first() {
        if first.starts_with(b"## ") {
            let (b, a, bh) = parse_git_header(first);
            if branch == "HEAD" {
                branch = b;
            }
            ahead = a;
            behind = bh;
            idx = 1;
        }
    }
    let (files, truncated) = parse_git_status_files(&segs, idx, GIT_STATUS_FILE_LIMIT);
    Ok(
        json!({ "isRepo": true, "root": root, "branch": branch, "ahead": ahead, "behind": behind, "files": files, "truncated": truncated }),
    )
}

/// Returns a unified diff (or raw content for an untracked file) for one changed file.
pub fn git_diff(args: &Value) -> Result<Value, String> {
    let root = PathBuf::from(normalize_path(&arg_str(args, "root")?));
    let rel = repo_relative_path(&arg_str(args, "path")?)?;
    let untracked = args
        .get("untracked")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if untracked {
        let full = root.join(rel.replace('/', "\\"));
        // Read at most the preview limit; an untracked multi-GB file must not be loaded whole.
        let mut bytes: Vec<u8> = Vec::new();
        File::open(&full)
            .and_then(|f| f.take(400_000).read_to_end(&mut bytes).map(|_| ()))
            .map_err(|e| format!("无法读取新文件: {e}"))?;
        let mut text = String::from_utf8_lossy(&bytes).to_string();
        text = truncate_chars(&text, 120_000);
        return Ok(json!({ "untracked": true, "content": text, "diff": "" }));
    }
    let variants: [Vec<&str>; 3] = [
        vec!["diff", "HEAD", "--no-color", "--no-ext-diff", "--", &rel],
        vec![
            "diff",
            "--cached",
            "--no-color",
            "--no-ext-diff",
            "--",
            &rel,
        ],
        vec!["diff", "--no-color", "--no-ext-diff", "--", &rel],
    ];
    let mut diff = String::new();
    for v in variants {
        if let Ok((true, bytes, _)) = git_raw(&root, &v) {
            let s = String::from_utf8_lossy(&bytes).to_string();
            if !s.trim().is_empty() {
                diff = s;
                break;
            }
        }
    }
    Ok(json!({ "untracked": false, "diff": truncate_chars(&diff, 120_000), "content": "" }))
}

/* ---------- Project / user memory (CLAUDE.md) with automatic backups ---------- */
fn memory_target(args: &Value) -> Result<(String, PathBuf), String> {
    let scope = args
        .get("scope")
        .and_then(Value::as_str)
        .unwrap_or("project");
    match scope {
        "user" => Ok((
            "user".to_string(),
            home_dir().join(".claude").join("CLAUDE.md"),
        )),
        "project" => {
            let raw = args.get("cwd").and_then(Value::as_str).unwrap_or("");
            if raw.trim().is_empty() {
                return Err("请先选择工作区，再编辑项目记忆".into());
            }
            let cwd = normalize_path(raw);
            let dir = PathBuf::from(&cwd);
            if !dir.is_dir() {
                return Err(format!("工作区不存在: {cwd}"));
            }
            Ok(("project".to_string(), dir.join("CLAUDE.md")))
        }
        _ => Err("未知的记忆作用域".into()),
    }
}

/// Reads project/user CLAUDE.md. Read-only: never creates or changes anything.
pub fn read_memory(args: &Value) -> Result<Value, String> {
    let (scope, path) = memory_target(args)?;
    let exists = path.is_file();
    let mut content = String::new();
    let mut size = 0u64;
    let mut truncated = false;
    let mut modified = 0u64;
    if exists {
        let md = fs::metadata(&path).map_err(|e| format!("无法读取记忆文件: {e}"))?;
        size = md.len();
        modified = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let mut buf: Vec<u8> = Vec::new();
        File::open(&path)
            .and_then(|f| f.take(600_000).read_to_end(&mut buf))
            .map_err(|e| format!("无法读取记忆文件: {e}"))?;
        truncated = size > buf.len() as u64;
        content = String::from_utf8_lossy(&buf)
            .trim_start_matches('\u{feff}')
            .to_string();
    }
    let backup_dir = app_dir().join("backups").join("memory");
    Ok(
        json!({ "scope": scope, "path": path.to_string_lossy(), "exists": exists, "content": content, "size": size, "truncated": truncated, "modified": modified, "backupDir": backup_dir.to_string_lossy() }),
    )
}

/// Saves project/user CLAUDE.md. Always backs up an existing file first, writes through a
/// same-folder temp file with atomic replacement, refuses empty content, and never deletes backups.
pub fn save_memory(args: &Value) -> Result<Value, String> {
    let (scope, path) = memory_target(args)?;
    let content = args
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if content.trim().is_empty() {
        return Err("内容为空：为防止误清空记忆，本次未保存。请写入至少一行内容。".into());
    }
    if content.len() > 400_000 {
        return Err("内容过长（超过 400,000 字节），本次未保存。".into());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建目录: {e}"))?;
    }
    let mut backup = Value::Null;
    if path.is_file() {
        let bdir = app_dir().join("backups").join("memory");
        let bpath = next_free_path(&bdir, &format!("{}-CLAUDE", scope), "md")?;
        fs::copy(&path, &bpath)
            .map_err(|e| format!("备份现有记忆失败，已取消保存（原文件未被修改）: {e}"))?;
        backup = json!(bpath.to_string_lossy());
    }
    let parent = path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let tmp = parent.join(format!(".CLAUDE.md.tmp-{}", unique_token()));
    fs::write(&tmp, content.as_bytes())
        .map_err(|e| format!("写入临时文件失败，原文件未被修改: {e}"))?;
    atomic_replace(&tmp, &path).map_err(|e| format!("保存记忆失败，原文件保持不变: {e}"))?;
    Ok(
        json!({ "ok": true, "scope": scope, "path": path.to_string_lossy(), "backup": backup, "bytes": content.len(), "lines": content.lines().count() }),
    )
}

/* ---------- Inline image input helpers (v0.6) ---------- */
fn image_mime_from_ext(path: &Path) -> Option<&'static str> {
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

fn mime_matches_magic(mime: &str, bytes: &[u8]) -> bool {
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

#[cfg(test)]
#[allow(clippy::items_after_test_module)]
mod tests {
    use super::{
        image_mime_from_ext, mime_matches_magic, parse_git_header, repo_relative_path,
        safe_export_name,
    };
    use std::path::Path;

    #[test]
    fn image_extensions_map_to_supported_mimes() {
        assert_eq!(
            image_mime_from_ext(Path::new("photo.PNG")),
            Some("image/png")
        );
        assert_eq!(
            image_mime_from_ext(Path::new("photo.jpeg")),
            Some("image/jpeg")
        );
        assert_eq!(
            image_mime_from_ext(Path::new("animation.gif")),
            Some("image/gif")
        );
        assert_eq!(
            image_mime_from_ext(Path::new("texture.webp")),
            Some("image/webp")
        );
        assert_eq!(image_mime_from_ext(Path::new("document.pdf")), None);
    }

    #[test]
    fn image_magic_must_match_declared_mime() {
        assert!(mime_matches_magic(
            "image/png",
            &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
        ));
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
        assert_eq!(
            parse_git_header(b"## feature/0.9...origin/feature/0.9 [ahead 3, behind 2]"),
            ("feature/0.9".into(), 3, 2)
        );
        assert_eq!(parse_git_header(b"## main"), ("main".into(), 0, 0));
        assert_eq!(
            parse_git_header(b"## No commits yet on experiment"),
            ("experiment".into(), 0, 0)
        );
    }

    #[test]
    fn export_names_are_safe_and_keep_the_requested_extension() {
        assert_eq!(
            safe_export_name("  a/b..md  ", "claude-session.md", ".md"),
            "a-b-md.md"
        );
        assert_eq!(
            safe_export_name("session", "claude-session.json", ".json"),
            "session.json"
        );
        assert_eq!(
            safe_export_name("", "claude-session.json", ".json"),
            "claude-session.json"
        );
        assert!(!safe_export_name("../../secrets", "claude-session.json", ".json").contains(".."));
        assert_eq!(
            safe_export_name("CON", "claude-session.md", ".md"),
            "CON-file.md"
        );
        assert_eq!(
            safe_export_name("nul", "claude-session.md", ".md"),
            "nul-file.md"
        );
        assert_eq!(
            safe_export_name("COM1.txt", "claude-session.md", ".md"),
            "COM1.txt-file.md"
        );
        assert_eq!(
            safe_export_name("console", "claude-session.md", ".md"),
            "console.md"
        );
    }

    #[test]
    fn export_json_writes_pretty_unique_snapshots() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("test-export-json");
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
        assert!(text.contains(
            "
  \"schema\""
        ));
        assert_eq!(first["bytes"].as_u64().unwrap() as usize, text.len());
        assert!(super::export_json(
            &serde_json::json!({ "cwd": dir.to_string_lossy(), "document": [1, 2, 3] })
        )
        .is_err());
        assert!(super::export_json(&serde_json::json!({ "cwd": dir.join("missing").to_string_lossy(), "document": { "a": 1 } })).is_err());
    }

    #[test]
    fn export_markdown_never_overwrites_existing_file() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("test-export-markdown");
        std::fs::create_dir_all(&dir).unwrap();
        let existing = dir.join("session.md");
        std::fs::write(&existing, "keep this file").unwrap();
        let args = serde_json::json!({
            "cwd": dir.to_string_lossy(),
            "filename": "session.md",
            "markdown": "new content"
        });
        let result = super::export_markdown(&args).unwrap();
        let created = Path::new(result["path"].as_str().unwrap());
        assert_ne!(created, existing);
        assert_eq!(std::fs::read_to_string(existing).unwrap(), "keep this file");
        assert_eq!(std::fs::read_to_string(created).unwrap(), "new content");
    }

    #[test]
    fn git_status_files_are_capped_and_report_truncation() {
        use super::parse_git_status_files;
        let segs: Vec<&[u8]> = vec![b" M a.txt", b"R  b.txt", b"a.txt", b"?? c.txt"];
        let (files, truncated) = parse_git_status_files(&segs, 0, 10);
        assert!(!truncated);
        assert_eq!(files.len(), 3);
        assert_eq!(files[1]["path"], "b.txt");
        assert_eq!(files[1]["origPath"], "a.txt");
        assert_eq!(files[2]["untracked"], true);
        let (capped, truncated) = parse_git_status_files(&segs, 0, 1);
        assert!(truncated);
        assert_eq!(capped.len(), 1);
        assert_eq!(capped[0]["path"], "a.txt");
        assert_eq!(capped[0]["label"], "M");
    }

    #[test]
    fn export_advances_past_a_name_taken_between_the_check_and_create() {
        let dir = std::env::temp_dir().join(format!("ccs-export-retry-{}", super::unique_token()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let args = serde_json::json!({ "cwd": dir.to_string_lossy(), "filename": "session.md", "markdown": "body" });
        let results = [
            super::export_markdown(&args).unwrap(),
            super::export_markdown(&args).unwrap(),
            super::export_markdown(&args).unwrap(),
        ];
        let names: Vec<String> = results
            .iter()
            .map(|r| {
                Path::new(r["path"].as_str().unwrap())
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .to_string()
            })
            .collect();
        assert_eq!(names, vec!["session.md", "session-2.md", "session-3.md"]);
        for r in &results {
            assert_eq!(
                std::fs::read_to_string(r["path"].as_str().unwrap()).unwrap(),
                "body"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn workspace_search_handles_empty_queries_subsequences_and_stable_order() {
        let dir = std::env::temp_dir().join(format!("ccs-search-files-{}", super::unique_token()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("mycomponent.tsx"), "x").unwrap();
        std::fs::write(dir.join("notes.md"), "x").unwrap();
        std::fs::write(dir.join("src").join("deep-file.txt"), "x").unwrap();
        let cwd = dir.to_string_lossy().to_string();
        let empty = super::search_files(&serde_json::json!({ "cwd": cwd, "query": "" })).unwrap();
        let names: Vec<_> = empty["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["name"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(
            names,
            vec!["mycomponent.tsx".to_string(), "notes.md".to_string()]
        );
        let fuzzy =
            super::search_files(&serde_json::json!({ "cwd": cwd, "query": "mct" })).unwrap();
        let names: Vec<_> = fuzzy["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["name"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(names, vec!["mycomponent.tsx".to_string()]);
        let deep =
            super::search_files(&serde_json::json!({ "cwd": cwd, "query": "deep" })).unwrap();
        assert_eq!(deep["files"][0]["rel"], "src/deep-file.txt");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn debug_log_rotation_reuses_one_rotated_file_until_it_is_full() {
        use super::debug_log_path;
        let dir = std::env::temp_dir().join(format!("ccs-debug-log-{}", super::unique_token()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let limit = 1_000u64;
        assert_eq!(debug_log_path(&dir, limit), dir.join("debug.log"));
        std::fs::write(dir.join("debug.log"), vec![b'x'; 1_100]).unwrap();
        let first = debug_log_path(&dir, limit);
        assert!(first != dir.join("debug.log"));
        assert!(first
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("debug-"));
        // Growing the newest rotated file below the limit keeps reusing it.
        std::fs::write(&first, vec![b'x'; 200]).unwrap();
        assert_eq!(debug_log_path(&dir, limit), first);
        // Once it is full too, a second rotated file is created.
        std::fs::write(&first, vec![b'x'; 1_100]).unwrap();
        let second = debug_log_path(&dir, limit);
        assert_ne!(second, first);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// Saves a pasted image (base64) into the app's own `pasted-images` folder under a fresh,
/// collision-free file name. Never overwrites or deletes anything.
pub fn save_pasted_image(args: &Value) -> Result<Value, String> {
    let b64 = args.get("data").and_then(Value::as_str).unwrap_or("");
    let mime = args.get("mime").and_then(Value::as_str).unwrap_or("");
    let ext = match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        _ => return Err("不支持的图片类型（仅支持 PNG / JPEG / GIF / WebP）".into()),
    };
    if b64.is_empty() {
        return Err("剪贴板图片为空".into());
    }
    if b64.len() > 8_000_000 {
        return Err("图片过大，单张图片上限为 5 MB".into());
    }
    let bytes = STANDARD
        .decode(b64.as_bytes())
        .map_err(|_| "无法解析剪贴板图片数据".to_string())?;
    if bytes.is_empty() {
        return Err("剪贴板图片为空".into());
    }
    if bytes.len() > 5 * 1024 * 1024 {
        return Err(format!(
            "图片过大（{:.1} MB），单张图片上限为 5 MB",
            bytes.len() as f64 / 1048576.0
        ));
    }
    if !mime_matches_magic(mime, &bytes) {
        return Err("图片内容与类型不匹配，已取消添加".into());
    }
    let dir = app_dir().join("pasted-images");
    let path = next_free_path(&dir, "pasted", ext)?;
    fs::write(&path, &bytes).map_err(|e| format!("保存粘贴图片失败: {e}"))?;
    let stamp = now_ms();
    Ok(
        json!({ "ok": true, "path": path.to_string_lossy(), "name": format!("粘贴图片-{}.{}", stamp, ext), "bytes": bytes.len(), "mime": mime }),
    )
}

/// Returns a data URL preview for an image file (read-only, 5 MB cap, whitelisted formats).
pub fn image_preview(args: &Value) -> Result<Value, String> {
    let path = PathBuf::from(normalize_path(&arg_str(args, "path")?));
    let mime = image_mime_from_ext(&path).ok_or_else(|| "不是受支持的图片格式".to_string())?;
    let md = fs::metadata(&path).map_err(|e| format!("无法读取图片: {e}"))?;
    if !md.is_file() {
        return Err("不是文件".into());
    }
    if md.len() > 5 * 1024 * 1024 {
        return Err("图片超过 5 MB，无法预览".into());
    }
    let bytes = fs::read(&path).map_err(|e| format!("无法读取图片: {e}"))?;
    if !mime_matches_magic(mime, &bytes) {
        return Err("图片内容与扩展名不匹配".into());
    }
    Ok(
        json!({ "ok": true, "mime": mime, "dataUrl": format!("data:{};base64,{}", mime, STANDARD.encode(bytes)) }),
    )
}
