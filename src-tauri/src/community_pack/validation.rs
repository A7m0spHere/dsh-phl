//! Defensive validation for imported community-pack dependency preparation.

use super::ImportMarker;
use std::path::Path;

pub(super) async fn reject_local_npm_policy(
    home: &Path,
    profile: &Path,
) -> Result<(), Vec<String>> {
    // Retry may encounter an instance imported by an older PHL. Do not
    // consume project-level package-manager policy from those archives.
    for dir in [home, profile] {
        for name in super::BLOCKED_NPM_POLICY_FILES {
            match tokio::fs::symlink_metadata(dir.join(name)).await {
                Ok(_) => {
                    return Err(vec![format!(
                        "社区整合包目录含 {name}，未运行 npm；请核对包来源后重新导入新版整合包"
                    )])
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(vec!["无法核对社区整合包的 npm 配置，未运行 npm".into()]),
            }
        }
    }

    Ok(())
}

pub(super) fn approved_profile_dependencies<'a>(
    package: &'a serde_json::Value,
    marker: &ImportMarker,
) -> Option<&'a serde_json::Map<String, serde_json::Value>> {
    let fields = package.as_object()?;
    if fields.len() != 4
        || fields.get("private")?.as_bool() != Some(true)
        || !fields.get("name")?.as_str()?.starts_with("dsh-profile-")
        || fields.get("dsh")?
            != &serde_json::json!({
                "profile": { "bundles": marker.bundles }
            })
    {
        return None;
    }
    fields.get("dependencies")?.as_object()
}

pub(super) fn resolved_sha_matches(short: &str, full: &str) -> bool {
    super::git_pin_state(short) == Some("short-unresolved")
        && super::git_pin_state(full) == Some("full")
        && full
            .get(..short.len())
            .is_some_and(|p| p.eq_ignore_ascii_case(short))
}

pub(super) fn valid_stored_dependency_plan(
    planned: &serde_json::Map<String, serde_json::Value>,
) -> bool {
    planned.iter().all(|(name, value)| {
        let Some(spec) = value.as_str() else {
            return false;
        };
        if !super::valid_npm_package_name(name) {
            return false;
        }
        if let Some(git) = spec.strip_prefix("github:") {
            let Some((repo, pin)) = git.rsplit_once('#') else {
                return false;
            };
            return super::valid_github_repo(repo)
                && repo.rsplit('/').next() == Some(name.as_str())
                && super::git_pin_state(pin).is_some();
        }
        super::valid_npm_version_pin(spec)
    })
}
