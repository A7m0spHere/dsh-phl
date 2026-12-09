use super::*;
use std::collections::HashMap;

/// A throwaway task handle for tests that call phase-reporting internals:
/// the row lives in a map nothing lists, so phase writes are discarded.
fn test_task() -> crate::resources::Task {
    crate::resources::Tasks::default()
        .begin(
            crate::resources::TaskInfo::new(
                "plugin-test".into(),
                "plugin-install",
                "test".into(),
                &[],
            ),
            None,
        )
        .unwrap()
}

fn temp_root(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("phl-plugin-install-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Commit-path tests carry dependency-free fixtures, so the env is never
/// consulted — a system-binding one is enough to satisfy the pipeline.
fn system_deps() -> DependencyEnv {
    DependencyEnv::new(std::path::Path::new(""), "node-system", None)
}

#[tokio::test]
async fn cleanup_warning_reports_a_committed_install_only_if_its_marker_is_present() {
    let work = tempfile::tempdir().unwrap();
    let marker = serde_json::json!({"registryId": "dsh-foo", "version": "2.0.0"});
    for (name, marker_present) in [("with-marker", true), ("missing-marker", false)] {
        let profile = work.path().join(name);
        let dest = profile.join("node_modules/dsh-foo");
        std::fs::create_dir_all(&dest).unwrap();
        if marker_present {
            std::fs::write(dest.join("phl-plugin.json"), marker.to_string()).unwrap();
        }
        begin_transaction(&profile, "dsh-foo").await.unwrap();
        mark_transaction_committed(&profile).await.unwrap();
        let obstruction = transaction_dir(&profile).join("unremoved-file");
        std::fs::write(&obstruction, b"fixture file preventing directory removal").unwrap();

        let result = clean_committed_install(&profile, &dest, &marker).await;
        if marker_present {
            assert!(result.unwrap().unwrap().contains("无法清理插件事务目录"));
            assert_eq!(
                std::fs::read_to_string(dest.join("phl-plugin.json")).unwrap(),
                marker.to_string()
            );
        } else {
            assert!(result.unwrap_err().contains("无法确认插件已落盘"));
        }
        assert!(obstruction.is_file());
    }
}

fn fixture(tag: &str, with_previous: bool) -> HashMap<&'static str, std::path::PathBuf> {
    let instance = temp_root(tag);
    let node_modules = instance.join("node_modules");
    std::fs::create_dir_all(&node_modules).unwrap();
    let dest = node_modules.join("dsh-foo");
    let backup = node_modules.join(".phl-old-dsh-foo");
    if with_previous {
        std::fs::create_dir_all(&backup).unwrap();
        std::fs::write(backup.join("old.js"), "old code").unwrap();
    }
    // The swap already happened: `dest` holds the new package.
    std::fs::create_dir_all(&dest).unwrap();
    std::fs::write(dest.join("new.js"), "new code").unwrap();
    HashMap::from([
        ("instance", instance),
        ("node_modules", node_modules),
        ("dest", dest),
        ("backup", backup),
    ])
}

#[tokio::test]
async fn commit_writes_record_registration_and_enabled_state() {
    let f = fixture("commit", false);
    // A real npm package ships package.json; the commit now installs its
    // dependency closure, so give the fixture one with no deps (the
    // self-contained skip path).
    std::fs::write(
        f["dest"].join("package.json"),
        r#"{"name":"dsh-foo","version":"1.2.3"}"#,
    )
    .unwrap();
    let marker = serde_json::json!({"version": "1.2.3"});
    commit_install(
        &f["dest"],
        &marker,
        &f["instance"],
        "dsh-foo",
        &test_task(),
        None,
        &system_deps(),
    )
    .await
    .unwrap();
    let written: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(f["dest"].join("phl-plugin.json")).unwrap())
            .unwrap();
    assert_eq!(written["version"], "1.2.3");
    let patch = std::fs::read_to_string(patch_path(&f["instance"])).unwrap();
    assert!(patch.contains("- id: dsh-foo"));
    assert!(!patch.contains("disabled: true"));

    commit_install_with_state(
        &f["dest"],
        &marker,
        &f["instance"],
        "dsh-foo",
        &test_task(),
        None,
        &system_deps(),
        false,
    )
    .await
    .unwrap();
    assert!(std::fs::read_to_string(patch_path(&f["instance"]))
        .unwrap()
        .contains("disabled: true"));
}

#[tokio::test]
async fn marker_write_failure_aborts_before_touching_cordis() {
    let f = fixture("marker-fail", false);
    // Deterministic failure on every platform: `phl-plugin.json` is a
    // directory, so writing it as a file must fail.
    std::fs::create_dir(f["dest"].join("phl-plugin.json")).unwrap();
    let err = commit_install(
        &f["dest"],
        &serde_json::json!({}),
        &f["instance"],
        "dsh-foo",
        &test_task(),
        None,
        &system_deps(),
    )
    .await
    .expect_err("commit must fail");
    assert!(err.contains("安装记录"), "unexpected error: {err}");
    // The commit aborts at the first step: the patch file is never created.
    assert!(!patch_path(&f["instance"]).exists());
}

#[tokio::test]
async fn rollback_restores_previous_package_and_old_state() {
    let f = fixture("rollback", true);
    let patch_before = b"- id: dsh-foo\n  name: dsh-foo\n  disabled: true\n";
    std::fs::write(patch_path(&f["instance"]), patch_before).unwrap();
    rollback_install(
        &f["instance"],
        &f["node_modules"],
        &f["dest"],
        &f["backup"],
        Some(patch_before),
        true,
    )
    .await
    .expect("rollback should fully restore the previous package");
    // The old package is back in place, byte-for-byte; the failed new
    // copy is gone; the backup no longer litters node_modules.
    assert_eq!(
        std::fs::read(f["dest"].join("old.js")).unwrap(),
        b"old code"
    );
    assert!(!f["dest"].join("new.js").exists());
    assert!(!f["backup"].exists());
    assert!(!f["node_modules"].join(".phl-reject").exists());
    // The pre-commit disabled state survives the failed install.
    let patch = std::fs::read_to_string(patch_path(&f["instance"])).unwrap();
    assert!(patch.contains("disabled: true"));
}

#[tokio::test]
async fn rollback_of_fresh_install_removes_new_package_and_patch() {
    let f = fixture("rollback-fresh", false);
    // A partial commit created the patch file after there was none before.
    std::fs::write(
        patch_path(&f["instance"]),
        "- id: dsh-foo\n  name: dsh-foo\n",
    )
    .unwrap();
    rollback_install(
        &f["instance"],
        &f["node_modules"],
        &f["dest"],
        &f["backup"],
        None,
        false,
    )
    .await
    .expect("fresh-install rollback should fully clean up");
    assert!(!f["dest"].exists());
    assert!(!patch_path(&f["instance"]).exists());
}

/* ------------------- interrupted-swap recovery (R2) ------------------- */

async fn transaction_fixture(tag: &str, previous: bool) -> std::path::PathBuf {
    let profile = temp_root(tag);
    let dest = profile.join("node_modules/dsh-foo");
    std::fs::create_dir_all(profile.join("node_modules")).unwrap();
    if previous {
        std::fs::create_dir_all(&dest).unwrap();
        std::fs::write(dest.join("old.js"), "complete old package").unwrap();
        register_cordis_patch(&profile, "dsh-foo", Some(true))
            .await
            .unwrap();
    }
    begin_transaction(&profile, "dsh-foo").await.unwrap();
    profile
}

fn simulate_landing(profile: &Path, previous: bool) {
    let dest = profile.join("node_modules/dsh-foo");
    if previous {
        std::fs::rename(&dest, transaction_dir(profile).join("backup")).unwrap();
    }
    std::fs::create_dir_all(&dest).unwrap();
    std::fs::write(dest.join("new.js"), "new package").unwrap();
}

#[tokio::test]
async fn transaction_every_precommit_cut_restores_old_package_and_disabled_state() {
    // 0: journal only; 1: old renamed; 2: new landed; 3: early marker;
    // 4: Cordis was enabled but final commit was not durably recorded.
    for cut in 0..=4 {
        let profile = transaction_fixture(&format!("txn-cut-{cut}"), true).await;
        let dest = profile.join("node_modules/dsh-foo");
        if cut >= 1 {
            std::fs::rename(&dest, transaction_dir(&profile).join("backup")).unwrap();
        }
        if cut >= 2 {
            std::fs::create_dir_all(&dest).unwrap();
            std::fs::write(dest.join("new.js"), "incomplete dependencies").unwrap();
        }
        if cut >= 3 {
            std::fs::write(dest.join("phl-plugin.json"), r#"{"version":"2.0.0"}"#).unwrap();
        }
        if cut >= 4 {
            set_plugin_disabled(&profile, "dsh-foo", false)
                .await
                .unwrap();
        }
        // Another plugin edited while PHL was stopped must survive.
        register_cordis_patch(&profile, "unrelated", Some(true))
            .await
            .unwrap();
        recover_profile_transaction(&profile).await.unwrap();
        recover_profile_transaction(&profile).await.unwrap();
        assert!(dest.join("old.js").exists(), "cut {cut}");
        assert!(!dest.join("new.js").exists(), "cut {cut}");
        assert_eq!(
            plugin_registration_state(&profile, "dsh-foo")
                .await
                .unwrap(),
            Some(true)
        );
        assert_eq!(
            plugin_registration_state(&profile, "unrelated")
                .await
                .unwrap(),
            Some(true)
        );
        assert!(!transaction_dir(&profile).exists());
        std::fs::remove_dir_all(profile).unwrap();
    }
}

#[tokio::test]
async fn transaction_recovery_crash_after_old_restore_is_idempotent() {
    let profile = transaction_fixture("txn-rollback-cut", true).await;
    simulate_landing(&profile, true);
    set_plugin_disabled(&profile, "dsh-foo", false)
        .await
        .unwrap();
    let mut transaction = read_transaction(&profile).await.unwrap();
    transaction.phase = TransactionPhase::RollingBack;
    save_transaction(&profile, &transaction).await.unwrap();
    let dir = transaction_dir(&profile);
    let dest = profile.join("node_modules/dsh-foo");
    std::fs::rename(&dest, dir.join("reject")).unwrap();
    std::fs::rename(dir.join("backup"), &dest).unwrap();
    // Re-enter after the old package was restored, but before patch restore.
    recover_profile_transaction(&profile).await.unwrap();
    assert!(dest.join("old.js").exists());
    assert!(!dest.join("new.js").exists());
    assert_eq!(
        plugin_registration_state(&profile, "dsh-foo")
            .await
            .unwrap(),
        Some(true)
    );
    assert!(!dir.exists());
    std::fs::remove_dir_all(profile).unwrap();
}

#[tokio::test]
async fn transaction_only_final_commit_retires_old_backup() {
    let profile = transaction_fixture("txn-committed", true).await;
    simulate_landing(&profile, true);
    let dest = profile.join("node_modules/dsh-foo");
    std::fs::write(
        dest.join("package.json"),
        r#"{"name":"dsh-foo","version":"2.0.0"}"#,
    )
    .unwrap();
    commit_install(
        &dest,
        &serde_json::json!({"version":"2.0.0"}),
        &profile,
        "dsh-foo",
        &test_task(),
        None,
        &system_deps(),
    )
    .await
    .unwrap();
    mark_transaction_committed(&profile).await.unwrap();
    recover_profile_transaction(&profile).await.unwrap();
    assert!(dest.join("new.js").exists());
    assert!(!dest.join("old.js").exists());
    assert_eq!(
        plugin_registration_state(&profile, "dsh-foo")
            .await
            .unwrap(),
        Some(false)
    );
    assert!(!transaction_dir(&profile).exists());
    std::fs::remove_dir_all(profile).unwrap();
}

#[tokio::test]
async fn transaction_failed_fresh_install_removes_only_its_registration() {
    let profile = transaction_fixture("txn-fresh", false).await;
    simulate_landing(&profile, false);
    register_cordis_patch(&profile, "dsh-foo", None)
        .await
        .unwrap();
    register_cordis_patch(&profile, "unrelated", Some(true))
        .await
        .unwrap();
    recover_profile_transaction(&profile).await.unwrap();
    assert!(!profile.join("node_modules/dsh-foo").exists());
    assert_eq!(
        plugin_registration_state(&profile, "dsh-foo")
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        plugin_registration_state(&profile, "unrelated")
            .await
            .unwrap(),
        Some(true)
    );
    std::fs::remove_dir_all(profile).unwrap();
}

#[tokio::test]
async fn transaction_patch_restore_failure_retains_journal_and_restored_old_package() {
    let profile = transaction_fixture("txn-patch-failure", true).await;
    simulate_landing(&profile, true);
    std::fs::remove_file(patch_path(&profile)).unwrap();
    std::fs::create_dir(patch_path(&profile)).unwrap();
    assert!(recover_profile_transaction(&profile).await.is_err());
    assert!(profile.join("node_modules/dsh-foo/old.js").exists());
    assert_eq!(
        read_transaction(&profile).await.unwrap().phase,
        TransactionPhase::RollingBack
    );
    std::fs::remove_dir(patch_path(&profile)).unwrap();
    recover_profile_transaction(&profile).await.unwrap();
    assert_eq!(
        plugin_registration_state(&profile, "dsh-foo")
            .await
            .unwrap(),
        Some(true)
    );
    std::fs::remove_dir_all(profile).unwrap();
}

#[tokio::test]
async fn transaction_committed_cleanup_interruption_never_rolls_back_new_package() {
    let profile = transaction_fixture("txn-cleanup-cut", true).await;
    simulate_landing(&profile, true);
    mark_transaction_committed(&profile).await.unwrap();
    // A hard exit after backup cleanup but before journal removal.
    std::fs::remove_dir_all(transaction_dir(&profile).join("backup")).unwrap();
    recover_profile_transaction(&profile).await.unwrap();
    assert!(profile.join("node_modules/dsh-foo/new.js").exists());
    assert!(!transaction_dir(&profile).exists());
    std::fs::remove_dir_all(profile).unwrap();
}

#[tokio::test]
async fn legacy_backup_without_identity_is_preserved_and_blocks_mutation() {
    let f = fixture("legacy-unknown", true);
    assert!(recover_profile_transaction(&f["instance"]).await.is_err());
    assert!(f["backup"].join("old.js").exists());
    assert!(f["dest"].join("new.js").exists());
}

/// The crash window this recovery exists for: the old copy was renamed to
/// `.phl-old-*` and the process died before the new package landed. The
/// retry must move the OLD copy back — the pre-fix code deleted the
/// backup here, and a then-failing install left no copy of the plugin.
#[tokio::test]
async fn interrupted_swap_restores_the_old_copy_when_dest_is_gone() {
    // `true`: the old package sits in the backup. Then `dest` disappears
    // — the state a crash between the two renames of the swap leaves.
    let f = fixture("recover-missing", true);
    std::fs::remove_dir_all(&f["dest"]).unwrap();
    recover_interrupted_swap(&f["node_modules"], &f["dest"], &f["backup"])
        .await
        .unwrap();
    assert_eq!(
        std::fs::read(f["dest"].join("old.js")).unwrap(),
        b"old code",
        "the old package is back at its real path"
    );
    assert!(!f["backup"].exists(), "restored by rename, not deleted");
}

/// The new package landed but never committed (no marker): the backup is
/// the only trustworthy copy — restore it, and the uncommitted landing is
/// discarded only once the restore has succeeded.
#[tokio::test]
async fn uncommitted_landing_restores_the_old_copy_then_rejects_the_new() {
    let f = fixture("recover-uncommitted", true);
    recover_interrupted_swap(&f["node_modules"], &f["dest"], &f["backup"])
        .await
        .unwrap();
    assert_eq!(
        std::fs::read(f["dest"].join("old.js")).unwrap(),
        b"old code"
    );
    assert!(
        !f["dest"].join("new.js").exists(),
        "the uncommitted copy is gone"
    );
    assert!(!f["backup"].exists());
    assert!(
        !f["node_modules"].join(".phl-interrupted").exists(),
        "the reject is discarded only after the restore"
    );
}

/// The legacy marker was written before dependencies and Cordis, so even
/// a valid marker cannot authorize discarding the only complete old copy.
#[tokio::test]
async fn legacy_marker_does_not_prove_commit_or_retire_backup() {
    let f = fixture("recover-committed", true);
    std::fs::write(f["dest"].join("phl-plugin.json"), r#"{"version":"2.0.0"}"#).unwrap();
    recover_interrupted_swap(&f["node_modules"], &f["dest"], &f["backup"])
        .await
        .unwrap();
    assert!(
        f["dest"].join("old.js").exists(),
        "an early marker cannot prove dependency and Cordis commit"
    );
    assert!(!f["dest"].join("new.js").exists());
}

/// A torn marker is NOT a commit — half-written JSON reads as
/// uncommitted, and the old copy wins until the retry commits cleanly.
#[tokio::test]
async fn a_torn_marker_does_not_count_as_committed() {
    let f = fixture("recover-torn", true);
    std::fs::write(f["dest"].join("phl-plugin.json"), b"{\"version\":\"2").unwrap();
    recover_interrupted_swap(&f["node_modules"], &f["dest"], &f["backup"])
        .await
        .unwrap();
    assert!(f["dest"].join("old.js").exists());
    assert!(!f["dest"].join("new.js").exists());
}

/// No residue at all: recovery is inert, the normal swap applies.
#[tokio::test]
async fn no_backup_leaves_nothing_to_recover() {
    let f = fixture("recover-none", false);
    recover_interrupted_swap(&f["node_modules"], &f["dest"], &f["backup"])
        .await
        .unwrap();
    assert!(f["dest"].join("new.js").exists());
}

/// A writable directory on a volume *other* than `%TEMP%`, or `None` on a
/// single-volume machine (then the cross-device rename cannot be proven
/// and the test skips — same convention as the storage undo tests).
fn other_volume_dir(tag: &str) -> Option<std::path::PathBuf> {
    let temp = std::env::temp_dir();
    let temp_prefix = temp.components().next()?;
    for letter in b'C'..=b'Z' {
        let root = std::path::PathBuf::from(format!("{}:\\", letter as char));
        if !root.is_dir() || root.components().next() == Some(temp_prefix) {
            continue;
        }
        let probe = root.join(format!("phl-plugin-{tag}-{}", std::process::id()));
        if std::fs::create_dir_all(&probe).is_ok() {
            return Some(probe);
        }
    }
    None
}

/// The failure path of the restore itself: recovery never trades the only
/// old copy for an error. The backup lives on a different volume, so the
/// `dest` landing rename fails exactly as it would for a wedged disk
/// (EXDEV / ERROR_NOT_SAME_DEVICE) — the old copy must survive untouched.
#[tokio::test]
async fn a_blocked_restore_keeps_the_backup_and_reports() {
    let f = fixture("recover-xdev", true);
    std::fs::remove_dir_all(&f["dest"]).unwrap();
    let Some(other) = other_volume_dir("xdev") else {
        eprintln!("[phl] 只有一个卷，跳过跨卷恢复失败测试");
        return;
    };
    // Precondition stated, not assumed: a rename must genuinely fail
    // between these two roots, otherwise the injection proves nothing.
    let probe_src = f["node_modules"].join("xdev-probe");
    std::fs::write(&probe_src, b"x").unwrap();
    if std::fs::rename(&probe_src, other.join("xdev-probe")).is_ok() {
        let _ = std::fs::rename(other.join("xdev-probe"), &probe_src);
        let _ = std::fs::remove_file(&probe_src);
        let _ = std::fs::remove_dir_all(&other);
        eprintln!("[phl] 两个根之间可以重命名，跳过跨卷恢复失败测试");
        return;
    }
    let _ = std::fs::remove_file(&probe_src);

    let far_backup = other.join("dsh-far-backup");
    std::fs::create_dir_all(&far_backup).unwrap();
    std::fs::write(far_backup.join("old.js"), "old code").unwrap();
    std::fs::remove_dir_all(&f["backup"]).unwrap();

    let err = recover_interrupted_swap(&f["node_modules"], &f["dest"], &far_backup)
        .await
        .unwrap_err();
    assert!(err.contains("放回"), "{err}");
    assert!(
        far_backup.join("old.js").exists(),
        "the only copy of the old plugin survives the failed restore"
    );
    let _ = std::fs::remove_dir_all(&other);
}

#[tokio::test]
async fn rollback_keeps_backup_when_restore_fails() {
    // Simulate the backup directory being unrecoverable: it was already
    // deleted by an outside hand. The old package must NOT be destroyed
    // and the backup path must not be reported as consumed.
    let f = fixture("rollback-keep", true);
    std::fs::remove_dir_all(&f["backup"]).unwrap();
    rollback_install(
        &f["instance"],
        &f["node_modules"],
        &f["dest"],
        &f["backup"],
        None,
        true,
    )
    .await
    .expect_err("a lost backup must be reported, not papered over");
    // dest holds the new copy again (rename aside -> rename backup fails
    // -> rename aside back), nothing is silently deleted.
    assert!(f["dest"].join("new.js").exists());
}
