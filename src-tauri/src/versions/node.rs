//! A DSH version may support only part of a Node release line. Keep the
//! original declaration available offline and use the package we will run,
//! even if the remote catalog has changed since installation.

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use super::dependencies::{find_local_pnpm, find_npm_cli, npm_candidates};

pub(super) async fn package_range(dir: &Path) -> Option<String> {
    let manifest = tokio::fs::read(dir.join("package.json")).await.ok()?;
    let package: serde_json::Value = serde_json::from_slice(&manifest).ok()?;
    let range = package.pointer("/engines/node")?.as_str()?.trim();
    (!range.is_empty()).then(|| range.to_owned())
}

struct Requirement {
    range: String,
    alternatives: Vec<semver::VersionReq>,
}

impl Requirement {
    /// Missing or unparseable requirements leave the binding unverified.
    async fn read(dir: &Path) -> Option<Self> {
        let range = package_range(dir).await?;
        let alternatives = super::parse_npm_range(&range)?;
        Some(Self {
            range,
            alternatives,
        })
    }

    fn check(&self, actual: &str) -> Result<(), String> {
        let version = super::parse_semver(actual).ok_or_else(|| {
            format!(
                "无法验证 Node 版本，DSH 要求 {}。请检查运行时。",
                self.range
            )
        })?;
        if self.alternatives.iter().any(|req| req.matches(&version)) {
            return Ok(());
        }
        Err(format!(
            "当前 Node {version} 不满足 DSH 要求 {}，请在「运行时」页安装并选择符合要求的 Node。",
            self.range
        ))
    }
}

/// On create and trial preview, consult metadata without executing a managed
/// binary on behalf of a preview. An incomplete binding can be repaired later.
/// Launch always rechecks the actual executable, including legacy bindings.
pub(crate) async fn check_binding(root: &Path, version: &str, runtime: &str) -> Result<(), String> {
    let version = version.strip_prefix("dsh-").unwrap_or(version);
    if version.is_empty() || runtime.is_empty() {
        return Ok(());
    }
    super::sanitize_version(version)?;
    super::sanitize_version(runtime)?;
    let Some(req) = Requirement::read(&root.join("versions").join(version)).await else {
        return Ok(());
    };
    let actual = if runtime == "node-system" {
        crate::runtimes::probe_system_node_version().await
    } else {
        let marker = root.join("runtimes").join(runtime).join("phl-runtime.json");
        tokio::fs::read(marker)
            .await
            .ok()
            .and_then(|raw| serde_json::from_slice::<crate::runtimes::RuntimeMarker>(&raw).ok())
            .map(|marker| marker.version)
            .or_else(|| runtime.strip_prefix("node-").map(str::to_owned))
    };
    if let Some(actual) = actual.filter(|v| super::parse_semver(v).is_some()) {
        req.check(&actual)?;
    }
    Ok(())
}

/// Probe just once per launch for new packages. Pin this same absolute path
/// through any dependency repair and the actual spawn.
pub(crate) async fn launch_node(
    root: &Path,
    version: &str,
    runtime: &str,
) -> Result<PathBuf, String> {
    let req = Requirement::read(&root.join("versions").join(version)).await;
    if runtime == "node-system" && req.is_some() {
        let (node, actual) = tokio::task::spawn_blocking(|| {
            use crate::discovery::inspect::{resolve_system_node_within, NODE_PROBE_TIMEOUT};
            resolve_system_node_within(NODE_PROBE_TIMEOUT)
        })
        .await
        .map_err(|err| err.to_string())?
        .ok_or("系统 Node 不可用，请在「运行时」页安装 Node。")?;
        if let Some(req) = req {
            req.check(&actual)?;
        }
        return Ok(node);
    }
    let node = crate::launch::resolve_node(root, runtime)?;
    if let Some(req) = req {
        let actual = crate::runtimes::probe_node_version(&node)
            .await
            .ok_or_else(|| format!("无法验证 {runtime} 的实际版本，请检查运行时。"))?;
        req.check(&actual)?;
    }
    Ok(node)
}

/// An installed Node from a newer major can be incompatible while an older
/// one is usable. Walk the ordered candidates before falling back to the
/// system installation. A failed solve never promotes the staging directory.
pub(super) async fn install_node(
    root: &Path,
    staging: &Path,
    flag: &AtomicBool,
) -> Result<PathBuf, String> {
    let req = Requirement::read(staging).await;
    for node in npm_candidates(root) {
        if super::cancelled(flag) {
            return Err("cancelled".into());
        }
        if let Some(req) = &req {
            let Some(version) = crate::runtimes::probe_node_version(&node).await else {
                continue;
            };
            if req.check(&version).is_err() {
                continue;
            }
        }
        return Ok(node);
    }
    if super::cancelled(flag) {
        return Err("cancelled".into());
    }
    let system = tokio::task::spawn_blocking(|| {
        use crate::discovery::inspect::{resolve_system_node_within, NODE_PROBE_TIMEOUT};
        resolve_system_node_within(NODE_PROBE_TIMEOUT)
    })
    .await
    .map_err(|err| err.to_string())?;
    if let Some((node, version)) = system {
        if let Some(req) = req {
            req.check(&version)?;
        }
        if find_npm_cli(&node).is_some() || find_local_pnpm(&node).is_some() {
            return Ok(node);
        }
        return Err("未找到 npm 或 pnpm，请在「运行时」页安装带有 npm 的 Node。".into());
    }
    let detail = req
        .map(|r| format!("（DSH 要求 {}）", r.range))
        .unwrap_or_default();
    Err(format!(
        "没有可用于安装 DSH 依赖的 Node{detail}，请先在「运行时」页安装。"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn local_package_constrains_even_an_offline_binding() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let dir = root.join("versions/0.3.0-rc.2");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("package.json"),
            r#"{"engines":{"node":"^24.22.3 || >=26.13.1"}}"#,
        )
        .unwrap();
        for (runtime, accepted) in [
            ("24.22.2", false),
            ("24.22.3", true),
            ("25.9.0", false),
            ("26.13.0", false),
            ("26.13.1", true),
            ("27.0.0", true),
            ("26.14.0-rc.1", false),
        ] {
            let result = check_binding(root, "dsh-0.3.0-rc.2", &format!("node-{runtime}")).await;
            assert_eq!(result.is_ok(), accepted, "{runtime}: {result:?}");
        }
        std::fs::write(
            dir.join("package.json"),
            r#"{"engines":{"node":"invalid"}}"#,
        )
        .unwrap();
        assert!(Requirement::read(&dir).await.is_none());
    }
}
