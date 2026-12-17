use super::*;
use serde_json::json;

fn header(id: &str, v: u64, seeded: bool) -> String {
    let mut row = json!({
        "type":"session","id":id,"version":v,"createdAt":10,"delegationDepth":0,
    });
    if v > 1 {
        row["isSeeded"] = json!(seeded);
    } else if seeded {
        row["seedLength"] = json!(1);
    }
    format!("{row}\n")
}

fn file(
    home: &Path,
    project: &str,
    id: &str,
    v: u64,
    header: &str,
    payload: &str,
    encoding: codec::LogEncoding,
) -> PathBuf {
    let dir = home.join("sessions").join(project).join(id);
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join(codec::generation_filename(v, encoding));
    let bytes = match encoding {
        codec::LogEncoding::Plain => format!("{header}{payload}").into_bytes(),
        codec::LogEncoding::Zstd => {
            let mut bytes = zstd::stream::encode_all(header.as_bytes(), 0).unwrap();
            bytes.extend(zstd::stream::encode_all(payload.as_bytes(), 0).unwrap());
            bytes
        }
    };
    fs::write(&path, bytes).unwrap();
    path
}

fn assistant(seq: u64, usage: Value) -> Value {
    json!({
        "type":"assistant/message", "seq":seq, "time":DAY_MS + 20,
        "data":{"message":{"source":{"provider":"provider","model":"model","private":"secret"},
                           "content":[{"type":"text","text":"answer"},
                                      {"type":"reasoning","text":"private reasoning"}]},
                "usage":usage}
    })
}

#[test]
fn reads_highest_generation_no_credential_or_system_projection() {
    let root = tempfile::tempdir().unwrap();
    let id = "session-a";
    file(
        root.path(),
        "proj",
        id,
        0,
        &header(id, 0, false),
        "",
        codec::LogEncoding::Zstd,
    );
    let user = json!({"type":"user/message","seq":1,"data":{"source":{"kind":"user"},"content":[{"type":"text","text":"hello"}]}});
    let system = json!({"type":"system/message","seq":2,"data":{"message":{"content":[{"type":"text","text":"private system"}]}}});
    let answer = assistant(3, json!({"inputTokens":1,"outputTokens":3}));
    let injected = json!({"type":"user/message","seq":4,"data":{"source":{"kind":"skill"},"content":[{"type":"text","text":"private injection"}]}});
    let path = file(
        root.path(),
        "proj",
        id,
        4,
        &header(id, 4, false),
        &format!("{user}\n{system}\n{answer}\n{injected}\n{{torn"),
        codec::LogEncoding::Zstd,
    );
    let before = fs::read(&path).unwrap();
    let mut result = BrowserIndex::default();
    let candidates = visit_candidates(&[("one".into(), root.path().into())], &mut result);
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].entry.format_version, 4);
    assert!(!candidates[0].entry.can_copy);
    let read = transcript(&candidates[0].artifact).unwrap();
    assert!(read.partial);
    assert_eq!(read.messages.len(), 2);
    assert_eq!(read.messages[0].text, "hello");
    assert_eq!(read.messages[1].text, "answer");
    let serialized = serde_json::to_string(&read).unwrap();
    for hidden in [
        "private system",
        "private reasoning",
        "private injection",
        "secret",
        "torn",
    ] {
        assert!(!serialized.contains(hidden));
    }
    assert_eq!(before, fs::read(&path).unwrap());
}

#[test]
fn usage_keeps_unknown_distinct_from_zero_and_excludes_forks() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let first = assistant(
        1,
        json!({
            "inputTokens":5,"outputTokens":2,"cacheReadTokens":0,"cacheWriteTokens":0,"totalTokens":7
        }),
    );
    let second = assistant(
        2,
        json!({
            "inputTokens":4,"outputTokens":1,"cacheReadTokens":0,"reasoningTokens":300
        }),
    );
    let payload = format!("{first}\n{second}\n{first}\n");
    file(
        a.path(),
        "proj",
        "original",
        4,
        &header("original", 4, false),
        &payload,
        codec::LogEncoding::Plain,
    );
    file(
        b.path(),
        "proj",
        "fork",
        4,
        &header("fork", 4, true),
        &payload,
        codec::LogEncoding::Plain,
    );
    let mut result = BrowserIndex::default();
    let candidates = visit_candidates(
        &[("a".into(), a.path().into()), ("b".into(), b.path().into())],
        &mut result,
    );
    collect_usage(&candidates, &mut result);
    assert!(result.partial);
    assert_eq!(result.skipped_usage, 2);
    let row = result.usage.pop().unwrap();
    assert_eq!(row.key.day_start_ms, DAY_MS);
    assert_eq!(row.key.provider.as_deref(), Some("provider"));
    assert_eq!(row.counts.calls, 2);
    assert_eq!(row.counts.input_tokens, 9);
    assert_eq!(row.counts.output_tokens, 3);
    assert_eq!(row.counts.cache_read_tokens, Some(0));
    assert_eq!(row.counts.cache_write_tokens, None);
    assert_eq!(row.counts.total_tokens, None);
}

#[test]
fn duplicate_session_dirs_only_disable_copy_in_that_instance() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    for (root, project) in [
        (a.path(), "p-one"),
        (a.path(), "p-two"),
        (b.path(), "p-two"),
    ] {
        file(
            root,
            project,
            "same",
            1,
            &header("same", 1, false),
            "",
            codec::LogEncoding::Plain,
        );
    }
    let mut result = BrowserIndex::default();
    let candidates = visit_candidates(
        &[("a".into(), a.path().into()), ("b".into(), b.path().into())],
        &mut result,
    );
    assert_eq!(candidates.len(), 3);
    assert_eq!(candidates.iter().filter(|c| c.entry.can_copy).count(), 1);
    assert!(candidates
        .iter()
        .any(|c| c.entry.instance_id == "b" && c.entry.can_copy));
}

#[test]
fn ambiguous_encoding_is_not_guessed() {
    let root = tempfile::tempdir().unwrap();
    file(
        root.path(),
        "proj",
        "same",
        0,
        &header("same", 0, false),
        "",
        codec::LogEncoding::Plain,
    );
    file(
        root.path(),
        "proj",
        "same",
        4,
        &header("same", 4, false),
        "",
        codec::LogEncoding::Zstd,
    );
    let mut result = BrowserIndex::default();
    let candidates = visit_candidates(&[("a".into(), root.path().into())], &mut result);
    assert!(candidates.is_empty());
    assert_eq!(result.unreadable, 1);
}

#[cfg(unix)]
#[test]
fn scanner_does_not_follow_a_session_or_log_symlink() {
    use std::os::unix::fs::symlink;
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let actual = file(
        b.path(),
        "proj",
        "same",
        0,
        &header("same", 0, false),
        "",
        codec::LogEncoding::Plain,
    );
    let base = a.path().join("sessions/p");
    fs::create_dir_all(base.join("link-file")).unwrap();
    symlink(actual.parent().unwrap(), base.join("link-dir")).unwrap();
    symlink(&actual, base.join("link-file/session.jsonl")).unwrap();
    let mut result = BrowserIndex::default();
    let candidates = visit_candidates(&[("a".into(), a.path().into())], &mut result);
    assert!(candidates.is_empty());
    assert_eq!(result.unreadable, 1);
}

#[test]
fn large_plain_history_returns_marked_committed_prefix() {
    let root = tempfile::tempdir().unwrap();
    let line = assistant(1, json!({"inputTokens":1,"outputTokens":2}));
    let payload = format!("{line}\n{}", "x".repeat(MAX_LOG));
    let path = file(
        root.path(),
        "proj",
        "one",
        4,
        &header("one", 4, false),
        &payload,
        codec::LogEncoding::Plain,
    );
    let artifact = find_artifact(path.parent().unwrap()).unwrap().unwrap();
    let result = transcript(&artifact).unwrap();
    assert!(result.partial);
    assert_eq!(result.messages.len(), 1);
}

#[test]
fn encoded_non_ascii_project_key_is_readable_without_accepting_a_path() {
    let root = tempfile::tempdir().unwrap();
    let project = "--D-AI~9879~76EE-dsh-phl--";
    let id = "session-local";
    file(
        root.path(),
        project,
        id,
        4,
        &header(id, 4, false),
        "",
        codec::LogEncoding::Plain,
    );
    let mut result = BrowserIndex::default();
    let candidates = visit_candidates(&[("a".into(), root.path().into())], &mut result);
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].entry.project, project);
    for invalid in [
        "../project",
        "..",
        "C:\\secret",
        "AUX",
        "/root",
        "root\\child",
    ] {
        assert!(project_segment(invalid).is_err(), "accepted {invalid}");
    }
}

#[test]
fn conflicting_event_and_ambiguous_home_provenance_are_not_charged() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let id = "mirror";
    let first = assistant(1, json!({"inputTokens":10,"outputTokens":5}));
    let duplicate = assistant(1, json!({"inputTokens":20,"outputTokens":5}));
    let distinct = assistant(2, json!({"inputTokens":1,"outputTokens":3}));
    file(
        a.path(),
        "proj",
        id,
        4,
        &header(id, 4, false),
        &format!("{first}\n{duplicate}\n{distinct}\n"),
        codec::LogEncoding::Plain,
    );
    let mut result = BrowserIndex::default();
    let single = visit_candidates(&[("a".into(), a.path().into())], &mut result);
    collect_usage(&single, &mut result);
    assert_eq!(result.usage[0].counts.input_tokens, 1);
    assert_eq!(result.skipped_usage, 1);
    file(
        b.path(),
        "proj",
        id,
        4,
        &header(id, 4, false),
        &format!("{first}\n"),
        codec::LogEncoding::Plain,
    );
    let mut result = BrowserIndex::default();
    let both = visit_candidates(
        &[("a".into(), a.path().into()), ("b".into(), b.path().into())],
        &mut result,
    );
    collect_usage(&both, &mut result);
    assert!(result.usage.is_empty());
    assert_eq!(result.skipped_usage, 2);
}

#[test]
fn managed_scope_rejects_external_wrong_identity_and_large_manifest() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("instances/one");
    fs::create_dir_all(dir.join("dsh-home")).unwrap();
    let manifest = dir.join("instance.json");
    for data in [
        json!({"id":"other","managementMode":"managed-copy"}),
        json!({"id":"one","managementMode":"external","externalHome":"/outside"}),
        json!({"id":"one","schemaVersion":99}),
        json!({"id":"one","note":"x".repeat(MAX_MANIFEST as usize)}),
    ] {
        fs::write(&manifest, data.to_string()).unwrap();
        assert_eq!(managed_home(root.path(), "one").unwrap(), None);
    }
    fs::write(
        &manifest,
        json!({"id":"one","env":{"CRED":"not projected"}}).to_string(),
    )
    .unwrap();
    assert_eq!(
        managed_home(root.path(), "one").unwrap(),
        Some(dir.join("dsh-home"))
    );
    assert!(managed_home(root.path(), ".stage").is_err());
}
