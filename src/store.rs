//! Persistent app data for Claude Code Studio (store format v3).
//!
//! Safety contract for this module:
//! - It never deletes user data. Removing a session from the list moves Studio's own
//!   session copy into the app's `archive/` folder (recoverable), and never touches
//!   Claude Code's native transcripts under ~/.claude/projects.
//! - Every overwrite of a settings/session file is an atomic replace of a freshly
//!   written temp file, so a crash cannot leave a truncated primary file.
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

static UNIQUE_COUNTER: AtomicU64 = AtomicU64::new(1);

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Collision-free token used for temp/backup file names (never reused within a process).
pub fn unique_token() -> String {
    format!("{}-{}-{}", now_ms(), std::process::id(), UNIQUE_COUNTER.fetch_add(1, Ordering::Relaxed))
}

/// Atomically replaces `dest` with `tmp` without first deleting `dest`.
/// On Windows this uses MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH).
pub fn atomic_replace(tmp: &Path, dest: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        extern "system" {
            fn MoveFileExW(existing: *const u16, new_name: *const u16, flags: u32) -> i32;
        }
        let from: Vec<u16> = tmp.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        let to: Vec<u16> = dest.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        let ok = unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0x1 | 0x8) };
        if ok == 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) }
    }
    #[cfg(not(target_os = "windows"))]
    {
        fs::rename(tmp, dest)
    }
}

/// Returns a path inside `dir` that does not exist yet. Never overwrites or deletes anything.
pub fn next_free_path(dir: &Path, stem: &str, ext: &str) -> Result<PathBuf, String> {
    fs::create_dir_all(dir).map_err(|e| format!("无法创建目录: {e}"))?;
    for n in 0..10000u32 {
        let name = if n == 0 { format!("{stem}-{}.{ext}", unique_token()) } else { format!("{stem}-{}-{n}.{ext}", unique_token()) };
        let p = dir.join(name);
        if !p.exists() { return Ok(p); }
    }
    Err("无法生成可用的备份文件名".into())
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from).unwrap_or_else(|| PathBuf::from("C:\\"))
}

pub fn app_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("APPDATA") {
        PathBuf::from(d).join("claude-code-studio")
    } else {
        home_dir().join(".claude-code-studio")
    }
}

pub fn claude_projects_dir() -> PathBuf {
    home_dir().join(".claude").join("projects")
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Normalize a user supplied Windows path (expands ~, converts slashes, trims quotes/trailing slash).
pub fn normalize_path(input: &str) -> String {
    let mut s = input.trim().trim_matches('"').trim().to_string();
    if s == "~" {
        s = home_dir().to_string_lossy().to_string();
    } else if let Some(rest) = s.strip_prefix("~/").or_else(|| s.strip_prefix("~\\")) {
        s = home_dir().join(rest).to_string_lossy().to_string();
    }
    let mut p = PathBuf::from(s.replace('/', "\\"));
    if p.is_relative() {
        if let Ok(cwd) = std::env::current_dir() { p = cwd.join(p); }
    }
    let mut out = p.to_string_lossy().to_string();
    while out.len() > 3 && out.ends_with(std::path::MAIN_SEPARATOR) { out.pop(); }
    out
}

#[derive(Clone)]
pub struct StoreData {
    pub settings: Value,
    pub projects: Vec<Value>,
    pub index: Vec<Value>,
    pub archived: Vec<Value>,
    pub prompts: Vec<Value>,
}

impl Default for StoreData {
    fn default() -> Self {
        StoreData { settings: json!({}), projects: Vec::new(), index: Vec::new(), archived: Vec::new(), prompts: Vec::new() }
    }
}

pub struct Store {
    pub dir: PathBuf,
    data: Mutex<StoreData>,
}

#[cfg(test)]
#[allow(clippy::items_after_test_module)]
mod tests {
    use super::{home_dir, normalize_path, unique_token, valid_id};
    use std::path::PathBuf;

    #[test]
    fn valid_id_accepts_only_safe_session_names() {
        assert!(valid_id("session-01_alpha"));
        assert!(valid_id("a"));
        assert!(!valid_id(""));
        assert!(!valid_id("contains space"));
        assert!(!valid_id("../outside"));
        assert!(!valid_id("中文会话"));
        assert!(!valid_id(&"x".repeat(129)));
        assert!(valid_id(&"x".repeat(128)));
    }

    #[test]
    fn normalize_path_trims_quotes_slashes_and_expands_home() {
        let path = normalize_path(r#"  "C:/Temp/claude/"  "#);
        assert_eq!(path, r#"C:\Temp\claude"#);

        let expected = home_dir().join("claude-code-studio-test");
        let expanded = PathBuf::from(normalize_path("~\\claude-code-studio-test"));
        assert_eq!(expanded, expected);
    }

    #[test]
    fn normalize_path_keeps_windows_root_intact() {
        assert_eq!(normalize_path(r#"C:\"#), r#"C:\"#);
    }

    #[test]
    fn settings_patches_merge_and_stale_instances_do_not_clobber_newer_settings() {
        use super::{Store, StoreData};
        use serde_json::{json, Value};
        use std::fs;
        use std::sync::Mutex;
        let dir = std::env::temp_dir().join(format!("ccs-store-settings-{}", unique_token()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let a = Store { dir: dir.clone(), data: Mutex::new(StoreData::default()) };
        let b = Store { dir: dir.clone(), data: Mutex::new(StoreData::default()) };
        // Window A saves effort + context length.
        a.save_settings(&json!({ "effort": "high", "contextLength": "1048576" })).unwrap();
        // Window B (stale, still holding the old defaults) saves only the permission mode:
        // it must merge onto what is already on disk instead of overwriting it.
        b.save_settings(&json!({ "defaultPermissionMode": "plan" })).unwrap();
        let merged: Value = serde_json::from_str(&fs::read_to_string(dir.join("store.json")).unwrap()).unwrap();
        assert_eq!(merged["settings"]["effort"], "high");
        assert_eq!(merged["settings"]["contextLength"], "1048576");
        assert_eq!(merged["settings"]["defaultPermissionMode"], "plan");
        // Window B persisting a session (non-settings write) must not revert A's settings either.
        let proj = dir.join("workspace");
        fs::create_dir_all(&proj).unwrap();
        b.add_project(proj.to_string_lossy().as_ref()).unwrap();
        let on_disk: Value = serde_json::from_str(&fs::read_to_string(dir.join("store.json")).unwrap()).unwrap();
        assert_eq!(on_disk["settings"]["effort"], "high");
        assert_eq!(on_disk["settings"]["contextLength"], "1048576");
        assert_eq!(on_disk["settings"]["defaultPermissionMode"], "plan");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unique_tokens_are_distinct_for_back_to_back_writes() {
        let first = unique_token();
        let second = unique_token();
        assert_ne!(first, second);
        assert!(first.split('-').count() >= 3);
        assert!(second.split('-').count() >= 3);
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn archive_id(v: &Value) -> String { v.get("id").and_then(Value::as_str).unwrap_or("").to_string() }

impl Store {
    pub fn load() -> Self {
        let dir = app_dir();
        let _ = fs::create_dir_all(dir.join("sessions"));
        let mut data = StoreData::default();
        let mut migrated = false;
        if let Ok(text) = fs::read_to_string(dir.join("store.json")) {
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                if let Some(o) = v.as_object() {
                    data.settings = o.get("settings").cloned().unwrap_or_else(|| json!({}));
                    data.projects = o.get("projects").and_then(Value::as_array).cloned().unwrap_or_default();
                    data.index = o.get("index").and_then(Value::as_array).cloned().unwrap_or_default();
                    data.archived = o.get("archived").and_then(Value::as_array).cloned().unwrap_or_default();
                    data.prompts = o.get("prompts").and_then(Value::as_array).cloned().unwrap_or_default();
                    // v0.1/v0.2 stored archived ids in a flat `hidden` array. Migrate them into recoverable archive entries.
                    if let Some(hidden) = o.get("hidden").and_then(Value::as_array) {
                        for h in hidden.iter().filter_map(Value::as_str) {
                            if valid_id(h) && !data.archived.iter().any(|a| archive_id(a) == h) {
                                data.archived.push(json!({
                                    "id": h, "title": "已归档会话（旧版本）", "cwd": "", "updatedAt": 0, "archivedAt": 0,
                                    "scope": "native", "legacy": true, "hasArchiveFile": false
                                }));
                                migrated = true;
                            }
                        }
                    }
                }
            }
        }
        let store = Store { dir, data: Mutex::new(data) };
        if migrated { let d = lock(&store.data); let _ = store.persist(&d); }
        store
    }

    fn persist(&self, d: &StoreData) -> Result<(), String> {
        let _ = fs::create_dir_all(&self.dir);
        let store = json!({ "version": 3, "settings": d.settings, "projects": d.projects, "index": d.index, "archived": d.archived, "prompts": d.prompts });
        let text = serde_json::to_string_pretty(&store).map_err(|e| e.to_string())?;
        let path = self.dir.join("store.json");
        let tmp = self.dir.join(format!("store.json.tmp-{}", unique_token()));
        fs::write(&tmp, text).map_err(|e| format!("写入配置临时文件失败: {e}"))?;
        atomic_replace(&tmp, &path).map_err(|e| format!("保存配置失败: {e}"))
    }

    pub fn settings(&self) -> Value {
        let d = lock(&self.data);
        d.settings.clone()
    }

    /// Adopts the settings currently on disk before a write. Another Studio window may have
    /// saved settings after this process loaded its own copy; refreshing first keeps a stale
    /// in-memory copy (e.g. an old window left open in the background) from overwriting it.
    fn refresh_settings_from_disk(&self, d: &mut StoreData) {
        let Ok(text) = fs::read_to_string(self.dir.join("store.json")) else { return; };
        let Ok(v) = serde_json::from_str::<Value>(&text) else { return; };
        if let Some(s) = v.get("settings") { if s.is_object() { d.settings = s.clone(); } }
    }

    pub fn save_settings(&self, patch: &Value) -> Result<Value, String> {
        let mut d = lock(&self.data);
        self.refresh_settings_from_disk(&mut d);
        if !d.settings.is_object() { d.settings = json!({}); }
        if let (Some(dst), Some(src)) = (d.settings.as_object_mut(), patch.as_object()) {
            for (k, v) in src { dst.insert(k.clone(), v.clone()); }
        }
        let old = d.settings.clone();
        let res = self.persist(&d);
        if res.is_err() { d.settings = old; }
        res?;
        Ok(d.settings.clone())
    }

    pub fn projects(&self) -> Vec<Value> {
        let mut list = lock(&self.data).projects.clone();
        list.sort_by(|a, b| b["lastOpened"].as_u64().unwrap_or(0).cmp(&a["lastOpened"].as_u64().unwrap_or(0)));
        list
    }

    pub fn add_project(&self, path: &str) -> Result<Value, String> {
        let normalized = normalize_path(path);
        let pb = Path::new(&normalized);
        if !pb.is_dir() { return Err(format!("文件夹不存在: {normalized}")); }
        let name = pb.file_name().and_then(|n| n.to_str()).map(str::to_string)
            .unwrap_or_else(|| normalized.trim_end_matches(std::path::MAIN_SEPARATOR).to_string());
        let now = now_ms();
        let mut d = lock(&self.data);
        let mut proj = json!({ "path": normalized, "name": name, "addedAt": now, "lastOpened": now });
        if let Some(pos) = d.projects.iter().position(|p| p["path"].as_str() == Some(normalized.as_str())) {
            let added = d.projects[pos]["addedAt"].as_u64().unwrap_or(now);
            proj["addedAt"] = json!(added);
            d.projects[pos] = proj.clone();
        } else {
            d.projects.push(proj.clone());
        }
        self.refresh_settings_from_disk(&mut d);
        self.persist(&d)?;
        Ok(proj)
    }

    /// Only forgets a workspace shortcut from Studio's own list. Never touches files on disk.
    pub fn remove_project(&self, path: &str) -> Result<(), String> {
        let normalized = normalize_path(path);
        let mut d = lock(&self.data);
        d.projects.retain(|p| p["path"].as_str() != Some(normalized.as_str()));
        self.refresh_settings_from_disk(&mut d);
        self.persist(&d)
    }

    pub fn archive_dir(&self) -> PathBuf { self.dir.join("archive") }
    pub fn backups_dir(&self) -> PathBuf { self.dir.join("backups") }

    fn session_path(&self, id: &str) -> PathBuf {
        self.dir.join("sessions").join(format!("{id}.json"))
    }

    fn archive_file_path(&self, id: &str) -> PathBuf {
        self.archive_dir().join(format!("{id}.json"))
    }

    pub fn saved_session_exists(&self, id: &str) -> bool {
        valid_id(id) && self.session_path(id).is_file()
    }

    /// Writes a Studio session with atomic replacement. If an archived copy with the same id
    /// exists, its metadata is un-archived (the old archive file is kept as an extra safety copy).
    pub fn save_session(&self, id: &str, meta: &Value, items: &Value) -> Result<Value, String> {
        if !valid_id(id) { return Err("无效的会话 ID".into()); }
        if !items.is_array() { return Err("无效的会话数据".into()); }
        let _ = fs::create_dir_all(self.dir.join("sessions"));
        let now = now_ms();
        let mut m = if meta.is_object() { meta.clone() } else { json!({}) };
        m["id"] = json!(id);
        m["source"] = json!("studio");
        if m.get("updatedAt").and_then(Value::as_u64).is_none() { m["updatedAt"] = json!(now); }
        if m.get("createdAt").and_then(Value::as_u64).is_none() { m["createdAt"] = json!(now); }
        m["savedAt"] = json!(now);
        let doc = json!({ "savedAt": now, "meta": m, "items": items });
        let text = serde_json::to_string(&doc).map_err(|e| e.to_string())?;
        let path = self.session_path(id);
        let tmp = self.dir.join("sessions").join(format!("{id}.json.tmp-{}", unique_token()));
        fs::write(&tmp, text).map_err(|e| format!("写入会话临时文件失败: {e}"))?;
        atomic_replace(&tmp, &path).map_err(|e| format!("保存会话失败: {e}"))?;
        let mut d = lock(&self.data);
        let old_index = d.index.clone();
        let old_archived = d.archived.clone();
        d.index.retain(|s| s["id"].as_str() != Some(id));
        d.index.push(m.clone());
        d.index.sort_by(|a, b| b["updatedAt"].as_u64().unwrap_or(0).cmp(&a["updatedAt"].as_u64().unwrap_or(0)));
        d.archived.retain(|a| archive_id(a) != id);
        self.refresh_settings_from_disk(&mut d);
        if let Err(e) = self.persist(&d) {
            d.index = old_index; d.archived = old_archived;
            return Err(e);
        }
        Ok(m)
    }

    pub fn get_session(&self, id: &str) -> Result<Value, String> {
        if !valid_id(id) { return Err("无效的会话 ID".into()); }
        let path = self.session_path(id);
        if !path.is_file() { return Err("找不到该会话".into()); }
        let text = fs::read_to_string(&path).map_err(|e| format!("读取会话失败: {e}"))?;
        serde_json::from_str::<Value>(&text).map_err(|e| format!("会话文件损坏: {e}"))
    }

    pub fn list_index(&self) -> Vec<Value> { lock(&self.data).index.clone() }

    /// IDs that should stay hidden from the active list because they are archived.
    pub fn archived_ids(&self) -> Vec<String> {
        lock(&self.data).archived.iter().map(archive_id).filter(|s| !s.is_empty()).collect()
    }

    /// Lists archived sessions (newest archive first) for the Recycle Bin / Archive dialog.
    pub fn list_archived(&self) -> Vec<Value> {
        let mut list = lock(&self.data).archived.clone();
        list.sort_by(|a, b| b["archivedAt"].as_u64().unwrap_or(0).cmp(&a["archivedAt"].as_u64().unwrap_or(0)));
        for entry in list.iter_mut() {
            if let Some(o) = entry.as_object_mut() {
                let id = o.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                let scope = o.get("scope").and_then(Value::as_str).unwrap_or("native").to_string();
                o.insert("hasArchiveFile".into(), json!(scope == "studio" && self.archive_file_path(&id).is_file()));
            }
        }
        list
    }

    /// Archives a session instead of deleting it. Studio-owned session files are moved into
    /// the app's `archive/` directory; native Claude transcripts are never read or modified here.
    /// Returns an entry that can later be restored with `restore_session`.
    pub fn archive_session(&self, id: &str, hint: &Value) -> Result<Value, String> {
        if !valid_id(id) { return Err("无效的会话 ID".into()); }
        let sessions_path = self.session_path(id);
        let archive_dir = self.archive_dir();
        fs::create_dir_all(&archive_dir).map_err(|e| format!("无法创建归档目录: {e}"))?;
        let mut d = lock(&self.data);
        let idx_meta = d.index.iter().find(|s| s["id"].as_str() == Some(id)).cloned();
        let h = if hint.is_object() { hint.clone() } else { json!({}) };
        let mut title = h.get("title").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if let Some(t) = idx_meta.as_ref().and_then(|m| m.get("title")).and_then(Value::as_str) {
            if !t.trim().is_empty() { title = t.trim().to_string(); }
        }
        if title.is_empty() { title = "未命名会话".into(); }
        let mut cwd = h.get("cwd").and_then(Value::as_str).unwrap_or("").to_string();
        if let Some(c) = idx_meta.as_ref().and_then(|m| m.get("cwd")).and_then(Value::as_str) {
            if !c.is_empty() { cwd = c.to_string(); }
        }
        let mut updated_at = h.get("updatedAt").and_then(Value::as_u64).unwrap_or(0);
        if let Some(u) = idx_meta.as_ref().and_then(|m| m.get("updatedAt")).and_then(Value::as_u64) { updated_at = u; }
        let origin = idx_meta.as_ref().and_then(|m| m.get("origin")).cloned().or_else(|| h.get("origin").cloned()).unwrap_or(Value::Null);
        let cost = idx_meta.as_ref().and_then(|m| m.get("cost")).cloned().unwrap_or_else(|| json!(0));
        let turns = idx_meta.as_ref().and_then(|m| m.get("turns")).cloned().unwrap_or_else(|| json!(0));
        let archive_file = self.archive_file_path(id);
        let mut moved = false;
        if sessions_path.is_file() {
            if archive_file.exists() {
                let prev = next_free_path(&archive_dir.join("previous"), id, "json")?;
                atomic_replace(&archive_file, &prev).map_err(|e| format!("保留旧归档副本失败，已取消归档: {e}"))?;
            }
            atomic_replace(&sessions_path, &archive_file).map_err(|e| format!("移动会话到归档目录失败，未做任何改动: {e}"))?;
            moved = true;
        }
        let scope = if moved { "studio" } else { "native" };
        let entry = json!({
            "id": id, "title": title, "cwd": cwd, "updatedAt": updated_at, "archivedAt": now_ms(),
            "scope": scope, "origin": origin, "cost": cost, "turns": turns
        });
        let old_index = d.index.clone(); let old_archived = d.archived.clone();
        d.index.retain(|s| s["id"].as_str() != Some(id));
        d.archived.retain(|a| archive_id(a) != id);
        d.archived.push(entry.clone());
        self.refresh_settings_from_disk(&mut d);
        if let Err(e) = self.persist(&d) {
            d.index = old_index; d.archived = old_archived;
            if moved { let _ = atomic_replace(&archive_file, &sessions_path); }
            return Err(e);
        }
        Ok(json!({ "ok": true, "entry": entry, "recoverable": true, "sessionsFileMoved": moved }))
    }

    /// Restores a session previously archived with `archive_session`.
    /// Studio copies are moved back from `archive/` only when the destination does not already
    /// exist (never overwriting anything). Native entries simply leave the archive list, which
    /// makes the untouched Claude Code transcript visible again.
    pub fn restore_session(&self, id: &str) -> Result<Value, String> {
        if !valid_id(id) { return Err("无效的会话 ID".into()); }
        let mut d = lock(&self.data);
        let entry = d.archived.iter().find(|a| archive_id(a) == id).cloned().ok_or_else(|| "回收站中没有这个会话".to_string())?;
        let archive_file = self.archive_file_path(id);
        let sessions_path = self.session_path(id);
        let mut moved = false;
        let mut meta_out = Value::Null;
        if archive_file.is_file() {
            if sessions_path.exists() {
                return Err("已存在同 ID 的会话文件，为避免覆盖，本次恢复已取消（归档副本仍保留在回收站）。".into());
            }
            let _ = fs::create_dir_all(self.dir.join("sessions"));
            atomic_replace(&archive_file, &sessions_path).map_err(|e| format!("恢复会话文件失败，未做任何改动: {e}"))?;
            moved = true;
            let parsed_meta = fs::read_to_string(&sessions_path).ok()
                .and_then(|t| serde_json::from_str::<Value>(&t).ok())
                .and_then(|doc| doc.get("meta").cloned());
            let mut m = parsed_meta.unwrap_or_else(|| json!({}));
            if !m.is_object() { m = json!({}); }
            m["id"] = json!(id); m["source"] = json!("studio");
            if m.get("title").and_then(Value::as_str).map(|t| t.trim().is_empty()).unwrap_or(true) {
                m["title"] = entry.get("title").cloned().unwrap_or_else(|| json!("未命名会话"));
            }
            if m.get("cwd").and_then(Value::as_str).map(|t| t.is_empty()).unwrap_or(true) {
                if let Some(c) = entry.get("cwd").cloned() { m["cwd"] = c; }
            }
            if m.get("updatedAt").and_then(Value::as_u64).is_none() { m["updatedAt"] = entry.get("updatedAt").cloned().unwrap_or_else(|| json!(now_ms())); }
            if m.get("createdAt").and_then(Value::as_u64).is_none() { m["createdAt"] = json!(now_ms()); }
            meta_out = m;
        }
        let old_index = d.index.clone(); let old_archived = d.archived.clone();
        if moved {
            if let Some(o) = meta_out.as_object() {
                let m = Value::Object(o.clone());
                d.index.retain(|s| s["id"].as_str() != Some(id));
                d.index.push(m);
                d.index.sort_by(|a, b| b["updatedAt"].as_u64().unwrap_or(0).cmp(&a["updatedAt"].as_u64().unwrap_or(0)));
            }
        }
        d.archived.retain(|a| archive_id(a) != id);
        self.refresh_settings_from_disk(&mut d);
        if let Err(e) = self.persist(&d) {
            d.index = old_index; d.archived = old_archived;
            if moved && !archive_file.exists() { let _ = atomic_replace(&sessions_path, &archive_file); }
            return Err(e);
        }
        Ok(json!({ "ok": true, "id": id, "fromArchiveFile": moved, "meta": meta_out, "entry": entry }))
    }

    pub fn prompts(&self) -> Vec<Value> {
        let mut list = lock(&self.data).prompts.clone();
        list.sort_by(|a, b| b["updatedAt"].as_u64().unwrap_or(0).cmp(&a["updatedAt"].as_u64().unwrap_or(0)));
        list
    }

    /// Creates or updates a user prompt in the local Prompt Vault. Never deletes prompts.
    pub fn save_prompt(&self, prompt: &Value) -> Result<Value, String> {
        let Some(obj) = prompt.as_object() else { return Err("无效的提示词数据".into()); };
        let id = obj.get("id").and_then(Value::as_str).unwrap_or("");
        if !valid_id(id) || !id.starts_with("p-") { return Err("无效的提示词 ID（应以 p- 开头）".into()); }
        let title = obj.get("title").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if title.is_empty() { return Err("请填写提示词标题".into()); }
        if title.chars().count() > 80 { return Err("标题过长（最多 80 个字符）".into()); }
        let content = obj.get("content").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if content.is_empty() { return Err("提示词内容不能为空".into()); }
        if content.chars().count() > 20000 { return Err("提示词内容过长（最多 20,000 个字符）".into()); }
        let mut category = obj.get("category").and_then(Value::as_str).unwrap_or("通用").trim().to_string();
        if category.is_empty() { category = "通用".into(); }
        if category.chars().count() > 24 { category = category.chars().take(24).collect(); }
        let now = now_ms();
        let mut d = lock(&self.data);
        let existing = d.prompts.iter().find(|p| p["id"].as_str() == Some(id)).cloned();
        let active_count = d.prompts.iter().filter(|p| p["hidden"].as_bool() != Some(true)).count();
        if existing.is_none() && active_count >= 200 { return Err("提示词库已满（最多 200 条启用的提示词）".into()); }
        let created = existing.as_ref().and_then(|p| p["createdAt"].as_u64()).unwrap_or(now);
        let hidden = existing.as_ref().and_then(|p| p["hidden"].as_bool()).unwrap_or(false);
        let p = json!({ "id": id, "title": title, "content": content, "category": category, "hidden": hidden, "builtin": false, "createdAt": created, "updatedAt": now });
        let old = d.prompts.clone();
        d.prompts.retain(|x| x["id"].as_str() != Some(id));
        d.prompts.push(p.clone());
        self.refresh_settings_from_disk(&mut d);
        if let Err(e) = self.persist(&d) { d.prompts = old; return Err(e); }
        Ok(p)
    }

    /// Hides or restores a user prompt. Prompts are never deleted; hidden prompts stay in the vault.
    pub fn set_prompt_hidden(&self, id: &str, hidden: bool) -> Result<Value, String> {
        if !valid_id(id) { return Err("无效的提示词 ID".into()); }
        let mut d = lock(&self.data);
        let Some(pos) = d.prompts.iter().position(|p| p["id"].as_str() == Some(id)) else { return Err("找不到这条提示词".into()); };
        let old = d.prompts.clone();
        if let Some(o) = d.prompts[pos].as_object_mut() { o.insert("hidden".into(), json!(hidden)); o.insert("updatedAt".into(), json!(now_ms())); }
        let updated = d.prompts[pos].clone();
        self.refresh_settings_from_disk(&mut d);
        if let Err(e) = self.persist(&d) { d.prompts = old; return Err(e); }
        Ok(updated)
    }
}
