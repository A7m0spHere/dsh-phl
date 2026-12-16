use super::*;

fn web_profile(tag: &str) -> (PathBuf, PathBuf, PathBuf) {
    let (root, dir) = temp_root_with_instance(tag);
    let mut manifest = launch_manifest(tag, None);
    manifest.version_id = "dsh-0.3.0-rc.2".into();
    std::fs::write(
        dir.join("instance.json"),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .unwrap();
    let profile = dir.join("dsh-home/profiles/web");
    std::fs::create_dir_all(&profile).unwrap();
    (root, dir, profile.join("cordis.patch.yml"))
}

#[tokio::test]
async fn profile_sync_roundtrips_without_erasing_plugin_or_user_fields() {
    let (root, dir, path) = web_profile("rc-sync");
    let plugin = "# user plugin\n- id: keep\n  disabled: true\n";
    std::fs::write(&path,format!("{plugin}- id: llm-pi-ai\n  config:\n    providers:\n      deepseek:\n        timeout: 123\n        models:\n        - id: user-extra\n")).unwrap();
    let mut c = config();
    c.providers[0].api_key = Some("DO_NOT_WRITE".into());
    let applied = sync_inner(&dir, &ApiBinding::default(), &c).await.unwrap();
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(
        text.starts_with(plugin) && text.contains("timeout: 123") && text.contains("user-extra")
    );
    assert!(!text.contains("DO_NOT_WRITE") && !settings_path(&dir).exists());
    // Share the actual post-sync wire shape with the UI drift test.
    let clean = snapshot_inner(&root, "rc-sync", &applied, &c, &test_creds())
        .await
        .unwrap();
    assert!(!clean.local_changes && clean.conflict.is_none());
    let live = clean.live.unwrap();
    let provider = live
        .providers
        .iter()
        .find(|p| p.name == "deepseek")
        .unwrap();
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../src/lib/fixtures/synced-provider-models.json"
    ))
    .unwrap();
    assert_eq!(serde_json::to_value(&provider.models).unwrap(), fixture);
    let imported = import_inner(&dir).await.unwrap().unwrap();
    assert_eq!(imported.default_model.unwrap().model, "deepseek-v4");
    sync_inner(&dir, &applied, &c).await.unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
    std::fs::write(&path, text.replace("deepseek-v4", "hand-edit")).unwrap();
    let live = snapshot_inner(&root, "rc-sync", &applied, &c, &test_creds())
        .await
        .unwrap();
    assert!(live.default_model_changed && live.local_changes);
    let edited = text.replace("deepseek-v4", "second-edit");
    std::fs::write(&path, &edited).unwrap();
    assert!(
        sync::materialize(&dir, &applied, &c, false, Some(&live.revision))
            .await
            .is_err()
    );
    assert_eq!(std::fs::read_to_string(&path).unwrap(), edited);
    sync_inner(&dir, &applied, &c).await.unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn profile_conflicts_do_not_overwrite_legacy_or_user_files() {
    let (root, dir, path) = web_profile("rc-conflict");
    let home = dir.join("dsh-home");
    let c = config();
    let b = ApiBinding::default();
    for (name, text) in [
        ("settings.yaml", "llm-pi-ai: {}"),
        ("settings.yaml.imported", "agent-default-model: {}"),
        ("cordis.patch.yml", "- id: llm-pi-ai\n  config: {}"),
    ] {
        let file = home.join(name);
        std::fs::write(&file, text).unwrap();
        assert!(sync_inner(&dir, &b, &c).await.is_err());
        assert!(snapshot_inner(&root, "rc-conflict", &b, &c, &test_creds())
            .await
            .unwrap()
            .conflict
            .is_some());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
        assert!(!path.exists());
        std::fs::remove_file(file).unwrap();
    }
    let collision = "- id: llm-pi-ai\n  config: {}\n- id: llm-pi-ai\n  config: {}\n";
    std::fs::write(&path, collision).unwrap();
    assert!(sync_inner(&dir, &b, &c).await.is_err());
    assert_eq!(std::fs::read_to_string(path).unwrap(), collision);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn custom_headers_never_follow_a_provider_to_another_origin() {
    let (root, dir, path) = web_profile("rc-headers");
    let original = "- id: llm-pi-ai\n  config:\n    providers:\n      deepseek:\n        baseURL: https://DEEPSEEK.example:443/old\n        headers:\n          X-Example: private-placeholder\n";
    std::fs::write(&path, original).unwrap();
    let mut c = config();
    let b = ApiBinding::default();
    for url in [
        Some("https://other.example/v1"),
        Some("http://deepseek.example/v1"),
        Some("https://deepseek.example:8443/v1"),
        Some("not a URL"),
        None,
    ] {
        c.providers[0].base_url = url.map(str::to_owned);
        let snapshot = snapshot_inner(&root, "rc-headers", &b, &c, &test_creds())
            .await
            .unwrap();
        let err = sync_inner(&dir, &b, &c).await.unwrap_err();
        assert!(err.contains("请求头") && !err.contains("private-placeholder"));
        assert_eq!(snapshot.conflict.as_deref(), Some(err.as_str()));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
    }
    let implicit = original.replace("        baseURL: https://DEEPSEEK.example:443/old\n", "");
    std::fs::write(&path, &implicit).unwrap();
    assert!(sync_inner(&dir, &b, &c).await.is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), implicit);

    std::fs::write(&path, original).unwrap();
    sync_inner(&dir, &b, &config()).await.unwrap();
    let updated = std::fs::read_to_string(&path).unwrap();
    assert!(
        updated.contains("private-placeholder") && updated.contains("https://deepseek.example/v1")
    );
    std::fs::remove_dir_all(root).unwrap();
}
