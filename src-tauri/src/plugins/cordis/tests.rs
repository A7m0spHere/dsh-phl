use super::*;

fn lines(text: &str) -> Vec<String> {
    text.lines().map(|l| l.to_string()).collect()
}

const NESTED: &str = "\
- id: foo
  name: foo
  config:
    items:
      - a
      - b
- id: bar
  name: bar
";

#[test]
fn block_ends_at_a_sibling_not_at_a_nested_item() {
    let doc = lines(NESTED);
    // `      - a` is a nested sequence item; ending the block there would
    // orphan the rest of foo's config at the document's top level.
    assert_eq!(find_block(&doc, "foo"), Some((0, 6)));
    assert_eq!(find_block(&doc, "bar"), Some((6, 8)));
    assert_eq!(find_block(&doc, "missing"), None);
}

#[test]
fn removing_a_block_leaves_the_rest_intact() {
    let mut doc = lines(NESTED);
    let (start, end) = find_block(&doc, "foo").unwrap();
    doc.drain(start..end);
    assert_eq!(doc, lines("- id: bar\n  name: bar\n"));
}

#[test]
fn disabled_key_is_scoped_to_the_block_level() {
    let doc = lines("- id: foo\n  config:\n    disabled: true\n  name: foo\n");
    let range = find_block(&doc, "foo").unwrap();
    let indent = child_indent(&doc, range);
    assert_eq!(indent, 2);
    // The `disabled: true` at indent 4 belongs to `config`, not to foo,
    // so the flag lookup must not find it.
    let found = (range.0 + 1..range.1)
        .find(|&i| indent_of(&doc[i]) == indent && doc[i].trim_start().starts_with("disabled:"));
    assert_eq!(found, None);
}

#[test]
fn nested_list_style_documents_are_handled() {
    // DSH may write the list under a top-level key, indenting every item.
    let doc = lines("plugins:\n  - id: foo\n    name: foo\n  - id: bar\n");
    assert_eq!(find_block(&doc, "foo"), Some((1, 3)));
    assert_eq!(child_indent(&doc, (1, 3)), 4);
}

fn temp_profile(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("phl-cordis-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test]
async fn shared_insert_keeps_siblings_and_ignores_nested_config_rows() {
    let dir = temp_profile("shared-insert");
    std::fs::write(patch_path(&dir), "- insert:\n    - name: '@acme/first'\n      id: first\n      config:\n        entries:\n          - id: nested\n            name: ghost\n    - id: second\n      name: second\n      disabled: true # retained sibling\n").unwrap();
    set_plugin_disabled(&dir, "@acme/first", true)
        .await
        .unwrap();
    let text = std::fs::read_to_string(patch_path(&dir)).unwrap();
    let doc = assert_single_sequence_document(&text);
    assert_eq!(doc[0]["insert"][0]["disabled"], true);
    assert_eq!(doc[0]["insert"][1]["disabled"], true);
    assert!(find_block(&lines(&text), "ghost").is_none());
    let disabled = disabled_plugin_ids(&dir).await;
    assert!(disabled.contains("@acme/first"));
    assert!(disabled.contains("second"));
    remove_plugin_block(&dir, "@acme/first").await.unwrap();
    let text = std::fs::read_to_string(patch_path(&dir)).unwrap();
    let doc = assert_single_sequence_document(&text);
    assert_eq!(doc[0]["insert"].as_sequence().unwrap().len(), 1);
    assert_eq!(doc[0]["insert"][0]["name"], "second");
    set_plugin_disabled(&dir, "second", false).await.unwrap();
    assert!(disabled_plugin_ids(&dir).await.is_empty());
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn id_only_insert_gets_a_row_level_disabled_key() {
    let dir = temp_profile("id-only");
    std::fs::write(patch_path(&dir), "- insert:\n    - id: foo\n").unwrap();
    set_plugin_disabled(&dir, "foo", true).await.unwrap();
    let text = std::fs::read_to_string(patch_path(&dir)).unwrap();
    let doc = assert_single_sequence_document(&text);
    assert_eq!(doc[0]["insert"][0]["disabled"], true);
    std::fs::remove_dir_all(dir).unwrap();
}

/// serde_yaml refuses multi-document streams, same as DSH's loader — so
/// "parses as one sequence" is the exact launch-time acceptance test.
fn assert_single_sequence_document(text: &str) -> Vec<serde_yaml::Value> {
    serde_yaml::from_str(text).expect("patch file must be a single YAML document")
}

#[tokio::test]
async fn uninstalling_the_last_plugin_keeps_the_patch_launchable() {
    // The 2026-09-11 boot failure: scaffold → install → uninstall left a
    // comments-only file, which DSH's loader parses as `null` and rejects
    // with "must be a top-level YAML array" — the instance died before
    // ready (code 1). Every write must keep the array shape.
    let dir = temp_profile("last-uninstall");
    std::fs::write(
        patch_path(&dir),
        "# Your patch layer for this dsh profile\n# a top-level YAML array\n[]\n",
    )
    .unwrap();
    register_cordis_patch(&dir, "dshmarket", None)
        .await
        .unwrap();
    remove_plugin_block(&dir, "dshmarket").await.unwrap();
    let text = std::fs::read_to_string(patch_path(&dir)).unwrap();
    let doc = assert_single_sequence_document(&text);
    assert!(doc.is_empty(), "no entries left: {text}");
    assert!(text.contains("[]"), "placeholder restored: {text}");
    assert!(text.contains("# Your patch layer"), "header kept: {text}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_comments_only_patch_heals_on_the_next_write() {
    // Instances already poisoned by the bug: any later plugin write must
    // restore the placeholder, not re-emit the unloadable comment shell.
    let dir = temp_profile("comments-only");
    std::fs::write(
        patch_path(&dir),
        "# Your patch layer for this dsh profile\n# overrides, disables\n",
    )
    .unwrap();
    set_plugin_disabled(&dir, "dshmarket", true).await.unwrap();
    let text = std::fs::read_to_string(patch_path(&dir)).unwrap();
    let doc = assert_single_sequence_document(&text);
    assert_eq!(doc[0]["insert"][0]["name"], "dshmarket");
    remove_plugin_block(&dir, "dshmarket").await.unwrap();
    let text = std::fs::read_to_string(patch_path(&dir)).unwrap();
    assert_single_sequence_document(&text);
    assert!(text.contains("[]"), "healed empty state: {text}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn first_entry_replaces_the_scaffold_placeholder() {
    // DSH scaffolds a fresh profile with a comment header plus `[]`.
    // Appending after that `[]` is a second document in the same stream —
    // the exact shape that made DSH exit before ready (code 1).
    let dir = temp_profile("scaffold");
    std::fs::write(
        patch_path(&dir),
        "# Your patch layer for this dsh profile\n# a top-level YAML array\n[]\n",
    )
    .unwrap();
    register_cordis_patch(&dir, "dshmarket", None)
        .await
        .unwrap();

    let text = std::fs::read_to_string(patch_path(&dir)).unwrap();
    assert!(!text.contains("[]"), "placeholder replaced: {text}");
    assert!(text.contains("# Your patch layer"), "header kept: {text}");
    let doc = assert_single_sequence_document(&text);
    assert_eq!(doc[0]["insert"][0]["id"], "dshmarket");
    assert_eq!(doc[0]["insert"][0]["name"], "dshmarket");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn register_mounts_through_the_insert_channel() {
    // The whole point of the fix: an installed plugin must be added with an
    // `insert` list. A bare `- id:` entry is read by DSH as "override a
    // plugin that already exists" and dropped, so it installs but never
    // mounts. Assert the emitted file actually carries an insert.
    let dir = temp_profile("mount");
    register_cordis_patch(&dir, "dsh-better-sidebar", None)
        .await
        .unwrap();
    let text = std::fs::read_to_string(patch_path(&dir)).unwrap();
    let doc = assert_single_sequence_document(&text);
    assert!(
        doc[0].get("insert").is_some(),
        "must be an insert block: {text}"
    );
    assert_eq!(doc[0]["insert"][0]["name"], "dsh-better-sidebar");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn enable_disable_roundtrip_on_an_insert_block() {
    let dir = temp_profile("toggle");
    register_cordis_patch(&dir, "dsh-dream-skin", None)
        .await
        .unwrap();

    // The plugin is mounted and enabled at first.
    assert!(disabled_plugin_ids(&dir).await.is_empty());

    set_plugin_disabled(&dir, "dsh-dream-skin", true)
        .await
        .unwrap();
    let disabled = disabled_plugin_ids(&dir).await;
    assert!(
        disabled.contains("dsh-dream-skin"),
        "flag not read back: {disabled:?}"
    );
    let text = std::fs::read_to_string(patch_path(&dir)).unwrap();
    assert_single_sequence_document(&text);

    set_plugin_disabled(&dir, "dsh-dream-skin", false)
        .await
        .unwrap();
    assert!(disabled_plugin_ids(&dir).await.is_empty());
    let text = std::fs::read_to_string(patch_path(&dir)).unwrap();
    assert!(!text.contains("disabled: true"), "flag cleared: {text}");
    assert!(
        text.contains("    - id: dsh-dream-skin"),
        "still mounted: {text}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn writing_heals_a_file_the_old_append_corrupted() {
    // Instances hit by the pre-fix bug carry `[]` *and* entries; any
    // later plugin toggle rewrites the file, so the write path must
    // heal it, not just avoid creating new damage.
    let dir = temp_profile("heal");
    std::fs::write(
        patch_path(&dir),
        "# header\n[]\n\n- id: dshmarket\n  name: dshmarket\n",
    )
    .unwrap();
    set_plugin_disabled(&dir, "dshmarket", true).await.unwrap();

    let text = std::fs::read_to_string(patch_path(&dir)).unwrap();
    assert!(!text.contains("[]"), "healed: {text}");
    let doc = assert_single_sequence_document(&text);
    assert_eq!(doc.len(), 1);
    assert_eq!(doc[0]["disabled"], true);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn find_block_matches_the_mount_name_for_a_handwritten_id() {
    // Out-of-band installs write `- insert:` with a loader `id` that
    // differs from the npm package `name`. The scan reports the package
    // dir as the handle, so a disable must locate the block by `name` too
    // — else it appends a second block and DSH inserts the package twice.
    let dir = temp_profile("name-handle");
    std::fs::write(
        patch_path(&dir),
        "- insert:\n    - id: dsh-market\n      name: dshmarket\n",
    )
    .unwrap();
    set_plugin_disabled(&dir, "dshmarket", true).await.unwrap();
    let text = std::fs::read_to_string(patch_path(&dir)).unwrap();
    let doc = assert_single_sequence_document(&text);
    assert_eq!(
        doc.len(),
        1,
        "the existing block is toggled, not duplicated: {text}"
    );
    assert_eq!(doc[0]["insert"][0]["id"], "dsh-market");
    assert_eq!(doc[0]["insert"][0]["name"], "dshmarket");
    assert_eq!(doc[0]["insert"][0]["disabled"], true);
    // And the flag reads back under both the loader id and the handle.
    assert!(disabled_plugin_ids(&dir).await.contains("dsh-market"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn writing_the_patch_file_leaves_no_temp_behind() {
    // The write is tmp+rename so a crash cannot leave a truncated patch
    // that DSH refuses to parse; the temp file must not survive a success.
    let root = temp_profile("patch-atomic");
    write_patch_lines(&root, &["- id: demo".to_string()])
        .await
        .unwrap();

    let written = tokio::fs::read_to_string(patch_path(&root)).await.unwrap();
    assert!(written.contains("id: demo"));
    let leftovers: Vec<String> = std::fs::read_dir(&root)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.ends_with(".tmp"))
        .collect();
    assert!(leftovers.is_empty(), "temp file left behind: {leftovers:?}");
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn indented_empty_lists_survive_a_write() {
    // Only a column-0 `[]` is the scaffold placeholder; an indented or
    // inline empty list is real content.
    let dir = temp_profile("nested-empty");
    std::fs::write(
        patch_path(&dir),
        "- id: foo\n  name: foo\n  config:\n    items: []\n",
    )
    .unwrap();
    set_plugin_disabled(&dir, "foo", true).await.unwrap();

    let text = std::fs::read_to_string(patch_path(&dir)).unwrap();
    assert!(text.contains("items: []"), "nested [] kept: {text}");
    assert_single_sequence_document(&text);
    let _ = std::fs::remove_dir_all(&dir);
}
