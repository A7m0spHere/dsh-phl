//! Report interrupted transactions separately from retrying them.
use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::launch::{Processes, Registry};
use crate::paths::{sanitize_segment, PhlState};
use crate::plugins::matrix;
use crate::resources::{Resource, ResourceLocks};

use super::{instance_dir, list_instances_inner, snapshot, InstanceManifest, InstanceRecord};

/// Check under the same resource lock as the write.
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
    instance_id: Option<String>,
) -> Result<Vec<InstanceRecord>, String> {
    if let Some(id) = &instance_id {
        sanitize_segment(id, "实例 id")?;
    }
    let _held = locks
        .acquire(&[Resource::InstanceRecovery])
        .map_err(|error| crate::errors::coded(crate::errors::ErrCode::Busy, error))?;
    recover(
        &state.root(),
        &processes,
        &registry,
        &locks,
        instance_id.as_deref(),
    )
    .await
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
    instance_id: Option<&str>,
) -> Result<Vec<InstanceRecord>, String> {
    let matrix_error = matrix::recover_pending(root, processes, registry, locks, instance_id)
        .await
        .err();
    let mut snapshot_failures =
        snapshot::recover_pending_restores(root, processes, registry, locks, instance_id).await?;
    let mut instances = list(root).await?;
    for instance in &mut instances {
        if instance.plugin_matrix_recovery.is_some() {
            if let Some(error) = &matrix_error {
                instance.plugin_matrix_recovery = Some(error.clone());
            }
        }
        if let Some(error) = snapshot_failures.remove(&instance.manifest.id) {
            instance.snapshot_recovery = Some(error);
        }
    }
    Ok(instances)
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct InstanceBindings {
    #[serde(alias = "versionId")]
    pub(crate) version_id: String,
    #[serde(alias = "runtimeId")]
    pub(crate) runtime_id: String,
}

impl From<&InstanceManifest> for InstanceBindings {
    fn from(manifest: &InstanceManifest) -> Self {
        Self {
            version_id: manifest.version_id.clone(),
            runtime_id: manifest.runtime_id.clone(),
        }
    }
}
