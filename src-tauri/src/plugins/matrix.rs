//! A durable undo journal for batch Cordis changes across stopped instances.
//! The journal is removed only after all new files are durable.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::instances::{instance_dir, read_manifest, scan_plugins, writable_profile_dir};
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

pub(crate) fn pending(root: &Path) -> Result<bool, String> {
    match std::fs::symlink_metadata(root.join(JOURNAL_NAME)) {
        Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => Ok(true),
        Ok(_) => Err("插件批量操作记录不是普通文件，已保留现场".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("无法检查插件批量操作记录: {error}")),
    }
}

async fn patch_file(root: &Path, id: &str, expected_profile: &str) -> Result<PathBuf, String> {
    let dir = instance_dir(root, id)?;
    let manifest = read_manifest(&dir).await.ok_or("无法读取实例清单")?;
    if manifest.profile != expected_profile {
        return Err(format!("实例 {id} 的 profile 已改变"));
    }
    let profile = writable_profile_dir(root, id, "批量修改插件于").await?;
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
    if !pending(root)? {
        return Ok(());
    }
    let journal = root.join(JOURNAL_NAME);
    let changes: Vec<Change> =
        serde_json::from_slice(&tokio::fs::read(&journal).await.map_err(|e| e.to_string())?)
            .map_err(|e| format!("插件批量操作记录不可读取，已保留现场: {e}"))?;
    let mut paths = Vec::with_capacity(changes.len());
    let mut seen = HashSet::new();
    for change in &changes {
        if !seen.insert(&change.instance_id) {
            return Err("插件批量操作记录包含重复的实例".into());
        }
        ensure_launch_available(processes, registry, &change.instance_id, probe_process)?;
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
) -> Result<(), String> {
    if !pending(root)? {
        return Ok(());
    }
    let _lock = locks
        .acquire(&[Resource::DataRoot])
        .map_err(|error| error.to_string())?;
    rollback(root, processes, registry).await
}

#[tauri::command]
pub async fn toggle_plugin_matrix(
    phl: State<'_, PhlState>,
    processes: State<'_, Processes>,
    registry: State<'_, Registry>,
    locks: State<'_, ResourceLocks>,
    tasks: State<'_, Tasks>,
    plugin_id: String,
    instance_ids: Vec<String>,
    enabled: bool,
) -> Result<(), String> {
    if instance_ids.is_empty() {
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
            rollback(&root, &processes, &registry).await?;
            let mut seen = HashSet::new();
            let mut paths = Vec::new();
            let mut changes = Vec::new();
            for id in &instance_ids {
                let id = sanitize_segment(id, "实例 id")?;
                if !seen.insert(id.clone()) {
                    continue;
                }
                ensure_launch_available(&processes, &registry, &id, probe_process)?;
                let dir = instance_dir(&root, &id)?;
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
                    .find(|plugin| plugin.plugin_id == plugin_id)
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
    async fn interrupted_batch_reverts_partial_writes_and_refuses_unrelated_changes() {
        let work = tempfile::tempdir().unwrap();
        let root = work.path();
        let a = fixture(root, "matrix-a").await;
        let b = fixture(root, "matrix-b").await;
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
        assert!(rollback(root, &Processes::default(), &Registry::default())
            .await
            .is_err());
        assert_eq!(std::fs::read_to_string(&a).unwrap(), after);
        assert!(journal.is_file());

        write_durable(&b, before.as_bytes()).unwrap();
        recover_pending(
            root,
            &Processes::default(),
            &Registry::default(),
            &ResourceLocks::default(),
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read_to_string(&a).unwrap(), before);
        assert_eq!(std::fs::read_to_string(&b).unwrap(), before);
        assert!(!journal.exists());
    }
}
