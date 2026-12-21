//! Read-only conversation search across Studio sessions and native Claude Code transcripts.
//! This module never writes, moves or deletes any session data.
use crate::native::{clean_user_text, extract_user_text, is_noise_user_text, iso_to_ms};
use crate::store::Store;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone)]
pub struct Segment {
    pub role: String,
    pub text: String,
    pub item_id: String,
    pub ts: u64,
}

#[derive(Clone)]
pub struct CacheEntry {
    pub mtime: u64,
    pub len: u64,
    pub title: String,
    pub cwd: String,
    pub updated_at: u64,
    pub segments: Vec<Segment>,
}

fn system_ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        s.chars().take(max).collect::<String>() + "…"
    }
}

/// Lowercase each character to a single character so indices stay aligned with the original text.
fn lower_chars(s: &str) -> Vec<char> {
    s.chars()
        .map(|c| c.to_lowercase().next().unwrap_or(c))
        .collect()
}

fn parse_terms(query: &str) -> Vec<Vec<char>> {
    let mut out: Vec<Vec<char>> = Vec::new();
    for raw in query.split_whitespace().take(6) {
        let t = lower_chars(raw);
        if !t.is_empty() && !out.iter().any(|x| x == &t) {
            out.push(t);
        }
    }
    out
}

fn find_sub(hay: &[char], needle: &[char], from: usize) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() || from >= hay.len() {
        return None;
    }
    let last = hay.len() - needle.len();
    for i in from..=last {
        if &hay[i..i + needle.len()] == needle {
            return Some(i);
        }
    }
    None
}

fn count_matches(hay: &[char], needle: &[char], cap: usize) -> usize {
    let mut n = 0usize;
    let mut from = 0usize;
    while n < cap {
        let Some(p) = find_sub(hay, needle, from) else {
            break;
        };
        n += 1;
        from = p + needle.len().max(1);
    }
    n
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn make_snippet(orig: &[char], pos: usize, mlen: usize) -> String {
    let start = pos.saturating_sub(34);
    let end = (pos + mlen + 58).min(orig.len());
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.push_str(&collapse_ws(&orig[start..end].iter().collect::<String>()));
    if end < orig.len() {
        out.push('…');
    }
    out
}

fn make_needle(orig: &[char], pos: usize, mlen: usize) -> String {
    let start = pos.saturating_sub(6);
    let end = (pos + mlen + 22).min(orig.len());
    orig[start..end].iter().collect::<String>()
}

fn collect_native_files() -> Vec<(String, PathBuf)> {
    let root = crate::store::claude_projects_dir();
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(&root) else {
        return out;
    };
    for e in rd.flatten() {
        let dir = e.path();
        if !dir.is_dir() {
            continue;
        }
        let Ok(files) = std::fs::read_dir(&dir) else {
            continue;
        };
        for f in files.flatten() {
            let p = f.path();
            if p.extension().and_then(|x| x.to_str()) != Some("jsonl") {
                continue;
            }
            let Some(id) = p.file_stem().and_then(|x| x.to_str()).map(str::to_string) else {
                continue;
            };
            out.push((id, p));
        }
    }
    out
}

fn parse_native(path: &Path, _id: &str, mtime: u64, len: u64) -> CacheEntry {
    let mut title = String::new();
    let mut summary_title: Option<String> = None;
    let mut cwd = String::new();
    let mut segments: Vec<Segment> = Vec::new();
    if let Ok(file) = File::open(path) {
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if cwd.is_empty() {
                cwd = v
                    .get("cwd")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
            }
            let ts = v
                .get("timestamp")
                .and_then(Value::as_str)
                .and_then(iso_to_ms)
                .unwrap_or(0);
            match v.get("type").and_then(Value::as_str).unwrap_or("") {
                "summary" => {
                    if let Some(s) = v.get("summary").and_then(Value::as_str) {
                        if !s.trim().is_empty() {
                            summary_title = Some(truncate_chars(s.trim(), 72));
                        }
                    }
                }
                "user" => {
                    if v.get("isSidechain").and_then(Value::as_bool) == Some(true)
                        || v.get("isMeta").and_then(Value::as_bool) == Some(true)
                    {
                        continue;
                    }
                    let Some(content) = v.pointer("/message/content") else {
                        continue;
                    };
                    let raw = extract_user_text(content);
                    let cleaned = clean_user_text(&raw);
                    if is_noise_user_text(&cleaned) {
                        continue;
                    }
                    if title.is_empty() {
                        title = truncate_chars(&collapse_ws(&cleaned), 72);
                    }
                    if segments.len() < 600 {
                        segments.push(Segment {
                            role: "user".into(),
                            text: truncate_chars(&cleaned, 12000),
                            item_id: String::new(),
                            ts,
                        });
                    }
                }
                "assistant" => {
                    if v.get("isSidechain").and_then(Value::as_bool) == Some(true) {
                        continue;
                    }
                    let Some(blocks) = v.pointer("/message/content").and_then(Value::as_array)
                    else {
                        continue;
                    };
                    for b in blocks {
                        if b.get("type").and_then(Value::as_str) == Some("text") {
                            let t = b.get("text").and_then(Value::as_str).unwrap_or("").trim();
                            if !t.is_empty() && segments.len() < 600 {
                                segments.push(Segment {
                                    role: "assistant".into(),
                                    text: truncate_chars(t, 12000),
                                    item_id: String::new(),
                                    ts,
                                });
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }
    if let Some(s) = summary_title {
        title = s;
    }
    if title.trim().is_empty() {
        title = "未命名会话".into();
    }
    CacheEntry {
        mtime,
        len,
        title,
        cwd,
        updated_at: mtime,
        segments,
    }
}

fn search_segments(
    segments: &[Segment],
    terms: &[Vec<char>],
    max_matches: usize,
) -> (i64, usize, Vec<Value>) {
    let mut score = 0i64;
    let mut total = 0usize;
    let mut matches: Vec<Value> = Vec::new();
    for seg in segments {
        if seg.text.is_empty() {
            continue;
        }
        let low = lower_chars(&seg.text);
        let mut first: Option<(usize, usize)> = None;
        let mut seg_hits = 0usize;
        for t in terms {
            if let Some(p) = find_sub(&low, t, 0) {
                if first.map(|(fp, _)| p < fp).unwrap_or(true) {
                    first = Some((p, t.len()));
                }
                seg_hits += count_matches(&low, t, 6);
            }
        }
        let Some((pos, mlen)) = first else {
            continue;
        };
        total += seg_hits;
        score += seg_hits.min(8) as i64;
        if matches.len() < max_matches {
            let orig: Vec<char> = seg.text.chars().collect();
            let mut m = json!({
                "itemId": if seg.item_id.is_empty() { Value::Null } else { json!(seg.item_id) },
                "role": seg.role, "snippet": make_snippet(&orig, pos, mlen),
                "needle": make_needle(&orig, pos, mlen), "ts": seg.ts
            });
            if seg.item_id.is_empty() {
                m["itemId"] = Value::Null;
            }
            matches.push(m);
        }
    }
    (score, total, matches)
}

fn title_score(title: &str, terms: &[Vec<char>]) -> i64 {
    let low = lower_chars(title);
    let mut s = 0i64;
    for t in terms {
        if find_sub(&low, t, 0).is_some() {
            s += 20;
        }
    }
    s
}

#[cfg(test)]
#[allow(clippy::items_after_test_module)]
mod tests {
    use super::{count_matches, lower_chars, parse_terms, search_segments, title_score, Segment};

    #[test]
    fn parse_terms_is_case_insensitive_deduplicated_and_bounded() {
        let terms = parse_terms("Rust rust 搜索 1 2 3 4 5 6");
        // The parser examines at most six whitespace-delimited tokens, then de-duplicates them.
        assert_eq!(terms.len(), 5);
        assert_eq!(terms[0], lower_chars("Rust"));
        assert_eq!(terms[1], lower_chars("搜索"));
        assert_eq!(terms[4], lower_chars("3"));
        assert_eq!(parse_terms("a b c d e f g").len(), 6);
    }

    #[test]
    fn count_matches_finds_non_overlapping_hits_with_a_cap() {
        let hay = lower_chars("one one one one");
        let needle = lower_chars("one");
        assert_eq!(count_matches(&hay, &needle, 2), 2);
        assert_eq!(count_matches(&hay, &needle, 10), 4);
    }

    #[test]
    fn search_segments_scores_all_matching_terms_and_returns_snippets() {
        let terms = parse_terms("rust async");
        let segments = vec![Segment {
            role: "assistant".into(),
            text: "Rust makes async work pleasant. Rust is fast.".into(),
            item_id: "item-7".into(),
            ts: 42,
        }];
        let (score, total, matches) = search_segments(&segments, &terms, 4);
        assert_eq!(score, 3);
        assert_eq!(total, 3);
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0]["role"], "assistant");
        assert_eq!(matches[0]["itemId"], "item-7");
        assert!(matches[0]["snippet"]
            .as_str()
            .unwrap()
            .to_ascii_lowercase()
            .contains("rust"));
        assert_eq!(title_score("Async Rust guide", &terms), 40);
    }

    #[test]
    fn search_segments_honors_match_limit_and_empty_terms() {
        let segment = Segment {
            role: "user".into(),
            text: "hello".into(),
            item_id: String::new(),
            ts: 0,
        };
        assert_eq!(search_segments(&[segment], &[], 4), (0, 0, Vec::new()));
        let segments = vec![
            Segment {
                role: "user".into(),
                text: "hello one".into(),
                item_id: "a".into(),
                ts: 0,
            },
            Segment {
                role: "user".into(),
                text: "hello two".into(),
                item_id: "b".into(),
                ts: 0,
            },
        ];
        let (_, total, matches) = search_segments(&segments, &parse_terms("hello"), 1);
        assert_eq!(total, 2);
        assert_eq!(matches.len(), 1);
    }
}

pub const DEFAULT_NATIVE_SEARCH_LIMIT: usize = 120;
pub const MAX_NATIVE_SEARCH_LIMIT: usize = 2000;
const MAX_SEARCH_CACHE_ENTRIES: usize = 256;

fn cache_put(cache: &mut HashMap<String, CacheEntry>, key: String, entry: CacheEntry, max: usize) {
    if !cache.contains_key(&key) {
        while cache.len() >= max {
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
    cache.insert(key, entry);
}

fn studio_segments(doc: &Value) -> Vec<Segment> {
    let mut segments: Vec<Segment> = Vec::new();
    if let Some(items) = doc.get("items").and_then(Value::as_array) {
        for it in items {
            let kind = it.get("kind").and_then(Value::as_str).unwrap_or("");
            if kind != "user" && kind != "assistant" {
                continue;
            }
            let text = it.get("text").and_then(Value::as_str).unwrap_or("");
            if text.is_empty() {
                continue;
            }
            segments.push(Segment {
                role: kind.to_string(),
                text: text.to_string(),
                item_id: it
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                ts: it.get("ts").and_then(Value::as_u64).unwrap_or(0),
            });
        }
    }
    segments
}

/// Searches Studio sessions and native transcripts for a query. Space-separated terms raise a
/// session's rank when more of them match; any matching term surfaces the session. Every
/// Studio session is searched (cached by file mtime + size); native transcripts are the most
/// recent max_native files. Purely read-only.
pub fn search_sessions(
    store: &Store,
    cache: &Mutex<HashMap<String, CacheEntry>>,
    query: &str,
    limit: usize,
    max_native: usize,
) -> Value {
    let q = query.trim();
    let terms = parse_terms(q);
    let limit = limit.clamp(1, 60);
    let max_native = max_native.clamp(1, MAX_NATIVE_SEARCH_LIMIT);
    if terms.is_empty() {
        return json!({ "query": q, "results": [], "total": 0, "scanned": { "studio": 0, "native": 0 }, "nativeTotal": 0 });
    }
    let archived: HashSet<String> = store.archived_ids().into_iter().collect();
    let mut results: Vec<Value> = Vec::new();
    let mut studio_ids: HashSet<String> = HashSet::new();
    let mut studio_scanned = 0usize;

    // Studio sessions (saved copies in app data), newest first.
    let mut index = store.list_index();
    index.sort_by(|a, b| {
        b["updatedAt"]
            .as_u64()
            .unwrap_or(0)
            .cmp(&a["updatedAt"].as_u64().unwrap_or(0))
    });
    for meta in index {
        let id = meta["id"].as_str().unwrap_or("").to_string();
        if id.is_empty() || archived.contains(&id) {
            continue;
        }
        studio_ids.insert(id.clone());
        let title = meta
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("未命名会话")
            .to_string();
        let key = format!("s:{id}");
        let file_meta = store.session_file_meta(&id);
        let cached = {
            let guard = cache.lock().unwrap_or_else(|e| e.into_inner());
            match (&file_meta, guard.get(&key)) {
                (Some((mtime, len)), Some(c)) if c.mtime == *mtime && c.len == *len => {
                    Some(c.clone())
                }
                _ => None,
            }
        };
        let entry = match cached {
            Some(e) => e,
            None => {
                let Ok(doc) = store.get_session(&id) else {
                    continue;
                };
                let (mtime, len) = file_meta.unwrap_or((0, 0));
                let e = CacheEntry {
                    mtime,
                    len,
                    title: title.clone(),
                    cwd: meta
                        .get("cwd")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    updated_at: meta.get("updatedAt").and_then(Value::as_u64).unwrap_or(0),
                    segments: studio_segments(&doc),
                };
                let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
                cache_put(&mut guard, key, e.clone(), MAX_SEARCH_CACHE_ENTRIES);
                e
            }
        };
        studio_scanned += 1;
        let ts = title_score(&title, &terms);
        let (score, total, mut matches) = search_segments(&entry.segments, &terms, 4);
        if score > 0 || ts > 0 {
            if matches.is_empty() {
                matches.push(json!({ "itemId": Value::Null, "role": "title", "snippet": title, "needle": "", "ts": meta.get("updatedAt").cloned().unwrap_or(Value::Null) }));
            }
            results.push(json!({
                "sessionId": id, "title": title, "cwd": meta.get("cwd").cloned().unwrap_or_else(|| json!("")),
                "source": "studio", "origin": meta.get("origin").cloned().unwrap_or(Value::Null),
                "updatedAt": meta.get("updatedAt").cloned().unwrap_or_else(|| json!(0)),
                "score": score + ts, "matchCount": if ts > 0 { total.max(1) } else { total }, "matches": matches
            }));
        }
    }

    // Native terminal transcripts (read-only, cached by mtime + size).
    let mut all_files: Vec<(String, PathBuf, u64, u64)> = collect_native_files()
        .into_iter()
        .filter_map(|(id, path)| {
            if archived.contains(&id) || studio_ids.contains(&id) {
                return None;
            }
            let md = std::fs::metadata(&path).ok()?;
            let mtime = md.modified().ok().map(system_ms).unwrap_or(0);
            Some((id, path, mtime, md.len()))
        })
        .collect();
    all_files.sort_by_key(|a| std::cmp::Reverse(a.2));
    let native_total = all_files.len();
    all_files.truncate(max_native);
    let native_selected = all_files.len();
    let mut native_scanned = 0usize;
    {
        let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
        for (id, path, mtime, len) in all_files {
            let key = path.to_string_lossy().to_string();
            let cached = match guard.get(&key) {
                Some(c) if c.mtime == mtime && c.len == len => Some(c.clone()),
                _ => None,
            };
            let entry = match cached {
                Some(e) => e,
                None => {
                    let e = parse_native(&path, &id, mtime, len);
                    cache_put(&mut guard, key, e.clone(), MAX_SEARCH_CACHE_ENTRIES);
                    e
                }
            };
            native_scanned += 1;
            let ts = title_score(&entry.title, &terms);
            let (score, total, mut matches) = search_segments(&entry.segments, &terms, 4);
            if score > 0 || ts > 0 {
                if matches.is_empty() {
                    matches.push(json!({ "itemId": Value::Null, "role": "title", "snippet": entry.title, "needle": "", "ts": entry.updated_at }));
                }
                results.push(json!({
                    "sessionId": id, "title": entry.title, "cwd": entry.cwd, "source": "claude", "updatedAt": entry.updated_at,
                    "score": score + ts, "matchCount": if ts > 0 { total.max(1) } else { total }, "matches": matches
                }));
            }
        }
    }

    results.sort_by(|a, b| {
        let sa = a["score"].as_i64().unwrap_or(0);
        let sb = b["score"].as_i64().unwrap_or(0);
        sb.cmp(&sa).then_with(|| {
            b["updatedAt"]
                .as_u64()
                .unwrap_or(0)
                .cmp(&a["updatedAt"].as_u64().unwrap_or(0))
        })
    });
    let total = results.len();
    results.truncate(limit);
    json!({
        "query": q, "results": results, "total": total,
        "scanned": { "studio": studio_scanned, "native": native_scanned },
        "nativeTotal": native_total,
        "nativeTruncated": native_total > native_selected
    })
}
