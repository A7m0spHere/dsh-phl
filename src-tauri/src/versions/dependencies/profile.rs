//! Stricter npm runtime boundary used only for community-pack preparation.

use std::{
    ffi::OsString,
    io::Read,
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
};

use serde::Deserialize;

use super::{build_npm_args, find_npm_cli, spawn_dep_install_child, wait_dep_install_child};

const MIN_NPM: semver::Version = semver::Version::new(11, 16, 0);
const MAX_METADATA: u64 = 128 * 1024;
pub(crate) const COMMUNITY_NPM_RUNTIME_HINT: &str =
    "未找到符合条件的社区包依赖准备环境。请在「运行时」安装自带 npm 11.16.0 或更新稳定版的 Node 后重试；不需要更换实例绑定。";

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

fn checked_npm_cli(node_program: &Path) -> Result<PathBuf, String> {
    let need = COMMUNITY_NPM_RUNTIME_HINT;
    let cli = find_npm_cli(node_program).ok_or(need)?;
    let cli = std::fs::canonicalize(&cli).map_err(|_| need)?;
    let manifest = cli
        .parent()
        .and_then(Path::parent)
        .ok_or(need)?
        .join("package.json");
    // Read metadata adjacent to the exact npm entry point we will execute;
    // do not run a separate PATH lookup or a candidate to find its version.
    let file = std::fs::File::open(manifest).map_err(|_| need)?;
    let mut bytes = Vec::new();
    file.take(MAX_METADATA + 1)
        .read_to_end(&mut bytes)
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

/// Managed runtime used for dependency preparation, independently of the
/// bound runtime used to launch DSH. Callers lock this exact ID.
#[derive(Clone, Debug)]
pub(crate) struct CommunityNpmRuntime {
    pub runtime_id: String,
    pub node: PathBuf,
}

pub(crate) fn pick_community_npm(root: &Path, bound: &str) -> Option<CommunityNpmRuntime> {
    let eligible = |node: PathBuf| {
        let rel = node.strip_prefix(root.join("runtimes")).ok()?;
        let runtime_id = rel.components().next()?.as_os_str().to_str()?.to_owned();
        (node.is_file() && checked_npm_cli(&node).is_ok())
            .then_some(CommunityNpmRuntime { runtime_id, node })
    };
    if bound != "node-system" {
        if let Ok(bound) = crate::paths::sanitize_segment(bound, "运行时 id") {
            let node =
                crate::launch::runtime_bin_dir(root, &bound).join(crate::launch::node_binary());
            if let Some(chosen) = eligible(node) {
                return Some(chosen);
            }
        }
    }
    super::npm_candidates(root).find_map(eligible)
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
    let npm_cli = checked_npm_cli(node_program)?;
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

    #[test]
    fn selects_compatible_managed_node_without_changing_binding_or_running_it() {
        fn runtime(root: &Path, id: &str, version: &str) {
            let bin = crate::launch::runtime_bin_dir(root, id);
            let npm = bin.join("node_modules/npm");
            std::fs::create_dir_all(npm.join("bin")).unwrap();
            std::fs::write(bin.join(crate::launch::node_binary()), b"not an executable").unwrap();
            std::fs::write(npm.join("bin/npm-cli.js"), b"not executed").unwrap();
            std::fs::write(
                npm.join("package.json"),
                serde_json::to_vec(&serde_json::json!({"name":"npm","version":version})).unwrap(),
            )
            .unwrap();
        }
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        runtime(root, "node-24.0.0", "11.15.9");
        assert!(pick_community_npm(root, "node-24.0.0").is_none());
        assert!(pick_community_npm(root, "node-system").is_none());
        runtime(root, "node-24.22.3", "11.16.0");
        runtime(root, "node-26.0.0", "11.18.0");
        runtime(root, "node-27.0.0", "12.0.0-rc.1");
        assert_eq!(
            pick_community_npm(root, "node-24.0.0").unwrap().runtime_id,
            "node-26.0.0"
        );
        assert_eq!(
            pick_community_npm(root, "node-system").unwrap().runtime_id,
            "node-26.0.0"
        );
        assert_eq!(
            pick_community_npm(root, "node-24.22.3").unwrap().runtime_id,
            "node-24.22.3"
        );
    }
}
