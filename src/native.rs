//! Imports native Claude Code transcripts (~/.claude/projects) so terminal sessions
//! show up in the Studio's history and can be resumed seamlessly.
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn system_ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Convert an ISO-8601 UTC timestamp (what Claude transcripts use) into unix ms.
pub fn iso_to_ms(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    if b.len() < 19 { return None; }
    let num = |a: usize, n: usize| -> Option<i64> { s.get(a..a + n)?.parse::<i64>().ok() };
    let y = num(0, 4)?; let mo = num(5, 2)?; let d = num(8, 2)?;
    let h = num(11, 2)?; let mi = num(14, 2)?; let se = num(17, 2)?;
    let ms = if b.len() > 20 && b[19] == b'.' { num(20, 3).unwrap_or(0) } else { 0 };
    let (y, mo) = (if mo <= 2 { y - 1 } else { y }, if mo > 2 { mo - 3 } else { mo + 9 });
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * mo + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let total = days * 86_400_000 + h * 3_600_000 + mi * 60_000 + se * 1000 + ms;
    if total < 0 { None } else { Some(total as u64) }
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max { s.to_string() } else { s.chars().take(max).collect::<String>() + "…" }
}

/// Remove system-reminder / command wrapper tags that Claude Code embeds in some user records.
pub fn clean_user_text(raw: &str) -> String {
    let mut s = raw.to_string();
    while let Some(start) = s.find("<system-reminder>") {
        if let Some(rel_end) = s[start..].find("</system-reminder>") {
            let end = start + rel_end + "</system-reminder>".len();
            s.replace_range(start..end, "");
        } else { break; }
    }
    let t = s.trim();
    // Wrapper used by local slash commands: <command-name>/x</command-name><command-message>..</command-message><command-args>..</command-args>
    if t.starts_with("<command-name>") {
        let name = between(t, "<command-name>", "</command-name>").unwrap_or_default();
        let args = between(t, "<command-args>", "</command-args>").unwrap_or_default();
        let joined = format!("{name} {args}");
        return joined.trim().to_string();
    }
    s.trim().to_string()
}

fn between<'a>(s: &'a str, a: &str, b: &str) -> Option<&'a str> {
    let i = s.find(a)? + a.len();
    let j = s[i..].find(b)? + i;
    Some(&s[i..j])
}

fn is_noise_user_text(t: &str) -> bool {
    let t = t.trim();
    if t.is_empty() { return true; }
    const PREFIXES: [&str; 9] = [
        "Caveat:", "This session is being continued", "[Request interrupted",
        "<local-command", "<command-", "<task-notification", "<system-reminder",
        "The user opened the file", "The user doesn't want to proceed",
    ];
    PREFIXES.iter().any(|p| t.starts_with(p))
}

fn flatten_tool_content(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(items) => {
            let mut parts: Vec<String> = Vec::new();
            for it in items {
                match it.get("type").and_then(Value::as_str) {
                    Some("text") => { if let Some(t) = it.get("text").and_then(Value::as_str) { parts.push(t.to_string()); } }
                    Some("image") => parts.push("[图片]".into()),
                    _ => parts.push(serde_json::to_string(it).unwrap_or_default()),
                }
            }
            parts.join("\n")
        }
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

pub fn extract_user_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(items) => {
            let mut parts: Vec<String> = Vec::new();
            for it in items {
                if it.get("type").and_then(Value::as_str) == Some("text") {
                    if let Some(t) = it.get("text").and_then(Value::as_str) { parts.push(t.to_string()); }
                }
            }
            parts.join("\n")
        }
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::{clean_user_text, extract_user_text, iso_to_ms};
    use serde_json::json;

    #[test]
    fn iso_to_ms_handles_epoch_fraction_and_invalid_values() {
        assert_eq!(iso_to_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(iso_to_ms("1970-01-01T00:00:01.250Z"), Some(1_250));
        assert_eq!(iso_to_ms("not-a-timestamp"), None);
        assert_eq!(iso_to_ms("1969-12-31T23:59:59.000Z"), None);
    }

    #[test]
    fn clean_user_text_removes_reminders_and_flattens_command_wrappers() {
        assert_eq!(clean_user_text("before <system-reminder>secret</system-reminder> after"), "before  after");
        assert_eq!(clean_user_text("<command-name>/review</command-name><command-args>src</command-args>"), "/review src");
    }

    #[test]
    fn extract_user_text_keeps_text_blocks_only() {
        let content = json!([
            {"type": "text", "text": "first"},
            {"type": "image", "source": {}},
            {"type": "text", "text": "second"}
        ]);
        assert_eq!(extract_user_text(&content), "first\nsecond");
        assert_eq!(extract_user_text(&json!("plain")), "plain");
        assert_eq!(extract_user_text(&json!({"type": "text"})), "");
    }
}

fn project_dirs() -> Vec<PathBuf> {
    let root = crate::store::claude_projects_dir();
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&root) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() { out.push(p); }
        }
    }
    out
}

/// Lightweight metadata scan of a transcript; reads only the beginning of the file.
fn parse_native_meta(path: &Path, id: &str) -> Value {
    let md = std::fs::metadata(path).ok();
    let mtime = md.as_ref().and_then(|m| m.modified().ok()).map(system_ms).unwrap_or_else(now_ms);
    let ctime = md.as_ref().and_then(|m| m.created().ok()).map(system_ms).unwrap_or(mtime);
    let mut title: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut model: Option<String> = None;
    if let Ok(file) = File::open(path) {
        for line in BufReader::new(file).lines().take(260).flatten() {
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            if cwd.is_none() { cwd = v.get("cwd").and_then(Value::as_str).map(str::to_string); }
            if model.is_none() {
                model = v.pointer("/message/model").and_then(Value::as_str).map(str::to_string);
            }
            match v.get("type").and_then(Value::as_str) {
                Some("summary") => {
                    if let Some(s) = v.get("summary").and_then(Value::as_str) {
                        if !s.trim().is_empty() { title = Some(truncate_chars(s.trim(), 72)); }
                    }
                }
                Some("user") if title.is_none() => {
                    let side = v.get("isSidechain").and_then(Value::as_bool) == Some(true);
                    let meta = v.get("isMeta").and_then(Value::as_bool) == Some(true);
                    if !side && !meta {
                        if let Some(content) = v.pointer("/message/content") {
                            let raw = extract_user_text(content);
                            if !raw.is_empty() {
                                let t = clean_user_text(&raw);
                                if !is_noise_user_text(&t) {
                                    let flat = t.split_whitespace().collect::<Vec<_>>().join(" ");
                                    title = Some(truncate_chars(&flat, 72));
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
            if title.is_some() && cwd.is_some() && model.is_some() { break; }
        }
    }
    let title = title.unwrap_or_else(|| "未命名会话".into());
    json!({
        "id": id, "title": title, "cwd": cwd.unwrap_or_default(),
        "createdAt": ctime, "updatedAt": mtime, "source": "claude",
        "model": model.unwrap_or_default(), "imported": false
    })
}

#[derive(Clone)]
pub struct CacheEntry { pub mtime: u64, pub len: u64, pub value: Value }

/// Scans ~/.claude/projects for transcripts, using an mtime+size cache so refreshes stay cheap.
pub fn scan_native_sessions(cache: &std::sync::Mutex<HashMap<String, CacheEntry>>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    {
        let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
        for dir in project_dirs() {
            let Ok(rd) = std::fs::read_dir(&dir) else { continue };
            for e in rd.flatten() {
                let path = e.path();
                if path.extension().and_then(|x| x.to_str()) != Some("jsonl") { continue; }
                let Some(id) = path.file_stem().and_then(|x| x.to_str()).map(str::to_string) else { continue };
                if !seen_ids.insert(id.clone()) { continue; }
                let Ok(md) = std::fs::metadata(&path) else { continue };
                let mtime = md.modified().ok().map(system_ms).unwrap_or(0);
                let len = md.len();
                let key = path.to_string_lossy().to_string();
                if let Some(hit) = guard.get(&key) {
                    if hit.mtime == mtime && hit.len == len {
                        out.push(hit.value.clone());
                        continue;
                    }
                }
                let value = parse_native_meta(&path, &id);
                guard.insert(key, CacheEntry { mtime, len, value: value.clone() });
                out.push(value);
            }
        }
    }
    out.sort_by(|a, b| b["updatedAt"].as_u64().unwrap_or(0).cmp(&a["updatedAt"].as_u64().unwrap_or(0)));
    out.truncate(120);
    out
}

fn find_native_path(id: &str) -> Option<PathBuf> {
    if id.is_empty() || id.len() > 128 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return None;
    }
    let root = crate::store::claude_projects_dir();
    let rd = std::fs::read_dir(&root).ok()?;
    for e in rd.flatten() {
        let p = e.path();
        if !p.is_dir() { continue; }
        let mut f = p.clone();
        f.push(format!("{id}.jsonl"));
        if f.is_file() { return Some(f); }
    }
    None
}

pub fn native_exists(id: &str) -> bool { find_native_path(id).is_some() }

/// Full parse of a native transcript into the Studio's timeline item format.
pub fn load_native_session(id: &str) -> Result<Value, String> {
    let path = find_native_path(id).ok_or_else(|| "找不到原始 Claude Code 会话记录".to_string())?;
    let mut meta = parse_native_meta(&path, id);
    let file = File::open(&path).map_err(|e| format!("无法读取会话记录: {e}"))?;
    let mut items: Vec<Value> = Vec::new();
    let mut tool_idx: HashMap<String, usize> = HashMap::new();
    let mut seen_blocks: HashSet<String> = HashSet::new();
    let mut uid: u64 = 0;
    let mut summary: Option<String> = None;
        for line in BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        let ts = v.get("timestamp").and_then(Value::as_str).and_then(iso_to_ms).unwrap_or(0);
        match v.get("type").and_then(Value::as_str).unwrap_or("") {
            "summary" => {
                if let Some(s) = v.get("summary").and_then(Value::as_str) {
                    if !s.trim().is_empty() { summary = Some(truncate_chars(s.trim(), 72)); }
                }
            }
            "user" => {
                if v.get("isSidechain").and_then(Value::as_bool) == Some(true) { continue; }
                let Some(content) = v.pointer("/message/content") else { continue };
                match content {
                    Value::Array(blocks) => {
                        let mut texts: Vec<String> = Vec::new();
                        for b in blocks {
                            match b.get("type").and_then(Value::as_str) {
                                Some("tool_result") => {
                                    let tid = b.get("tool_use_id").and_then(Value::as_str).unwrap_or("").to_string();
                                    let err = b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                                    let text = flatten_tool_content(b.get("content").unwrap_or(&Value::Null));
                                    let text = truncate_chars(&text, 300_000);
                                    if let Some(&i) = tool_idx.get(&tid) {
                                        let item = &mut items[i];
                                        item["result"] = Value::String(text);
                                        item["status"] = Value::String(if err { "error".into() } else { "done".into() });
                                        item["isError"] = Value::Bool(err);
                                    } else {
                                        tool_idx.insert(tid.clone(), items.len());
                                        items.push(json!({ "id": tid, "kind": "tool", "name": "Tool", "input": {},
                                            "result": text, "status": if err {"error"} else {"done"}, "isError": err, "ts": ts }));
                                    }
                                }
                                Some("text") => {
                                    if let Some(t) = b.get("text").and_then(Value::as_str) { texts.push(t.to_string()); }
                                }
                                _ => {}
                            }
                        }
                        let cleaned = clean_user_text(&texts.join("\n"));
                        if !is_noise_user_text(&cleaned) {
                            uid += 1;
                            items.push(json!({ "id": format!("h{uid}"), "kind": "user", "text": truncate_chars(&cleaned, 200_000), "ts": ts }));
                        }
                    }
                    Value::String(s) => {
                        let cleaned = clean_user_text(s);
                        if !is_noise_user_text(&cleaned) {
                            uid += 1;
                            items.push(json!({ "id": format!("h{uid}"), "kind": "user", "text": truncate_chars(&cleaned, 200_000), "ts": ts }));
                        }
                    }
                    _ => {}
                }
            }
            "assistant" => {
                if v.get("isSidechain").and_then(Value::as_bool) == Some(true) { continue; }
                let Some(blocks) = v.pointer("/message/content").and_then(Value::as_array) else { continue };
                let msg_id = v.pointer("/message/id").and_then(Value::as_str).unwrap_or("").to_string();
                let model = v.pointer("/message/model").and_then(Value::as_str).unwrap_or("").to_string();
                let thinking_ms = v.get("thinking_duration_ms").and_then(Value::as_u64);
                for b in blocks.iter() {
                    match b.get("type").and_then(Value::as_str) {
                        Some("thinking") => {
                            let text = b.get("thinking").and_then(Value::as_str).unwrap_or("").trim().to_string();
                            if text.is_empty() { continue; }
                            let key = format!("{msg_id}:thinking:{}", text.chars().take(60).collect::<String>());
                            if !seen_blocks.insert(key) { continue; }
                            uid += 1;
                            let mut item = json!({ "id": format!("h{uid}"), "kind": "thinking", "text": truncate_chars(&text, 200_000), "ts": ts, "done": true });
                            if let Some(ms) = thinking_ms { item["durationMs"] = json!(ms); }
                            items.push(item);
                        }
                        Some("text") => {
                            let text = b.get("text").and_then(Value::as_str).unwrap_or("").trim().to_string();
                            if text.is_empty() { continue; }
                            let key = format!("{msg_id}:text:{}", text.chars().take(60).collect::<String>());
                            if !seen_blocks.insert(key) { continue; }
                            uid += 1;
                            items.push(json!({ "id": format!("h{uid}"), "kind": "assistant", "text": truncate_chars(&text, 200_000), "ts": ts, "model": model, "done": true }));
                        }
                        Some("tool_use") => {
                            let tid = b.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                            if tid.is_empty() || tool_idx.contains_key(&tid) { continue; }
                            let name = b.get("name").and_then(Value::as_str).unwrap_or("Tool").to_string();
                            let input = b.get("input").cloned().unwrap_or_else(|| json!({}));
                            tool_idx.insert(tid.clone(), items.len());
                            items.push(json!({ "id": tid, "kind": "tool", "name": name, "input": input, "status": "running", "ts": ts }));
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    for item in items.iter_mut() {
        if item.get("kind").and_then(Value::as_str) == Some("tool") && item.get("status").and_then(Value::as_str) == Some("running") {
            item["status"] = Value::String("done".into());
            item["noResult"] = Value::Bool(true);
        }
    }
    if let Some(s) = summary { meta["title"] = Value::String(s); }
    Ok(json!({ "meta": meta, "items": items }))
}
