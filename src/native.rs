//! Imports native Claude Code transcripts (~/.claude/projects) so terminal sessions
//! show up in the Studio's history and can be resumed seamlessly.
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn system_ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Convert an ISO-8601 UTC timestamp (what Claude transcripts use) into unix ms.
pub fn iso_to_ms(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    if b.len() < 19 {
        return None;
    }
    let num = |a: usize, n: usize| -> Option<i64> { s.get(a..a + n)?.parse::<i64>().ok() };
    let y = num(0, 4)?;
    let mo = num(5, 2)?;
    let d = num(8, 2)?;
    let h = num(11, 2)?;
    let mi = num(14, 2)?;
    let se = num(17, 2)?;
    let ms = if b.len() > 20 && b[19] == b'.' {
        num(20, 3).unwrap_or(0)
    } else {
        0
    };
    let (y, mo) = (
        if mo <= 2 { y - 1 } else { y },
        if mo > 2 { mo - 3 } else { mo + 9 },
    );
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * mo + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let total = days * 86_400_000 + h * 3_600_000 + mi * 60_000 + se * 1000 + ms;
    if total < 0 {
        None
    } else {
        Some(total as u64)
    }
}

fn truncate_chars(s: &str, max: usize) -> String {
    // Byte length is an upper bound on the char count, so this fast path skips a full scan.
    if s.len() <= max {
        return s.to_string();
    }
    let mut out = String::with_capacity(max + 4);
    for (count, ch) in s.chars().enumerate() {
        if count == max {
            out.push('…');
            return out;
        }
        out.push(ch);
    }
    out
}

/// Remove system-reminder / command wrapper tags that Claude Code embeds in some user records.
pub fn clean_user_text(raw: &str) -> String {
    let mut s = raw.to_string();
    while let Some(start) = s.find("<system-reminder>") {
        if let Some(rel_end) = s[start..].find("</system-reminder>") {
            let end = start + rel_end + "</system-reminder>".len();
            s.replace_range(start..end, "");
        } else {
            break;
        }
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

pub(crate) fn is_noise_user_text(t: &str) -> bool {
    let t = t.trim();
    if t.is_empty() {
        return true;
    }
    const PREFIXES: [&str; 9] = [
        "Caveat:",
        "This session is being continued",
        "[Request interrupted",
        "<local-command",
        "<command-",
        "<task-notification",
        "<system-reminder",
        "The user opened the file",
        "The user doesn't want to proceed",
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
                    Some("text") => {
                        if let Some(t) = it.get("text").and_then(Value::as_str) {
                            parts.push(t.to_string());
                        }
                    }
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
                    if let Some(t) = it.get("text").and_then(Value::as_str) {
                        parts.push(t.to_string());
                    }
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
        assert_eq!(
            clean_user_text("before <system-reminder>secret</system-reminder> after"),
            "before  after"
        );
        assert_eq!(
            clean_user_text("<command-name>/review</command-name><command-args>src</command-args>"),
            "/review src"
        );
    }

    #[test]
    fn truncate_chars_keeps_short_text_and_limits_long_text() {
        use super::truncate_chars;
        assert_eq!(truncate_chars("hello", 5), "hello");
        assert_eq!(truncate_chars("hello world", 5), "hello…");
        let cjk = "战斗视觉模块优化";
        assert_eq!(truncate_chars(cjk, 4), "战斗视觉…");
        assert_eq!(truncate_chars(cjk, 8), cjk);
    }

    #[test]
    fn top_level_type_skips_nested_values() {
        use super::top_level_type;
        assert_eq!(
            top_level_type(
                r#"{"parentUuid":"p","isSidechain":false,"type":"user","message":{"content":[{"type":"assistant","text":"x\"y}"}]}}"#
            ),
            Some("user")
        );
        assert_eq!(
            top_level_type(r#"{"type":"api-request-blob","message":"{\"type\":\"user\"}"}"#),
            Some("api-request-blob")
        );
        assert_eq!(
            top_level_type(r#"  {"a":{"b":[1,2,{"c":"]"}]},"type":"assistant"}  "#),
            Some("assistant")
        );
        assert_eq!(top_level_type(r#"{"type": 42}"#), None);
        assert_eq!(top_level_type("not json"), None);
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

    #[test]
    fn context_window_from_model_reads_suffix_tags() {
        use super::context_window_from_model;
        assert_eq!(
            context_window_from_model("bailian-token-plan/deepseek-v4.1-flash-1214[1m]"),
            Some(1_048_576)
        );
        assert_eq!(context_window_from_model("sonnet[200k]"), Some(200_000));
        assert_eq!(context_window_from_model("模型[64K]"), Some(64_000));
        assert_eq!(context_window_from_model("model[1.5m]"), Some(1_572_864));
        assert_eq!(context_window_from_model("claude-sonnet-4-5"), None);
        assert_eq!(context_window_from_model("model[abc]"), None);
        assert_eq!(context_window_from_model("model[0m]"), None);
    }

    fn temp_session(
        name: &str,
        main_lines: &[serde_json::Value],
        sub_files: &[(&str, Vec<serde_json::Value>)],
    ) -> (std::path::PathBuf, String) {
        let dir = std::env::temp_dir().join(format!("ccs-native-{}-{}", std::process::id(), name));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = "11111111-2222-4333-8444-555555555555";
        let path = dir.join(format!("{id}.jsonl"));
        let body: String = main_lines.iter().map(|v| v.to_string() + "\n").collect();
        std::fs::write(&path, body).unwrap();
        if !sub_files.is_empty() {
            let sub = dir
                .join(id)
                .join("subagents")
                .join("workflows")
                .join("wf_test");
            std::fs::create_dir_all(&sub).unwrap();
            for (fname, lines) in sub_files {
                let body: String = lines.iter().map(|v| v.to_string() + "\n").collect();
                std::fs::write(sub.join(fname), body).unwrap();
            }
        }
        (path, id.to_string())
    }

    #[allow(clippy::too_many_arguments)]
    fn assistant_line(
        msg_id: &str,
        model: &str,
        requested: &str,
        input: u64,
        cache_read: u64,
        cache_write: u64,
        output: u64,
        text: &str,
    ) -> serde_json::Value {
        json!({
            "type": "assistant", "isSidechain": false, "timestamp": "2026-12-20T10:00:00.000Z", "requestedModel": requested,
            "message": {
                "id": msg_id, "model": model,
                "content": [{"type": "text", "text": text}],
                "usage": {"input_tokens": input, "cache_read_input_tokens": cache_read, "cache_creation_input_tokens": cache_write, "output_tokens": output}
            }
        })
    }

    #[test]
    fn native_usage_sums_deduped_tokens_across_subagents_and_reads_cli_metadata() {
        use super::load_native_doc;
        let user1 = json!({"type": "user", "isSidechain": false, "timestamp": "2026-12-20T10:00:00.000Z", "turnOrigin": "human", "turnPosition": {"promptIndex": 1, "turnIndex": 1}, "message": {"role": "user", "content": "first"}});
        let user2 = json!({"type": "user", "isSidechain": false, "timestamp": "2026-12-20T10:05:00.000Z", "turnPosition": {"promptIndex": 2, "turnIndex": 2}, "message": {"role": "user", "content": "second"}});
        let a1 = assistant_line(
            "msg_1",
            "prov/model",
            "prov/model[1m]",
            100,
            50,
            10,
            20,
            "hello",
        );
        let a1_dup = assistant_line(
            "msg_1",
            "prov/model",
            "prov/model[1m]",
            100,
            50,
            10,
            20,
            "hello",
        );
        let a2 = assistant_line(
            "msg_2",
            "prov/model",
            "prov/model[1m]",
            30,
            200,
            0,
            40,
            "done",
        );
        let mut inline_side = assistant_line(
            "msg_side",
            "prov/model",
            "prov/model[1m]",
            10,
            20,
            0,
            5,
            "sidechain",
        );
        inline_side["isSidechain"] = json!(true);
        let sys = json!({"type": "system", "subtype": "turn_duration", "durationMs": 1234, "timestamp": "2026-12-20T10:06:00.000Z"});
        let cost = json!({"type": "cost-state", "totalCostUSD": 1.25, "modelUsage": {}});
        let (path, id) = temp_session(
            "usage",
            &[user1, a1, a1_dup, user2, a2, inline_side, sys, cost],
            &[(
                "agent-a.jsonl",
                vec![assistant_line(
                    "msg_s1",
                    "prov/model",
                    "prov/model[1m]",
                    7,
                    5,
                    1,
                    3,
                    "sub",
                )],
            )],
        );
        let doc = load_native_doc(&path, &id).unwrap();
        let m = &doc["meta"];
        assert_eq!(m["turns"], 2);
        assert_eq!(m["cost"], 1.25);
        assert_eq!(m["contextWindow"], 1_048_576);
        assert_eq!(m["contextTokens"], 270);
        assert_eq!(
            m["live"],
            json!({"input": 30, "cacheRead": 200, "cacheWrite": 0, "output": 40})
        );
        assert_eq!(
            m["tokens"],
            json!({"input": 147, "output": 68, "cacheRead": 275, "cacheWrite": 11})
        );
        assert_eq!(m["durationMs"], 1234);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn native_usage_falls_back_to_prompts_and_marks_unsettled_or_stale_cost_unknown() {
        use super::load_native_doc;
        let u1 = json!({"type": "user", "isSidechain": false, "message": {"role": "user", "content": "hello"}});
        let meta_line = json!({"type": "user", "isSidechain": false, "isMeta": true, "message": {"role": "user", "content": "hook note"}});
        let tool = json!({"type": "user", "isSidechain": false, "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]}});
        let u2 = json!({"type": "user", "isSidechain": false, "message": {"role": "user", "content": [{"type": "text", "text": "second"}]}});
        let a = assistant_line("msg_a", "plain-model", "plain-model", 10, 20, 0, 5, "reply");
        let (path, id) = temp_session(
            "unsettled",
            &[u1.clone(), meta_line, tool, a.clone(), u2],
            &[],
        );
        let doc = load_native_doc(&path, &id).unwrap();
        let m = &doc["meta"];
        assert_eq!(m["turns"], 2);
        assert!(m["cost"].is_null());
        assert_eq!(m["contextWindow"], 0);
        assert_eq!(m["contextTokens"], 35);
        // A cost-state followed by more main-thread requests belongs to an earlier CLI process.
        let cost = json!({"type": "cost-state", "totalCostUSD": 0.5});
        let a2 = assistant_line("msg_b", "plain-model", "plain-model", 1, 2, 0, 3, "more");
        let sys = json!({"type": "system", "subtype": "turn_duration", "durationMs": 50});
        let (path2, id2) = temp_session("stale", &[u1, a, cost, a2, sys], &[]);
        let doc2 = load_native_doc(&path2, &id2).unwrap();
        assert!(doc2["meta"]["cost"].is_null());
        assert_eq!(doc2["meta"]["durationMs"], 50);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
        let _ = std::fs::remove_dir_all(path2.parent().unwrap());
    }

    #[test]
    fn native_usage_compaction_overrides_context_until_next_request() {
        use super::load_native_doc;
        let a1 = assistant_line(
            "msg_c1",
            "m",
            "m[200k]",
            100_000,
            0,
            0,
            1_000,
            "before compact",
        );
        let compact = json!({"type": "system", "subtype": "compact_boundary", "compactMetadata": {"preTokens": 101_000, "postTokens": 17_000}});
        let (path, id) = temp_session("compact", &[a1.clone(), compact.clone()], &[]);
        let doc = load_native_doc(&path, &id).unwrap();
        assert_eq!(doc["meta"]["contextTokens"], 17_000);
        assert_eq!(doc["meta"]["contextWindow"], 200_000);
        let a2 = assistant_line("msg_c2", "m", "m[200k]", 900, 17_000, 0, 100, "after");
        let (path2, id2) = temp_session("compact2", &[a1, compact, a2], &[]);
        let doc2 = load_native_doc(&path2, &id2).unwrap();
        assert_eq!(doc2["meta"]["contextTokens"], 18_000);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
        let _ = std::fs::remove_dir_all(path2.parent().unwrap());
    }
    #[test]
    fn subagent_fingerprint_tracks_subagent_transcript_changes() {
        use super::{load_native_doc, subagent_fingerprint};
        let (path, id) = temp_session(
            "fp",
            &[],
            &[(
                "agent-a.jsonl",
                vec![assistant_line(
                    "msg_fp1",
                    "prov/model",
                    "prov/model[1m]",
                    11,
                    0,
                    0,
                    2,
                    "sub",
                )],
            )],
        );
        let session_dir = path.with_extension("");
        let f1 = subagent_fingerprint(&session_dir);
        assert_eq!(f1, subagent_fingerprint(&session_dir));
        let doc1 = load_native_doc(&path, &id).unwrap();
        assert_eq!(doc1["meta"]["tokens"]["input"], 11);
        let sub = session_dir
            .join("subagents")
            .join("workflows")
            .join("wf_test")
            .join("agent-a.jsonl");
        let mut body = std::fs::read_to_string(&sub).unwrap();
        body.push_str(
            &assistant_line(
                "msg_fp2",
                "prov/model",
                "prov/model[1m]",
                5,
                0,
                0,
                1,
                "sub2",
            )
            .to_string(),
        );
        body.push(char::from(10));
        std::fs::write(&sub, body).unwrap();
        let f2 = subagent_fingerprint(&session_dir);
        assert_ne!(f1, f2);
        let doc2 = load_native_doc(&path, &id).unwrap();
        assert_eq!(doc2["meta"]["tokens"]["input"], 16);
        assert_eq!(doc2["meta"]["tokens"]["output"], 3);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}

fn project_dirs() -> Vec<PathBuf> {
    let root = crate::store::claude_projects_dir();
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&root) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                out.push(p);
            }
        }
    }
    out
}

/// Lightweight metadata scan of a transcript; reads only the beginning of the file.
fn parse_native_meta(path: &Path, id: &str) -> Value {
    let md = std::fs::metadata(path).ok();
    let mtime = md
        .as_ref()
        .and_then(|m| m.modified().ok())
        .map(system_ms)
        .unwrap_or_else(now_ms);
    let ctime = md
        .as_ref()
        .and_then(|m| m.created().ok())
        .map(system_ms)
        .unwrap_or(mtime);
    let mut title: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut model: Option<String> = None;
    if let Ok(file) = File::open(path) {
        for line in BufReader::new(file).lines().take(260).flatten() {
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if cwd.is_none() {
                cwd = v.get("cwd").and_then(Value::as_str).map(str::to_string);
            }
            if model.is_none() {
                model = v
                    .pointer("/message/model")
                    .and_then(Value::as_str)
                    .map(str::to_string);
            }
            match v.get("type").and_then(Value::as_str) {
                Some("summary") => {
                    if let Some(s) = v.get("summary").and_then(Value::as_str) {
                        if !s.trim().is_empty() {
                            title = Some(truncate_chars(s.trim(), 72));
                        }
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
            if title.is_some() && cwd.is_some() && model.is_some() {
                break;
            }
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
pub struct CacheEntry {
    pub mtime: u64,
    pub len: u64,
    pub value: Value,
}

const MAX_NATIVE_META_CACHE: usize = 512;

fn trim_native_cache(cache: &mut HashMap<String, CacheEntry>, max: usize) {
    while cache.len() > max {
        let Some(oldest) = cache
            .iter()
            .min_by_key(|(_, e)| e.mtime)
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        cache.remove(&oldest);
    }
}

/// Scans ~/.claude/projects for every transcript, using an mtime+size cache so
/// refreshes stay cheap. Callers paginate the merged list; nothing is truncated here.
pub fn scan_native_sessions(cache: &std::sync::Mutex<HashMap<String, CacheEntry>>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    {
        let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
        for dir in project_dirs() {
            let Ok(rd) = std::fs::read_dir(&dir) else {
                continue;
            };
            for e in rd.flatten() {
                let path = e.path();
                if path.extension().and_then(|x| x.to_str()) != Some("jsonl") {
                    continue;
                }
                let Some(id) = path
                    .file_stem()
                    .and_then(|x| x.to_str())
                    .map(str::to_string)
                else {
                    continue;
                };
                if !seen_ids.insert(id.clone()) {
                    continue;
                }
                let Ok(md) = std::fs::metadata(&path) else {
                    continue;
                };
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
                guard.insert(
                    key,
                    CacheEntry {
                        mtime,
                        len,
                        value: value.clone(),
                    },
                );
                trim_native_cache(&mut guard, MAX_NATIVE_META_CACHE);
                out.push(value);
            }
        }
    }
    out.sort_by(|a, b| {
        b["updatedAt"]
            .as_u64()
            .unwrap_or(0)
            .cmp(&a["updatedAt"].as_u64().unwrap_or(0))
    });
    out
}

fn find_native_path(id: &str) -> Option<PathBuf> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return None;
    }
    let root = crate::store::claude_projects_dir();
    let rd = std::fs::read_dir(&root).ok()?;
    for e in rd.flatten() {
        let p = e.path();
        if !p.is_dir() {
            continue;
        }
        let mut f = p.clone();
        f.push(format!("{id}.jsonl"));
        if f.is_file() {
            return Some(f);
        }
    }
    None
}

pub fn native_exists(id: &str) -> bool {
    find_native_path(id).is_some()
}

/// Picks the top-level `"type"` out of a JSONL record without building a `Value`.
/// Terminal transcripts interleave large bookkeeping records (`api-request-blob`,
/// `api-request`, `attachment`, ...) that the timeline never uses; scanning the raw
/// bytes lets us skip them entirely instead of parsing tens of megabytes of JSON.
fn skip_ws(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && matches!(b[i], b' ' | b'\n' | b'\r' | b'\t') {
        i += 1;
    }
    i
}

/// Reads a JSON string (starting at the opening quote) and returns its raw slice when it
/// contains no escapes, together with the index just past the closing quote.
fn scan_plain_json_string(b: &[u8], i: usize) -> Option<(&str, usize)> {
    if b.get(i) != Some(&b'"') {
        return None;
    }
    let mut j = i + 1;
    while j < b.len() {
        match b[j] {
            b'"' => return std::str::from_utf8(&b[i + 1..j]).ok().map(|s| (s, j + 1)),
            b'\\' => return None,
            _ => j += 1,
        }
    }
    None
}

/// Skips a JSON string starting at the opening quote, honoring escapes.
fn skip_json_string(b: &[u8], i: usize) -> Option<usize> {
    if b.get(i) != Some(&b'"') {
        return None;
    }
    let mut j = i + 1;
    while j < b.len() {
        match b[j] {
            b'"' => return Some(j + 1),
            b'\\' => j += 2,
            _ => j += 1,
        }
    }
    None
}

/// Skips one JSON value starting at `i` (pointing at its first byte).
fn skip_json_value(b: &[u8], i: usize) -> Option<usize> {
    match b.get(i)? {
        b'"' => skip_json_string(b, i),
        b'{' | b'[' => {
            let mut depth = 0i32;
            let mut j = i;
            while j < b.len() {
                match b[j] {
                    b'"' => {
                        j = skip_json_string(b, j)?;
                        continue;
                    }
                    b'{' | b'[' => depth += 1,
                    b'}' | b']' => {
                        depth -= 1;
                        if depth == 0 {
                            return Some(j + 1);
                        }
                    }
                    _ => {}
                }
                j += 1;
            }
            None
        }
        _ => {
            let mut j = i;
            while j < b.len() && !matches!(b[j], b',' | b'}' | b']' | b' ' | b'\n' | b'\r' | b'\t')
            {
                j += 1;
            }
            if j == i {
                None
            } else {
                Some(j)
            }
        }
    }
}

fn top_level_type(line: &str) -> Option<&str> {
    let b = line.as_bytes();
    let mut i = skip_ws(b, 0);
    if b.get(i) != Some(&b'{') {
        return None;
    }
    i += 1;
    loop {
        i = skip_ws(b, i);
        match *b.get(i)? {
            b',' => {
                i += 1;
            }
            b'}' => return None,
            b'"' => {
                let (key, next) = scan_plain_json_string(b, i)?;
                i = skip_ws(b, next);
                if b.get(i) != Some(&b':') {
                    return None;
                }
                i = skip_ws(b, i + 1);
                if key == "type" {
                    return match b.get(i) {
                        Some(b'"') => scan_plain_json_string(b, i).map(|(v, _)| v),
                        _ => None,
                    };
                }
                i = skip_json_value(b, i)?;
            }
            _ => return None,
        }
    }
}

#[derive(serde::Deserialize, Default, Clone, Copy)]
struct RawUsage {
    #[serde(default)]
    input_tokens: Option<u64>,
    #[serde(default)]
    output_tokens: Option<u64>,
    #[serde(default)]
    cache_read_input_tokens: Option<u64>,
    #[serde(default)]
    cache_creation_input_tokens: Option<u64>,
}

#[derive(serde::Deserialize, Default, Clone, Copy)]
struct RawTurnPosition {
    #[serde(default, rename = "promptIndex")]
    prompt_index: Option<i64>,
    #[serde(default, rename = "turnIndex")]
    turn_index: Option<i64>,
}

#[derive(serde::Deserialize, Default)]
struct RawCompactMeta {
    #[serde(default, rename = "postTokens")]
    post_tokens: Option<u64>,
}

/// Only the fields the timeline and usage display actually need are deserialized; everything
/// else (notably the duplicated `toolUseResult` payload and per-request bookkeeping) is skipped.
#[derive(serde::Deserialize)]
struct RawMessage {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    content: Option<Value>,
    #[serde(default)]
    usage: Option<RawUsage>,
}

#[derive(serde::Deserialize)]
struct RawLine {
    #[serde(default, rename = "type")]
    kind: Option<String>,
    #[serde(default, rename = "isSidechain")]
    is_sidechain: Option<bool>,
    #[serde(default, rename = "isMeta")]
    is_meta: Option<bool>,
    #[serde(default)]
    timestamp: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default, rename = "thinking_duration_ms", alias = "thinkingDurationMs")]
    thinking_duration_ms: Option<u64>,
    #[serde(default, rename = "requestedModel")]
    requested_model: Option<String>,
    #[serde(default, rename = "turnPosition")]
    turn_position: Option<RawTurnPosition>,
    #[serde(default)]
    subtype: Option<String>,
    #[serde(default, rename = "durationMs")]
    duration_ms: Option<u64>,
    #[serde(default, rename = "compactMetadata")]
    compact_metadata: Option<RawCompactMeta>,
    #[serde(default, rename = "totalCostUSD")]
    total_cost_usd: Option<f64>,
    #[serde(default)]
    message: Option<RawMessage>,
}

#[derive(Default, Clone, Copy)]
struct TokenTotals {
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
}

impl TokenTotals {
    fn from_usage(u: &RawUsage) -> Self {
        TokenTotals {
            input: u.input_tokens.unwrap_or(0),
            output: u.output_tokens.unwrap_or(0),
            cache_read: u.cache_read_input_tokens.unwrap_or(0),
            cache_write: u.cache_creation_input_tokens.unwrap_or(0),
        }
    }
    fn add(&mut self, u: &RawUsage) {
        self.input += u.input_tokens.unwrap_or(0);
        self.output += u.output_tokens.unwrap_or(0);
        self.cache_read += u.cache_read_input_tokens.unwrap_or(0);
        self.cache_write += u.cache_creation_input_tokens.unwrap_or(0);
    }
    fn total(self) -> u64 {
        self.input + self.output + self.cache_read + self.cache_write
    }
}

/// Token usage reconstructed from a native Claude Code transcript.
/// Terminal sessions have no live `result` events, so usage comes from the transcript itself:
/// every `assistant` record repeats the same API response once per content block, hence the
/// `message.id` deduplication. Sub-agent transcripts under `<session>/subagents/` share the
/// same dedup set so their tokens are counted once as well.
#[derive(Default)]
struct NativeUsage {
    totals: TokenTotals,
    live: Option<TokenTotals>,
    seen_messages: HashSet<String>,
    turns: HashSet<(i64, i64)>,
    prompt_fallback: u64,
    saw_turn_position: bool,
    duration_ms: Option<u64>,
    cost: Option<f64>,
    cost_stale: bool,
    context_window: Option<u64>,
    compact_post: Option<u64>,
}

impl NativeUsage {
    fn record_side_usage(&mut self, msg_id: &str, u: &RawUsage) {
        if msg_id.is_empty() || self.seen_messages.insert(msg_id.to_string()) {
            self.totals.add(u);
        }
    }
    /// `sidechain` records (sub-agent copies stored inline in the main transcript) count toward
    /// token totals, but only main-thread requests define context occupancy and window size.
    fn record_assistant(
        &mut self,
        sidechain: bool,
        msg_id: &str,
        usage: Option<&RawUsage>,
        model: Option<&str>,
    ) {
        if let Some(u) = usage {
            self.record_side_usage(msg_id, u);
            if !sidechain {
                self.live = Some(TokenTotals::from_usage(u));
                self.compact_post = None;
                // A cost-state written before this request belongs to an earlier CLI process.
                if self.cost.is_some() {
                    self.cost_stale = true;
                }
            }
        }
        if !sidechain {
            if let Some(m) = model {
                if !m.is_empty() {
                    self.context_window = context_window_from_model(m);
                }
            }
        }
    }
    fn record_turn_position(&mut self, sidechain: bool, pos: Option<&RawTurnPosition>) {
        if sidechain {
            return;
        }
        if let Some(p) = pos {
            if let (Some(pi), Some(ti)) = (p.prompt_index, p.turn_index) {
                self.saw_turn_position = true;
                self.turns.insert((pi, ti));
            }
        }
    }
    fn turn_count(&self) -> u64 {
        if self.saw_turn_position {
            self.turns.len() as u64
        } else {
            self.prompt_fallback
        }
    }
    fn apply_to_meta(&self, meta: &mut Value) {
        meta["cost"] = match (self.cost, self.cost_stale) {
            (Some(c), false) => json!(c),
            _ => Value::Null,
        };
        meta["turns"] = json!(self.turn_count());
        meta["tokens"] = json!({
            "input": self.totals.input, "output": self.totals.output,
            "cacheRead": self.totals.cache_read, "cacheWrite": self.totals.cache_write
        });
        meta["contextWindow"] = json!(self.context_window.unwrap_or(0));
        match self.live {
            Some(live) => {
                meta["live"] = json!({ "input": live.input, "cacheRead": live.cache_read, "cacheWrite": live.cache_write, "output": live.output });
                let ctx = match self.compact_post {
                    Some(p) if p > 0 => p,
                    _ => live.total(),
                };
                meta["contextTokens"] = json!(ctx);
            }
            None => {
                meta["live"] = Value::Null;
                meta["contextTokens"] = json!(self.compact_post.unwrap_or(0));
            }
        }
        if let Some(ms) = self.duration_ms {
            meta["durationMs"] = json!(ms);
        }
    }
}

/// Reads the context-window tag Claude Code appends to configured models, e.g. `[1m]` or `[200k]`.
fn context_window_from_model(model: &str) -> Option<u64> {
    let b = model.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'[' {
            let start = i + 1;
            let mut j = start;
            while j < b.len() && (b[j].is_ascii_digit() || b[j] == b'.') {
                j += 1;
            }
            if j > start && j + 1 < b.len() && b[j + 1] == b']' {
                let mult = match b[j] {
                    b'k' | b'K' => Some(1000.0),
                    b'm' | b'M' => Some(1_048_576.0),
                    _ => None,
                };
                if let Some(mult) = mult {
                    if let Ok(n) = model[start..j].parse::<f64>() {
                        let w = (n * mult).round();
                        if w > 0.0 {
                            return Some(w as u64);
                        }
                    }
                }
            }
        }
        i += 1;
    }
    None
}

fn is_timeline_record(kind: &str) -> bool {
    matches!(kind, "user" | "assistant" | "summary")
}
/// Non-timeline records that still carry session usage metadata.
fn is_usage_record(kind: &str) -> bool {
    matches!(kind, "system" | "cost-state")
}

fn load_native_doc(path: &Path, id: &str) -> Result<Value, String> {
    let mut meta = parse_native_meta(path, id);
    let file = File::open(path).map_err(|e| format!("无法读取会话记录: {e}"))?;
    let mut items: Vec<Value> = Vec::new();
    let mut tool_idx: HashMap<String, usize> = HashMap::new();
    let mut seen_blocks: HashSet<String> = HashSet::new();
    let mut uid: u64 = 0;
    let mut summary: Option<String> = None;
    let mut usage = NativeUsage::default();
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    loop {
        line.clear();
        match std::io::BufRead::read_line(&mut reader, &mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        let trimmed = line.trim_end_matches(['\n', '\r']);
        if trimmed.is_empty() {
            continue;
        }
        let fast_kind = top_level_type(trimmed);
        if let Some(k) = fast_kind {
            if !is_timeline_record(k) && !is_usage_record(k) {
                continue;
            }
        }
        let Ok(v) = serde_json::from_str::<RawLine>(trimmed) else {
            continue;
        };
        let kind = match fast_kind {
            Some(k) => k,
            None => v.kind.as_deref().unwrap_or(""),
        };
        if !is_timeline_record(kind) && !is_usage_record(kind) {
            continue;
        }
        let ts = v.timestamp.as_deref().and_then(iso_to_ms).unwrap_or(0);
        match kind {
            "summary" => {
                if let Some(s) = v.summary.as_deref() {
                    if !s.trim().is_empty() {
                        summary = Some(truncate_chars(s.trim(), 72));
                    }
                }
            }
            "system" => match v.subtype.as_deref() {
                Some("turn_duration") => {
                    if let Some(ms) = v.duration_ms {
                        usage.duration_ms = Some(ms);
                    }
                }
                Some("compact_boundary") => {
                    if let Some(post) = v.compact_metadata.as_ref().and_then(|c| c.post_tokens) {
                        if post > 0 {
                            usage.compact_post = Some(post);
                        }
                    }
                }
                _ => {}
            },
            "cost-state" => {
                if let Some(c) = v.total_cost_usd {
                    if c.is_finite() && c >= 0.0 {
                        usage.cost = Some(c);
                        usage.cost_stale = false;
                    }
                }
            }
            "user" => {
                let side = v.is_sidechain == Some(true);
                usage.record_turn_position(side, v.turn_position.as_ref());
                if side {
                    continue;
                }
                let Some(content) = v.message.as_ref().and_then(|m| m.content.as_ref()) else {
                    continue;
                };
                let is_meta = v.is_meta == Some(true);
                match content {
                    Value::Array(blocks) => {
                        let mut texts: Vec<String> = Vec::new();
                        for b in blocks {
                            match b.get("type").and_then(Value::as_str) {
                                Some("tool_result") => {
                                    let tid = b
                                        .get("tool_use_id")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string();
                                    let err =
                                        b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                                    let text = flatten_tool_content(
                                        b.get("content").unwrap_or(&Value::Null),
                                    );
                                    let text = truncate_chars(&text, 300_000);
                                    if let Some(&i) = tool_idx.get(&tid) {
                                        let item = &mut items[i];
                                        item["result"] = Value::String(text);
                                        item["status"] = Value::String(if err {
                                            "error".into()
                                        } else {
                                            "done".into()
                                        });
                                        item["isError"] = Value::Bool(err);
                                    } else {
                                        tool_idx.insert(tid.clone(), items.len());
                                        items.push(json!({ "id": tid, "kind": "tool", "name": "Tool", "input": {},
                                            "result": text, "status": if err {"error"} else {"done"}, "isError": err, "ts": ts }));
                                    }
                                }
                                Some("text") => {
                                    if let Some(t) = b.get("text").and_then(Value::as_str) {
                                        texts.push(t.to_string());
                                    }
                                }
                                _ => {}
                            }
                        }
                        let cleaned = clean_user_text(&texts.join("\n"));
                        if !is_noise_user_text(&cleaned) {
                            if !is_meta {
                                usage.prompt_fallback += 1;
                            }
                            uid += 1;
                            items.push(json!({ "id": format!("h{uid}"), "kind": "user", "text": truncate_chars(&cleaned, 200_000), "ts": ts }));
                        }
                    }
                    Value::String(s) => {
                        let cleaned = clean_user_text(s);
                        if !is_noise_user_text(&cleaned) {
                            if !is_meta {
                                usage.prompt_fallback += 1;
                            }
                            uid += 1;
                            items.push(json!({ "id": format!("h{uid}"), "kind": "user", "text": truncate_chars(&cleaned, 200_000), "ts": ts }));
                        }
                    }
                    _ => {}
                }
            }
            "assistant" => {
                let side = v.is_sidechain == Some(true);
                let msg = v.message.as_ref();
                let msg_id = msg.and_then(|m| m.id.as_deref()).unwrap_or("");
                let window_model = v
                    .requested_model
                    .as_deref()
                    .or_else(|| msg.and_then(|m| m.model.as_deref()));
                usage.record_assistant(
                    side,
                    msg_id,
                    msg.and_then(|m| m.usage.as_ref()),
                    window_model,
                );
                if side {
                    continue;
                }
                let Some(msg) = msg else { continue };
                let Some(blocks) = msg.content.as_ref().and_then(|c| c.as_array()) else {
                    continue;
                };
                let msg_id = msg.id.as_deref().unwrap_or("").to_string();
                let model = msg.model.as_deref().unwrap_or("").to_string();
                let thinking_ms = v.thinking_duration_ms;
                for b in blocks.iter() {
                    match b.get("type").and_then(Value::as_str) {
                        Some("thinking") => {
                            let text = b
                                .get("thinking")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            if text.is_empty() {
                                continue;
                            }
                            let key = format!(
                                "{msg_id}:thinking:{}",
                                text.chars().take(60).collect::<String>()
                            );
                            if !seen_blocks.insert(key) {
                                continue;
                            }
                            uid += 1;
                            let mut item = json!({ "id": format!("h{uid}"), "kind": "thinking", "text": truncate_chars(&text, 200_000), "ts": ts, "done": true });
                            if let Some(ms) = thinking_ms {
                                item["durationMs"] = json!(ms);
                            }
                            items.push(item);
                        }
                        Some("text") => {
                            let text = b
                                .get("text")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            if text.is_empty() {
                                continue;
                            }
                            let key = format!(
                                "{msg_id}:text:{}",
                                text.chars().take(60).collect::<String>()
                            );
                            if !seen_blocks.insert(key) {
                                continue;
                            }
                            uid += 1;
                            items.push(json!({ "id": format!("h{uid}"), "kind": "assistant", "text": truncate_chars(&text, 200_000), "ts": ts, "model": model, "done": true }));
                        }
                        Some("tool_use") => {
                            let tid = b
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            if tid.is_empty() || tool_idx.contains_key(&tid) {
                                continue;
                            }
                            let name = b
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("Tool")
                                .to_string();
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
        if item.get("kind").and_then(Value::as_str) == Some("tool")
            && item.get("status").and_then(Value::as_str) == Some("running")
        {
            item["status"] = Value::String("done".into());
            item["noResult"] = Value::Bool(true);
        }
    }
    if let Some(s) = summary {
        meta["title"] = Value::String(s);
    }
    scan_subagent_usage(&path.with_extension(""), &mut usage);
    usage.apply_to_meta(&mut meta);
    Ok(json!({ "meta": meta, "items": items }))
}

#[derive(serde::Deserialize)]
struct UsageMessage {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    usage: Option<RawUsage>,
}

#[derive(serde::Deserialize)]
struct UsageLine {
    #[serde(default, rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    message: Option<UsageMessage>,
}

fn subagent_dir(session_dir: &Path) -> PathBuf {
    session_dir.join("subagents")
}

fn collect_subagent_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            collect_subagent_files(&p, out);
        } else if p.extension().and_then(|x| x.to_str()) == Some("jsonl") {
            out.push(p);
        }
    }
}

/// Adds the usage of every sub-agent transcript (`<session>/subagents/**/*.jsonl`) to the
/// session totals. Only `assistant` records matter; bookkeeping records are skipped cheaply.
fn scan_usage_file(path: &Path, usage: &mut NativeUsage) {
    let Ok(file) = File::open(path) else { return };
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    loop {
        line.clear();
        match std::io::BufRead::read_line(&mut reader, &mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        let trimmed = line.trim_end_matches(['\n', '\r']);
        if trimmed.is_empty() || !trimmed.contains("\"usage\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<UsageLine>(trimmed) else {
            continue;
        };
        if v.kind.as_deref() != Some("assistant") {
            continue;
        }
        if let Some(msg) = v.message.as_ref() {
            if let Some(u) = msg.usage.as_ref() {
                usage.record_side_usage(msg.id.as_deref().unwrap_or(""), u);
            }
        }
    }
}

fn scan_subagent_usage(session_dir: &Path, usage: &mut NativeUsage) {
    let dir = subagent_dir(session_dir);
    if !dir.is_dir() {
        return;
    }
    let mut files = Vec::new();
    collect_subagent_files(&dir, &mut files);
    files.sort();
    for f in files {
        scan_usage_file(&f, usage);
    }
}

/// Cheap fingerprint of the sub-agent transcripts so cached sessions also refresh when a
/// sub-agent file changes after the main transcript was last written.
fn subagent_fingerprint(session_dir: &Path) -> u64 {
    let dir = subagent_dir(session_dir);
    let mut files = Vec::new();
    if dir.is_dir() {
        collect_subagent_files(&dir, &mut files);
    }
    files.sort();
    let mut h = std::collections::hash_map::DefaultHasher::new();
    for f in files {
        f.to_string_lossy().hash(&mut h);
        if let Ok(md) = std::fs::metadata(&f) {
            md.len().hash(&mut h);
            md.modified().ok().map(system_ms).unwrap_or(0).hash(&mut h);
        }
    }
    h.finish()
}

#[derive(Clone)]
pub struct DocCacheEntry {
    pub mtime: u64,
    pub len: u64,
    pub extra: u64,
    pub used_at: u64,
    pub bytes: usize,
    pub doc: Value,
}

/// In-memory budget for parsed transcripts. Eviction is LRU by used_at.
const MAX_NATIVE_DOC_CACHE_BYTES: usize = 64 * 1024 * 1024;

fn estimate_doc_bytes(doc: &Value) -> usize {
    let mut bytes = 4096usize;
    if let Some(items) = doc.get("items").and_then(Value::as_array) {
        for it in items {
            bytes += 256;
            for key in ["text", "result"] {
                if let Some(s) = it.get(key).and_then(Value::as_str) {
                    bytes += s.len();
                }
            }
        }
    }
    bytes
}

/// Parsed native sessions cached in memory and validated by the transcript's mtime + size.
/// Re-opening a big terminal session should not re-read and re-parse its whole transcript.
pub fn load_native_session_cached(
    cache: &std::sync::Mutex<HashMap<String, DocCacheEntry>>,
    id: &str,
) -> Result<Value, String> {
    let path = find_native_path(id).ok_or_else(|| "找不到原始 Claude Code 会话记录".to_string())?;
    let md = std::fs::metadata(&path).map_err(|e| format!("无法读取会话记录: {e}"))?;
    let mtime = md.modified().ok().map(system_ms).unwrap_or(0);
    let len = md.len();
    let extra = subagent_fingerprint(&path.with_extension(""));
    {
        let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = guard.get_mut(id) {
            if hit.mtime == mtime && hit.len == len && hit.extra == extra {
                hit.used_at = now_ms();
                return Ok(hit.doc.clone());
            }
        }
    }
    let doc = load_native_doc(&path, id)?;
    let bytes = estimate_doc_bytes(&doc);
    let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
    // Byte-budget LRU: evict the least recently used documents until this one fits.
    while !guard.is_empty()
        && guard.values().map(|v| v.bytes).sum::<usize>() + bytes > MAX_NATIVE_DOC_CACHE_BYTES
    {
        let Some(old) = guard
            .iter()
            .min_by_key(|(_, v)| v.used_at)
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        guard.remove(&old);
    }
    guard.insert(
        id.to_string(),
        DocCacheEntry {
            mtime,
            len,
            extra,
            used_at: now_ms(),
            bytes,
            doc: doc.clone(),
        },
    );
    Ok(doc)
}
