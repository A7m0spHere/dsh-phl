use std::{
    fs::{self, Metadata},
    io::ErrorKind,
    path::{Path, PathBuf},
};

use serde::Deserialize;
use tokio::io::AsyncReadExt;

use super::{
    find_block, mount_rows, patch_path, row_value, trim_trailing_blanks, write_patch_lines,
};
use crate::paths::{ensure_under_root, is_windows_safe_name};
use crate::resources::Task;

const STALE: &str = "无法确认选中的已装插件；请退出并重新打开 PHL 后再选中该插件";
const MAX_MARKER_BYTES: u64 = 64 * 1024;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Marker {
    registry_id: String,
    plugin_id: Option<String>,
    version: String,
}

fn is_link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

fn metadata(path: &Path) -> Result<Option<Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if !is_link(&metadata) => Ok(Some(metadata)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        _ => Err(STALE.into()),
    }
}

/// Validate the managed profile's own directory chain before transaction
/// recovery or removal. A copied/link-swapped home is not this instance.
pub(super) fn guard_profile(root: &Path, profile: &Path) -> Result<(), String> {
    let base = crate::instances::instances_root(root);
    let relative = profile.strip_prefix(&base).map_err(|_| STALE)?;
    let mut dir = base.clone();
    if !metadata(&dir)?.is_some_and(|meta| meta.is_dir()) {
        return Err(STALE.into());
    }
    for part in relative.components() {
        let std::path::Component::Normal(part) = part else {
            return Err(STALE.into());
        };
        dir.push(part);
        if !metadata(&dir)?.is_some_and(|meta| meta.is_dir()) {
            return Err(STALE.into());
        }
    }
    ensure_under_root(root, &base)?;
    ensure_under_root(&base, profile)
}

fn package_dir(profile: &Path, registry_id: &str) -> Result<PathBuf, String> {
    let parts: Vec<_> = registry_id.split('/').collect();
    if !parts.iter().all(|name| is_windows_safe_name(name))
        || !match parts.as_slice() {
            [name] => !name.starts_with('@'),
            [scope, name] => scope.starts_with('@') && scope.len() > 1 && !name.starts_with('@'),
            _ => false,
        }
    {
        return Err(STALE.into());
    }
    let mut dir = profile.join("node_modules");
    if !metadata(&dir)?.is_some_and(|meta| meta.is_dir()) {
        return Err(STALE.into());
    }
    for name in parts {
        dir.push(name);
        if !metadata(&dir)?.is_some_and(|meta| meta.is_dir()) {
            return Err(STALE.into());
        }
    }
    let nm = profile.join("node_modules");
    ensure_under_root(profile, &nm)?;
    ensure_under_root(&nm, &dir)?;
    Ok(dir)
}

async fn validate_marker(
    dir: &Path,
    registry_id: &str,
    plugin_id: &str,
    version: &str,
) -> Result<(), String> {
    let path = dir.join("phl-plugin.json");
    let Some(meta) = metadata(&path)? else {
        return if plugin_id == registry_id {
            Ok(())
        } else {
            Err(STALE.into())
        };
    };
    if !meta.is_file() || meta.len() > MAX_MARKER_BYTES {
        return Err(STALE.into());
    }
    let mut bytes = Vec::new();
    tokio::fs::File::open(path)
        .await
        .map_err(|_| STALE.to_owned())?
        .take(MAX_MARKER_BYTES + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| STALE.to_owned())?;
    let marker: Marker = serde_json::from_slice(&bytes).map_err(|_| STALE.to_owned())?;
    // A legacy marker can omit the catalog id (registry id is then its label)
    // or registry id (its physical package path then supplies the slot).
    // A marker that names another occupied slot can never authorize deletion.
    let label = marker
        .plugin_id
        .as_deref()
        .filter(|id| !id.is_empty())
        .unwrap_or(&marker.registry_id);
    if bytes.len() as u64 > MAX_MARKER_BYTES
        || (!marker.registry_id.is_empty() && marker.registry_id != registry_id)
        || label != plugin_id
        || marker.version != version
    {
        return Err(STALE.into());
    }
    Ok(())
}

async fn removal_patch(profile: &Path, registry_id: &str) -> Result<Option<Vec<String>>, String> {
    let path = patch_path(profile);
    let Some(meta) = metadata(&path)? else {
        return Ok(None);
    };
    if !meta.is_file() {
        return Err(STALE.into());
    }
    let text = tokio::fs::read_to_string(path)
        .await
        .map_err(|_| STALE.to_owned())?;
    let mut lines: Vec<_> = text.lines().map(str::to_owned).collect();
    let mut matched = false;
    for row in mount_rows(&lines) {
        let id = row_value(&lines, row.range, "id");
        let name = row_value(&lines, row.range, "name");
        let expected = serde_yaml::Value::String(registry_id.to_owned());
        if id.as_ref() != Some(&expected) && name.as_ref() != Some(&expected) {
            continue;
        }
        // find_block historically matched either field. Never remove a
        // differently identified row carrying an overlapping name alias.
        if matched || id.as_ref().or(name.as_ref()) != Some(&expected) {
            return Err(STALE.into());
        }
        matched = true;
    }
    if let Some((start, end)) = find_block(&lines, registry_id) {
        lines.drain(start..end);
        trim_trailing_blanks(&mut lines);
        return Ok(Some(lines));
    }
    Ok(None)
}

/// Caller holds the instance lock. Revalidate both the rendered identity and
/// the physical package before unregistering or removing anything.
pub(super) async fn exact(
    profile: &Path,
    registry_id: &str,
    plugin_id: &str,
    version: &str,
    task: &Task,
) -> Result<(), String> {
    let dir = package_dir(profile, registry_id)?;
    validate_marker(&dir, registry_id, plugin_id, version).await?;
    let inventory = crate::instances::scan_plugins(profile).await;
    let mut matches = inventory
        .iter()
        .filter(|plugin| plugin.registry_id == registry_id);
    let selected = matches.next().ok_or(STALE)?;
    if matches.next().is_some()
        || selected.plugin_id != plugin_id
        || selected.version != version
        || selected.linked
        || !selected.manageable
    {
        return Err(STALE.into());
    }

    let patch = removal_patch(profile, registry_id).await?;
    if let Some(lines) = &patch {
        write_patch_lines(profile, lines).await?;
    }
    task.set_phase("removing");
    crate::instances::remove_tree_progress(&dir, task)
        .await
        .map_err(|(_, error)| {
            if patch.is_some() {
                format!("已移除该插件的注册，但文件清理未完成：{error}")
            } else {
                format!("未能清理所选插件目录：{error}")
            }
        })
}

#[cfg(test)]
mod tests;
