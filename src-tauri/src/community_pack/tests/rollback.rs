use super::*;

/// A local fixture simulates I/O failure after at least one file has been
/// extracted. A pre-existing instance must remain untouched as well.
#[tokio::test]
async fn failed_extraction_cleans_staging_and_preserves_existing_instance() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path();
    seed_version_marker(root, "0.1.7-rc.2");
    let base = crate::instances::instances_root(root);
    let prior = base.join("prior");
    std::fs::create_dir_all(&prior).unwrap();
    std::fs::write(prior.join("sentinel"), b"keep").unwrap();

    let pack = root.join("input.dspack");
    std::fs::write(
        &pack,
        build_zip(vec![
            ("dspack.json", marker_json(3)),
            ("manifest.json", profile_manifest_no_deps(5)),
            ("overrides/notes", b"first file extracted".to_vec()),
            (
                "overrides/notes/item.txt",
                b"second file cannot have that parent".to_vec(),
            ),
        ]),
    )
    .unwrap();
    let preview = build_preview(&pack).unwrap();
    assert!(preview.blocked.is_empty(), "{:?}", preview.blocked);
    let flag = Arc::new(AtomicBool::new(false));

    let occupied = install_inner(
        root,
        &crate::instances::trial::tests::task(),
        &flag,
        request_for(&pack, &preview, "prior"),
        &|_| {},
    )
    .await
    .unwrap_err();
    assert_eq!(occupied, "实例目录已存在: prior");

    let error = install_inner(
        root,
        &crate::instances::trial::tests::task(),
        &flag,
        request_for(&pack, &preview, "uncommitted"),
        &|_| {},
    )
    .await
    .unwrap_err();
    // The OS message for an invalid parent can also contain “已存在”.
    assert!(
        error.starts_with("无法解压整合包条目 overrides/notes/item.txt："),
        "{error}"
    );
    assert_eq!(std::fs::read(prior.join("sentinel")).unwrap(), b"keep");
    assert_eq!(std::fs::read_dir(&base).unwrap().count(), 1);
}
