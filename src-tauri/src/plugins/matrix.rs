//! A durable undo journal for batch Cordis changes across stopped instances.
//! The journal is removed only after all new files are durable.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::instances::{
    instance_dir, profile_dir, read_manifest, reject_external_write, scan_plugins,
};
use crate::launch::{ensure_launch_available, probe_process, Processes, Registry};
use crate::paths::{ensure_under_root, sanitize_segment, write_durable, PhlState};
use crate::resources::{guarded, next_task_id, Resource, ResourceLocks, Tasks};

const JOURNAL_NAME: &str = ".phl-plugin-matrix.json";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    instance_id: String,
    profile_name: String,
    before: Option<String>,
    after: String,
}

fn pending(root: &Path) -> Result<bool, String> {
    match std::fs::symlink_metadata(root.join(JOURNAL_NAME)) {
        Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => Ok(true),
        Ok(_) => Err("插件批量操作记录不是普通文件，已保留现场".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("无法检查插件批量操作记录: {error}")),
    }
}

async fn read_journal(root: &Path) -> Result<Vec<Change>, String> {
    if !pending(root)? {
        return Ok(Vec::new());
    }
    let bytes = match tokio::fs::read(root.join(JOURNAL_NAME)).await {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("无法读取插件批量操作记录: {error}")),
    };
    let changes: Vec<Change> = serde_json::from_slice(&bytes)
        .map_err(|error| format!("插件批量操作记录不可读取，已保留现场: {error}"))?;
    let mut seen = HashSet::new();
    if changes.is_empty()
        || changes.iter().any(|change| {
            !seen.insert(&change.instance_id)
                || sanitize_segment(&change.instance_id, "实例 id").is_err()
        })
    {
        return Err("插件批量操作记录包含无效或重复的实例，已保留现场".into());
    }
    Ok(changes)
}

pub(crate) async fn affected_instances(root: &Path) -> Result<HashSet<String>, String> {
    Ok(read_journal(root)
        .await?
        .into_iter()
        .map(|change| change.instance_id)
        .collect())
}

pub(crate) fn ensure_no_pending_batch(root: &Path) -> Result<(), String> {
    if pending(root)? {
        return Err("数据目录有待恢复的插件批量操作，请先从相关实例详情重试恢复".into());
    }
    Ok(())
}

pub(crate) async fn ensure_no_pending(root: &Path, instance_id: &str) -> Result<(), String> {
    if read_journal(root)
        .await?
        .iter()
        .any(|change| change.instance_id == instance_id)
    {
        return Err("此实例有待恢复的插件批量操作，请在实例详情中重试恢复。".into());
    }
    Ok(())
}

pub(super) async fn prepare_stable_update(
    profile: &Path,
    source: &super::PluginSourceWire,
    expected: &str,
    version: Option<&str>,
) -> Result<bool, String> {
    let parse = |text: &str| semver::Version::parse(text.strip_prefix('v').unwrap_or(text)).ok();
    let stable_upgrade =
        version
            .and_then(parse)
            .zip(parse(expected))
            .is_some_and(|(target, current)| {
                target.pre.is_empty() && target.cmp_precedence(&current).is_gt()
            });
    if !stable_upgrade || matches!(source, super::PluginSourceWire::Tarball { .. }) {
        return Err("更新需要一个高于当前版本的固定稳定版".into());
    }
    let registry_id = super::resolve::registry_id_of(source);
    if registry_id
        .to_ascii_lowercase()
        .starts_with("@deepseek-ai/")
    {
        return Err("核心插件由 DSH 管理，无法单独更新".into());
    }
    if !matches!(
        super::install::transaction_residue(profile).await,
        super::install::TransactionResidue::None
    ) {
        return Err("实例有未完成的插件安装事务，请先恢复".into());
    }
    // Legacy backups are not reported by transaction_residue. Recover them
    // under the instance lock before trusting the installed version or state.
    super::install::recover_profile_transaction(profile).await?;
    let installed = scan_plugins(profile)
        .await
        .into_iter()
        .find(|plugin| plugin.registry_id == registry_id)
        .ok_or("此插件已从实例移除，请刷新插件列表")?;
    if installed.linked || !installed.manageable {
        return Err("此插件由外部、核心或 DSH 管理".into());
    }
    if installed.version != expected {
        return Err("已装版本发生变化，请刷新插件列表后重试".into());
    }
    Ok(installed.enabled)
}

async fn patch_file(root: &Path, id: &str, expected_profile: &str) -> Result<PathBuf, String> {
    let dir = instance_dir(root, id)?;
    let manifest = read_manifest(&dir).await.ok_or("无法读取实例清单")?;
    if manifest.profile != expected_profile {
        return Err(format!("实例 {id} 的 profile 已改变"));
    }
    reject_external_write(&manifest, id, "批量修改插件于")?;
    let profile = profile_dir(root, id).await?;
    ensure_under_root(&dir, &profile)?;
    let path = super::cordis::patch_path(&profile);
    if let Ok(metadata) = tokio::fs::symlink_metadata(&path).await {
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err(format!("实例 {id} 的插件配置不是普通文件"));
        }
        ensure_under_root(&profile, &path)?;
    }
    Ok(path)
}

async fn read_patch(path: &Path) -> Result<Option<String>, String> {
    match tokio::fs::read_to_string(path).await {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("无法读取插件配置: {error}")),
    }
}

async fn rollback(root: &Path, processes: &Processes, registry: &Registry) -> Result<(), String> {
    let changes = read_journal(root).await?;
    rollback_changes(root, processes, registry, changes).await
}

async fn rollback_changes(
    root: &Path,
    processes: &Processes,
    registry: &Registry,
    changes: Vec<Change>,
) -> Result<(), String> {
    if changes.is_empty() {
        return Ok(());
    }
    let journal = root.join(JOURNAL_NAME);
    let mut paths = Vec::with_capacity(changes.len());
    for change in &changes {
        ensure_launch_available(processes, registry, &change.instance_id, probe_process)?;
        // An older build may have left both records. Never use a matrix
        // journal to modify a home during an unresolved snapshot swap.
        crate::instances::snapshot::ensure_no_pending_restore(&instance_dir(
            root,
            &change.instance_id,
        )?)
        .await?;
        let path = patch_file(root, &change.instance_id, &change.profile_name).await?;
        let current = read_patch(&path).await?;
        if current != change.before && current.as_deref() != Some(change.after.as_str()) {
            return Err(format!(
                "实例 {} 的插件配置已另行修改，已保留恢复记录",
                change.instance_id
            ));
        }
        paths.push((path, current != change.before));
    }
    for (change, (path, restore)) in changes.into_iter().zip(paths) {
        if !restore {
            continue;
        }
        if read_patch(&path).await?.as_deref() != Some(change.after.as_str()) {
            return Err(format!(
                "实例 {} 的插件配置已另行修改，已保留恢复记录",
                change.instance_id
            ));
        }
        match change.before {
            Some(text) => write_durable(&path, text.as_bytes())?,
            None => tokio::fs::remove_file(&path)
                .await
                .map_err(|e| e.to_string())?,
        }
    }
    tokio::fs::remove_file(journal)
        .await
        .map_err(|e| e.to_string())
}

pub(crate) async fn recover_pending(
    root: &Path,
    processes: &Processes,
    registry: &Registry,
    locks: &ResourceLocks,
    instance_id: &str,
) -> Result<(), String> {
    let affected = affected_instances(root).await?;
    if !affected.contains(instance_id) {
        return Ok(());
    }
    let resources: Vec<_> = affected.iter().cloned().map(Resource::Instance).collect();
    let _lock = locks
        .acquire(&resources)
        .map_err(|error| error.to_string())?;
    // A bulk operation may have finished between the first read and the lock.
    // Only recover a journal for which every instance is now locked.
    let changes = read_journal(root).await?;
    if !changes.is_empty()
        && (changes.len() != affected.len()
            || changes
                .iter()
                .any(|change| !affected.contains(&change.instance_id)))
    {
        return Err("插件批量操作记录已更新，请重试恢复。".into());
    }
    rollback_changes(root, processes, registry, changes).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatrixRequest {
    targets: Vec<MatrixTarget>,
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MatrixTarget {
    instance_id: String,
    plugin_id: String,
    registry_id: Option<String>,
}

#[tauri::command]
pub async fn toggle_plugin_matrix(
    phl: State<'_, PhlState>,
    processes: State<'_, Processes>,
    registry: State<'_, Registry>,
    locks: State<'_, ResourceLocks>,
    tasks: State<'_, Tasks>,
    request: MatrixRequest,
) -> Result<(), String> {
    let MatrixRequest { targets, enabled } = request;
    if targets.is_empty() {
        return Err("请选择要更改的实例".into());
    }
    guarded(
        next_task_id("plugin-matrix"),
        "plugin-matrix",
        if enabled {
            "批量启用插件"
        } else {
            "批量停用插件"
        },
        vec![Resource::DataRoot],
        None,
        &locks,
        &tasks,
        |_| async {
            let root = phl.root();
            if pending(&root)? {
                return Err("已有待恢复的插件批量操作，请在相关实例详情中重试恢复".into());
            }
            let mut seen = HashSet::new();
            let mut paths = Vec::new();
            let mut changes = Vec::new();
            for target in &targets {
                let id = sanitize_segment(&target.instance_id, "实例 id")?;
                if !seen.insert(id.clone()) {
                    continue;
                }
                ensure_launch_available(&processes, &registry, &id, probe_process)?;
                let dir = instance_dir(&root, &id)?;
                crate::instances::snapshot::ensure_no_pending_restore(&dir).await?;
                let manifest = read_manifest(&dir).await.ok_or("无法读取实例清单")?;
                let file = patch_file(&root, &id, &manifest.profile).await?;
                let profile = file.parent().ok_or("插件目录不可用")?;
                if !matches!(
                    super::install::transaction_residue(profile).await,
                    super::install::TransactionResidue::None
                ) {
                    return Err(format!("实例 {id} 有未完成的插件安装事务，请先恢复"));
                }
                let plugin = scan_plugins(profile)
                    .await
                    .into_iter()
                    .find(|plugin| {
                        plugin.plugin_id == target.plugin_id
                            && target
                                .registry_id
                                .as_ref()
                                .is_none_or(|id| &plugin.registry_id == id)
                    })
                    .ok_or_else(|| format!("实例 {id} 没有安装此插件"))?;
                let registry_id = super::sanitize_pkg_path(&plugin.registry_id)?;
                if plugin.linked
                    || !plugin.manageable
                    || registry_id
                        .to_ascii_lowercase()
                        .starts_with("@deepseek-ai/")
                {
                    return Err(format!("实例 {id} 的此插件由外部、核心或 DSH 管理"));
                }
                if plugin.enabled == enabled {
                    continue;
                }
                let before = read_patch(&file).await?;
                if before
                    .as_ref()
                    .is_some_and(|value| serde_yaml::from_str::<serde_yaml::Value>(value).is_err())
                {
                    return Err(format!("实例 {id} 的插件配置格式错误，请先修复"));
                }
                let after = super::cordis::toggled_patch(
                    before.as_deref().unwrap_or_default(),
                    &registry_id,
                    !enabled,
                )
                .ok_or_else(|| format!("实例 {id} 的插件登记缺失，请先修复登记"))?;
                changes.push(Change {
                    instance_id: id,
                    profile_name: manifest.profile,
                    before,
                    after,
                });
                paths.push(file);
            }
            if changes.is_empty() {
                return Ok(());
            }
            let journal = root.join(JOURNAL_NAME);
            let bytes = serde_json::to_vec(&changes).map_err(|error| error.to_string())?;
            write_durable(&journal, &bytes)?;
            for (change, file) in changes.iter().zip(paths) {
                let result = async {
                    if read_patch(&file).await? != change.before {
                        return Err(format!(
                            "实例 {} 的插件配置已被其他操作改变",
                            change.instance_id
                        ));
                    }
                    write_durable(&file, change.after.as_bytes())
                }
                .await;
                if let Err(error) = result {
                    return match rollback(&root, &processes, &registry).await {
                        Ok(()) => Err(format!("批量更改失败，已恢复原配置。{error}")),
                        Err(recovery) => {
                            Err(format!("批量更改失败，恢复记录已保留。{error}。{recovery}"))
                        }
                    };
                }
            }
            tokio::fs::remove_file(journal)
                .await
                .map_err(|e| format!("无法提交批量更改，恢复记录已保留: {e}"))
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn fixture(root: &Path, id: &str) -> PathBuf {
        let dir = root.join("instances").join(id);
        let profile = dir.join("dsh-home/profiles/web");
        tokio::fs::create_dir_all(&profile).await.unwrap();
        let manifest = serde_json::json!({
            "id": id, "name": id, "kind": "sandbox", "hue": 0, "versionId": "dsh-0.2.0",
            "runtimeId": "node-system", "profile": "web", "port": 31140, "autoPort": true,
            "createdAt": "test", "totalRuntime": 0, "favorite": false, "env": {}, "args": []
        });
        tokio::fs::write(
            dir.join("instance.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .await
        .unwrap();
        profile.join("cordis.patch.yml")
    }

    #[tokio::test]
    async fn stable_update_requires_the_selected_version_and_preserves_disabled_state() {
        let work = tempfile::tempdir().unwrap();
        let patch = fixture(work.path(), "update").await;
        let profile = patch.parent().unwrap();
        let package = profile.join("node_modules/dsh-foo");
        tokio::fs::create_dir_all(&package).await.unwrap();
        write_durable(
            &package.join("phl-plugin.json"),
            br#"{"pluginId":"team/dsh-foo","version":"1.2.0","registryId":"dsh-foo"}"#,
        )
        .unwrap();
        write_durable(&patch, b"- id: dsh-foo\n  disabled: true\n").unwrap();
        let source = super::super::PluginSourceWire::Npm {
            pkg: "dsh-foo".into(),
        };
        assert!(
            !prepare_stable_update(profile, &source, "1.2.0", Some("1.3.0"))
                .await
                .unwrap()
        );
        for (installed, target) in [
            ("1.1.0", "1.3.0"),
            ("1.2.0", "1.1.0"),
            ("1.2.0", "1.2.0+ci"),
            ("1.2.0", "2.0.0-beta.1"),
        ] {
            assert!(
                prepare_stable_update(profile, &source, installed, Some(target))
                    .await
                    .is_err()
            );
        }
    }

    #[tokio::test]
    async fn stable_update_checks_version_after_restoring_legacy_backup() {
        let work = tempfile::tempdir().unwrap();
        let patch = fixture(work.path(), "legacy").await;
        let profile = patch.parent().unwrap();
        let modules = profile.join("node_modules");
        let landing = modules.join("dsh-foo");
        let backup = modules.join(".phl-old-dsh-foo");
        for (path, version) in [(&landing, "1.2.0"), (&backup, "1.1.0")] {
            tokio::fs::create_dir_all(path).await.unwrap();
            let marker = serde_json::json!({
                "pluginId": "team/dsh-foo", "registryId": "dsh-foo", "version": version
            });
            write_durable(
                &path.join("phl-plugin.json"),
                &serde_json::to_vec(&marker).unwrap(),
            )
            .unwrap();
        }
        write_durable(&patch, b"- id: dsh-foo\n  disabled: true\n").unwrap();
        let source = super::super::PluginSourceWire::Npm {
            pkg: "dsh-foo".into(),
        };

        let error = prepare_stable_update(profile, &source, "1.2.0", Some("2.0.0"))
            .await
            .unwrap_err();
        assert!(error.contains("已装版本发生变化"));
        assert!(!backup.exists());
        assert!(
            !prepare_stable_update(profile, &source, "1.1.0", Some("2.0.0"))
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn interrupted_batch_reverts_partial_writes_and_refuses_unrelated_changes() {
        let work = tempfile::tempdir().unwrap();
        let root = work.path();
        let a = fixture(root, "matrix-a").await;
        let b = fixture(root, "matrix-b").await;
        fixture(root, "matrix-unaffected").await;
        let before = "[]\r\n";
        let after = "- id: plugin\n  disabled: true\n";
        let journal = root.join(JOURNAL_NAME);
        let changes: Vec<_> = ["matrix-a", "matrix-b"]
            .into_iter()
            .map(|id| Change {
                instance_id: id.into(),
                profile_name: "web".into(),
                before: Some(before.into()),
                after: after.into(),
            })
            .collect();
        write_durable(&a, after.as_bytes()).unwrap();
        write_durable(&b, b"# changed elsewhere\n[]\n").unwrap();
        write_durable(&journal, &serde_json::to_vec(&changes).unwrap()).unwrap();
        let processes = Processes::default();
        let registry = Registry::default();
        let locks = ResourceLocks::default();
        let _unrelated = locks
            .acquire(&[Resource::Instance("matrix-unaffected".into())])
            .unwrap();
        let listed = crate::instances::recovery::list(root).await.unwrap();
        assert_eq!(listed.len(), 3);
        for record in listed {
            let id = &record.manifest.id;
            let involved = id != "matrix-unaffected";
            assert_eq!(record.plugin_matrix_recovery.is_some(), involved, "{id}");
            assert_eq!(ensure_no_pending(root, id).await.is_err(), involved, "{id}");
        }
        assert_eq!(std::fs::read_to_string(&a).unwrap(), after);
        assert_eq!(
            std::fs::read_to_string(&b).unwrap(),
            "# changed elsewhere\n[]\n"
        );
        assert!(journal.is_file());

        let failed =
            crate::instances::recovery::recover(root, &processes, &registry, &locks, "matrix-a")
                .await
                .unwrap();
        assert!(failed
            .iter()
            .find(|r| r.manifest.id == "matrix-a")
            .unwrap()
            .plugin_matrix_recovery
            .as_deref()
            .unwrap()
            .contains("已另行修改"));
        write_durable(&b, before.as_bytes()).unwrap();
        crate::instances::recovery::recover(
            root,
            &processes,
            &registry,
            &locks,
            "matrix-unaffected",
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read_to_string(&a).unwrap(), after);
        assert!(journal.is_file());
        let listed =
            crate::instances::recovery::recover(root, &processes, &registry, &locks, "matrix-a")
                .await
                .unwrap();
        assert!(listed
            .iter()
            .all(|record| record.plugin_matrix_recovery.is_none()));
        assert!(ensure_no_pending(root, "matrix-a").await.is_ok());
        assert_eq!(std::fs::read_to_string(&a).unwrap(), before);
        assert_eq!(std::fs::read_to_string(&b).unwrap(), before);
        assert!(!journal.exists());
    }
}
