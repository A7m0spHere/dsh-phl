//! The install pipeline: download into the instance cache, verify, extract
//! to staging, swap with rollback, write the install marker, register in
//! cordis.patch.yml. Plus the enable/uninstall lifecycle commands.

use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use base64::Engine;
use tauri::ipc::Channel;
use tauri::State;

#[cfg(test)]
use super::cordis::patch_path;
use super::cordis::{
    plugin_registration_state, register_cordis_patch, restore_plugin_registration_state,
    set_plugin_disabled,
};
use super::deps::{install_plugin_dependencies, DependencyEnv};
use super::resolve::{registry_id_of, resolve_source, sanitize_pkg_path};
use super::{
    cancelled, compute_trust, sanitize_cache_name, source_kind, PluginInstallOutcome,
    PluginProgressEvent, PluginSourceWire,
};
use crate::launch::{ensure_launch_available, probe_process, Processes, Registry};
use crate::paths::PhlState;
use crate::resources::{guarded, Resource, ResourceLocks, Tasks};
use crate::versions::{download, extract, now_iso, verify_integrity, Transfers};

/* ------------------------------ install ------------------------------ */

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn install_plugin(
    transfers: State<'_, Transfers>,
    locks: State<'_, ResourceLocks>,
    tasks: State<'_, Tasks>,
    phl: State<'_, PhlState>,
    processes: State<'_, Processes>,
    registry: State<'_, Registry>,
    transfer_id: String,
    plugin_id: String,
    source: PluginSourceWire,
    version: Option<String>,
    expected_installed_version: Option<String>,
    registry_base: String,
    instance_id: String,
    on_progress: Channel<PluginProgressEvent>,
) -> Result<PluginInstallOutcome, String> {
    let instance_id = crate::paths::sanitize_segment(&instance_id, "实例 id")?;
    let title = match &expected_installed_version {
        Some(_) => format!("更新实例 {instance_id} 的插件 {plugin_id}"),
        None => format!("安装插件 {plugin_id}"),
    };
    let flag = transfers.take(&transfer_id);
    let result = guarded(
        transfer_id.clone(),
        "plugin-install",
        title,
        vec![Resource::Instance(instance_id.clone())],
        Some(flag.clone()),
        &locks,
        &tasks,
        |task| async move {
            let root = phl.root();
            let instance_dir = crate::instances::instance_dir(&root, &instance_id)?;
            let profile =
                crate::instances::writable_profile_dir(&root, &instance_id, "安装插件到").await?;
            let manifest =
                crate::instances::manifest::load_manifest(&instance_dir, &instance_id).await?;
            let deps = DependencyEnv::new(&root, &manifest.runtime_id, Some(&registry_base));
            let dsh = crate::plugins::engines::bare_dsh_version(&manifest.version_id);
            let enabled = if let Some(expected) = expected_installed_version.as_deref() {
                // This guard shares the launch lock for the entire install. An
                // instance started after the snapshot was taken must stay untouched.
                ensure_launch_available(&processes, &registry, &instance_id, probe_process)?;
                super::matrix::ensure_launch_ready(&root, &instance_id).await?;
                if crate::instances::snapshot::has_pending_restore(&instance_dir).await? {
                    return Err("实例有待恢复的快照还原，请先完成恢复".into());
                }
                super::matrix::prepare_stable_update(
                    &profile,
                    &source,
                    expected,
                    version.as_deref(),
                )
                .await?
            } else {
                // Recover before contacting the registry, including when offline.
                recover_profile_transaction(&profile).await?;
                true
            };
            let result = run_plugin_install(
                &flag,
                &task,
                &plugin_id,
                &source,
                version.as_deref(),
                &registry_base,
                &profile,
                &deps,
                dsh,
                enabled,
                expected_installed_version.is_some(),
                &on_progress,
            )
            .await;
            if result.is_ok() {
                crate::instances::invalidate_disk_usage(&profile);
            }
            result
        },
    )
    .await;
    transfers.release(&transfer_id);
    result
}

#[allow(clippy::too_many_arguments)]
async fn run_plugin_install(
    flag: &Arc<AtomicBool>,
    task: &crate::resources::Task,
    plugin_id: &str,
    source: &PluginSourceWire,
    requested_version: Option<&str>,
    registry_base: &str,
    instance_root: &Path,
    deps: &DependencyEnv,
    dsh: Option<semver::Version>,
    enabled: bool,
    stable_update: bool,
    on_progress: &Channel<PluginProgressEvent>,
) -> Result<PluginInstallOutcome, String> {
    if instance_root.as_os_str().is_empty() {
        return Err("实例目录未设置".into());
    }
    let registry_id = registry_id_of(source);
    let registry_id = sanitize_pkg_path(&registry_id)?;

    task.set_phase("resolving");
    let resolved = resolve_source(source, requested_version, registry_base, on_progress).await?;
    if cancelled(flag) {
        return Err("cancelled".into());
    }

    // Stream the tarball into the shared cache dir, hashing as we go.
    let cache_dir = instance_root.join(".phl-cache");
    tokio::fs::create_dir_all(&cache_dir)
        .await
        .map_err(|e| format!("无法创建缓存目录: {e}"))?;
    let part_path = cache_dir.join(format!("{}.part", sanitize_cache_name(&registry_id)));
    task.set_phase("downloading");
    let downloaded = download(
        flag,
        &resolved.url,
        &part_path,
        None,
        &|progress, bytes_done, bytes_per_sec| {
            let _ = on_progress.send(PluginProgressEvent::Downloading {
                progress,
                bytes_done,
                bytes_per_sec,
            });
        },
    )
    .await;

    let downloaded = match downloaded {
        Ok(d) => d,
        Err(e) => {
            // A cancellation keeps the partial `.part` *and* its `.resume`
            // sidecar (download's contract): the next attempt resumes with a
            // range request, bound to the same entity. Anything else is
            // fatal or exhausted: both halves go together.
            if e != "cancelled" {
                let _ = tokio::fs::remove_file(&part_path).await;
                let _ = tokio::fs::remove_file(crate::versions::sidecar_path_of(&part_path)).await;
            }
            return Err(e);
        }
    };

    task.set_phase("verifying");
    let _ = on_progress.send(PluginProgressEvent::Verifying);
    if let Err(e) = verify_integrity(&downloaded.sha512, resolved.integrity.as_deref()) {
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err(e);
    }
    if cancelled(flag) {
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err("cancelled".into());
    }

    // Unpack into a staging dir, then move into node_modules/<registry_id>.
    let node_modules = instance_root.join("node_modules");
    let staging = node_modules.join(format!(".phl-tmp-{}", sanitize_cache_name(&registry_id)));
    let dest = node_modules.join(&registry_id);
    let _ = tokio::fs::remove_dir_all(&staging).await;

    task.set_phase("extracting");
    let staged = async {
        extract(
            &part_path,
            &staging,
            &|progress| {
                let _ = on_progress.send(PluginProgressEvent::Installing { progress });
            },
            flag,
        )
        .await?;
        if !staging.exists() {
            return Err("压缩包内没有预期的 package/ 前缀".into());
        }
        let engine_range = super::engines::package_engine_range(&staging).await;
        let (verdict, reason) = super::engines::evaluate(engine_range.as_deref(), dsh.as_ref());
        if cancelled(flag) {
            return Err("cancelled".into());
        }
        if stable_update && verdict == super::engines::EngineVerdict::Incompatible {
            return Err(format!(
                "目标版本 {} 与实例的 DSH 不兼容。{reason}",
                resolved.version
            ));
        }
        Ok((engine_range, verdict, reason))
    }
    .await;
    let (engine_range, engine_verdict, engine_reason) = match staged {
        Ok(compat) => compat,
        Err(error) => {
            let _ = tokio::fs::remove_dir_all(&staging).await;
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(error);
        }
    };

    let install_result = async {
        if let Some(parent) = dest.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| format!("无法创建插件目录: {e}"))?;
        }
        begin_transaction(instance_root, &registry_id).await?;
        let backup = transaction_dir(instance_root).join("backup");
        if dest.exists() {
            tokio::fs::rename(&dest, &backup)
                .await
                .map_err(|e| format!("无法备份旧插件: {e}"))?;
        }
        tokio::fs::rename(&staging, &dest)
            .await
            .map_err(|e| format!("无法放置插件目录: {e}"))
    }
    .await;
    let _ = tokio::fs::remove_dir_all(&staging).await;
    if let Err(e) = install_result {
        let recovery = recover_profile_transaction(instance_root).await;
        return Err(match recovery {
            Ok(()) => e,
            Err(r) => format!("{e}；恢复未完成: {r}"),
        });
    }

    let trust = compute_trust(source, &resolved);
    if trust == "unverified" {
        eprintln!(
            "[phl] 插件 {plugin_id} 来自未固定来源（{}），无法校验内容一致性",
            source_kind(source)
        );
    }
    // npm spells integrity `sha512-<base64>`; the digest computed over the
    // downloaded bytes is recorded in the same shape, so any future
    // re-verification can compare against what actually landed.
    let actual = format!(
        "sha512-{}",
        base64::engine::general_purpose::STANDARD.encode(&downloaded.sha512)
    );
    let marker = serde_json::json!({
        "installedAt": now_iso(),
        // The catalog id (`owner/repo`) is *not* the registry id (npm package
        // name), and the instance's plugin list is keyed by the former. Record
        // it so the install can be read back off disk without guessing.
        "pluginId": plugin_id,
        "version": resolved.version,
        "kind": source_kind(source),
        "registryId": registry_id,
        "source": source,
        // The commit a GitHub install was pinned to; absent for HEAD installs.
        "ref": resolved.commit,
        "integrity": resolved.integrity.unwrap_or_default(),
        "actualIntegrity": actual,
        "trust": trust,
        "bytes": downloaded.bytes,
    });

    // ---- commit -------------------------------------------------------
    // The swap above already moved the new package into place. From here
    // cancellation is deliberately *not* a valid outcome any more: the only
    // acceptable endings are "new install fully committed" or "old install
    // fully restored", so the cancel flag is never consulted again. The
    // backup and the pre-commit patch file are kept until every step below
    // has succeeded; a failure rolls both back.
    task.set_phase("committing");
    let commit_result = async {
        commit_install_with_state(
            dest.as_path(),
            &marker,
            instance_root,
            &registry_id,
            task,
            Some(on_progress),
            deps,
            enabled,
        )
        .await?;
        mark_transaction_committed(instance_root).await
    }
    .await;
    if let Err(e) = commit_result {
        let recovery = recover_profile_transaction(instance_root)
            .await
            .map(|()| "已恢复原来的插件".to_string())
            .unwrap_or_else(|_| {
                format!(
                    "恢复未完成，旧版本保留在 {}，请重试或手动处理",
                    transaction_dir(instance_root).display()
                )
            });
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err(format!("安装提交失败，{recovery}：{e}"));
    }
    let cleanup = clean_committed_install(instance_root, &dest, &marker).await;
    let _ = tokio::fs::remove_file(&part_path).await;
    let cleanup_warning = cleanup?;

    Ok(PluginInstallOutcome {
        version: resolved.version.clone(),
        engine_compat: super::engines::PluginEngineCompat {
            plugin_id: plugin_id.to_string(),
            registry_id: registry_id.clone(),
            installed_version: resolved.version,
            engine_range,
            verdict: engine_verdict.as_str().to_string(),
            reason: engine_reason,
        },
        registry_id,
        enabled,
        trust: trust.to_string(),
        cleanup_warning,
    })
}

async fn clean_committed_install(
    profile: &Path,
    dest: &Path,
    marker: &serde_json::Value,
) -> Result<Option<String>, String> {
    let Err(error) = recover_profile_transaction(profile).await else {
        return Ok(None);
    };
    // The commit is durable. A cleanup error can leave the new package intact,
    // but recovery may also have found it missing. Check the installed marker
    // before the caller reports a successful install with a cleanup warning.
    let installed = tokio::fs::read(dest.join("phl-plugin.json")).await;
    if matches!(installed, Ok(bytes) if bytes == marker.to_string().as_bytes()) {
        return Ok(Some(error));
    }
    Err(format!("无法确认插件已落盘。{error}"))
}

/// Everything that turns the swapped-in directory into a fully installed
/// plugin: the on-disk record, the cordis registration, and the enabled
/// flag. Any step failing aborts the commit — the caller rolls back to the
/// backup so the instance never sees a half-installed plugin.
///
/// Exposed to the crate because pack install reuses *this* primitive (not a
/// second protocol) to turn an embedded plugin that unpack dropped into
/// `node_modules/` into a fully registered one (§R3): writing the PHL install
/// marker and the Cordis registration have exactly one implementation.
pub(crate) async fn commit_install(
    dest: &Path,
    marker: &serde_json::Value,
    instance_root: &Path,
    registry_id: &str,
    task: &crate::resources::Task,
    on_event: Option<&Channel<PluginProgressEvent>>,
    deps: &DependencyEnv,
) -> Result<(), String> {
    commit_install_with_state(
        dest,
        marker,
        instance_root,
        registry_id,
        task,
        on_event,
        deps,
        true,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn commit_install_with_state(
    dest: &Path,
    marker: &serde_json::Value,
    instance_root: &Path,
    registry_id: &str,
    task: &crate::resources::Task,
    on_event: Option<&Channel<PluginProgressEvent>>,
    deps: &DependencyEnv,
    enabled: bool,
) -> Result<(), String> {
    tokio::fs::write(dest.join("phl-plugin.json"), marker.to_string())
        .await
        .map_err(|e| format!("无法写入安装记录: {e}"))?;

    // pnpm can take minutes here and has no machine-readable progress
    // without a TTY — name the phase on the task row AND push the card to an
    // indeterminate stage, instead of both sitting at a fake "100% installing".
    task.set_phase("installing-deps");
    if let Some(ch) = on_event {
        let _ = ch.send(PluginProgressEvent::InstallingDeps);
    }
    install_plugin_dependencies(dest, deps)
        .await
        .map_err(|e| format!("安装插件依赖失败: {e}"))?;
    task.set_phase("committing");
    if let Some(ch) = on_event {
        let _ = ch.send(PluginProgressEvent::Committing);
    }

    register_cordis_patch(instance_root, registry_id, None)
        .await
        .map_err(|e| format!("注册 cordis.patch.yml 失败: {e}"))?;

    // An existing block survives registration. Set the intended state within
    // the same transaction as the marker and dependencies.
    set_plugin_disabled(instance_root, registry_id, !enabled)
        .await
        .map_err(|e| format!("更新 cordis.patch.yml 失败: {e}"))?;

    Ok(())
}

/// Undo the swap and the patch file after a failed commit, so the previous
/// plugin (or a clean pre-install state) is what remains on disk. Each step
/// is attempted even when the previous one failed; if the backup could not
/// be restored, it is left in place rather than deleted — a recoverable
/// `.phl-old-*` directory beats a silently lost previous version.
#[cfg(test)]
async fn rollback_install(
    instance_root: &Path,
    node_modules: &Path,
    dest: &Path,
    backup: &Path,
    patch_before: Option<&[u8]>,
    had_previous: bool,
) -> Result<(), String> {
    let outcome = if had_previous {
        let aside = node_modules.join(".phl-reject");
        let _ = tokio::fs::remove_dir_all(&aside).await;
        if tokio::fs::rename(dest, &aside).await.is_ok() {
            if tokio::fs::rename(backup, dest).await.is_ok() {
                let _ = tokio::fs::remove_dir_all(&aside).await;
                Ok(())
            } else {
                // Could not restore the backup — put the new copy back so at
                // least *something* loads, and leave the backup untouched.
                let _ = tokio::fs::rename(&aside, dest).await;
                Err("无法放回旧版本目录".to_string())
            }
        } else {
            Err("无法移开新版本目录".to_string())
        }
    } else {
        match tokio::fs::remove_dir_all(dest).await {
            Ok(()) => Ok(()),
            Err(e) => Err(format!("无法移除未提交的新版本目录: {e}")),
        }
    };
    match patch_before {
        Some(bytes) => {
            let _ = tokio::fs::write(patch_path(instance_root), bytes).await;
        }
        // No patch file existed before; a partial commit may have created one.
        None => {
            let _ = tokio::fs::remove_file(patch_path(instance_root)).await;
        }
    }
    outcome
}

const TRANSACTION_DIR: &str = ".phl-plugin-txn";

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, PartialEq)]
enum TransactionPhase {
    Prepared,
    RollingBack,
    Committed,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
struct PluginTransaction {
    version: u32,
    registry_id: String,
    had_previous: bool,
    /// None = not registered; Some(true) = registered and disabled.
    registration_before: Option<bool>,
    phase: TransactionPhase,
}

fn transaction_dir(profile: &Path) -> std::path::PathBuf {
    profile.join(TRANSACTION_DIR)
}

async fn save_transaction(profile: &Path, transaction: &PluginTransaction) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;
    let dir = transaction_dir(profile);
    let tmp = dir.join("journal.json.tmp");
    let bytes = serde_json::to_vec(transaction).map_err(|e| e.to_string())?;
    let mut file = tokio::fs::File::create(&tmp)
        .await
        .map_err(|e| e.to_string())?;
    file.write_all(&bytes).await.map_err(|e| e.to_string())?;
    file.sync_all().await.map_err(|e| e.to_string())?;
    drop(file);
    tokio::fs::rename(&tmp, dir.join("journal.json"))
        .await
        .map_err(|e| format!("无法保存插件事务: {e}"))
}

async fn read_transaction(profile: &Path) -> Result<PluginTransaction, String> {
    let raw = tokio::fs::read(transaction_dir(profile).join("journal.json"))
        .await
        .map_err(|e| format!("无法读取插件事务，已保留备份: {e}"))?;
    let transaction: PluginTransaction =
        serde_json::from_slice(&raw).map_err(|e| format!("插件事务损坏，已保留备份: {e}"))?;
    if transaction.version != 1 || sanitize_pkg_path(&transaction.registry_id).is_err() {
        return Err("不支持的插件事务，已保留备份".into());
    }
    Ok(transaction)
}

/// Read-only residue probe for the plugin health check (issue #9): does this
/// profile carry an unfinished install transaction, and can the EXISTING
/// recovery entry actually read it? Three states on purpose:
///
/// * `None` — no journal, nothing to do;
/// * `Recoverable(id)` — the journal parses and validates, so
///   `recover_profile_transaction` (the repair the health check offers) will
///   accept it;
/// * `Unreadable` — a journal file exists that this build refuses (unknown
///   version, corrupt, path-unsafe id): the health check must surface this
///   as its OWN finding with a keep-the-scene suggestion instead of offering
///   a repair button that is guaranteed to fail.
///
/// Deliberately does NOT recover: 修复由用户明确选择。
pub(crate) enum TransactionResidue {
    None,
    Recoverable(String),
    Unreadable,
}

pub(crate) async fn transaction_residue(profile: &Path) -> TransactionResidue {
    if tokio::fs::metadata(transaction_dir(profile).join("journal.json"))
        .await
        .is_err()
    {
        return TransactionResidue::None;
    }
    match read_transaction(profile).await {
        Ok(t) => TransactionResidue::Recoverable(t.registry_id),
        Err(_) => TransactionResidue::Unreadable,
    }
}

async fn begin_transaction(profile: &Path, registry_id: &str) -> Result<(), String> {
    let registration_before = plugin_registration_state(profile, registry_id).await?;
    let dir = transaction_dir(profile);
    tokio::fs::create_dir(&dir)
        .await
        .map_err(|e| format!("无法创建插件事务目录: {e}"))?;
    let transaction = PluginTransaction {
        version: 1,
        registry_id: registry_id.to_owned(),
        had_previous: profile.join("node_modules").join(registry_id).exists(),
        registration_before,
        phase: TransactionPhase::Prepared,
    };
    // No package or patch mutation is permitted before this save succeeds.
    save_transaction(profile, &transaction).await
}

async fn mark_transaction_committed(profile: &Path) -> Result<(), String> {
    let mut transaction = read_transaction(profile).await?;
    transaction.phase = TransactionPhase::Committed;
    save_transaction(profile, &transaction).await
}

async fn remove_tree_if_present(path: &Path) -> Result<(), String> {
    match tokio::fs::remove_dir_all(path).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("无法清理 {}，恢复记录已保留: {e}", path.display())),
    }
}

async fn finish_transaction(profile: &Path) -> Result<(), String> {
    let dir = transaction_dir(profile);
    // The journal is deleted last. Interrupted cleanup can never leave the
    // only backup with no record explaining who owns it and whether committed.
    remove_tree_if_present(&dir.join("backup")).await?;
    remove_tree_if_present(&dir.join("reject")).await?;
    match tokio::fs::remove_file(dir.join("journal.json.tmp")).await {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    tokio::fs::remove_file(dir.join("journal.json"))
        .await
        .map_err(|e| e.to_string())?;
    tokio::fs::remove_dir(&dir)
        .await
        .map_err(|e| format!("无法清理插件事务目录 {}。{e}", dir.display()))
}

/// Must run under the instance resource lock, before any plugin mutation.
/// Recovery touches only this plugin's registration/disabled flag; another
/// plugin's settings, including edits made while PHL was stopped, survive.
pub(crate) async fn recover_profile_transaction(profile: &Path) -> Result<(), String> {
    let dir = transaction_dir(profile);
    if dir.exists() {
        crate::paths::ensure_under_root(profile, &dir)?;
        if !dir.join("journal.json").exists() {
            // A crash before the first journal commit cannot have moved a
            // package. Likewise final cleanup may have removed only journal.
            if dir.join("backup").exists() || dir.join("reject").exists() {
                return Err(format!(
                    "插件事务缺少记录，已保留 {}，请手动恢复",
                    dir.display()
                ));
            }
            remove_tree_if_present(&dir).await?;
        } else {
            let mut transaction = read_transaction(profile).await?;
            let nm = profile.join("node_modules");
            let dest = nm.join(&transaction.registry_id);
            crate::paths::ensure_under_root(&nm, &dest)?;
            let backup = dir.join("backup");
            if transaction.phase == TransactionPhase::Committed {
                if !dest.is_dir() {
                    return Err("已提交插件的目录缺失，保留事务与备份，请手动恢复".into());
                }
                finish_transaction(profile).await?;
            } else {
                // Persist BEFORE touching either copy. After a recovery crash,
                // backup absent + previous=true means the old dest is already
                // back (or the original swap never started): never delete it.
                if transaction.phase != TransactionPhase::RollingBack {
                    transaction.phase = TransactionPhase::RollingBack;
                    save_transaction(profile, &transaction).await?;
                }
                if transaction.had_previous {
                    if backup.exists() {
                        if dest.exists() {
                            remove_tree_if_present(&dir.join("reject")).await?;
                            tokio::fs::rename(&dest, dir.join("reject"))
                                .await
                                .map_err(|e| format!("无法移开未提交插件: {e}"))?;
                        }
                        tokio::fs::rename(&backup, &dest)
                            .await
                            .map_err(|e| format!("无法恢复旧插件，备份已保留: {e}"))?;
                    } else if !dest.is_dir() {
                        return Err("旧插件及其备份均缺失，保留事务待手动恢复".into());
                    }
                } else {
                    remove_tree_if_present(&dest).await?;
                }
                restore_plugin_registration_state(
                    profile,
                    &transaction.registry_id,
                    transaction.registration_before,
                )
                .await?;
                finish_transaction(profile).await?;
            }
        }
    }
    recover_legacy_backups(profile).await
}

async fn recover_legacy_backups(profile: &Path) -> Result<(), String> {
    let nm = profile.join("node_modules");
    let mut entries = match tokio::fs::read_dir(&nm).await {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    while let Some(entry) = entries.next_entry().await.map_err(|e| e.to_string())? {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(flat) = name.strip_prefix(".phl-old-") else {
            continue;
        };
        let backup = entry.path();
        crate::paths::ensure_under_root(&nm, &backup)?;
        let mut registry_id = None;
        for (file, field) in [("phl-plugin.json", "registryId"), ("package.json", "name")] {
            if let Ok(raw) = tokio::fs::read(backup.join(file)).await {
                if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&raw) {
                    if let Some(id) = value.get(field).and_then(|v| v.as_str()) {
                        if sanitize_pkg_path(id).is_ok() && sanitize_cache_name(id) == flat {
                            registry_id = Some(id.to_owned());
                            break;
                        }
                    }
                }
            }
        }
        let id = registry_id.ok_or_else(|| {
            format!(
                "无法确认旧插件备份 {} 的归属，已保留，请手动恢复",
                backup.display()
            )
        })?;
        let dest = nm.join(&id);
        crate::paths::ensure_under_root(&nm, &dest)?;
        recover_interrupted_swap(&nm, &dest, &backup).await?;
    }
    Ok(())
}

/// Reconcile legacy residue without trusting the package's early marker.
/// The old enabled flag was never persisted by that format, so keep its
/// current Cordis state; recover the old package conservatively.
///
/// A backup always wins over a landing copy: old package markers were
/// written before dependencies and Cordis, and cannot prove a commit.
async fn recover_interrupted_swap(
    node_modules: &Path,
    dest: &Path,
    backup: &Path,
) -> Result<(), String> {
    if !backup.exists() {
        return Ok(());
    }
    if !dest.exists() {
        return match tokio::fs::rename(backup, dest).await {
            Ok(()) => {
                eprintln!(
                    "[phl] 检测到中断的插件升级，已将旧版本放回 {}",
                    dest.display()
                );
                Ok(())
            }
            Err(e) => Err(format!(
                "存在旧插件备份 {} 但无法放回 {}：{e}（请重试；备份不会被删除）",
                backup.display(),
                dest.display()
            )),
        };
    }
    // The uncommitted landing copy cannot be trusted over the backup.
    let aside = node_modules.join(".phl-interrupted");
    let _ = tokio::fs::remove_dir_all(&aside).await;
    tokio::fs::rename(dest, &aside).await.map_err(|e| {
        format!(
            "检测到未提交的插件升级残留 {} 但无法移开：{e}（请重试）",
            dest.display()
        )
    })?;
    if let Err(e) = tokio::fs::rename(backup, dest).await {
        // Put the reject back rather than leave `dest` empty; the backup
        // survives, so a retry re-observes exactly this state.
        let _ = tokio::fs::rename(&aside, dest).await;
        return Err(format!(
            "旧插件备份 {} 无法放回 {}：{e}（请重试）",
            backup.display(),
            dest.display()
        ));
    }
    let _ = tokio::fs::remove_dir_all(&aside).await;
    eprintln!("[phl] 检测到未提交的插件升级，已恢复旧版本并丢弃未提交的新包");
    Ok(())
}

/* ------------------------------ tests ------------------------------ */

#[cfg(test)]
mod tests;
