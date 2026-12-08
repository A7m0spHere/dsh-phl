//! The backend-owned data root and filesystem containment.
//!
//! The frontend may *suggest* a root — the first-run chooser and the storage
//! settings both do — but the authoritative value lives here, in `PhlState`,
//! persisted to a pointer file outside the data root so it survives restarts
//! and relocations. Destructive commands resolve ids into concrete paths only
//! in Rust and confine every one of them under the root.

use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};

use tauri::State;

/* ---------------------------- path segments ---------------------------- */

/// The Win32-reserved device names. A name whose leading dot-separated
/// segment matches one of these (case-insensitively) cannot be created as a
/// file or directory on Windows regardless of extension — `CON`, `CON.txt`,
/// `nul` all fail — and a path segment PHL cannot create is a segment it must
/// not resolve a destructive operation against. `COM0`/`COM10+`/`LPT10+` are
/// deliberately *not* reserved here: they are not special on current Windows
/// and rejecting them would risk turning away a legitimate id.
const WINDOWS_RESERVED: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// True unless `name` is a filesystem segment the Win32 namespace treats
/// specially even though a plain `[A-Za-z0-9._-]` whitelist lets it through.
///
/// This is the *shared* portable-filename invariant behind every id/profile/
/// version/runtime segment PHL creates, so the rules cannot drift between
/// modules and leave a hole in exactly the one place a `remove_dir_all` walks
/// the result. It rejects:
///   * the empty string, and `.`/`..` (navigation — the reason
///     `remove_version_dir` once deleted the data root instead of a version);
///   * a trailing `.` or space: Win32 silently trims them, so `foo.` and
///     `foo` collide into one directory and `dsh-1.0.` would overwrite
///     `dsh-1.0` (a *different* logical object sharing a path);
///   * a leading `.`: hidden from every scanner, so an object written under
///     it can never be listed back;
///   * a Win32 reserved device name (see [`WINDOWS_RESERVED`]).
pub(crate) fn is_windows_safe_name(name: &str) -> bool {
    if name.is_empty() || name == "." || name == ".." {
        return false;
    }
    if name.ends_with('.') || name.ends_with(' ') || name.starts_with('.') {
        return false;
    }
    let base = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    !WINDOWS_RESERVED.contains(&base.as_str())
}

/// Ids, profile names and snapshot ids are pasted straight into filesystem
/// paths, so they get a whitelist: anything that is not a plain segment is
/// rejected rather than normalized. The character whitelist and the shared
/// Win32 invariant ([`is_windows_safe_name`]) are both enforced here so no
/// caller has to remember either half.
pub(crate) fn sanitize_segment(value: &str, label: &str) -> Result<String, String> {
    let ok = !value.is_empty()
        && value.len() <= 64
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        && is_windows_safe_name(value);
    if ok {
        Ok(value.to_string())
    } else {
        Err(format!("非法的{label}: {value}"))
    }
}

/// The single rule for child entries of PHL's scan roots (`versions/`,
/// `runtimes/`, `instances/`, `<instance>/snapshots/`, `node_modules`):
/// a directory whose name starts with `.` is never a business object.
///
/// Every transaction staging name PHL writes starts with a dot —
/// `.phl-txn`, `.phl-new-*`, `.phl-REMOVE-*`, `.phl-pack-*`, `.phl-restore`,
/// `.phl-old-*`, `.phl-tmp-*`, `.phl-staging` — as does OS junk
/// (`.DS_Store`, `Thumbs.db`). Every *completed* object name (`dsh-x.y.z`,
/// `node-22`, `inst-…`, `snap-…`) does not. Scanners that skip hidden
/// entries therefore exclude staging by construction, without having to
/// enumerate prefixes — and a staging tree that carries a committed object's
/// metadata (`snapshot.json`, `instance.json`, an install marker written
/// before the promote-rename) can never be mistaken for the real thing.
pub(crate) fn is_hidden_tree_name(name: &str) -> bool {
    name.starts_with('.')
}

/* ----------------------------- containment ------------------------------ */

/// Strips the extended-length prefix `std::fs::canonicalize` adds on Windows
/// (`\\?\C:\...`, `\\?\UNC\server\share\...`). Without this, a canonicalized
/// child never lexically starts with a plain-form root and every containment
/// check would false-positive on Windows.
pub(crate) fn strip_verbatim(path: &Path) -> PathBuf {
    let text = path.as_os_str().to_string_lossy();
    let stripped = text
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .or_else(|| text.strip_prefix(r"\\?\").map(|rest| rest.to_string()));
    match stripped {
        Some(rest) => PathBuf::from(rest),
        None => path.to_path_buf(),
    }
}

/// Refuses `path` unless it lives inside `root` — including through aliases.
///
/// Two layers, on purpose. The lexical check is component-based, so a sibling
/// like `<root>-evil` cannot prefix-match its way in and `..` is refused
/// outright. The canonicalized check then runs whenever both paths exist,
/// which is what catches a symlink or Windows junction planted inside the
/// tree: resolution walks to the real destination, and that destination has
/// to still be under the root. A target that does not exist yet can only be
/// judged lexically; callers performing destructive work on it re-check once
/// it exists.
pub(crate) fn ensure_under_root(root: &Path, path: &Path) -> Result<(), String> {
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(format!("拒绝访问数据目录之外的路径: {}", path.display()));
    }
    match (std::fs::canonicalize(root), std::fs::canonicalize(path)) {
        (Ok(root_real), Ok(path_real)) => {
            if strip_verbatim(&path_real).starts_with(strip_verbatim(&root_real)) {
                Ok(())
            } else {
                Err(format!("拒绝访问数据目录之外的路径: {}", path.display()))
            }
        }
        // Canonicalization failed (a path does not exist yet, or is not
        // accessible): fall back to the lexical component check, which is
        // still prefix-safe — Path::starts_with compares whole components.
        _ => {
            let base = std::fs::canonicalize(root)
                .map(|p| strip_verbatim(&p))
                .unwrap_or_else(|_| root.to_path_buf());
            if path.starts_with(&base) || path.starts_with(root) {
                Ok(())
            } else {
                Err(format!("拒绝访问数据目录之外的路径: {}", path.display()))
            }
        }
    }
}

/* ------------------------------ data root ------------------------------- */

/// Where PHL keeps everything when nothing else has been chosen.
pub(crate) fn default_root() -> PathBuf {
    dirs::data_local_dir()
        .map(|p| p.join("PHL"))
        .unwrap_or_else(|| PathBuf::from("PHL"))
}

/// The backend's single source of truth for where PHL data lives.
///
/// Managed Tauri state; commands resolve ids against `root()` instead of
/// trusting a root path from the IPC boundary. The choice is persisted to a
/// pointer file *outside* the data root (`{config}/PHL/root.json`), so
/// relocating the data does not strand the pointer inside the old tree.
///
/// `Clone` shares one inner state (the `Arc`), not a copy of it: a long
/// operation that must commit a root change *inside* its own guarded body
/// (`move_root_data`, storage.rs) takes a clone into its closure and still
/// reads and writes the one root every command resolves against.
#[derive(Clone)]
pub struct PhlState(Arc<PhlInner>);

struct PhlInner {
    root: RwLock<PathBuf>,
    pointer: Option<PathBuf>,
    /// True until the pointer file exists. While true, the frontend's boot
    /// handshake (`init_phl_root`) may adopt its stored root — that is what
    /// carries existing installs through the upgrade from frontend-owned
    /// roots without their data appearing to vanish.
    provisional: AtomicBool,
}

impl PhlState {
    /// Loads the state at app start. Never fails: an unreadable pointer just
    /// means the default root is used until the handshake runs.
    ///
    /// `PHL_ROOT` wins over everything, for isolated runs (acceptance
    /// scripts, desktop smoke, CI): the root comes from the environment, the
    /// pointer file is never read — and with no pointer, nothing the session
    /// persists (root choice, processes.json, migration journals) can touch
    /// the real user's state. An invalid value aborts loudly instead of
    /// silently falling back onto the default root.
    pub fn load() -> Self {
        if let Some(raw) = std::env::var_os("PHL_ROOT") {
            let text = raw.to_string_lossy().into_owned();
            match validate_root(&text) {
                Ok(root) => {
                    return Self(Arc::new(PhlInner {
                        root: RwLock::new(root),
                        pointer: None,
                        provisional: AtomicBool::new(false),
                    }))
                }
                Err(e) => panic!("PHL_ROOT 无效: {e}"),
            }
        }
        Self::with_pointer(dirs::config_dir().map(|d| d.join("PHL").join("root.json")))
    }

    pub(crate) fn with_pointer(pointer: Option<PathBuf>) -> Self {
        let (root, provisional) = pointer
            .as_ref()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .map(|raw| raw.trim().to_string())
            .filter(|raw| !raw.is_empty())
            .map(|raw| (PathBuf::from(raw), false))
            .unwrap_or_else(|| (default_root(), true));
        Self(Arc::new(PhlInner {
            root: RwLock::new(root),
            pointer,
            provisional: AtomicBool::new(provisional),
        }))
    }

    pub fn root(&self) -> PathBuf {
        self.0.root.read().expect("phl root lock").clone()
    }

    /// A file that must survive a data-root relocation lives next to the
    /// pointer (which itself lives outside the root). `None` when the pointer
    /// is unavailable (no config dir) — callers degrade to non-persistent
    /// behaviour rather than parking state inside the tree being moved.
    pub(crate) fn sibling_file(&self, name: &str) -> Option<PathBuf> {
        self.0.pointer.as_ref().map(|p| p.with_file_name(name))
    }

    /// An owned handle to the *same* state, for code that must commit a root
    /// change from inside a long guarded body (`move_root_data`) and wants a
    /// lifetime that does not depend on the borrowed `State<'_, PhlState>`
    /// argument. Cloning the handle clones the `Arc`, never the state.
    pub(crate) fn shared(&self) -> PhlState {
        self.clone()
    }

    fn is_provisional(&self) -> bool {
        self.0.provisional.load(Ordering::SeqCst)
    }

    /// The boot handshake. A pointer file wins outright; only a still-
    /// provisional root may be re-pointed by the frontend's stored value.
    pub fn adopt(&self, hint: Option<&str>) -> Result<PathBuf, String> {
        if !self.is_provisional() {
            return Ok(self.root());
        }
        match hint.map(str::trim).filter(|h| !h.is_empty()) {
            Some(hint) => self.set(validate_root(hint)?),
            None => {
                let root = self.root();
                self.persist(&root)?;
                Ok(root)
            }
        }
    }

    /// An explicit root change from the settings UI.
    pub fn set_root(&self, root: &str) -> Result<PathBuf, String> {
        self.set(validate_root(root)?)
    }

    /// The relocation commit used by a finished migration: `to` is trusted
    /// because the backend built it — it comes from a journal it wrote or the
    /// destination `move_root_data` created, not from a UI string. It may
    /// carry the canonical form, so the verbatim prefix is stripped here to
    /// keep the pointer (and everything reading `root()`) in plain form.
    pub(crate) fn relocate_root(
        &self,
        to: PathBuf,
        journal: Option<&Path>,
    ) -> Result<PathBuf, String> {
        let to = strip_verbatim(&to);
        self.persist(&to)?;
        // The pointer now names the new root: the journal has served its
        // purpose. A failure here does not undo a persisted pointer. The
        // next migration retires this record only after checking that its
        // destination is still the authoritative root; cleanup errors block
        // that next move instead of applying this journal to another target.
        if let Some(journal) = journal {
            if let Err(e) = std::fs::remove_file(journal) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    eprintln!("[phl] 迁移已提交但记录未能清除（可稍后手动删除）: {e}");
                }
            }
        }
        *self.0.root.write().expect("phl root lock") = to.clone();
        self.0.provisional.store(false, Ordering::SeqCst);
        Ok(to)
    }

    fn set(&self, root: PathBuf) -> Result<PathBuf, String> {
        self.persist(&root)?;
        *self.0.root.write().expect("phl root lock") = root.clone();
        self.0.provisional.store(false, Ordering::SeqCst);
        Ok(root)
    }

    /// The pointer is written *before* the in-memory root moves: a failed
    /// persist leaves the current root in charge rather than a state that
    /// forgets itself on the next restart. tmp+rename, like every other
    /// durable record here: a pointer interrupted mid-write is a torn path
    /// that would boot into the wrong root — worse than the old one.
    fn persist(&self, root: &Path) -> Result<(), String> {
        let Some(pointer) = &self.0.pointer else {
            return Ok(());
        };
        if let Some(parent) = pointer.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("无法创建配置目录: {e}"))?;
        }
        write_durable(pointer, root.to_string_lossy().as_bytes())
            .map_err(|e| format!("无法记录数据目录: {e}"))
    }
}

/// Durable record write for the files that tell the next boot how to read
/// the disk: unique temp name (concurrent writers cannot trample each
/// other's bytes, which a shared `*.tmp` once let them do), then flush to
/// the platter *before* the rename. The rename is the commit — a torn temp
/// is discardable, but a renamed-but-unflushed file survives a power cut
/// while its data does not, which on the root pointer reads as "the user's
/// data vanished" (2026-09-29 review).
///
/// The temp name keeps the `.phl-` prefix so a crashed write never surfaces
/// in clones, snapshots or orphan scans (`copy::skipped`).
pub(crate) fn write_durable(path: &Path, body: &[u8]) -> Result<(), String> {
    write_durable_with_permissions(path, body, false)
}

pub(crate) fn write_private_durable(path: &Path, body: &[u8]) -> Result<(), String> {
    write_durable_with_permissions(path, body, true)
}

fn write_durable_with_permissions(path: &Path, body: &[u8], private: bool) -> Result<(), String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "record".into());
    let tmp = path.with_file_name(format!(
        ".phl-{name}.tmp.{}.{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let commit = || -> std::io::Result<()> {
        let mut options = std::fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        if private {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        #[cfg(not(unix))]
        let _ = private;
        let mut file = options.open(&tmp)?;
        if let Err(error) = file.write_all(body).and_then(|()| file.sync_all()) {
            drop(file);
            let _ = std::fs::remove_file(&tmp);
            return Err(error);
        }
        Ok(())
    };
    commit().map_err(|e| format!("无法写入 {}: {e}", path.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("无法提交 {}: {e}", path.display())
    })?;
    Ok(())
}

fn validate_root(root: &str) -> Result<PathBuf, String> {
    let trimmed = root.trim();
    if trimmed.is_empty() {
        return Err("数据目录不能为空".into());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(format!("数据目录必须是绝对路径: {trimmed}"));
    }
    if path
        .components()
        .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    {
        return Err(format!("数据目录不能包含相对路径段: {trimmed}"));
    }
    Ok(path)
}

/* ------------------------------ commands ------------------------------- */

/// The boot handshake: adopts the frontend's stored root if — and only if —
/// the backend has no pointer file yet, then reports the authoritative root.
#[tauri::command]
pub fn init_phl_root(hint: Option<String>, state: State<'_, PhlState>) -> Result<String, String> {
    state
        .adopt(hint.as_deref())
        .map(|root| root.to_string_lossy().into_owned())
}

/// Points PHL at a new data root (settings → 存储). Persists the choice;
/// moving the data itself is `move_root_data`'s job.
///
/// DataRoot-guarded because this rewrites the same authoritative pointer a
/// migration commits: concurrent with `move_root_data`, this used to win the
/// write and then lose the root — the migration's final `relocate_root`
/// re-pointed the pointer at the journal's `to`, while instances created in
/// the meantime were landing in the user's chosen root (2026-09-29 review).
/// An unfinished migration journal is refused outright: setting a root now
/// would race that same commit from the other side.
#[tauri::command]
pub async fn set_phl_root(
    locks: State<'_, crate::resources::ResourceLocks>,
    tasks: State<'_, crate::resources::Tasks>,
    state: State<'_, PhlState>,
    root: String,
) -> Result<String, String> {
    let journal = state.sibling_file(crate::storage::JOURNAL_NAME);
    crate::resources::guarded(
        crate::resources::next_task_id("root-set"),
        "root-set",
        "更改数据目录",
        vec![crate::resources::Resource::DataRoot],
        None,
        &locks,
        &tasks,
        move |_task| async move {
            if journal.as_deref().is_some_and(|p| p.exists()) {
                return Err("存在未完成的数据目录迁移，请先完成或放弃迁移".into());
            }
            state
                .set_root(&root)
                .map(|root| root.to_string_lossy().into_owned())
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("phl-paths-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn segments_reject_path_tricks() {
        assert!(sanitize_segment("instance-a1b2", "id").is_ok());
        assert!(sanitize_segment("default", "profile").is_ok());
        assert!(sanitize_segment("..", "id").is_err());
        assert!(sanitize_segment("a/b", "id").is_err());
        assert!(sanitize_segment("a\\b", "id").is_err());
        assert!(sanitize_segment("", "id").is_err());
    }

    /// The Windows-specific shapes that pass a plain `[A-Za-z0-9._-]`
    /// whitelist but resolve to the *wrong* (or no) directory on NTFS. These
    /// once turned a per-id delete into a data-root delete; they must fail at
    /// the single shared invariant, not via scattered `!= "..."` patches.
    #[test]
    fn segments_reject_windows_special_names() {
        // Dot-runs: `.`/`..` navigation and `...` (Windows trims trailing
        // dots so `...` collapses toward the parent).
        assert!(sanitize_segment(".", "id").is_err());
        assert!(sanitize_segment("..", "id").is_err());
        assert!(sanitize_segment("...", "id").is_err());
        assert!(sanitize_segment("....", "id").is_err());
        // Trailing dot / space: Windows silently trims them, so these collide
        // onto the trimmed name — `dsh-1.0.` would overwrite `dsh-1.0`.
        assert!(!is_windows_safe_name("dsh-1.0."));
        assert!(!is_windows_safe_name("inst-a "));
        // Leading dot hides the object from every scanner, so it can never be
        // listed back.
        assert!(!is_windows_safe_name(".hidden"));
        // Reserved device names (case-insensitive, extension ignored).
        for bad in ["CON", "con", "NUL.txt", "aux", "COM1", "LPT9", "COM3.log"] {
            assert!(!is_windows_safe_name(bad), "{bad} must be refused");
        }
        // A real, legal version id and id must still pass.
        assert!(is_windows_safe_name("dsh-0.1.2"));
        assert!(is_windows_safe_name("node-22.1.0"));
        assert!(is_windows_safe_name("inst-a1b2c3"));
        assert!(is_windows_safe_name("CONsole")); // not the device name
    }

    #[test]
    fn containment_accepts_children_and_refuses_escapes() {
        let root = temp_root("contain");
        let inner = root.join("instances").join("demo");
        std::fs::create_dir_all(&inner).unwrap();

        assert!(ensure_under_root(&root, &inner).is_ok());
        assert!(ensure_under_root(&root, &root).is_ok());

        // A sibling whose *name* shares a prefix must not slip through —
        // Path::starts_with compares components, not characters.
        let sibling = root.with_file_name(format!(
            "{}-evil",
            root.file_name().unwrap().to_string_lossy()
        ));
        std::fs::create_dir_all(&sibling).unwrap();
        assert!(ensure_under_root(&root, &sibling).is_err());

        // `..` is refused outright, in any position.
        assert!(ensure_under_root(&root, &root.join("a").join("..").join("b")).is_err());

        // An absolute path elsewhere fails the canonical check.
        assert!(ensure_under_root(&root, &std::env::temp_dir()).is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn containment_survives_the_verbatim_prefix_canonicalization_adds() {
        let root = temp_root("verbatim");
        let inner = root.join("child");
        std::fs::create_dir_all(&inner).unwrap();

        // canonicalize returns `\\?\C:\...` on Windows; the comparison must
        // strip it or every real path would be rejected.
        let canonical = std::fs::canonicalize(&root).unwrap();
        assert_ne!(canonical, root, "precondition: prefix form differs");
        assert!(ensure_under_root(&root, &inner).is_ok());
        assert!(ensure_under_root(&root, &root.join("missing-child")).is_ok());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn a_symlink_inside_the_tree_cannot_redirect_deletion() {
        let root = temp_root("symlink");
        // The target lives outside the data root entirely — a sibling of it.
        let outside =
            std::env::temp_dir().join(format!("phl-paths-outside-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&outside);
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(root.join("instances")).unwrap();
        let link = std::os::windows::fs::symlink_dir(&outside, root.join("instances").join("link"));
        // Creating symlinks on Windows needs developer mode or admin; skip
        // rather than fail on machines without the privilege.
        if link.is_err() {
            let _ = std::fs::remove_dir_all(&outside);
            return;
        }

        let linked = root.join("instances").join("link");
        // Lexically inside; canonicalized, the target is outside the root.
        assert!(linked.starts_with(root.join("instances")));
        assert!(ensure_under_root(&root, &linked).is_err());

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn phl_state_prefers_the_pointer_and_persists_changes() {
        let dir = temp_root("state");
        let pointer = dir.join("nested").join("root.json");

        // No pointer yet: the default root is provisional and not persisted.
        let state = PhlState::with_pointer(Some(pointer.clone()));
        assert_eq!(state.root(), default_root());
        assert!(state.is_provisional());
        assert!(!pointer.exists(), "boot alone must not write the pointer");

        // The handshake adopts the frontend's stored root once. Platform-
        // absolute spellings: on Unix a drive letter is just a relative name
        // and `validate_root` would (rightly) refuse it.
        let root_a = if cfg!(windows) {
            "C:\\PHL Data"
        } else {
            "/PHL Data"
        };
        let root_b = if cfg!(windows) {
            "D:\\Elsewhere"
        } else {
            "/Elsewhere"
        };
        let root_c = if cfg!(windows) { "E:\\Moved" } else { "/Moved" };
        let adopted = state.adopt(Some(root_a)).unwrap();
        assert_eq!(adopted, PathBuf::from(root_a));
        assert_eq!(std::fs::read_to_string(&pointer).unwrap(), root_a);
        // …and only once: a later handshake cannot re-point a decided root.
        state.adopt(Some(root_b)).unwrap();
        assert_eq!(state.root(), PathBuf::from(root_a));
        assert_eq!(std::fs::read_to_string(&pointer).unwrap(), root_a);

        // An explicit set always wins and persists.
        state.set_root(root_c).unwrap();
        assert_eq!(state.root(), PathBuf::from(root_c));
        assert_eq!(std::fs::read_to_string(&pointer).unwrap(), root_c);

        // The pointer file is authoritative on the next boot.
        let reloaded = PhlState::with_pointer(Some(pointer));
        assert_eq!(reloaded.root(), PathBuf::from(root_c));
        assert!(!reloaded.is_provisional());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn root_validation_refuses_relative_and_traversing_paths() {
        assert!(validate_root("").is_err());
        assert!(validate_root("  ").is_err());
        assert!(validate_root("relative\\path").is_err());
        assert!(validate_root("C:\\a\\..\\b").is_err());
        assert!(validate_root("/a/../b").is_err());
        // `.` never reaches validate_root: Path::components normalizes it
        // away, which is exactly why only `..` needs refusing lexically.
        let dotted = if cfg!(windows) {
            Path::new("C:\\a\\.\\b")
        } else {
            Path::new("/a/./b")
        };
        assert_eq!(
            dotted.components().next_back(),
            Some(Component::Normal(OsStr::new("b")))
        );
        assert!(validate_root(if cfg!(windows) {
            "C:\\PHL Data"
        } else {
            "/PHL Data"
        })
        .is_ok());
    }

    #[test]
    fn a_failed_persist_keeps_the_current_root() {
        let dir = temp_root("persist");
        // A pointer whose parent is a *file* makes every write fail.
        let blocker = dir.join("blocker");
        std::fs::write(&blocker, b"x").unwrap();
        let pointer = blocker.join("root.json");

        let state = PhlState::with_pointer(Some(pointer));
        let adopted = state.adopt(Some("C:\\PHL Data"));
        assert!(adopted.is_err());
        assert_eq!(state.root(), default_root(), "root unchanged after failure");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn phl_root_env_overrides_and_persists_nothing() {
        // The alpha/desktop smoke contract: PHL_ROOT relocates the whole
        // session into a scratch root, and because the pointer is gone, no
        // handshake or root change can write back to the real config dir.
        // Single env-touching test on purpose: process env is shared state.
        let dir = temp_root("phl-root-env");
        std::env::set_var("PHL_ROOT", &dir);
        let state = PhlState::load();
        assert_eq!(state.root(), dir, "env root wins");
        assert!(state.0.pointer.is_none());
        assert!(
            state.sibling_file("processes.json").is_none(),
            "no pointer → run-state files cannot land next to the real one"
        );
        let adopted = state.adopt(Some("C:\\should-not-persist")).unwrap();
        assert_eq!(
            adopted, dir,
            "provisional adoption cannot re-point an env root"
        );
        std::env::remove_var("PHL_ROOT");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(windows)]
    #[test]
    fn verbatim_prefix_is_stripped_for_comparison() {
        assert_eq!(
            strip_verbatim(Path::new(r"\\?\C:\PHL\Data")),
            PathBuf::from(r"C:\PHL\Data")
        );
        assert_eq!(
            strip_verbatim(Path::new(r"\\?\UNC\server\share\PHL")),
            PathBuf::from(r"\\server\share\PHL")
        );
        assert_eq!(
            strip_verbatim(Path::new(r"C:\PHL\Data")),
            PathBuf::from(r"C:\PHL\Data")
        );
    }
}
