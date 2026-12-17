//! Bounded read-only projections of registered managed homes. This is an
//! offline view of committed records, not a DSH replay engine or billing API.
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File},
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

use super::{codec, sanitize_session_dir, SessionHeaderRecord};
use crate::{instances::ManagementMode, paths::PhlState};

pub(crate) mod export;

const MAX_INSTANCES: usize = 64;
const MAX_ENTRIES: usize = 600;
const MAX_VISITED: usize = 2_000;
const MAX_ARTIFACT_ENTRIES: usize = 64;
const MAX_MANIFEST: u64 = 256 * 1024;
const MAX_HEADER: usize = 32 * 1024;
const MAX_COMPRESSED: u64 = 8 * 1024 * 1024;
const MAX_LOG: usize = 1024 * 1024;
const MAX_USAGE_LOGS: usize = 96;
const MAX_USAGE_BUCKETS: usize = 4_096;
const MAX_MESSAGES: usize = 160;
const MAX_MESSAGE_CHARS: usize = 2_000;
const DAY_MS: u64 = 86_400_000;
const MAX_EXACT_INT: u64 = (1 << 53) - 1;

// A repeated click must not launch another directory/decompression pass on
// top of one that is already running. The guard lives in the blocking job.
static BROWSER_BUSY: AtomicBool = AtomicBool::new(false);

struct ReadGuard;

impl ReadGuard {
    fn claim() -> Result<Self, String> {
        BROWSER_BUSY
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self)
            .map_err(|_| "会话扫描正在进行，请稍后重试".to_string())
    }
}

impl Drop for ReadGuard {
    fn drop(&mut self) {
        BROWSER_BUSY.store(false, Ordering::Release);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserEntry {
    instance_id: String,
    project: String,
    session_dir: String,
    id: String,
    created_at_ms: u64,
    format_version: u64,
    can_copy: bool,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserIndex {
    entries: Vec<BrowserEntry>,
    usage: Vec<UsageRow>,
    unreadable: usize,
    skipped_usage: usize,
    partial: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserMessage {
    role: &'static str,
    text: String,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserRead {
    messages: Vec<BrowserMessage>,
    partial: bool,
}

#[derive(Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "camelCase")]
struct UsageKey {
    instance_id: String,
    project: String,
    provider: Option<String>,
    model: Option<String>,
    day_start_ms: u64,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Counts {
    calls: u64,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: Option<u64>,
    cache_write_tokens: Option<u64>,
    total_tokens: Option<u64>,
}

#[derive(Serialize)]
struct UsageRow {
    #[serde(flatten)]
    key: UsageKey,
    #[serde(flatten)]
    counts: Counts,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct CallCounts {
    input: u64,
    output: u64,
    cache_read: Option<u64>,
    cache_write: Option<u64>,
    total: Option<u64>,
}

impl Counts {
    fn push(&mut self, call: CallCounts) {
        fn add_opt(previous: Option<u64>, current: Option<u64>, first: bool) -> Option<u64> {
            if first {
                current
            } else {
                previous?.checked_add(current?)
            }
        }
        let first = self.calls == 0;
        self.calls += 1;
        self.input_tokens += call.input;
        self.output_tokens += call.output;
        self.cache_read_tokens = add_opt(self.cache_read_tokens, call.cache_read, first);
        self.cache_write_tokens = add_opt(self.cache_write_tokens, call.cache_write, first);
        self.total_tokens = add_opt(self.total_tokens, call.total, first);
    }
}

struct Artifact {
    path: PathBuf,
    generation: u64,
    encoding: codec::LogEncoding,
}

struct Candidate {
    entry: BrowserEntry,
    artifact: Artifact,
    seeded: bool,
}

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

fn plain_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir() && !is_link(&m))
}

fn contained(root: &Path, child: &Path) -> bool {
    match (fs::canonicalize(root), fs::canonicalize(child)) {
        (Ok(root), Ok(child)) => child.starts_with(root),
        _ => false,
    }
}

fn project_segment(project: &str) -> Result<&str, String> {
    // DSH represents non-ASCII path characters as a ~hhhh escape. Unlike
    // current generated session ids, project keys can contain these escapes.
    let valid = project.len() <= 255
        && crate::paths::is_windows_safe_name(project)
        && project
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.~".contains(&b));
    valid
        .then_some(project)
        .ok_or_else(|| "项目目录名无效".into())
}

// Decode only the required instance identity/scope fields; neither the
// environment map nor provider bindings enter this read-only projection.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestScope {
    id: String,
    #[serde(default)]
    schema_version: u32,
    #[serde(default)]
    management_mode: ManagementMode,
}

fn managed_home(root: &Path, id: &str) -> Result<Option<PathBuf>, String> {
    let base = crate::instances::instances_root(root);
    let dir = crate::instances::instance_dir(root, id)?;
    if !plain_dir(&dir) || !plain_dir(&base) || !contained(&base, &dir) {
        return Ok(None);
    }
    let manifest = crate::instances::manifest_path(&dir);
    if !fs::symlink_metadata(&manifest)
        .is_ok_and(|m| m.is_file() && !is_link(&m) && m.len() <= MAX_MANIFEST)
        || !contained(&dir, &manifest)
    {
        return Ok(None);
    }
    let Ok(file) = File::open(&manifest) else {
        return Ok(None);
    };
    let Ok(scope) =
        serde_json::from_reader::<_, ManifestScope>(BufReader::new(file.take(MAX_MANIFEST + 1)))
    else {
        return Ok(None);
    };
    if scope.id != id
        || scope.schema_version > crate::instances::manifest::MANIFEST_SCHEMA_VERSION
        || scope.management_mode == ManagementMode::External
    {
        return Ok(None);
    }
    let home = dir.join("dsh-home");
    Ok((plain_dir(&home) && contained(&dir, &home)).then_some(home))
}

fn find_artifact(dir: &Path) -> Result<Option<Artifact>, ()> {
    let mut best: Option<Artifact> = None;
    for (i, entry) in fs::read_dir(dir).map_err(|_| ())?.enumerate() {
        if i >= MAX_ARTIFACT_ENTRIES {
            return Err(());
        }
        let entry = entry.map_err(|_| ())?;
        let Some(name) = entry.file_name().into_string().ok() else {
            continue;
        };
        for encoding in [codec::LogEncoding::Plain, codec::LogEncoding::Zstd] {
            let Some(generation) = codec::generation_of_filename(&name, encoding) else {
                continue;
            };
            if !fs::symlink_metadata(entry.path()).is_ok_and(|m| m.is_file() && !is_link(&m))
                || !contained(dir, &entry.path())
                || best.as_ref().is_some_and(|a| a.encoding != encoding)
            {
                return Err(());
            }
            if best.as_ref().is_none_or(|a| a.generation < generation) {
                best = Some(Artifact {
                    path: entry.path(),
                    generation,
                    encoding,
                });
            }
        }
    }
    Ok(best)
}

fn log_reader(artifact: &Artifact, header_only: bool) -> Result<Box<dyn BufRead>, ()> {
    if !fs::symlink_metadata(&artifact.path).is_ok_and(|m| m.is_file() && !is_link(&m)) {
        return Err(());
    }
    let file = File::open(&artifact.path).map_err(|_| ())?;
    if !header_only && file.metadata().map_err(|_| ())?.len() > MAX_COMPRESSED {
        return Err(());
    }
    let input = file.take(MAX_COMPRESSED + 1);
    match artifact.encoding {
        codec::LogEncoding::Plain => Ok(Box::new(BufReader::new(input))),
        codec::LogEncoding::Zstd => {
            let decoder = zstd::stream::read::Decoder::new(input).map_err(|_| ())?;
            let mut decoder = if header_only {
                decoder.single_frame()
            } else {
                decoder
            };
            // Cap Zstd's decoder window separately from decompressed bytes.
            decoder.window_log_max(23).map_err(|_| ())?;
            Ok(Box::new(BufReader::new(decoder)))
        }
    }
}

fn read_header(reader: &mut dyn BufRead, artifact: &Artifact) -> Result<SessionHeaderRecord, ()> {
    let mut header = String::new();
    reader
        .take(MAX_HEADER as u64)
        .read_line(&mut header)
        .map_err(|_| ())?;
    if !header.ends_with('\n') {
        return Err(());
    }
    codec::parse_header(&header, artifact.generation).map_err(|_| ())
}

fn artifact_header(artifact: &Artifact) -> Result<SessionHeaderRecord, ()> {
    let mut input = log_reader(artifact, true)?;
    let header = read_header(input.as_mut(), artifact)?;
    if artifact.encoding == codec::LogEncoding::Zstd
        && !input.fill_buf().map_err(|_| ())?.is_empty()
    {
        return Err(());
    }
    Ok(header)
}

fn visit_candidates(instances: &[(String, PathBuf)], result: &mut BrowserIndex) -> Vec<Candidate> {
    let mut candidates = Vec::new();
    let mut visits = 0;
    'homes: for (id, home) in instances {
        let root = home.join("sessions");
        match fs::symlink_metadata(&root) {
            Ok(m) if m.is_dir() && !is_link(&m) && contained(home, &root) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            _ => {
                result.unreadable += 1;
                continue;
            }
        }
        let Ok(projects) = fs::read_dir(&root) else {
            result.unreadable += 1;
            continue;
        };
        for project in projects {
            if visits >= MAX_VISITED {
                result.partial = true;
                break 'homes;
            }
            visits += 1;
            let Ok(project) = project else {
                result.unreadable += 1;
                continue;
            };
            if !plain_dir(&project.path()) || !contained(&root, &project.path()) {
                continue;
            }
            let Ok(project_name) = project.file_name().into_string() else {
                continue;
            };
            if project_segment(&project_name).is_err() {
                result.unreadable += 1;
                continue;
            }
            let Ok(sessions) = fs::read_dir(project.path()) else {
                result.unreadable += 1;
                continue;
            };
            for session in sessions {
                if visits >= MAX_VISITED || candidates.len() >= MAX_ENTRIES {
                    result.partial = true;
                    break 'homes;
                }
                visits += 1;
                let Ok(session) = session else {
                    result.unreadable += 1;
                    continue;
                };
                if !plain_dir(&session.path()) || !contained(&root, &session.path()) {
                    continue;
                }
                let Ok(session_dir) = session.file_name().into_string() else {
                    continue;
                };
                if sanitize_session_dir(&session_dir).is_err() {
                    result.unreadable += 1;
                    continue;
                }
                let artifact = match find_artifact(&session.path()) {
                    Ok(Some(artifact)) => artifact,
                    Ok(None) => continue,
                    Err(()) => {
                        result.unreadable += 1;
                        continue;
                    }
                };
                let Ok(header) = artifact_header(&artifact) else {
                    result.unreadable += 1;
                    continue;
                };
                if header.id != session_dir {
                    result.unreadable += 1;
                    continue;
                }
                candidates.push(Candidate {
                    entry: BrowserEntry {
                        instance_id: id.clone(),
                        project: project_name.clone(),
                        session_dir,
                        id: header.id.clone(),
                        created_at_ms: header.value["createdAt"].as_u64().unwrap_or(0),
                        format_version: artifact.generation,
                        can_copy: header.supports_header_fork(),
                    },
                    seeded: header.value.get("seedLength").is_some()
                        || header.value["isSeeded"].as_bool() == Some(true)
                        || header.parent().is_some(),
                    artifact,
                });
            }
        }
    }
    candidates.sort_by(|a, b| {
        b.entry
            .created_at_ms
            .cmp(&a.entry.created_at_ms)
            .then_with(|| a.entry.instance_id.cmp(&b.entry.instance_id))
            .then_with(|| a.entry.project.cmp(&b.entry.project))
            .then_with(|| a.entry.session_dir.cmp(&b.entry.session_dir))
    });
    let mut counts = HashMap::new();
    for c in &candidates {
        *counts
            .entry((c.entry.instance_id.clone(), c.entry.session_dir.clone()))
            .or_insert(0) += 1;
    }
    for c in &mut candidates {
        // The existing migration command takes only sessionDir, not project.
        // Do not offer it when there is no unique applicable source, or when
        // the scan could not verify uniqueness.
        if result.partial
            || result.unreadable > 0
            || counts[&(c.entry.instance_id.clone(), c.entry.session_dir.clone())] > 1
        {
            c.entry.can_copy = false;
        }
    }
    candidates
}

fn read_events(artifact: &Artifact) -> Result<(String, bool), ()> {
    let mut input = log_reader(artifact, false)?;
    let header = read_header(input.as_mut(), artifact)?;
    let mut body = Vec::new();
    input
        .take((MAX_LOG + 1) as u64)
        .read_to_end(&mut body)
        .map_err(|_| ())?;
    let mut partial = body.len() > MAX_LOG;
    body.truncate(MAX_LOG);
    if !body.is_empty() && body.last() != Some(&b'\n') {
        partial = true;
        let keep = body.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
        body.truncate(keep);
    }
    // A concurrent writer may have replaced the log. Return no data when
    // the validated header no longer names the enclosing session.
    if artifact
        .path
        .parent()
        .and_then(Path::file_name)
        .and_then(|s| s.to_str())
        != Some(header.id.as_str())
    {
        return Err(());
    }
    Ok((String::from_utf8(body).map_err(|_| ())?, partial))
}

fn usage_call(row: &Value) -> Option<(u64, Option<String>, Option<String>, CallCounts)> {
    let day = row["time"].as_u64().filter(|&v| v <= MAX_EXACT_INT)? / DAY_MS * DAY_MS;
    let data = &row["data"];
    let usage = &data["usage"];
    // Put a generous per-call ceiling on accepted counts so an invalid log
    // cannot overflow an aggregate or exceed exact IPC integer precision.
    let valid = |key| usage[key].as_u64().filter(|&v| v <= u64::from(u32::MAX));
    let text = |key| {
        data["message"]["source"][key]
            .as_str()
            .filter(|v| {
                !v.is_empty() && v.chars().count() <= 120 && !v.chars().any(char::is_control)
            })
            .map(str::to_owned)
    };
    Some((
        day,
        text("provider"),
        text("model"),
        CallCounts {
            input: valid("inputTokens")?,
            output: valid("outputTokens")?,
            cache_read: valid("cacheReadTokens"),
            cache_write: valid("cacheWriteTokens"),
            total: valid("totalTokens"),
        },
    ))
}

fn usage_rows(candidate: &Candidate, buckets: &mut BTreeMap<UsageKey, Counts>) -> Result<bool, ()> {
    let (body, mut partial) = read_events(&candidate.artifact)?;
    let mut recorded = HashMap::new();
    for line in body.lines().filter(|line| !line.trim().is_empty()) {
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            partial = true;
            continue;
        };
        if row["type"] != "assistant/message" {
            // Failed or cancelled attempts may incur usage, but this feature
            // measures only canonical committed message settlements.
            partial |= row["type"] == "assistant/attempt";
            continue;
        }
        let Some(seq) = row["seq"].as_u64() else {
            partial = true;
            continue;
        };
        let call = usage_call(&row);
        if call.is_none() {
            partial = true;
        }
        match recorded.entry(seq) {
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(call);
            }
            std::collections::hash_map::Entry::Occupied(mut entry) => {
                partial = true;
                if entry.get() != &call {
                    // Never credit either of two conflicting records with
                    // the same canonical sequence number.
                    entry.insert(None);
                }
            }
        }
    }
    let mut records: Vec<_> = recorded.into_iter().collect();
    records.sort_unstable_by_key(|(seq, _)| *seq);
    for (_, record) in records {
        let Some((day_start_ms, provider, model, counts)) = record else {
            continue;
        };
        let key = UsageKey {
            instance_id: candidate.entry.instance_id.clone(),
            project: candidate.entry.project.clone(),
            provider,
            model,
            day_start_ms,
        };
        if buckets.len() >= MAX_USAGE_BUCKETS && !buckets.contains_key(&key) {
            partial = true;
            continue;
        }
        buckets.entry(key).or_default().push(counts);
    }
    Ok(partial)
}

fn collect_usage(candidates: &[Candidate], result: &mut BrowserIndex) {
    let mut occurrences = HashMap::new();
    for candidate in candidates {
        *occurrences.entry(&candidate.entry.id).or_insert(0) += 1;
    }
    let mut scanned = 0;
    let mut buckets = BTreeMap::new();
    for candidate in candidates {
        // Duplicated identities can come from cloning whole environments;
        // their provenance is ambiguous. Seeded logs can contain already
        // billed history regardless of whether their source is available.
        if candidate.seeded || scanned >= MAX_USAGE_LOGS || occurrences[&candidate.entry.id] > 1 {
            result.skipped_usage += 1;
            continue;
        }
        scanned += 1;
        if !matches!(usage_rows(candidate, &mut buckets), Ok(false)) {
            result.skipped_usage += 1;
        }
    }
    result.usage = buckets
        .into_iter()
        .map(|(key, counts)| UsageRow { key, counts })
        .collect();
    result.partial |= result.skipped_usage > 0;
}

/// None is an event intentionally outside the plain-text projection.
fn message_blocks(row: &Value) -> Result<Option<(&'static str, &[Value])>, ()> {
    let (role, content) = match row["type"].as_str() {
        Some("user/message") if row["data"]["source"]["kind"] == "user" => {
            ("user", &row["data"]["content"])
        }
        // User-role injected events can contain private workspace context.
        Some("user/message") => return Err(()),
        Some("assistant/message") => ("assistant", &row["data"]["message"]["content"]),
        _ => return Ok(None),
    };
    Ok(Some((role, content.as_array().ok_or(())?)))
}

fn transcript(artifact: &Artifact) -> Result<BrowserRead, ()> {
    let (body, mut partial) = read_events(artifact)?;
    let mut messages = Vec::new();
    for line in body.lines().filter(|line| !line.trim().is_empty()) {
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            partial = true;
            continue;
        };
        let (role, blocks) = match message_blocks(&row) {
            Ok(Some(message)) => message,
            Ok(None) => continue,
            Err(()) => {
                partial = true;
                continue;
            }
        };
        let mut text = String::new();
        let mut chars = 0;
        'blocks: for block in blocks {
            if block["type"] != "text" {
                continue;
            }
            if let Some(value) = block["text"].as_str() {
                for ch in value.chars() {
                    if chars == MAX_MESSAGE_CHARS {
                        partial = true;
                        break 'blocks;
                    }
                    if !ch.is_control() || matches!(ch, '\n' | '\t') {
                        text.push(ch);
                        chars += 1;
                    }
                }
            }
        }
        if !text.trim().is_empty() {
            if messages.len() >= MAX_MESSAGES {
                partial = true;
                break;
            }
            messages.push(BrowserMessage { role, text });
        }
    }
    Ok(BrowserRead { messages, partial })
}

#[tauri::command]
pub async fn session_browser_index(
    state: State<'_, PhlState>,
    mut instance_ids: Vec<String>,
    include_usage: Option<bool>,
) -> Result<BrowserIndex, String> {
    let guard = ReadGuard::claim()?;
    let root = state.root();
    instance_ids.sort_unstable();
    instance_ids.dedup();
    let mut result = BrowserIndex {
        partial: instance_ids.len() > MAX_INSTANCES,
        ..Default::default()
    };
    let mut homes = Vec::new();
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        for id in instance_ids.into_iter().take(MAX_INSTANCES) {
            match managed_home(&root, &id) {
                Ok(Some(home)) => homes.push((id, home)),
                Ok(None) | Err(_) => result.unreadable += 1,
            }
        }
        let candidates = visit_candidates(&homes, &mut result);
        if include_usage.unwrap_or(false) {
            collect_usage(&candidates, &mut result);
        }
        result.entries = candidates.into_iter().map(|c| c.entry).collect();
        result.partial |= result.unreadable > 0;
        result
    })
    .await
    .map_err(|_| "会话读取任务未完成".into())
}

fn resolve_browser_artifact(
    root: &Path,
    instance_id: &str,
    project: &str,
    session_dir: &str,
) -> Result<Artifact, String> {
    let not_found = || String::from("未找到可读取的受管会话");
    let session_dir = sanitize_session_dir(session_dir)?;
    let home = managed_home(root, instance_id)?.ok_or_else(not_found)?;
    let sessions = home.join("sessions");
    let project = sessions.join(project_segment(project)?);
    let path = project.join(session_dir);
    if !plain_dir(&sessions)
        || !plain_dir(&project)
        || !plain_dir(&path)
        || !contained(&home, &path)
    {
        return Err(not_found());
    }
    let artifact = find_artifact(&path)
        .map_err(|_| not_found())?
        .ok_or_else(not_found)?;
    artifact_header(&artifact).map_err(|_| not_found())?;
    Ok(artifact)
}

#[tauri::command]
pub async fn session_browser_read(
    state: State<'_, PhlState>,
    instance_id: String,
    project: String,
    session_dir: String,
) -> Result<BrowserRead, String> {
    let guard = ReadGuard::claim()?;
    let root = state.root();
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        let artifact = resolve_browser_artifact(&root, &instance_id, &project, &session_dir)?;
        transcript(&artifact).map_err(|_| "无法读取此日志，可能超出读取上限或格式不受支持".into())
    })
    .await
    .map_err(|_| String::from("会话读取任务未完成"))?
}

#[cfg(test)]
mod tests;
