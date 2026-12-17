//! Stricter npm runtime boundary used only for community-pack preparation.

use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
};

use serde::Deserialize;
use tokio::io::AsyncReadExt;

use super::{build_npm_args, find_npm_cli, spawn_dep_install_child, wait_dep_install_child};

const MIN_NPM: semver::Version = semver::Version::new(11, 16, 0);
const MAX_METADATA: u64 = 128 * 1024;
const SOURCE_FLAGS: &[&str] = &[
    "--allow-git=none",
    "--allow-remote=none",
    "--allow-directory=none",
    "--allow-file=none",
    "--global=false",
];

#[derive(Deserialize)]
struct NpmMetadata {
    name: String,
    version: String,
}

fn supported_npm(metadata: &NpmMetadata) -> bool {
    metadata.name == "npm"
        && metadata.version.len() <= 128
        && semver::Version::parse(&metadata.version).is_ok_and(|v| v.pre.is_empty() && v >= MIN_NPM)
}

async fn checked_npm_cli(node_program: &Path) -> Result<PathBuf, String> {
    let need = "社区整合包依赖需要自带 npm 11.16.0 或更新的稳定版 Node 运行时；请在「运行时」检查并更新后重试。";
    let cli = find_npm_cli(node_program).ok_or(need)?;
    let cli = tokio::fs::canonicalize(&cli).await.map_err(|_| need)?;
    let manifest = cli
        .parent()
        .and_then(Path::parent)
        .ok_or(need)?
        .join("package.json");
    // Read metadata adjacent to the exact npm entry point we will execute;
    // do not run a separate PATH lookup or a candidate to find its version.
    let file = tokio::fs::File::open(manifest).await.map_err(|_| need)?;
    let mut bytes = Vec::new();
    file.take(MAX_METADATA + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| need)?;
    if bytes.len() as u64 > MAX_METADATA {
        return Err(need.into());
    }
    let metadata: NpmMetadata = serde_json::from_slice(&bytes).map_err(|_| need)?;
    if !supported_npm(&metadata) {
        return Err(need.into());
    }
    Ok(cli)
}

fn profile_args(install_dir: &Path, registry: &str, clean: &Path) -> Vec<OsString> {
    let mut args = build_npm_args(install_dir, registry, Some(clean));
    args.extend(SOURCE_FLAGS.iter().map(|s| OsString::from(*s)));
    args.push("--userconfig".into());
    args.push(clean.join("user.npmrc").into_os_string());
    args.push("--globalconfig".into());
    args.push(clean.join("global.npmrc").into_os_string());
    args
}

/// Deliberately no fallback to an older npm. The minimum implements the
/// direct and transitive source controls; regular DSH installation retains
/// its distinct runtime/registry behavior.
pub(crate) async fn run_profile_npm_install(
    node_program: &Path,
    install_dir: &Path,
    registry_base: &str,
    flag: &AtomicBool,
    on_progress: &(dyn Fn(f64) + Send + Sync),
) -> Result<(), String> {
    let npm_cli = checked_npm_cli(node_program).await?;
    let clean = tempfile::tempdir().map_err(|_| "无法创建隔离的 npm 配置目录")?;
    let clean_path = clean
        .path()
        .canonicalize()
        .map_err(|_| "无法准备 npm 配置目录")?;
    let install_dir = install_dir
        .canonicalize()
        .map_err(|_| "无法打开社区整合包目录")?;
    if clean_path.starts_with(&install_dir) {
        return Err("npm 配置目录不能在社区整合包目录下".into());
    }
    for name in ["user.npmrc", "global.npmrc"] {
        std::fs::write(clean_path.join(name), b"").map_err(|_| "无法写入空白 npm 配置")?;
    }
    let mut command = tokio::process::Command::new(node_program);
    for (key, _) in std::env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_lowercase()
            .starts_with("npm_config_")
        {
            command.env_remove(key);
        }
    }
    command
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .arg(npm_cli)
        .args(profile_args(&install_dir, registry_base, &clean_path))
        .current_dir(&install_dir);
    on_progress(0.0);
    let child = spawn_dep_install_child(&mut command, "npm")?;
    wait_dep_install_child(child, "npm", flag, on_progress).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minimum_requires_stable_npm_version() {
        let valid = |name: &str, version: &str| {
            supported_npm(&NpmMetadata {
                name: name.into(),
                version: version.into(),
            })
        };
        assert!(valid("npm", "11.16.0"));
        assert!(valid("npm", "11.17.0"));
        assert!(!valid("npm", "11.15.9"));
        assert!(!valid("npm", "12.0.0-beta.1"));
        assert!(!valid("other", "11.16.0"));
    }

    #[test]
    fn community_argv_uses_protected_flags_and_clean_configuration() {
        let clean = Path::new("clean");
        let args = profile_args(Path::new("profile"), "https://registry.npmjs.org", clean);
        for flag in SOURCE_FLAGS
            .iter()
            .copied()
            .chain(std::iter::once("--ignore-scripts"))
        {
            assert!(args.iter().any(|arg| arg == flag), "{flag}");
        }
        for (key, name) in [
            ("--userconfig", "user.npmrc"),
            ("--globalconfig", "global.npmrc"),
        ] {
            let index = args.iter().position(|arg| arg == key).unwrap();
            assert_eq!(Path::new(&args[index + 1]), clean.join(name));
        }
    }
}
