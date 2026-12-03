//! Prepare a managed/external home under the launcher's instance lock.
//! Restore recovery must precede directory creation or plugin/API writes.
use super::import_launch_gate;
use crate::api_config::ApiBinding;
use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

pub(super) async fn recover_bindings_for_launch(
    instance_dir: &Path,
    version: &str,
    runtime: &str,
) -> Result<(), String> {
    if !crate::instances::snapshot::has_pending_restore(instance_dir).await? {
        return Ok(());
    }
    let mut manifest = crate::instances::read_manifest(instance_dir)
        .await
        .ok_or("实例清单不可读取，已保留中断的快照还原现场")?;
    crate::instances::snapshot::recover_interrupted_restore(instance_dir, &manifest).await?;
    manifest = crate::instances::read_manifest(instance_dir)
        .await
        .ok_or("恢复后无法读取实例清单")?;
    let bound = manifest
        .version_id
        .strip_prefix("dsh-")
        .unwrap_or(&manifest.version_id);
    if bound != version || manifest.runtime_id != runtime {
        return Err("已恢复中断的版本回滚。请重新打开 PHL 后再启动实例。".into());
    }
    Ok(())
}

pub(crate) async fn prepare(
    instance_dir: &Path,
    profile: &str,
) -> Result<(PathBuf, PathBuf), String> {
    // The home follows the manifest: a managed copy lives inside the instance
    // directory, an externally-adopted instance points at its own DSH_HOME.
    // Creating `profiles/web` under it is idempotent (external homes already
    // have it; this only matters for a freshly created copy).
    let manifest = crate::instances::read_manifest(instance_dir).await;
    if crate::instances::snapshot::has_pending_restore(instance_dir).await? {
        let restore_manifest = manifest
            .as_ref()
            .ok_or("实例清单不可读取，已保留中断的快照还原现场")?;
        crate::instances::snapshot::recover_interrupted_restore(instance_dir, restore_manifest)
            .await?;
    }
    let dsh_home = match &manifest {
        Some(m) => crate::instances::home_of(instance_dir, m),
        None => instance_dir.join("dsh-home"),
    };
    // Launch gate for community imports (CR-06/D17, R3-03): a pending
    // dependency install AND a damaged/missing import record both refuse the
    // boot — the retry lives in the instance detail, not in a degraded launch.
    if let Some(m) = &manifest {
        import_launch_gate(instance_dir, m).await?;
    }
    let workspace = instance_dir.join("workspace");
    for dir in [dsh_home.join("profiles").join(profile), workspace.clone()] {
        tokio::fs::create_dir_all(&dir)
            .await
            .map_err(|e| e.to_string())?;
    }
    if !manifest.as_ref().is_some_and(crate::instances::is_external) {
        // launch_instance holds the same instance lock as plugin writes.
        crate::plugins::install::recover_profile_transaction(
            &dsh_home.join("profiles").join(profile),
        )
        .await?;
    }

    Ok((dsh_home, workspace))
}

pub(super) async fn prepare_api(
    root: &Path,
    instance_dir: &Path,
    instance_id: &str,
    dsh_home: &Path,
    api: Option<ApiBinding>,
) -> Option<ApiBinding> {
    // The latest UI binding takes priority over a pending manifest write.
    // Existing settings.yaml stays authoritative so normal boot preserves local edits.
    let mut manifest = crate::instances::read_manifest(instance_dir).await?;
    if let Some(api) = api {
        if manifest.api.as_ref() != Some(&api) {
            let _ = crate::instances::set_instance_api(root, instance_id, &api).await;
            manifest.api = Some(api);
        }
    }
    if let Some(binding) = manifest.api.clone() {
        if binding.inheritance != "none"
            && binding.synced_hash.is_none()
            && !dsh_home.join("settings.yaml").exists()
        {
            if let Some(applied) =
                crate::api_config::apply_create_binding(root, instance_dir, instance_id, binding)
                    .await
            {
                eprintln!("[phl] api config materialized into {instance_id} at launch");
                manifest.api = Some(applied);
            }
        }
    }
    crate::api_config::note_launch_drift(root, instance_dir, &manifest).await;
    manifest.api
}

pub(super) fn apply_instance_env(
    command: &mut tokio::process::Command,
    defaults: &[(String, String)],
    instance: &HashMap<String, String>,
    runtime: &str,
) -> Result<(), String> {
    for (key, value) in instance {
        if key.eq_ignore_ascii_case("DSH_HOME") {
            continue;
        }
        if runtime == "node-system" && key.eq_ignore_ascii_case("PATH") {
            // Instance PATH takes precedence, with the verified Node as a fallback.
            let fallback = defaults
                .iter()
                .find(|(name, _)| name.eq_ignore_ascii_case("PATH"))
                .map(|(_, value)| value.as_str())
                .unwrap_or_default();
            let merged =
                super::process::merge_path_values(OsStr::new(value), OsStr::new(fallback))?;
            command.env("PATH", merged);
        } else {
            command.env(key, value);
        }
    }
    Ok(())
}
