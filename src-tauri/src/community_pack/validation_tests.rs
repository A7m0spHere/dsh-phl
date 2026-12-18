//! Offline community archive and legacy retry validation fixtures.

use super::install::install_inner;
use super::plan::build_preview;
use super::tests::{
    build_zip, marker_json, profile_manifest_no_deps, request_for, seed_version_marker, FULL_SHA,
};
use std::sync::{atomic::AtomicBool, Arc};

#[test]
fn community_pack_rejects_portable_npm_policy_and_path_aliases() {
    let root = tempfile::tempdir().unwrap();
    let pack = root.path().join("portable.dspack");
    for name in [
        "overrides/.npmrc",
        "home/profiles/web/.NPMRC",
        "overrides/notes\\.npmrc",
        "overrides/npm-shrinkwrap.json",
        "overrides/package-lock.json",
        "overrides/etc/npmrc",
    ] {
        std::fs::write(
            &pack,
            build_zip(vec![
                ("dspack.json", marker_json(3)),
                ("manifest.json", profile_manifest_no_deps(5)),
                (name, b"# inert fixture".to_vec()),
            ]),
        )
        .unwrap();
        let preview = build_preview(&pack).unwrap();
        assert!(
            preview
                .blocked
                .iter()
                .any(|v| v.contains("npm 项目配置或锁文件")),
            "{name}: {:?}",
            preview.blocked
        );
    }

    std::fs::write(
        &pack,
        build_zip(vec![
            ("dspack.json", marker_json(3)),
            ("manifest.json", profile_manifest_no_deps(5)),
            ("overrides/Readme.txt", b"first".to_vec()),
            ("home/profiles/web/README.txt", b"second".to_vec()),
        ]),
    )
    .unwrap();
    let preview = build_preview(&pack).unwrap();
    assert_eq!(preview.target_collisions.len(), 1);
    assert!(!preview.blocked.is_empty());
}

#[test]
fn community_pack_requires_exact_unambiguous_dependency_identities() {
    use serde_json::json;
    let root = tempfile::tempdir().unwrap();
    let pack = root.path().join("pin.dspack");
    let parse = |deps: serde_json::Value| {
        std::fs::write(
            &pack,
            build_zip(vec![
                ("dspack.json", marker_json(3)),
                ("manifest.json", json!({
                    "manifestVersion": 5, "type": "profile", "name": "demo", "version": "1.0.0",
                    "dshVersion": "0.1.7-rc.2", "bundles": ["dsh-wildmon"], "dependencies": deps,
                }).to_string().into_bytes()),
                // Upstream PackForge snapshots remain accepted/ignored.
                ("pnpm-lock.yaml", b"lockfileVersion: '9.0'".to_vec()),
            ]),
        )
        .unwrap();
        build_preview(&pack).unwrap()
    };

    let valid = parse(json!({
        "github:swaylq/dsh-wildmon": FULL_SHA,
        "@example/dsh-plugin": "1.2.3-rc.2",
    }));
    assert!(valid.blocked.is_empty(), "{:?}", valid.blocked);
    assert_eq!(valid.dependencies.len(), 2);
    assert!(valid.dependencies.iter().all(|p| p.pin_state == "full"));

    let range = parse(json!({"dsh-wildmon": "^1.2.3"}));
    assert!(range.dependencies.is_empty());
    assert!(range.blocked.iter().any(|v| v.contains("精确 SemVer")));

    let bad_name = parse(json!({"dsh theme": "1.2.3"}));
    assert!(bad_name.dependencies.is_empty());
    assert!(bad_name.blocked.iter().any(|v| v.contains("包名")));

    let duplicate = parse(json!({
        "dsh-wildmon": "1.2.3",
        "github:swaylq/dsh-wildmon": FULL_SHA,
    }));
    assert!(duplicate.blocked.iter().any(|v| v.contains("多个依赖坐标")));

    let bad_repo = parse(json!({"github:someone/demos/dsh-wildmon": FULL_SHA}));
    assert!(bad_repo.dependencies.is_empty());
    assert!(bad_repo.blocked.iter().any(|v| v.contains("owner/repo")));
}

#[tokio::test]
async fn community_pack_legacy_retry_with_npm_policy_does_not_modify_installed_copy() {
    let root = tempfile::tempdir().unwrap();
    let instance = root.path().join("instance");
    let profile = instance.join("dsh-home/profiles/web");
    std::fs::create_dir_all(&profile).unwrap();
    let marker = instance.join("phl-import.json");
    let marker_before = br#"{
        "format":"dspack","packSha256":"test","containerVersion":3,"manifestVersion":5,
        "bundles":[],"plannedDependencies":{},"dependenciesFailed":[],"stage":"needsDependencies"
    }"#;
    std::fs::write(&marker, marker_before).unwrap();
    let package = profile.join("package.json");
    std::fs::write(&package, br#"{"dependencies":{}}"#).unwrap();
    let policy = profile.join(".npmrc");
    std::fs::write(&policy, b"# inert fixture").unwrap();

    let failure = super::install::prepare_dependencies_for_test(root.path(), &instance, &|_| {})
        .await
        .unwrap_err();
    assert!(failure
        .iter()
        .any(|v| v.contains(".npmrc") && v.contains("未运行 npm")));
    assert_eq!(std::fs::read(&marker).unwrap(), marker_before);
    assert_eq!(std::fs::read(&package).unwrap(), br#"{"dependencies":{}}"#);
    assert_eq!(std::fs::read(&policy).unwrap(), b"# inert fixture");
}

#[tokio::test]
async fn community_pack_valid_pins_round_trip_without_fetching_dependencies() {
    use serde_json::json;
    let root = tempfile::tempdir().unwrap();
    let root = root.path();
    seed_version_marker(root, "0.1.7-rc.2");
    let pack = root.join("approved.dspack");
    std::fs::write(
        &pack,
        build_zip(vec![
            ("dspack.json", marker_json(3)),
            (
                "manifest.json",
                json!({
                    "manifestVersion": 5, "type": "profile", "name": "demo", "version": "1.0.0",
                    "dshVersion": "0.1.7-rc.2",
                    "bundles": ["dsh-wildmon", "@example/dsh-plugin"],
                    "dependencies": {
                        "github:swaylq/dsh-wildmon": FULL_SHA,
                        "@example/dsh-plugin": "1.2.3-rc.2",
                    },
                })
                .to_string()
                .into_bytes(),
            ),
            ("pnpm-lock.yaml", b"lockfileVersion: '9.0'".to_vec()),
            ("overrides/", Vec::new()),
            ("overrides/notes/", Vec::new()),
            ("overrides/notes/test.txt", b"portable text".to_vec()),
        ]),
    )
    .unwrap();

    let preview = build_preview(&pack).unwrap();
    assert!(preview.blocked.is_empty(), "{:?}", preview.blocked);
    let req = request_for(&pack, &preview, "validated-pack");
    assert!(!req.install_dependencies);
    let outcome = install_inner(
        root,
        &crate::instances::trial::tests::task(),
        &Arc::new(AtomicBool::new(false)),
        req,
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(outcome.readiness, "needsDependencies");
    assert_eq!(outcome.dependencies_installed, 0);
    let dir = crate::instances::instance_dir(root, "validated-pack").unwrap();
    let package: serde_json::Value = serde_json::from_slice(
        &std::fs::read(dir.join("dsh-home/profiles/web/package.json")).unwrap(),
    )
    .unwrap();
    let marker: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("phl-import.json")).unwrap()).unwrap();
    assert_eq!(
        package["dependencies"],
        json!({
            "dsh-wildmon": format!("github:swaylq/dsh-wildmon#{FULL_SHA}"),
            "@example/dsh-plugin": "1.2.3-rc.2",
        })
    );
    assert_eq!(marker["plannedDependencies"], package["dependencies"]);
    assert!(!dir.join("dsh-home/profiles/web/pnpm-lock.yaml").exists());
    assert_eq!(
        std::fs::read(dir.join("dsh-home/profiles/web/notes/test.txt")).unwrap(),
        b"portable text"
    );
}

#[tokio::test]
async fn community_pack_legacy_retry_refuses_unapproved_package_fields() {
    use serde_json::json;
    let root = tempfile::tempdir().unwrap();
    let instance = root.path().join("instance");
    let profile = instance.join("dsh-home/profiles/web");
    std::fs::create_dir_all(&profile).unwrap();
    let marker = instance.join("phl-import.json");
    let marker_before = serde_json::to_vec(&json!({
        "format":"dspack","packSha256":"test","containerVersion":3,"manifestVersion":5,
        "bundles":[],"plannedDependencies":{},"dependenciesFailed":[],"stage":"needsDependencies"
    }))
    .unwrap();
    std::fs::write(&marker, &marker_before).unwrap();
    let package = profile.join("package.json");
    let package_before = serde_json::to_vec(&json!({
        "name":"dsh-profile-legacy","private":true,
        "dependencies":{},"dsh":{"profile":{"bundles":[]}},
        "optionalDependencies":{}
    }))
    .unwrap();
    std::fs::write(&package, &package_before).unwrap();

    let failure = super::install::prepare_dependencies_for_test(root.path(), &instance, &|_| {})
        .await
        .unwrap_err();
    assert!(failure
        .iter()
        .any(|v| v.contains("字段") && v.contains("未运行 npm")));
    assert_eq!(std::fs::read(&marker).unwrap(), marker_before);
    assert_eq!(std::fs::read(&package).unwrap(), package_before);
}

#[test]
fn exact_npm_semver_respects_javascript_integer_bounds() {
    assert!(super::valid_npm_version_pin("1.0.0-rc.2"));
    assert!(super::valid_npm_version_pin("9007199254740991.0.0"));
    assert!(!super::valid_npm_version_pin("9007199254740992.0.0"));
    assert!(!super::valid_npm_version_pin("1.0.0-9007199254740992"));
}

#[test]
fn chosen_npm_runtime_is_locked_alongside_the_instance_binding() {
    use crate::resources::{Resource, ResourceLocks};
    let locks = ResourceLocks::default();
    let selected = Resource::Runtime("node-26".into());
    let expected = super::install::pack_resources("demo", "0.1.7-rc.2", "node-24", Some("node-26"));
    let busy = locks.acquire(&[selected]).unwrap();
    assert!(locks.acquire(&expected).is_err());
    drop(busy);

    let binding = Resource::Runtime("node-24".into());
    let busy = locks.acquire(&[binding]).unwrap();
    assert!(locks.acquire(&expected).is_err());
    let no_runner = super::install::pack_resources("demo", "0.1.7-rc.2", "node-24", None);
    assert!(locks.acquire(&no_runner).is_err());
    drop(busy);
}
