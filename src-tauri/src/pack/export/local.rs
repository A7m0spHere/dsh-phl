//! Confine .phlpack export inputs to the local managed instance. The
//! general-purpose archive builder handles the stream and integrity map;
//! this module owns the host filesystem policy.

use std::fs::{self, Metadata};
use std::path::{Component, Path, PathBuf};

use super::super::{is_secret_entry_name, write::PackBuilder};
use crate::paths::is_windows_safe_name;

pub(super) type PayloadScan = (u64, Vec<String>);

fn is_link(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

/// Check every component below the configured local root. Do not let a
/// lexical path match, or a symlink that resolves back into this root, grant
/// access to a different instance, scope, package or session directory.
pub(super) fn plain_export_path(root: &Path, path: &Path, dir: bool) -> Result<Metadata, String> {
    let relative = path
        .strip_prefix(root)
        .map_err(|_| "导出路径超出受管数据目录")?;
    let mut components = relative.components().peekable();
    let mut current = root.to_path_buf();
    let mut final_meta = None;
    while let Some(Component::Normal(name)) = components.next() {
        current.push(name);
        let meta = fs::symlink_metadata(&current).map_err(|e| format!("无法读取导出路径：{e}"))?;
        let needs_dir = components.peek().is_some() || dir;
        if is_link(&meta) || (needs_dir && !meta.is_dir()) || (!needs_dir && !meta.is_file()) {
            return Err("导出路径包含链接或不是普通文件、目录".into());
        }
        final_meta = Some(meta);
    }
    if current != path {
        return Err("拒绝非普通导出路径".into());
    }
    let real_root = fs::canonicalize(root).map_err(|_| "无法确认导出数据目录")?;
    let real_path = fs::canonicalize(path).map_err(|_| "无法确认实际导出路径")?;
    if !real_path.starts_with(real_root) {
        return Err("导出路径超出受管数据目录".into());
    }
    final_meta.ok_or_else(|| "导出路径必须位于受管数据目录内".into())
}

fn plain_optional_file(root: &Path, path: &Path) -> Result<Option<Metadata>, String> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        _ => plain_export_path(root, path, false).map(Some),
    }
}

pub(super) fn registry_name(id: &str) -> bool {
    let segment = |s: &str| {
        is_windows_safe_name(s)
            && s.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    };
    id.len() <= 214
        && match id.strip_prefix('@') {
            Some(scoped) => scoped
                .split_once('/')
                .is_some_and(|(scope, name)| segment(scope) && segment(name)),
            None => segment(id),
        }
}

/// Preflight the profile metadata and package folders the existing scanner
/// will inspect. A marker describes the folder it lives in, not another
/// package to resolve. Never follow a linked scope/package for export.
pub(super) fn guard_inventory(root: &Path, profile: &Path) -> Result<(), String> {
    for name in ["package.json", "cordis.patch.yml"] {
        plain_optional_file(root, &profile.join(name))?;
    }
    let modules = profile.join("node_modules");
    match fs::symlink_metadata(&modules) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        _ => plain_export_path(root, &modules, true)?,
    };
    let entries = |path: &Path| fs::read_dir(path).map_err(|_| "无法读取导出插件目录");
    let check = |dir: &Path, actual: &str| -> Result<(), String> {
        if !registry_name(actual) {
            return Err("插件安装目录名不是可识别的包名，无法导出".into());
        }
        plain_export_path(root, dir, true)?;
        for name in [
            "package.json",
            "LICENSE",
            "LICENSE.md",
            "LICENSE.txt",
            "license",
        ] {
            plain_optional_file(root, &dir.join(name))?;
        }
        let marker = dir.join("phl-plugin.json");
        if let Some(meta) = plain_optional_file(root, &marker)? {
            if meta.len() > 1024 * 1024 {
                return Err("插件安装标记过大，无法安全预览".into());
            }
            let bytes = fs::read(&marker).map_err(|_| "无法读取插件安装标记")?;
            let value: serde_json::Value =
                serde_json::from_slice(&bytes).map_err(|_| "无法识别插件安装标记")?;
            if let Some(id) = value.get("registryId").and_then(serde_json::Value::as_str) {
                if !id.is_empty() && id != actual {
                    return Err("插件安装标记与其实际目录不一致，无法导出".into());
                }
            }
        }
        Ok(())
    };
    for scope_or_pkg in entries(&modules)? {
        let entry = scope_or_pkg.map_err(|_| "无法读取插件目录条目")?;
        let leaf = entry.file_name().to_string_lossy().into_owned();
        if leaf.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|_| "无法读取插件目录属性")?;
        if is_link(&meta) {
            return Err("插件根目录中存在链接，无法安全导出".into());
        }
        if !meta.is_dir() {
            continue;
        }
        if leaf.starts_with('@') {
            plain_export_path(root, &path, true)?;
            for scoped in entries(&path)? {
                let scoped = scoped.map_err(|_| "无法读取有作用域的插件条目")?;
                let pkg = scoped.file_name().to_string_lossy().into_owned();
                if pkg.starts_with('.') {
                    continue;
                }
                let child = scoped.path();
                let meta = fs::symlink_metadata(&child).map_err(|_| "无法读取插件目录属性")?;
                if is_link(&meta) {
                    return Err("插件根目录中存在链接，无法安全导出".into());
                }
                if meta.is_dir() {
                    check(&child, &format!("{leaf}/{pkg}"))?;
                }
            }
        } else {
            check(&path, &leaf)?;
        }
    }
    Ok(())
}

pub(super) fn local_session_count(path: &Path) -> Result<usize, String> {
    use crate::sessions::codec::{generation_of_filename, LogEncoding};
    fn dirs(path: &Path) -> Result<Vec<PathBuf>, String> {
        let mut dirs = Vec::new();
        for entry in fs::read_dir(path).map_err(|_| "无法读取历史对话目录")? {
            let entry = entry.map_err(|_| "无法读取历史对话目录条目")?;
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).map_err(|_| "无法读取历史对话目录属性")?;
            if !is_link(&meta) && meta.is_dir() {
                dirs.push(path);
            }
        }
        Ok(dirs)
    }
    let mut count = 0;
    for project in dirs(path)? {
        for session in dirs(&project)? {
            for entry in fs::read_dir(session).map_err(|_| "无法读取历史对话目录")? {
                let entry = entry.map_err(|_| "无法读取历史对话条目")?;
                let name = entry.file_name().to_string_lossy().into_owned();
                if generation_of_filename(&name, LogEncoding::Zstd).is_none()
                    && generation_of_filename(&name, LogEncoding::Plain).is_none()
                {
                    continue;
                }
                let meta =
                    fs::symlink_metadata(entry.path()).map_err(|_| "无法读取历史对话属性")?;
                if !is_link(&meta) && meta.is_file() {
                    count += 1;
                    break;
                }
            }
        }
    }
    Ok(count)
}

pub(super) fn sessions_root(root: &Path, home: &Path) -> Result<Option<PathBuf>, String> {
    let path = home.join("sessions");
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        _ => plain_export_path(root, &path, true).map(|_| Some(path)),
    }
}

fn walk_payload(
    root: &Path,
    dir: &Path,
    cancelled: &impl Fn() -> bool,
    mut visit: impl FnMut(&Path, &str, &Metadata) -> Result<(), String>,
) -> Result<(), String> {
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        if cancelled() {
            return Err("cancelled".into());
        }
        plain_export_path(root, &current, true)?;
        for entry in fs::read_dir(&current).map_err(|_| "无法读取导出目录")? {
            if cancelled() {
                return Err("cancelled".into());
            }
            let path = entry.map_err(|_| "无法读取导出目录条目")?.path();
            let rel = path
                .strip_prefix(dir)
                .map_err(|_| "导出条目不在预期目录内")?;
            let rel = rel
                .to_str()
                .ok_or("导出条目路径无法以 UTF-8 表示")?
                .replace('\\', "/");
            let meta = fs::symlink_metadata(&path).map_err(|_| "无法读取导出条目属性")?;
            if !is_link(&meta) && meta.is_dir() {
                stack.push(path);
            } else {
                visit(&path, &rel, &meta)?;
            }
        }
    }
    Ok(())
}

pub(super) fn scan_payload_dir(
    root: &Path,
    dir: &Path,
    cancelled: &impl Fn() -> bool,
) -> Result<PayloadScan, String> {
    let mut bytes = 0;
    let mut secrets = Vec::new();
    walk_payload(root, dir, cancelled, |_path, rel, meta| {
        if meta.is_file() && !is_link(meta) {
            if is_secret_entry_name(rel) {
                secrets.push(rel.to_owned());
            } else {
                bytes += meta.len();
            }
        }
        Ok(())
    })?;
    Ok((bytes, secrets))
}

pub(super) fn add_local_payload(
    builder: &mut PackBuilder,
    root: &Path,
    dir: &Path,
    prefix: &str,
    withheld: &mut Vec<String>,
    links: &mut Vec<String>,
    cancelled: &impl Fn() -> bool,
) -> Result<(), String> {
    walk_payload(root, dir, cancelled, |path, rel, meta| {
        let name = format!("{prefix}/{rel}");
        if is_link(meta) {
            links.push(name);
        } else if is_secret_entry_name(rel) {
            withheld.push(name);
        } else if meta.is_file() {
            plain_export_path(root, path, false)?;
            builder.add_file_from_disk_with_cancel(path, &name, cancelled)?;
        } else {
            return Err("导出目录包含不受支持的文件类型".into());
        }
        Ok(())
    })
}
