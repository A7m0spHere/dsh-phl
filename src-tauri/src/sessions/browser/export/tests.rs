use super::*;
use serde_json::json;

fn body_text(role: &str, blocks: Vec<Value>) -> String {
    let row = match role {
        "user" => json!({"type":"user/message","data":{"source":{"kind":"user"},"content":blocks}}),
        "assistant" => json!({"type":"assistant/message","data":{"message":{"content":blocks}}}),
        _ => unreachable!(),
    };
    format!("{row}\n")
}

fn text(value: &str) -> Value {
    json!({"type":"text","text":value})
}

#[test]
fn keeps_reviewable_plain_text_but_no_structural_metadata_or_private_blocks() {
    let one = body_text(
        "user",
        vec![
            text("你好，帮我复习化学。"),
            json!({"type":"image","name":"private-image-name"}),
        ],
    );
    let two = body_text(
        "assistant",
        vec![
            text("从分子结构开始。"),
            json!({"type":"reasoning","text":"private reasoning"}),
            json!({"type":"tool-call","arguments":"private arguments"}),
        ],
    );
    let injected = json!({"type":"user/message","data":{"source":{"kind":"workspace"},"content":[text("private synthetic")]}});
    let tool =
        json!({"type":"tool/result","data":{"message":{"content":[text("private tool output")]}}});
    let preview = project_export(&format!("{one}{two}{injected}\n{tool}\n"), false);
    assert_eq!(
        preview.text,
        "【用户】\n你好，帮我复习化学。\n\n【助手】\n从分子结构开始。\n"
    );
    assert!(preview.partial);
    assert_eq!(preview.redacted_lines, 0);
    assert!(!preview.text.contains("private"));
}

#[test]
fn masks_paths_links_credentials_identity_codes_and_attachments_mentioned_in_plain_text() {
    let messages = body_text(
        "user",
        vec![text(concat!(
            "Safe opening\n",
            "a private path: C:\\Users\\somebody\\paper.txt\n",
            "/home/name/collection.pdf\n",
            "[document](report.pdf) / external ref\n",
            "remote: https://example.test/?token=abcd\n",
            "email: local@example.test\n",
            "number is +86 138-0000-0000\n",
            "record: session-aabbccc\n",
            "wrapper token was sk-test\n",
            "API Key:\n",
            "adjacent secret value\n",
            "bare credential ghp_small\n",
            "shared report.pdf\n",
            "Safe ending",
        ))],
    );
    let preview = project_export(&messages, false);
    assert_eq!(preview.redacted_lines, 12);
    assert!(preview.text.contains("Safe opening"));
    assert!(preview.text.contains("Safe ending"));
    for hidden in [
        "Users",
        "collection.pdf",
        "abcd",
        "138",
        "session-aabbccc",
        "sk-test",
        "adjacent",
        "ghp_small",
        "report.pdf",
    ] {
        assert!(!preview.text.contains(hidden));
    }
}

#[test]
fn fenced_and_key_block_state_crosses_records_and_checks_split_payload_fields() {
    let one = body_text(
        "user",
        vec![
            text("Visible\n"),
            text("API"),
            text(" key:"),
            text("\nnext line\n"),
            text(">```text\nbody never shown"),
        ],
    );
    let two = body_text(
        "assistant",
        vec![text(
            "continued code\n>```\n-----BEGIN TEST PRIVATE KEY-----\nplain bytes",
        )],
    );
    let three = body_text(
        "assistant",
        vec![text(
            "next key line\n-----END TEST PRIVATE KEY-----\nKept\n",
        )],
    );
    let preview = project_export(&format!("{one}{two}{three}"), false);
    assert_eq!(preview.redacted_lines, 10);
    assert!(preview.text.contains("Visible"));
    assert!(preview.text.contains("Kept"));
    for hidden in [
        "API key",
        "next line",
        "body never shown",
        "continued code",
        "plain bytes",
        "next key line",
    ] {
        assert!(!preview.text.contains(hidden));
    }
}

#[test]
fn skips_things_that_look_like_paths_or_html_and_marks_partial_payload() {
    let row = body_text(
        "assistant",
        vec![text("Safe\n<img src=x>\nreference ~\\abc\nfoo\u{202e}bar")],
    );
    let preview = project_export(&row, true);
    assert!(preview.partial);
    assert_eq!(preview.redacted_lines, 3);
    assert_eq!(preview.text.matches(HIDDEN).count(), 3);
}

#[test]
fn output_cap_is_a_marked_whole_line_boundary() {
    let line = format!("{}\n", "文章内容 ".repeat(300));
    let row = body_text("assistant", vec![text(&line.repeat(120))]);
    let preview = project_export(&row, false);
    assert!(preview.partial);
    assert!(preview.text.len() <= MAX_PREVIEW_BYTES);
    assert!(preview.text.ends_with('\n'));
    assert!(preview.text.contains("文章内容"));
}

#[test]
fn resolved_preview_keeps_source_bytes_and_refuses_other_scope() {
    use std::fs;

    let temp = tempfile::tempdir().unwrap();
    let instance = temp.path().join("instances/one");
    let dir = instance.join("dsh-home/sessions/proj/session-abc");
    fs::create_dir_all(&dir).unwrap();
    fs::write(instance.join("instance.json"), r#"{"id":"one"}"#).unwrap();
    let source = dir.join("session.v4.jsonl");
    let header = r#"{"type":"session","version":4,"id":"session-abc","createdAt":1,"delegationDepth":0,"isSeeded":false}"#;
    let row = body_text("user", vec![text("Keep this sentence.\npassword: private")]);
    let input = format!("{header}\n{row}");
    fs::write(&source, &input).unwrap();

    let artifact = resolve_browser_artifact(temp.path(), "one", "proj", "session-abc").unwrap();
    let (body, partial) = read_events(&artifact).unwrap();
    let preview = project_export(&body, partial);
    assert_eq!(preview.redacted_lines, 1);
    assert!(!preview.partial);
    assert!(preview.text.contains("Keep this sentence."));
    assert!(!preview.text.contains("session-abc"));
    assert!(!preview.text.contains("private"));
    assert_eq!(fs::read_to_string(source).unwrap(), input);
    assert!(resolve_browser_artifact(temp.path(), "one", "other", "session-abc").is_err());
    assert!(resolve_browser_artifact(temp.path(), "one", "../proj", "session-abc").is_err());
}
