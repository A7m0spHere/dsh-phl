use super::*;

fn write_marker(
    profile: &Path,
    physical: &str,
    registry: &str,
    label: &str,
    version: &str,
) -> PathBuf {
    let dir = profile.join("node_modules").join(physical);
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("phl-plugin.json"),
        serde_json::json!({"pluginId": label, "registryId": registry, "version": version})
            .to_string(),
    )
    .unwrap();
    fs::write(dir.join("package.json"), br#"{"version":"1.0.0"}"#).unwrap();
    dir
}

fn task() -> Task {
    crate::resources::Tasks::default()
        .begin(
            crate::resources::TaskInfo::new(
                "exact-test".into(),
                "plugin-uninstall",
                "test".into(),
                &[],
            ),
            None,
        )
        .unwrap()
}

const SHARED: &str = "team/repo";
const ROUTE: &str = "route-helper";
const EYES: &str = "@scope/eye-helper";

#[tokio::test]
async fn uninstall_exact_preserves_same_catalog_id_in_other_slot() {
    let sandbox = tempfile::tempdir().unwrap();
    let profile = sandbox.path();
    let first = write_marker(profile, ROUTE, ROUTE, SHARED, "1.0.0");
    let second = write_marker(profile, EYES, EYES, SHARED, "2.0.0");
    let neighbor = fs::read(first.join("phl-plugin.json")).unwrap();
    let config = format!(
        "# keep\n- insert:\n    - id: '{ROUTE}'\n      disabled: true\n    - id: '{EYES}'\n"
    );
    fs::write(patch_path(profile), config).unwrap();

    exact(profile, EYES, SHARED, "2.0.0", &task())
        .await
        .unwrap();

    assert!(!second.exists());
    assert_eq!(fs::read(first.join("phl-plugin.json")).unwrap(), neighbor);
    assert_eq!(
        fs::read_to_string(patch_path(profile)).unwrap(),
        format!("# keep\n- insert:\n    - id: '{ROUTE}'\n      disabled: true\n"),
    );
}

#[tokio::test]
async fn wrong_marker_and_stale_selection_leave_package_and_patch_intact() {
    let sandbox = tempfile::tempdir().unwrap();
    let profile = sandbox.path();
    write_marker(profile, ROUTE, EYES, SHARED, "1.0.0");
    let neighbor = write_marker(profile, EYES, EYES, "other/repo", "2.0.0");
    let config = format!("- id: '{ROUTE}'\n- id: '{EYES}'\n");
    fs::write(patch_path(profile), &config).unwrap();

    assert!(exact(profile, ROUTE, SHARED, "1.0.0", &task())
        .await
        .is_err());
    let selected = write_marker(profile, ROUTE, ROUTE, SHARED, "2.0.0");
    assert!(exact(profile, ROUTE, SHARED, "1.0.0", &task())
        .await
        .is_err());
    assert!(exact(profile, ROUTE, "other/repo", "2.0.0", &task())
        .await
        .is_err());

    assert!(selected.is_dir());
    assert!(neighbor.is_dir());
    assert_eq!(fs::read_to_string(patch_path(profile)).unwrap(), config);
}

#[tokio::test]
async fn duplicate_or_nonselected_alias_is_rejected_before_writing() {
    let sandbox = tempfile::tempdir().unwrap();
    let profile = sandbox.path();
    let dir = write_marker(profile, ROUTE, ROUTE, SHARED, "1.0.0");
    for config in [
        format!("- id: '{ROUTE}'\n- id: '{ROUTE}'\n"),
        format!("- id: neighbor\n  name: '{ROUTE}'\n- id: '{ROUTE}'\n"),
    ] {
        fs::write(patch_path(profile), &config).unwrap();
        assert!(exact(profile, ROUTE, SHARED, "1.0.0", &task())
            .await
            .is_err());
        assert!(dir.is_dir());
        assert_eq!(fs::read_to_string(patch_path(profile)).unwrap(), config);
    }
}

#[tokio::test]
async fn legacy_catalog_alias_uses_the_inventory_and_exact_disk_slot() {
    let sandbox = tempfile::tempdir().unwrap();
    let profile = sandbox.path();
    let dir = write_marker(profile, EYES, "", SHARED, "1.0.0");
    exact(profile, EYES, SHARED, "1.0.0", &task())
        .await
        .unwrap();
    assert!(!dir.exists());
}

#[cfg(unix)]
#[tokio::test]
async fn linked_package_and_profile_are_not_uninstall_targets() {
    use std::os::unix::fs::symlink;
    let sandbox = tempfile::tempdir().unwrap();
    let profile = sandbox.path().join("real");
    let dir = write_marker(&profile, ROUTE, ROUTE, SHARED, "1.0.0");
    let phl = sandbox.path().join("phl");
    let chain = phl.join("instances/a/dsh-home/profiles");
    fs::create_dir_all(&chain).unwrap();
    let aliased_profile = chain.join("web");
    symlink(&profile, &aliased_profile).unwrap();
    assert!(guard_profile(&phl, &aliased_profile).is_err());

    let direct = chain.join("direct");
    fs::create_dir_all(direct.join("node_modules")).unwrap();
    symlink(&dir, direct.join("node_modules").join(ROUTE)).unwrap();
    assert!(exact(&direct, ROUTE, SHARED, "1.0.0", &task())
        .await
        .is_err());
    assert!(dir.is_dir());
}
