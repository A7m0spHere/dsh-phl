//! The installed package inventory from Cordis and the instance profile.
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path};

use serde::{Deserialize, Serialize};

use super::cordis::{declared_plugin_ids, disabled_plugin_ids};
use super::PluginSourceWire;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginInfo {
    pub plugin_id: String,
    pub version: String,
    pub enabled: bool,
    /// The id used in `cordis.patch.yml`. Handed back so the frontend can
    /// enable or uninstall without consulting the (possibly offline) catalog.
    pub registry_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<PluginSourceWire>,
    /// verified | pinned | unverified — from the install record (T-107).
    /// Markers written before trust existed read back as `unknown`.
    #[serde(default)]
    pub trust: String,
    /// A pnpm `link:` / `file:` dependency that remains owned by its source
    /// checkout instead of a PHL-managed install transaction.
    #[serde(default)]
    pub linked: bool,
    /// False for native DSH bundle layers: PHL can inventory them, but its
    /// one-row install controls must not edit or remove them as plain plugins.
    pub manageable: bool,
    /// Optional package-owned display label, such as `meta.title`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
}

/// What the marker `install_plugin` leaves inside each package directory.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginMarker {
    #[serde(default)]
    plugin_id: Option<String>,
    #[serde(default)]
    version: String,
    #[serde(default)]
    registry_id: String,
    #[serde(default)]
    trust: String,
    #[serde(default, deserialize_with = "read_source")]
    source: Option<PluginSourceWire>,
}

// A legacy or future source shape must not hide the installed package.
fn read_source<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<PluginSourceWire>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).ok())
}

pub(super) async fn ensure_install_source(
    profile: &Path,
    registry_id: &str,
    source: &PluginSourceWire,
) -> Result<(), String> {
    let installed_marker = profile
        .join("node_modules")
        .join(registry_id)
        .join("phl-plugin.json");
    let raw = match tokio::fs::read(&installed_marker).await {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("无法核对已安装插件 {registry_id} 的来源: {error}")),
    };
    let recorded = serde_json::from_slice::<PluginMarker>(&raw)
        .ok()
        .and_then(|marker| marker.source);
    if let Some(installed) = recorded {
        let both_tarballs = matches!(
            (&installed, source),
            (
                PluginSourceWire::Tarball { .. },
                PluginSourceWire::Tarball { .. }
            )
        );
        if !both_tarballs && !super::resolve::same_source(&installed, source) {
            return Err(format!(
                "插件 {registry_id} 已由其他来源安装，请先核对现有插件"
            ));
        }
    }
    Ok(())
}

/// Reads the installed plugins back off disk.
///
/// The instance manifest deliberately does not store this list. `node_modules`
/// plus `cordis.patch.yml` are what DSH itself reads, so treating them as the
/// source of truth removes a whole class of drift: an install whose record was
/// lost still shows up, a record whose files were removed does not, and a
/// plugin added out of band is discovered rather than ignored.
///
/// A package counts as installed when it carries PHL's `phl-plugin.json`
/// marker, when `cordis.patch.yml` declares a mount row for it, or when it is
/// an installed `dsh.profile.bundles` package with a `dsh.bundle.patch`.
/// Native DSH bundles are inventory-only here: their mount rows live in the
/// package's own patch layer, so PHL's single-row enable/uninstall controls
/// must not treat them like PHL-managed packages. Packages merely present in
/// `node_modules` (transitive deps, pnpm's store layout) still stay invisible.
pub(crate) async fn scan_plugins(profile: &Path) -> Vec<InstalledPluginInfo> {
    let node_modules = profile.join("node_modules");
    let disabled = disabled_plugin_ids(profile).await;
    let declared = declared_plugin_ids(profile).await;
    let bundles = profile_bundle_packages(profile).await;
    let mut out = Vec::new();
    collect_packages(
        &node_modules,
        &disabled,
        &declared,
        &bundles,
        &mut out,
        true,
    )
    .await;
    out.sort_by(|a, b| a.plugin_id.cmp(&b.plugin_id));
    out
}

/// Bundle package names come from the same profile manifest DSH composes.
/// The value records whether pnpm links the package to a local checkout.
async fn profile_bundle_packages(profile: &Path) -> HashMap<String, bool> {
    let Ok(raw) = tokio::fs::read_to_string(profile.join("package.json")).await else {
        return HashMap::new();
    };
    let Ok(package) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return HashMap::new();
    };
    let Some(bundles) = package
        .pointer("/dsh/profile/bundles")
        .and_then(serde_json::Value::as_array)
    else {
        return HashMap::new();
    };
    let dependencies = package
        .get("dependencies")
        .and_then(serde_json::Value::as_object);
    bundles
        .iter()
        .filter_map(serde_json::Value::as_str)
        .filter(|name| !name.trim().is_empty())
        .map(|name| {
            let linked = dependencies
                .and_then(|deps| deps.get(name))
                .and_then(serde_json::Value::as_str)
                .is_some_and(|spec| spec.starts_with("link:") || spec.starts_with("file:"));
            (name.to_string(), linked)
        })
        .collect()
}

/// npm scopes are a directory level (`@scope/pkg`), so the walk descends once
/// into `@…` entries and no further.
async fn collect_packages(
    dir: &Path,
    disabled: &HashSet<String>,
    declared: &HashMap<String, bool>,
    bundles: &HashMap<String, bool>,
    out: &mut Vec<InstalledPluginInfo>,
    allow_scopes: bool,
) {
    let Ok(mut entries) = tokio::fs::read_dir(dir).await else {
        return;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        // `.phl-tmp-*` / `.phl-old-*` are the installer's staging dirs.
        if name.starts_with('.') {
            continue;
        }
        if allow_scopes && name.starts_with('@') {
            Box::pin(collect_packages(
                &path, disabled, declared, bundles, out, false,
            ))
            .await;
            continue;
        }
        // Use the full scoped name; a bare leaf could alias an unrelated package.
        let name = if allow_scopes {
            name
        } else {
            format!(
                "{}/{name}",
                dir.file_name().unwrap_or_default().to_string_lossy()
            )
        };
        if let Ok(raw) = tokio::fs::read_to_string(path.join("phl-plugin.json")).await {
            let Ok(marker) = serde_json::from_str::<PluginMarker>(&raw) else {
                continue;
            };
            // Markers written before the catalog id was recorded fall back to the
            // registry id — a slightly wrong label beats losing the install.
            let registry_id = if marker.registry_id.is_empty() {
                name
            } else {
                marker.registry_id
            };
            let plugin_id = marker
                .plugin_id
                .filter(|id| !id.is_empty())
                .unwrap_or_else(|| registry_id.clone());
            out.push(InstalledPluginInfo {
                enabled: !disabled.contains(&registry_id),
                registry_id,
                plugin_id,
                version: marker.version,
                source: marker.source,
                trust: if marker.trust.is_empty() {
                    "unknown".to_string()
                } else {
                    marker.trust
                },
                linked: false,
                manageable: true,
                display_name: None,
            });
            continue;
        }
        if let Some(&disabled_here) = declared.get(&name) {
            let manifest = package_json_manifest(&path).await;
            let version = manifest.as_ref().map(manifest_version).unwrap_or_default();
            let display_name = manifest.as_ref().and_then(manifest_title);
            out.push(InstalledPluginInfo {
                enabled: !disabled_here,
                registry_id: name.clone(),
                plugin_id: name.clone(),
                version,
                source: None,
                trust: "unknown".to_string(),
                linked: bundles.get(&name).copied().unwrap_or(false),
                manageable: true,
                display_name,
            });
            continue;
        }

        // `dsh plugin add` installs a native bundle through
        // `dsh.profile.bundles`; its Cordis rows live in the bundle's own
        // patch, so they never appear in the profile-level patch scanned
        // above. Show the package as externally managed and keep PHL's
        // one-plugin enable/uninstall controls away from the bundle layer.
        let Some(&linked) = bundles.get(&name) else {
            continue;
        };
        let Some(manifest) = package_json_manifest(&path).await else {
            continue;
        };
        if !is_dsh_bundle(&manifest) {
            continue;
        }
        let mounts = bundle_mounts(&path, &manifest).await;
        let enabled = if mounts.is_empty() {
            !disabled.contains(&name)
        } else {
            mounts
                .iter()
                .any(|(id, disabled_in_bundle)| !disabled_in_bundle && !disabled.contains(id))
        };
        out.push(InstalledPluginInfo {
            enabled,
            registry_id: name.clone(),
            plugin_id: name,
            version: manifest_version(&manifest),
            source: None,
            trust: "unknown".to_string(),
            linked,
            manageable: false,
            display_name: manifest_title(&manifest),
        });
    }
}

async fn package_json_manifest(pkg_dir: &Path) -> Option<serde_json::Value> {
    let Ok(raw) = tokio::fs::read_to_string(pkg_dir.join("package.json")).await else {
        return None;
    };
    serde_json::from_str::<serde_json::Value>(&raw).ok()
}

fn manifest_version(manifest: &serde_json::Value) -> String {
    manifest
        .get("version")
        .and_then(|v| v.as_str())
        .map(str::to_owned)
        .unwrap_or_default()
}

fn manifest_title(manifest: &serde_json::Value) -> Option<String> {
    manifest
        .pointer("/meta/title")?
        .as_str()
        .filter(|title| !title.trim().is_empty())
        .map(str::to_owned)
}

fn is_dsh_bundle(manifest: &serde_json::Value) -> bool {
    match manifest.pointer("/dsh/bundle/patch") {
        Some(serde_json::Value::String(path)) => !path.trim().is_empty(),
        Some(serde_json::Value::Array(paths)) => paths
            .iter()
            .any(|path| path.as_str().is_some_and(|value| !value.trim().is_empty())),
        _ => false,
    }
}

async fn bundle_mounts(package_dir: &Path, manifest: &serde_json::Value) -> Vec<(String, bool)> {
    let Some(patch) = manifest.pointer("/dsh/bundle/patch") else {
        return Vec::new();
    };
    let files: Vec<&str> = match patch {
        serde_json::Value::String(path) => vec![path],
        serde_json::Value::Array(paths) => {
            paths.iter().filter_map(serde_json::Value::as_str).collect()
        }
        _ => Vec::new(),
    };
    let Ok(package_root) = tokio::fs::canonicalize(package_dir).await else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for file in files {
        let relative = Path::new(file);
        if relative.is_absolute()
            || relative.components().any(|component| {
                matches!(
                    component,
                    Component::ParentDir | Component::RootDir | Component::Prefix(_)
                )
            })
        {
            continue;
        }
        let Ok(path) = tokio::fs::canonicalize(package_root.join(relative)).await else {
            continue;
        };
        if !path.starts_with(&package_root) {
            continue;
        }
        let Ok(text) = tokio::fs::read_to_string(path).await else {
            continue;
        };
        let lines: Vec<String> = text.lines().map(str::to_owned).collect();
        out.extend(super::cordis::declared_plugin_entries_in(&lines));
    }
    out
}
