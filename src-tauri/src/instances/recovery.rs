//! Read recovery status without mutating the journal; recovery is explicit.
use std::path::Path;

use serde::Deserialize;
use tauri::State;

use crate::launch::{Processes, Registry};
use crate::paths::{sanitize_segment, PhlState};
use crate::plugins::matrix;
use crate::resources::ResourceLocks;

use super::{instance_dir, list_instances_inner, snapshot, InstanceManifest, InstanceRecord};

/// Callers must hold the instance (or data-root) resource for the entire write.
pub(crate) async fn ensure_writable(root: &Path, id: &str) -> Result<(), String> {
    matrix::ensure_no_pending(root, id).await?;
    snapshot::ensure_no_pending_restore(&instance_dir(root, id)?).await
}

#[tauri::command]
pub async fn list_instances(state: State<'_, PhlState>) -> Result<Vec<InstanceRecord>, String> {
    list(&state.root()).await
}

#[tauri::command]
pub async fn recover_instance_transactions(
    state: State<'_, PhlState>,
    processes: State<'_, Processes>,
    registry: State<'_, Registry>,
    locks: State<'_, ResourceLocks>,
    instance_id: String,
) -> Result<Vec<InstanceRecord>, String> {
    let id = sanitize_segment(&instance_id, "实例 id")?;
    recover(&state.root(), &processes, &registry, &locks, &id).await
}

pub(crate) async fn list(root: &Path) -> Result<Vec<InstanceRecord>, String> {
    let mut instances = list_instances_inner(root).await?;
    let matrix = matrix::affected_instances(root).await;
    for instance in &mut instances {
        let id = &instance.manifest.id;
        instance.plugin_matrix_recovery = match &matrix {
            Ok(ids) if ids.contains(id) => Some("有待恢复的插件批量操作".into()),
            Ok(_) => None,
            Err(error) => Some(error.clone()),
        };
        instance.snapshot_recovery = match instance_dir(root, id) {
            Ok(dir) => snapshot::ensure_no_pending_restore(&dir).await.err(),
            Err(error) => Some(error),
        };
    }
    Ok(instances)
}

pub(crate) async fn recover(
    root: &Path,
    processes: &Processes,
    registry: &Registry,
    locks: &ResourceLocks,
    id: &str,
) -> Result<Vec<InstanceRecord>, String> {
    let snapshot_error = snapshot::recover_instance_restore(root, processes, registry, locks, id)
        .await
        .err();
    // A matrix transaction must roll back atomically across ALL of its
    // members, but a retry on an unrelated instance must never touch it.
    let matrix_error = matrix::recover_pending(root, processes, registry, locks, id)
        .await
        .err();
    let mut instances = list(root).await?;
    for instance in &mut instances {
        if instance.plugin_matrix_recovery.is_some() {
            if let Some(error) = &matrix_error {
                instance.plugin_matrix_recovery = Some(error.clone());
            }
        }
        if instance.manifest.id == id && instance.snapshot_recovery.is_some() {
            if let Some(error) = &snapshot_error {
                instance.snapshot_recovery = Some(error.clone());
            }
        }
    }
    Ok(instances)
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstanceBindings {
    pub(super) version_id: String,
    pub(super) runtime_id: String,
}

impl From<&InstanceManifest> for InstanceBindings {
    fn from(manifest: &InstanceManifest) -> Self {
        Self {
            version_id: manifest.version_id.clone(),
            runtime_id: manifest.runtime_id.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::instances::{
        create_instance_inner, delete_instance_inner,
        manifest::write_manifest,
        manifest_path, save_instance_inner,
        tests::{manifest, test_task},
    };

    #[tokio::test]
    async fn stale_editor_and_pending_gate_preserve_instance_manifest() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let original = create_instance_inner(root, manifest("binding-test", "Original"))
            .await
            .unwrap()
            .manifest;
        let expected = InstanceBindings::from(&original);
        let dir = instance_dir(root, &original.id).unwrap();
        let mut editor = original.clone();
        editor.name = "Rename".into();
        let mut restored = original;
        restored.version_id = "dsh-2.0.0".into();
        restored.runtime_id = "node-24".into();
        write_manifest(&dir, &restored).await.unwrap();

        let path = manifest_path(&dir);
        let before = std::fs::read(&path).unwrap();
        let stale = save_instance_inner(root, editor, &expected)
            .await
            .unwrap_err();
        assert!(stale.contains("绑定已改变"), "{stale}");
        assert_eq!(std::fs::read(&path).unwrap(), before);

        // Journals block generic save and deletion even with an otherwise
        // current manifest. Refusal cannot consume the recovery evidence.
        let journal = root.join(".phl-plugin-matrix.json");
        std::fs::write(
            &journal,
            br#"[{"instance_id":"binding-test","profile_name":"web","before":null,"after":"[]"}]"#,
        )
        .unwrap();
        let current = InstanceBindings::from(&restored);
        let blocked = save_instance_inner(root, restored, &current)
            .await
            .unwrap_err();
        assert!(blocked.contains("待恢复的插件批量操作"), "{blocked}");
        assert!(
            delete_instance_inner(root, "binding-test", &Processes::default(), &test_task())
                .await
                .is_err()
        );
        assert!(dir.exists() && journal.exists());
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }
}
