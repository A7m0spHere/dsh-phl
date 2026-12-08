//! A durable undo journal for batch Cordis changes across stopped instances.
//! The journal is removed only after all new files are durable.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::State;

use crate::instances::{
    instance_dir, profile_root_of, read_manifest, reject_external_write, scan_plugins,
};
use crate::launch::{ensure_launch_available, probe_process, Processes, Registry};
use crate::paths::{
    ensure_under_root, sanitize_segment, write_durable, write_private_durable, PhlState,
};
use crate::resources::{guarded, next_task_id, Resource, ResourceLocks, Tasks};

const JOURNAL_NAME: &str = ".phl-plugin-matrix.json";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    instance_id: String,
    profile_name: String,
    before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    after: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    after_sha256: Option<String>,
}

impl Change {
    fn matches_after(&self, current: Option<&str>) -> bool {
        let Some(current) = current else { return false };
        if let Some(after) = &self.after {
            return current == after;
        }
        self.after_sha256
            .as_ref()
            .is_some_and(|hash| *hash == patch_hash(current))
    }
}

fn patch_hash(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

fn pending(root: &Path) -> Result<bool, String> {
    match std::fs::symlink_metadata(root.join(JOURNAL_NAME)) {
        Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => Ok(true),
        Ok(_) => Err("插件批量操作记录不是普通文件，已保留现场".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("无法检查插件批量操作记录: {error}")),
    }
}

pub(crate) fn ensure_no_pending_batch(root: &Path) -> Result<(), String> {
    if pending(root)? {
        return Err("有待恢复的插件批量操作，请先在实例详情中恢复".into());
    }
    Ok(())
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
                || change.after.is_some() == change.after_sha256.is_some()
                || change.after_sha256.as_ref().is_some_and(|hash| {
                    hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit())
                })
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

pub(crate) async fn ensure_no_pending(root: &Path, instance_id: &str) -> Result<(), String> {
    if read_journal(root)
        .await?
        .iter()
        .any(|change| change.instance_id == instance_id)
    {
        return Err("此实例有待恢复的插件批量操作，请先在实例详情中重试恢复。".into());
    }
    Ok(())
}

async fn patch_file(root: &Path, id: &str, expected_profile: &str) -> Result<PathBuf, String> {
    let dir = instance_dir(root, id)?;
    let manifest = read_manifest(&dir).await.ok_or("无法读取实例清单")?;
    if manifest.profile != expected_profile {
        return Err(format!("实例 {id} 的 profile 已改变"));
    }
    reject_external_write(&manifest, id, "批量修改插件于")?;
    crate::instances::snapshot::ensure_no_pending_restore(&dir).await?;
    let profile = profile_root_of(&dir, &manifest);
    ensure_under_root(&dir, &profile)?;
    super::install::ensure_no_pending_transaction(&profile).await?;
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
        let path = patch_file(root, &change.instance_id, &change.profile_name).await?;
        let current = read_patch(&path).await?;
        if current != change.before && !change.matches_after(current.as_deref()) {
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
        if !change.matches_after(read_patch(&path).await?.as_deref()) {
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
    instance_id: Option<&str>,
) -> Result<(), String> {
    let affected = affected_instances(root).await?;
    if affected.is_empty() || instance_id.is_some_and(|id| !affected.contains(id)) {
        return Ok(());
    }
    let mut resources = vec![Resource::PluginMatrix];
    resources.extend(affected.iter().cloned().map(Resource::Instance));
    let _lock = locks
        .acquire(&resources)
        .map_err(|error| error.to_string())?;
    // A bulk operation may have finished between the first read and the lock.
    // Only recover a journal for which every instance is now locked.
    let changes = read_journal(root).await?;
    if changes
        .iter()
        .any(|change| !affected.contains(&change.instance_id))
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
    let mut resources = vec![Resource::PluginMatrix];
    let mut seen = HashSet::new();
    for target in &targets {
        let id = sanitize_segment(&target.instance_id, "实例 id")?;
        if !seen.insert(id.clone()) {
            return Err(format!("同一个实例只能选择一个插件：{id}"));
        }
        resources.push(Resource::Instance(id));
    }
    guarded(
        next_task_id("plugin-matrix"),
        "plugin-matrix",
        if enabled {
            "批量启用插件"
        } else {
            "批量停用插件"
        },
        resources,
        None,
        &locks,
        &tasks,
        |_| async {
            let root = phl.root();
            ensure_no_pending_batch(&root)?;
            let mut paths = Vec::new();
            let mut changes = Vec::new();
            for target in &targets {
                let id = target.instance_id.clone();
                ensure_launch_available(&processes, &registry, &id, probe_process)?;
                let dir = instance_dir(&root, &id)?;
                let manifest = read_manifest(&dir).await.ok_or("无法读取实例清单")?;
                let file = patch_file(&root, &id, &manifest.profile).await?;
                let profile = file.parent().ok_or("插件目录不可用")?;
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
                    after: None,
                    after_sha256: Some(patch_hash(&after)),
                });
                paths.push((file, after));
            }
            if changes.is_empty() {
                return Ok(());
            }
            let journal = root.join(JOURNAL_NAME);
            let bytes = serde_json::to_vec(&changes).map_err(|error| error.to_string())?;
            write_private_durable(&journal, &bytes)?;
            for (change, (file, after)) in changes.iter().zip(paths) {
                let result = async {
                    if read_patch(&file).await? != change.before {
                        return Err(format!(
                            "实例 {} 的插件配置已被其他操作改变",
                            change.instance_id
                        ));
                    }
                    write_durable(&file, after.as_bytes())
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

    #[test]
    fn journal_keeps_the_exact_original_and_only_a_digest_of_new_content() {
        let before = "[]\r\n";
        let after = "- id: plugin\r\n  disabled: true\r\n";
        let change = Change {
            instance_id: "test".into(),
            profile_name: "web".into(),
            before: Some(before.into()),
            after: None,
            after_sha256: Some(patch_hash(after)),
        };
        let encoded = serde_json::to_value(change).unwrap();
        assert!(encoded.get("after").is_none());
        let decoded: Change = serde_json::from_value(encoded).unwrap();
        assert_eq!(decoded.before.as_deref(), Some(before));
        assert!(decoded.matches_after(Some(after)));
        assert!(!decoded.matches_after(Some(&after.replace("\r\n", "\n"))));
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
                after: Some(after.into()),
                after_sha256: None,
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
        let read_only = crate::instances::recovery::list(root).await.unwrap();
        assert_eq!(
            read_only
                .iter()
                .filter(|r| r.plugin_matrix_recovery.is_some())
                .count(),
            2
        );
        assert_eq!(std::fs::read_to_string(&a).unwrap(), after);
        assert!(
            crate::instances::recovery::ensure_writable(root, "matrix-a")
                .await
                .is_err()
        );
        assert!(
            crate::instances::recovery::ensure_writable(root, "matrix-unaffected")
                .await
                .is_ok()
        );
        let listed = crate::instances::recovery::recover(root, &processes, &registry, &locks, None)
            .await
            .unwrap();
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

        write_durable(&b, before.as_bytes()).unwrap();
        let listed = crate::instances::recovery::recover(root, &processes, &registry, &locks, None)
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
