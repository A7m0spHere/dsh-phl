use std::path::{Path, PathBuf};

const PREFIX: &str = "phl-safe-launch-";
const RANDOM_LEN: usize = 12;

pub(super) async fn prepare() -> Result<(tempfile::TempDir, PathBuf, PathBuf), String> {
    let directory = tempfile::Builder::new()
        .prefix(PREFIX)
        .rand_bytes(RANDOM_LEN)
        .tempdir()
        .map_err(|e| format!("无法创建安全模式目录: {e}"))?;
    let home = directory.path().join("dsh-home");
    let workspace = directory.path().join("workspace");
    for path in [&home, &workspace] {
        tokio::fs::create_dir(path)
            .await
            .map_err(|e| format!("无法准备安全模式目录: {e}"))?;
    }
    Ok((directory, home, workspace))
}

pub(super) fn directory_name(directory: &Path) -> Option<String> {
    directory.file_name()?.to_str().map(str::to_owned)
}

pub(super) fn clean_up(name: Option<&str>) {
    let Some(name) = name else { return };
    let Some(suffix) = name.strip_prefix(PREFIX) else {
        return;
    };
    // The registry can only name a generated direct child of the OS temp dir.
    if suffix.len() != RANDOM_LEN || !suffix.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return;
    }
    let path = std::env::temp_dir().join(name);
    for attempt in 0..3 {
        match std::fs::remove_dir_all(&path) {
            Ok(()) => return,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
            Err(error) if attempt == 2 => {
                eprintln!("[phl] 无法清理安全模式目录 {}: {error}", path.display());
            }
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(100)),
        }
    }
}

pub(super) fn scrub_boot_environment(command: &mut tokio::process::Command) {
    for (key, _) in std::env::vars_os() {
        let name = key.to_string_lossy().to_ascii_uppercase();
        if name.starts_with("DSH_") || matches!(name.as_str(), "NODE_OPTIONS" | "NODE_PATH") {
            command.env_remove(key);
        }
    }
    command.env("DSH_TELEMETRY_DISABLED", "1");
    command.env("DSH_TELEMETRY_MODE", "DISABLED");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn safe_mode_starts_from_a_clean_home_and_cleans_only_its_own_directory() {
        let (directory, home, workspace) = prepare().await.unwrap();
        assert!(std::fs::read_dir(&home).unwrap().next().is_none());
        assert!(std::fs::read_dir(&workspace).unwrap().next().is_none());
        let name = directory_name(directory.path()).unwrap();
        let path = directory.keep();
        clean_up(Some(&format!("{name}/..")));
        assert!(path.exists());
        clean_up(Some(&name));
        assert!(!path.exists());
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "release-e2e safe startup with a broken instance profile and a real Node child"]
    async fn release_e2e_safe_start_does_not_load_or_rewrite_the_broken_instance() {
        use crate::release_e2e::driver::{lock_instance, stop, with_cleanup, Session};
        use crate::release_e2e::journeys::manifest_for;
        use std::collections::HashMap;
        use std::sync::atomic::AtomicBool;

        let session = Session::fresh("safe-start");
        with_cleanup(&session, async {
            let root = session.root();
            let id = "safe-fixture";
            let version = "9.9.9-e2e";
            let manifest = manifest_for(id, "dsh-9.9.9-e2e", "node-system");
            crate::instances::create_instance_inner(&root, manifest)
                .await
                .unwrap();
            let source = root.join("instances").join(id);
            let profile = source.join("dsh-home").join("profiles").join("web");
            std::fs::create_dir_all(&profile).unwrap();
            let overlay = profile.join("cordis.patch.yml");
            std::fs::write(&overlay, "plugins: [\n").unwrap();
            let manifest_before = std::fs::read(source.join("instance.json")).unwrap();
            let script = root
                .join("versions")
                .join(version)
                .join("lib")
                .join("bin.js");
            std::fs::create_dir_all(script.parent().unwrap()).unwrap();
            std::fs::write(
                &script,
                r#"
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const home = process.env.DSH_HOME;
const safe = path.basename(path.dirname(home)).startsWith('phl-safe-launch-');
const args = process.argv.slice(2);
if (fs.existsSync(path.join(home, 'profiles', 'web', 'cordis.patch.yml'))) process.exit(17);
if (safe && (process.env.PHL_FIXTURE_NORMAL || args.includes('--normal-only') ||
            process.cwd() !== path.join(path.dirname(home), 'workspace'))) process.exit(18);
const port = Number(args[args.indexOf('--port') + 1]);
http.createServer((_, res) => res.end('ok')).listen(port, '127.0.0.1', () => {
  console.log('dsh web: http://127.0.0.1:' + port + '/?token=fixture');
});
"#,
            )
            .unwrap();

            let cancel = AtomicBool::new(false);
            let channel = tauri::ipc::Channel::new(|_| Ok(()));
            let detach_child = |_: &str, _: u32, _: tokio::process::Child, _: Option<String>| {};
            let _held = lock_instance(&session.locks, id);
            let boot = |safe_mode| {
                crate::launch::run_launch(
                    &session.processes,
                    &session.registry,
                    &session.locks,
                    &cancel,
                    &detach_child,
                    &root,
                    id,
                    version,
                    "node-system",
                    "",
                    "web",
                    31001,
                    true,
                    safe_mode,
                    HashMap::from([("PHL_FIXTURE_NORMAL".into(), "1".into())]),
                    vec!["--normal-only".into()],
                    None,
                    &session.creds,
                    &channel,
                )
            };
            assert!(boot(false).await.unwrap_err().contains("code 17"));
            let safe_boot = boot(true).await.unwrap();
            let safe_name = session.registry.record_of(id).unwrap().safe_home.unwrap();
            let safe_path = std::env::temp_dir().join(&safe_name);
            let response = reqwest::get(safe_boot.web_url.unwrap()).await.unwrap();
            stop(&session, id).await.unwrap();
            assert!(response.status().is_success());
            assert!(!safe_path.exists());
            assert_eq!(std::fs::read_to_string(&overlay).unwrap(), "plugins: [\n");
            assert_eq!(
                std::fs::read(source.join("instance.json")).unwrap(),
                manifest_before
            );

            std::fs::remove_file(&overlay).unwrap();
            let normal_boot = boot(false).await.unwrap();
            let response = reqwest::get(normal_boot.web_url.unwrap()).await.unwrap();
            stop(&session, id).await.unwrap();
            assert!(response.status().is_success());
        })
        .await;
    }
}
