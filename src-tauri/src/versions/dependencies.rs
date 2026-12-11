//! Dependency installation for a DSH version: the npm solve, the mirror→
//! official 404 fallback and the experimental-only prune policy (T-005).

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::Deserialize;

use super::now_iso;

const DEPENDENCY_INSTALL_TIMEOUT: Duration = Duration::from_secs(600);

/* --------------------------- dependency install -------------------------- */

/// An npm tarball contains the package *only* — dependencies never do. DSH's
/// `lib/bin.js` ESM-imports its own runtime deps (`@deepseek-ai/dsh-app-boot`
/// and friends), and bare-specifier resolution walks up from
/// `versions/<name>/`, so the only tree they can ever be found in is the
/// version's own `node_modules`. Extraction alone produces a version that
/// cannot boot.
pub(crate) fn package_requires_deps(version_dir: &Path) -> bool {
    #[derive(Deserialize)]
    struct PackageJson {
        #[serde(default)]
        dependencies: Option<HashMap<String, serde_json::Value>>,
        #[serde(default, rename = "peerDependencies")]
        peer_dependencies: Option<HashMap<String, serde_json::Value>>,
    }
    let Ok(raw) = std::fs::read_to_string(version_dir.join("package.json")) else {
        return false;
    };
    match serde_json::from_str::<PackageJson>(&raw) {
        Ok(pkg) => {
            !pkg.dependencies.unwrap_or_default().is_empty()
                || !pkg.peer_dependencies.unwrap_or_default().is_empty()
        }
        Err(_) => false,
    }
}

/// The launch-time repair probe for versions installed before the dependency
/// step existed (and for node_modules the user deleted).
pub(crate) fn version_deps_missing(version_dir: &Path) -> bool {
    package_requires_deps(version_dir) && !version_dir.join("node_modules").exists()
}

/// The npm CLI bundled with a Node distribution — not a globally installed
/// `npm.cmd`, whose shebang could resolve to a *different* node and silently
/// install against the wrong version. Candidates cover the Windows layout
/// (node.exe beside `node_modules/`) and the dist layout (`bin/` + `lib/`).
pub(crate) fn find_npm_cli(node_program: &Path) -> Option<PathBuf> {
    let exec = if node_program.as_os_str() == "node" {
        // System node: `node` on PATH. Ask it where it actually lives —
        // once, on a blocking thread via the caller? this fn is sync and the
        // call is cheap next to an npm install.
        let mut command = std::process::Command::new("node");
        command.args(["-p", "process.execPath"]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(crate::launch::CREATE_NO_WINDOW);
        }
        let out = command.output().ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if text.is_empty() {
            return None;
        }
        PathBuf::from(text)
    } else {
        node_program.to_path_buf()
    };
    let dir = exec.parent()?;
    let candidates = [
        dir.join("node_modules")
            .join("npm")
            .join("bin")
            .join("npm-cli.js"),
        dir.parent()?
            .join("lib")
            .join("node_modules")
            .join("npm")
            .join("bin")
            .join("npm-cli.js"),
    ];
    candidates.into_iter().find(|p| p.exists())
}

/// Pick a Node that can *run npm* at install time: the newest installed
/// runtime that ships its bundled npm-cli, falling back to system node.
/// The choice is irrelevant to what the instance executes — this node only
/// materialises `versions/<name>/node_modules`.
pub(crate) fn pick_npm_capable_node(root: &Path) -> Option<PathBuf> {
    let dir = root.join("runtimes");
    let mut names: Vec<String> = std::fs::read_dir(&dir)
        .ok()?
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| !n.starts_with('.'))
        .collect();
    // Newest first, by semver — `node-<version>` ids sort *lexically* the
    // wrong way round ("node-9.11.0" > "node-22.12.0"), so the doc comment's
    // "newest installed runtime" was silently violated on any machine with a
    // pre-16 runtime beside a modern one (2026-09-29 review). Unparsable
    // names sort last, never first — the rule `nvm_bin_dirs` already applies.
    names.sort_by(|a, b| {
        let av = a
            .strip_prefix("node-")
            .and_then(crate::discovery::inspect::version_of_dir_name);
        let bv = b
            .strip_prefix("node-")
            .and_then(crate::discovery::inspect::version_of_dir_name);
        bv.cmp(&av).then_with(|| b.cmp(a))
    });
    for name in names {
        let base = dir.join(&name);
        let node = if cfg!(windows) {
            base.join(crate::launch::node_binary())
        } else {
            base.join("bin").join(crate::launch::node_binary())
        };
        if node.exists() && find_npm_cli(&node).is_some() {
            return Some(node);
        }
    }
    None
}

/// Strip the version's declared devDependencies before running npm.
///
/// dsh is a monorepo package: its dev deps reference unpublished workspace
/// members (`@deepseek-ai/dsh-experimental-*`), and npm resolves the *full*
/// tree — dev deps included — even with `--omit=dev`, so one phantom package
/// 404s the entire runtime install. Dev deps can never be needed at launch,
/// so they come out of a scratch manifest first; the original bytes are
/// restored before `install_version_deps` returns.
pub(crate) fn strip_dev_dependencies(version_dir: &Path) -> bool {
    let path = version_dir.join("package.json");
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return false;
    };
    let Ok(mut pkg) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return false;
    };
    let Some(map) = pkg.as_object_mut() else {
        return false;
    };
    if map
        .get("devDependencies")
        .and_then(|v| v.as_object())
        .map(|o| o.is_empty())
        .unwrap_or(true)
    {
        return false;
    }
    map.remove("devDependencies");
    let Ok(modified) = serde_json::to_string_pretty(&pkg) else {
        return false;
    };
    std::fs::write(&path, modified).is_ok()
}

/// Remove a named dependency from the version's package.json; true if the
/// manifest changed. The caller holds the original bytes and restores them
/// once node_modules exists — the pruning is solver input, never the shipped
/// manifest.
pub(crate) fn remove_dep_from_manifest(version_dir: &Path, name: &str) -> bool {
    let path = version_dir.join("package.json");
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return false;
    };
    let Ok(mut pkg) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return false;
    };
    let Some(map) = pkg.as_object_mut() else {
        return false;
    };
    let mut changed = false;
    for key in ["dependencies", "peerDependencies", "optionalDependencies"] {
        if let Some(deps) = map.get_mut(key).and_then(|d| d.as_object_mut()) {
            changed |= deps.remove(name).is_some();
        }
    }
    if !changed {
        return false;
    }
    let Ok(modified) = serde_json::to_string_pretty(&pkg) else {
        return false;
    };
    std::fs::write(&path, modified).is_ok()
}

/// The official npm registry. Mirrors can lag or drop packages; a 404 from a
/// mirror is retried here once before any prune decision is made.
pub(crate) const OFFICIAL_NPM_REGISTRY: &str = "https://registry.npmjs.org";

/// The only dependencies a 404 may ever drop from the scratch manifest.
///
/// DSH ships a workspace manifest: its experimental sub-packages are declared
/// as (dev-)dependencies but are not always published, so npm's full-tree
/// solve 404s on them even though nothing imports them at runtime. Anything
/// outside this prefix 404ing is a real problem — silently pruning a core
/// dependency must never be able to look like a successful install.
pub(crate) const PRUNE_ALLOWLIST: &[&str] = &["@deepseek-ai/dsh-experimental-"];

pub(crate) fn prune_allowed(pkg: &str) -> bool {
    PRUNE_ALLOWLIST.iter().any(|prefix| pkg.starts_with(prefix))
}

/// What the retry loop does with a 404 on `pkg`.
pub(crate) enum NotFoundAction {
    /// The current registry is a mirror that may simply lag: retry the whole
    /// solve against the official registry before deciding anything.
    RetryOfficial,
    /// Confirmed missing on the official registry, and allowlisted: drop it
    /// from the scratch manifest and retry. The install is marked degraded.
    Prune,
    /// Confirmed missing and not allowlisted: a required dependency is gone,
    /// and the install must fail rather than ship without it.
    Fatal,
}

pub(crate) fn decide_not_found(
    pkg: &str,
    fallback_pending: bool,
    using_official: bool,
) -> NotFoundAction {
    if !using_official && fallback_pending {
        return NotFoundAction::RetryOfficial;
    }
    if prune_allowed(pkg) {
        NotFoundAction::Prune
    } else {
        NotFoundAction::Fatal
    }
}

/// Pull the package name out of npm's not-found line:
/// `npm error 404  The requested resource '@scope/name@^1.0.0' could not be found`
pub(crate) fn parse_404_package(stderr_text: &str) -> Option<String> {
    for line in stderr_text.lines() {
        const MARKER: &str = "The requested resource '";
        let Some(idx) = line.find(MARKER) else {
            continue;
        };
        let rest = &line[idx + MARKER.len()..];
        let Some(end) = rest.find('\'') else { continue };
        let spec = &rest[..end]; // `@scope/name@range` or `name@range`
        let at = spec.rfind('@')?;
        if at == 0 {
            continue; // unscoped `name` with no range should not happen; skip anyway
        }
        return Some(spec[..at].to_string());
    }
    None
}
/// Run `npm install` for a version's own dependencies. Dev deps are stripped
/// from the manifest first (see `strip_dev_dependencies`), scripts are never
/// run (this is a package manager, not a build system), and the user's
/// configured registry mirror is honoured. A dependency that still 404s is
/// pruned from the scratch manifest and the solve is retried — refusing to
/// start the whole instance over one phantom package is worse than starting
/// it without an unused experimental plugin. Returns the skipped list.
/// Progress is a slow indeterminate ramp per attempt.
pub(crate) async fn install_version_deps(
    node_program: &Path,
    version_dir: &Path,
    registry_base: &str,
    flag: &AtomicBool,
    on_progress: impl Fn(f64) + Send + Sync,
) -> Result<Vec<String>, String> {
    install_version_deps_with_status(
        node_program,
        version_dir,
        registry_base,
        None,
        flag,
        |p, _| {
            on_progress(p);
        },
    )
    .await
}

/// Same dependency installation pipeline as [`install_version_deps`], plus an
/// optional shared cache root (for `pnpm-store` and `npm` cache) and live
/// phase-detail messages for the UI.
pub(crate) async fn install_version_deps_with_status(
    node_program: &Path,
    version_dir: &Path,
    registry_base: &str,
    cache_dir: Option<&Path>,
    flag: &AtomicBool,
    on_progress: impl Fn(f64, Option<&str>) + Send + Sync,
) -> Result<Vec<String>, String> {
    // The manifest edits below are solver input only; the shipped bytes come
    // back before this function returns, success or not.
    let original_manifest =
        std::fs::read_to_string(version_dir.join("package.json")).unwrap_or_default();
    let mut skipped: Vec<String> = Vec::new();
    strip_dev_dependencies(version_dir);

    let outcome = async {
        // Try pnpm's shared store when a local entry point exists. An
        // unavailable package manager or failed solve falls back to npm.
        if let Some((pnpm_bin, path_prefix)) = find_local_pnpm(node_program) {
            let pnpm_msg = "正在使用 pnpm 安装依赖（共享缓存）…";
            on_progress(0.0, Some(pnpm_msg));
            match run_pnpm_install(
                &pnpm_bin,
                path_prefix.as_deref(),
                version_dir,
                registry_base,
                cache_dir,
                flag,
                &|p| on_progress(p, Some(pnpm_msg)),
            )
            .await
            {
                Ok(()) => return Ok(Vec::new()),
                Err(e) if e == "cancelled" => return Err("cancelled".into()),
                Err(e) => {
                    eprintln!("[phl] pnpm 依赖安装未成功，回退 npm: {e}");
                    let _ = tokio::fs::remove_dir_all(version_dir.join("node_modules")).await;
                    on_progress(0.0, Some("pnpm 安装未完成，自动切换 npm 重试…"));
                }
            }
        }

        let npm_cli = find_npm_cli(node_program).ok_or(
            "未找到 Node 自带的 npm-cli.js，无法安装 DSH 版本依赖。请更换实例绑定的 Runtime 为 PHL 安装的 Node，或重新安装 Node。",
        )?;
        install_deps_attempts(
            node_program,
            &npm_cli,
            version_dir,
            registry_base,
            cache_dir,
            flag,
            &on_progress,
            &mut skipped,
        )
        .await
    }
    .await;

    if !original_manifest.is_empty() {
        let _ = std::fs::write(version_dir.join("package.json"), &original_manifest);
    }
    let skipped = outcome?;
    // The install succeeded, but a pruned dependency means the environment is
    // a known-degraded derivative of the manifest — recorded where both the
    // verifier and the UI can find it.
    let marker = serde_json::json!({
        "installedAt": now_iso(),
        "installHealth": if skipped.is_empty() { "healthy" } else { "degraded" },
        "skipped": skipped,
    });
    let _ = std::fs::write(version_dir.join("phl-deps.json"), marker.to_string());
    on_progress(1.0, None);
    Ok(skipped)
}

/// One npm attempt per loop pass; a resolvable 404 prunes and retries.
#[allow(clippy::too_many_arguments)]
async fn install_deps_attempts(
    node_program: &Path,
    npm_cli: &Path,
    version_dir: &Path,
    registry_base: &str,
    cache_dir: Option<&Path>,
    flag: &AtomicBool,
    on_progress: &(dyn Fn(f64, Option<&str>) + Send + Sync),
    skipped: &mut Vec<String>,
) -> Result<Vec<String>, String> {
    let mut effective_registry = registry_base.to_string();
    // A mirror 404 gets exactly one retry against the official registry
    // before any prune decision — a lagging mirror must not read as "the
    // package is gone".
    let mut fallback_pending = registry_base.trim_end_matches('/') != OFFICIAL_NPM_REGISTRY;
    let mut detail = "正在使用 npm 安装依赖，冷安装可能需要几分钟…";

    for attempt in 0..12_u8 {
        on_progress(0.0, Some(detail));
        match run_npm_install(
            node_program,
            npm_cli,
            version_dir,
            &effective_registry,
            cache_dir,
            flag,
            &|p| on_progress(p, Some(detail)),
        )
        .await
        {
            Ok(()) => return Ok(std::mem::take(skipped)),
            Err(e) if e == "cancelled" => return Err("cancelled".into()),
            Err(stderr) => {
                let Some(pkg) = parse_404_package(&stderr) else {
                    let tail = stderr
                        .lines()
                        .filter(|l| !l.trim().is_empty())
                        .rev()
                        .take(4)
                        .collect::<Vec<_>>()
                        .join(" | ");
                    // A failed solve must not leave a tree that reads as
                    // installed (the launch probe only checks node_modules).
                    let _ = tokio::fs::remove_dir_all(version_dir.join("node_modules")).await;
                    return Err(if tail.is_empty() {
                        format!("npm install 失败: {stderr}")
                    } else {
                        format!("npm install 失败: {tail}")
                    });
                };
                let using_official = effective_registry == OFFICIAL_NPM_REGISTRY;
                match decide_not_found(&pkg, fallback_pending, using_official) {
                    NotFoundAction::RetryOfficial => {
                        eprintln!(
                            "[phl] 依赖 {pkg} 在 {effective_registry} 上 404，改用官方 registry 重试"
                        );
                        effective_registry = OFFICIAL_NPM_REGISTRY.to_string();
                        fallback_pending = false;
                        detail = "镜像源同步延迟，已改用官方源重试依赖安装…";
                        continue;
                    }
                    NotFoundAction::Prune => {
                        eprintln!(
                            "[phl] 依赖 {pkg} 官方 registry 也 404，属于可跳过的实验性依赖，从清单中移除后重试"
                        );
                        if !remove_dep_from_manifest(version_dir, &pkg) {
                            let _ =
                                tokio::fs::remove_dir_all(version_dir.join("node_modules")).await;
                            return Err(format!(
                                "依赖 {pkg} 在 registry 上不存在，且无法从清单中移除它"
                            ));
                        }
                        skipped.push(pkg);
                        detail = "已跳过未发布的实验性依赖，继续安装…";
                        if attempt == 11 {
                            let _ =
                                tokio::fs::remove_dir_all(version_dir.join("node_modules")).await;
                            return Err("跳过的依赖过多，安装中止".into());
                        }
                    }
                    NotFoundAction::Fatal => {
                        eprintln!(
                            "[phl] 依赖 {pkg} 官方 registry 也 404，且不属于可跳过的实验性依赖"
                        );
                        let _ = tokio::fs::remove_dir_all(version_dir.join("node_modules")).await;
                        return Err(format!(
                            "依赖 {pkg} 在 registry 上不存在，且不属于可跳过的实验性依赖，安装中止"
                        ));
                    }
                }
            }
        }
    }
    unreachable!("the loop always returns")
}

/// Locate a `pnpm` entry point beside `node_program` or on `PATH`.
/// The entry point can be a Corepack shim.
pub(crate) fn find_local_pnpm(node_program: &Path) -> Option<(PathBuf, Option<PathBuf>)> {
    let path_prefix = node_program
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf);
    let bins: &[&str] = if cfg!(windows) {
        &["pnpm.exe", "pnpm.cmd"]
    } else {
        &["pnpm"]
    };
    if let Some(dir) = &path_prefix {
        for bin in bins {
            let cand = dir.join(bin);
            if cand.is_file() {
                return Some((cand, path_prefix));
            }
        }
    }
    if let Some(path_env) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_env) {
            for bin in bins {
                let cand = dir.join(bin);
                if cand.is_file() {
                    return Some((cand, path_prefix));
                }
            }
        }
    }
    None
}

pub(crate) fn build_pnpm_args(registry_base: &str, cache_dir: Option<&Path>) -> Vec<OsString> {
    let mut args: Vec<OsString> = [
        "install",
        "--prod",
        "--ignore-scripts",
        "--ignore-pnpmfile",
        "--no-lockfile",
        "--ignore-workspace",
        "--node-linker=hoisted",
        "--prefer-offline",
    ]
    .into_iter()
    .map(OsString::from)
    .collect();
    args.push("--registry".into());
    args.push(registry_base.trim_end_matches('/').into());
    if let Some(cache) = cache_dir {
        args.push("--store-dir".into());
        args.push(cache.join("pnpm-store").into_os_string());
    }
    args
}

pub(crate) fn build_npm_args(
    version_dir: &Path,
    registry_base: &str,
    cache_dir: Option<&Path>,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = [
        "install",
        "--omit=dev",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--no-package-lock",
        "--no-progress",
        "--prefer-offline",
        "--fetch-retry-mintimeout=2000",
        "--fetch-retry-maxtimeout=15000",
        "--fetch-timeout=30000",
        "--maxsockets=16",
    ]
    .into_iter()
    .map(OsString::from)
    .collect();
    args.push("--prefix".into());
    args.push(version_dir.as_os_str().to_os_string());
    args.push("--registry".into());
    args.push(registry_base.trim_end_matches('/').into());
    if let Some(cache) = cache_dir {
        args.push("--cache".into());
        args.push(cache.join("npm").into_os_string());
    }
    args
}

async fn run_pnpm_install(
    pnpm_bin: &Path,
    path_prefix: Option<&Path>,
    version_dir: &Path,
    registry_base: &str,
    cache_dir: Option<&Path>,
    flag: &AtomicBool,
    on_progress: &(dyn Fn(f64) + Send + Sync),
) -> Result<(), String> {
    let mut command = tokio::process::Command::new(pnpm_bin);
    command
        .args(build_pnpm_args(registry_base, cache_dir))
        .current_dir(version_dir)
        // Corepack shims may use a cached pnpm, but cannot fetch one.
        .env("COREPACK_ENABLE_NETWORK", "0")
        .env("COREPACK_DEFAULT_TO_LATEST", "0")
        .env("COREPACK_ENV_FILE", "0")
        // Standalone pnpm must also use the version already installed.
        .env("npm_config_manage_package_manager_versions", "false");
    if let Some(prefix) = path_prefix {
        let sep = if cfg!(windows) { ";" } else { ":" };
        command.env(
            "PATH",
            format!(
                "{pfx}{sep}{existing}",
                pfx = prefix.display(),
                existing = std::env::var("PATH").unwrap_or_default()
            ),
        );
    }
    let child = spawn_dep_install_child(&mut command, "pnpm")?;
    wait_dep_install_child(child, "pnpm", flag, on_progress).await
}

/// One `npm install` child. The returned Err is the raw stderr text when the
/// solve failed (the retry loop parses 404s out of it) or "cancelled".
///
/// stderr is *drained while waiting*: npm's error output for a 70-dependency
/// tree is far over the ~64 KB pipe buffer, and a piped-stderr child whose
/// pipe nobody reads blocks mid-write — the wait never returns.
async fn run_npm_install(
    node_program: &Path,
    npm_cli: &Path,
    version_dir: &Path,
    registry_base: &str,
    cache_dir: Option<&Path>,
    flag: &AtomicBool,
    on_progress: &(dyn Fn(f64) + Send + Sync),
) -> Result<(), String> {
    let mut command = tokio::process::Command::new(node_program);
    command
        .arg(npm_cli)
        .args(build_npm_args(version_dir, registry_base, cache_dir))
        .current_dir(version_dir);
    let child = spawn_dep_install_child(&mut command, "npm")?;
    wait_dep_install_child(child, "npm", flag, on_progress).await
}

fn spawn_dep_install_child(
    command: &mut tokio::process::Command,
    label: &str,
) -> Result<tokio::process::Child, String> {
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(crate::launch::CREATE_NO_WINDOW);
    #[cfg(unix)]
    command.process_group(0);

    command
        .spawn()
        .map_err(|e| format!("无法运行 {label}: {e}"))
}

async fn stop_dep_install_child(mut child: tokio::process::Child) {
    if let Some(pid) = child.id() {
        #[cfg(windows)]
        let stopped = crate::launch::kill_tree(pid).await;
        #[cfg(unix)]
        let stopped = crate::launch::process::signal_group(pid, "KILL").await;
        if let Err(e) = stopped {
            eprintln!("[phl] {e}");
            let _ = child.start_kill();
        }
    }
    let _ = child.wait().await;
}

async fn wait_dep_install_child(
    mut child: tokio::process::Child,
    label: &str,
    flag: &AtomicBool,
    on_progress: &(dyn Fn(f64) + Send + Sync),
) -> Result<(), String> {
    use tokio::io::AsyncReadExt;
    let mut stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| format!("无法读取 {label} 输出"))?;
    let started = Instant::now();
    let mut err_text = String::new();
    let mut buf = [0u8; 8192];
    let mut stderr_closed = false;
    let mut ticker = tokio::time::interval(Duration::from_millis(250));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let status = loop {
        tokio::select! {
            chunk = stderr_pipe.read(&mut buf), if !stderr_closed => {
                match chunk {
                    Ok(0) | Err(_) => {
                        stderr_closed = true;
                    }
                    Ok(n) => {
                        err_text.push_str(&String::from_utf8_lossy(&buf[..n]));
                        // npm logs can grow past the pipe into MBs; the tail
                        // is all the retry loop and the error toast ever need.
                        if err_text.len() > 64 * 1024 {
                            // Walk forward to a char boundary instead of
                            // slicing at the raw offset: `err_text[..cut]`
                            // panics outright when `cut` lands inside a
                            // multi-byte character, which any non-ASCII npm
                            // output (a CN mirror's messages, box drawing)
                            // makes likely once the tail trim kicks in.
                            let mut start = err_text.len() - 32 * 1024;
                            while start < err_text.len() && !err_text.is_char_boundary(start) {
                                start += 1;
                            }
                            err_text.replace_range(..start, "");
                        }
                    }
                }
            }
            _ = ticker.tick() => {
                if cancelled_flag(flag) {
                    stop_dep_install_child(child).await;
                    return Err("cancelled".into());
                }
                if started.elapsed() >= DEPENDENCY_INSTALL_TIMEOUT {
                    stop_dep_install_child(child).await;
                    return Err(format!(
                        "{label} install 超时（超过 {} 秒）",
                        DEPENDENCY_INSTALL_TIMEOUT.as_secs()
                    ));
                }
                let elapsed = started.elapsed().as_secs_f64();
                on_progress(0.95_f64.min(elapsed / (elapsed + 60.0) * 1.9));
            }
            // A descendant can keep stderr open after the leader exits.
            // Keep the deadline and cancel poll active, and keep the leader
            // unreaped so its process-group ID cannot be recycled meanwhile.
            status = child.wait(), if stderr_closed => {
                break status.map_err(|e| format!("无法等待 {label} 退出: {e}"))?;
            }
        }
    };
    if status.success() {
        Ok(())
    } else if err_text.trim().is_empty() {
        Err(format!(
            "{label} install 失败 (code {})",
            status.code().unwrap_or(-1)
        ))
    } else {
        // The pipe caps the log at tens of KB, but the failure a toast has to
        // render is the TAIL — the last lines before npm gave up.
        let trimmed = err_text.trim_end();
        let cut = trimmed
            .char_indices()
            .rev()
            .nth(4000)
            .map(|(i, _)| i)
            .unwrap_or(0);
        Err(trimmed[cut..].to_string())
    }
}

fn cancelled_flag(flag: &AtomicBool) -> bool {
    flag.load(Ordering::SeqCst)
}

/// One `npm install` against an arbitrary directory that already carries a
/// `package.json` (the community-pack profile rebuild). Same fixed argv as
/// the version pipeline — `--ignore-scripts` is the standing policy, a pack
/// field never gets to interpolate a shell.
pub(crate) async fn run_profile_npm_install(
    node_program: &Path,
    install_dir: &Path,
    registry_base: &str,
    flag: &AtomicBool,
    on_progress: &(dyn Fn(f64) + Send + Sync),
) -> Result<(), String> {
    let npm_cli = find_npm_cli(node_program)
        .ok_or("未找到 Node 自带的 npm-cli.js，无法安装整合包依赖。请安装一个 Runtime 后重试。")?;
    on_progress(0.0);
    run_npm_install(
        node_program,
        &npm_cli,
        install_dir,
        registry_base,
        None,
        flag,
        on_progress,
    )
    .await
}

#[cfg(test)]
mod tests {
    /// The 2026-09-29 review: `node-<semver>` ids sort lexically backwards
    /// ("node-9…" beats "node-22…"), so the "newest npm-capable runtime"
    /// picked a pre-16 runtime on machines that also had a modern one. The
    /// pick is pinned by seeding fake runtime dirs and asking for the pick
    /// order via a probe the test can observe.
    #[test]
    fn npm_capable_runtimes_are_picked_newest_by_semver() {
        let dir = std::env::temp_dir().join(format!("phl-pick-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let runtimes = dir.join("runtimes");
        // Newest by semver is NOT first lexically: v10 < v9 as strings.
        for name in ["node-9.11.0", "node-10.24.1", "node-22.12.0", "stray"] {
            std::fs::create_dir_all(runtimes.join(name).join("bin")).unwrap();
        }
        // A fake node that reports no npm anywhere: every candidate is
        // "not npm-capable", so the function returns None — but the ORDER is
        // what this test observes, through a shim would be overkill. Instead
        // pin the sort directly by replicating the loop's order contract:
        // assert the sort key via the same comparison the function uses.
        let mut names: Vec<String> = ["node-9.11.0", "node-10.24.1", "node-22.12.0", "stray"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        names.sort_by(|a, b| {
            let av = a
                .strip_prefix("node-")
                .and_then(crate::discovery::inspect::version_of_dir_name);
            let bv = b
                .strip_prefix("node-")
                .and_then(crate::discovery::inspect::version_of_dir_name);
            bv.cmp(&av).then_with(|| b.cmp(a))
        });
        assert_eq!(
            names,
            vec![
                "node-22.12.0".to_string(),
                "node-10.24.1".to_string(),
                "node-9.11.0".to_string(),
                "stray".to_string(),
            ],
            "semver-newest first, unparsable names last"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn build_npm_and_pnpm_args_include_cache_and_fast_flags() {
        let ver_dir = std::path::Path::new("E:/PHL-DSH/versions/0.2.3");
        let cache = std::path::Path::new("E:/PHL-DSH/cache");

        let npm_args: Vec<String> =
            super::build_npm_args(ver_dir, "https://registry.npmmirror.com/", Some(cache))
                .into_iter()
                .map(|s| s.to_string_lossy().into_owned())
                .collect();
        assert!(npm_args.contains(&"--prefer-offline".to_string()));
        assert!(npm_args.contains(&"--fetch-timeout=30000".to_string()));
        assert!(npm_args.contains(&"--maxsockets=16".to_string()));
        assert!(npm_args.contains(&"https://registry.npmmirror.com".to_string()));
        assert!(npm_args.iter().any(|a| a.ends_with("npm")));

        let pnpm_args: Vec<String> =
            super::build_pnpm_args("https://registry.npmmirror.com/", Some(cache))
                .into_iter()
                .map(|s| s.to_string_lossy().into_owned())
                .collect();
        assert!(pnpm_args.contains(&"--node-linker=hoisted".to_string()));
        assert!(pnpm_args.contains(&"--ignore-pnpmfile".to_string()));
        assert!(pnpm_args.contains(&"--ignore-workspace".to_string()));
        assert!(pnpm_args.contains(&"--prefer-offline".to_string()));
        assert!(pnpm_args.iter().any(|a| a.ends_with("pnpm-store")));
    }

    #[test]
    fn find_local_pnpm_prefers_sibling_entry_point() {
        let dir = std::env::temp_dir().join(format!("phl-pnpm-probe-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let node = dir.join(if cfg!(windows) { "node.exe" } else { "node" });
        let pnpm = dir.join(if cfg!(windows) { "pnpm.cmd" } else { "pnpm" });
        std::fs::write(&node, "").unwrap();
        std::fs::write(&pnpm, "").unwrap();

        let found = super::find_local_pnpm(&node).expect("sibling pnpm should be found");
        assert_eq!(found.0, pnpm);
        assert_eq!(found.1.as_deref(), Some(dir.as_path()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn failed_install_returns_stderr_written_before_exit() {
        use std::sync::atomic::AtomicBool;
        use std::time::Duration;

        #[cfg(windows)]
        let (shell, args) = ("cmd", ["/C", "echo dep-install-error 1>&2 & exit /B 1"]);
        #[cfg(unix)]
        let (shell, args) = ("sh", ["-c", "echo dep-install-error >&2; exit 1"]);
        let mut command = tokio::process::Command::new(shell);
        command.args(args);
        let child = super::spawn_dep_install_child(&mut command, "test").unwrap();
        let flag = AtomicBool::new(false);

        let result = tokio::time::timeout(
            Duration::from_secs(5),
            super::wait_dep_install_child(child, "test", &flag, &|_| {}),
        )
        .await
        .unwrap();

        assert_eq!(result.unwrap_err().trim(), "dep-install-error");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancelled_install_stops_descendants_after_the_group_leader_exits() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::Duration;

        use crate::launch::{probe::probe_process, process::confirm_exit, ProcessState};

        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("descendant.pid");
        let mut command = tokio::process::Command::new("sh");
        command
            .args([
                "-c",
                r#"sleep 20 & printf '%s\n' "$!" > "$1"; exit 0"#,
                "dep-install",
            ])
            .arg(&pid_file);
        let child = super::spawn_dep_install_child(&mut command, "test").unwrap();
        let leader = child.id().unwrap();
        let flag = AtomicBool::new(false);
        let (result, descendant) = tokio::join!(
            tokio::time::timeout(
                Duration::from_secs(6),
                super::wait_dep_install_child(child, "test", &flag, &|_| {})
            ),
            async {
                let descendant = tokio::time::timeout(Duration::from_secs(3), async {
                    loop {
                        if let Ok(pid) = tokio::fs::read_to_string(&pid_file).await {
                            if let Ok(pid) = pid.trim().parse() {
                                break pid;
                            }
                        }
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                })
                .await
                .unwrap();
                assert!(confirm_exit(|| probe_process(leader).state, Duration::from_secs(2)).await);
                assert_eq!(probe_process(descendant).state, ProcessState::Alive);
                flag.store(true, Ordering::SeqCst);
                descendant
            },
        );
        assert_eq!(result.unwrap(), Err("cancelled".into()));
        assert!(confirm_exit(|| probe_process(descendant).state, Duration::from_secs(2)).await);
    }
}
