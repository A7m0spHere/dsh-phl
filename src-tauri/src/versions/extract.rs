//! Archive handling: tar.gz extraction with traversal-safe path resolution
//! and compressed-byte progress.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use flate2::read::GzDecoder;

const EXTRACT_PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const EXTRACT_READ_BUFFER: usize = 128 * 1024;

struct CountingReader<R> {
    inner: R,
    read: Arc<AtomicU64>,
}

impl<R: std::io::Read> std::io::Read for CountingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.read.fetch_add(n as u64, Ordering::Relaxed);
        Ok(n)
    }
}

/// Resolves a tar entry's path under `dest`, refusing anything that escapes.
///
/// `Path::starts_with` compares components without resolving `..`, so
/// `dest.join("../../x")` still "starts with" `dest` and passes a prefix
/// check — while the OS happily resolves it at `File::create` time. The
/// components have to be rejected themselves.
pub(crate) fn safe_join(dest: &Path, relative: &Path) -> Result<PathBuf, String> {
    let mut out = dest.to_path_buf();
    for component in relative.components() {
        match component {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("压缩包包含越界路径，已中止".into())
            }
        }
    }
    Ok(out)
}

pub(crate) async fn extract<F: Fn(f64) + Send + Sync>(
    archive_path: &Path,
    dest: &Path,
    on_tick: &F,
    flag: &Arc<AtomicBool>,
) -> Result<(), String> {
    tokio::fs::create_dir_all(dest)
        .await
        .map_err(|e| e.to_string())?;
    let compressed = tokio::fs::metadata(archive_path)
        .await
        .map(|m| m.len())
        .unwrap_or(0);

    // Run blocking tar/gzip work on Tokio's blocking pool so the caller can
    // await worker completion before cleaning up `dest` on cancel/error —
    // returning early on Windows races the still-open file handle against
    // `remove_dir_all` and leaves a stranded staging tree.
    let (tx, mut rx) = tokio::sync::mpsc::channel::<f64>(16);
    let path = archive_path.to_path_buf();
    let dest_clone = dest.to_path_buf();
    let flag_worker = Arc::clone(flag);
    let worker = tokio::task::spawn_blocking(move || -> Result<(), String> {
        let consumed = Arc::new(AtomicU64::new(0));
        let file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        let counted = CountingReader {
            inner: file,
            read: Arc::clone(&consumed),
        };
        let buffered = std::io::BufReader::with_capacity(EXTRACT_READ_BUFFER, counted);
        let mut archive = tar::Archive::new(GzDecoder::new(buffered));
        let entries = archive.entries().map_err(|e| e.to_string())?;
        let mut created_dirs = HashSet::<PathBuf>::new();
        let mut last_emit: Option<Instant> = None;
        for entry in entries {
            // The cancel flag has to be read *here*, not only by the async
            // receiver, so an abort stops unpacking immediately.
            if flag_worker.load(Ordering::SeqCst) {
                return Err("cancelled".into());
            }
            let mut entry = entry.map_err(|e| e.to_string())?;
            let relative = strip_first(&entry.path().map_err(|e| e.to_string())?)
                .ok_or("压缩包内没有预期的 package/ 前缀")?;
            if relative.as_os_str().is_empty() {
                continue; // the prefix directory entry itself
            }
            let target = safe_join(&dest_clone, &relative)?;
            if entry.header().entry_type().is_dir() {
                if created_dirs.insert(target.clone()) {
                    std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;
                }
            } else {
                if let Some(parent) = target.parent() {
                    if !created_dirs.contains(parent) {
                        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                        created_dirs.insert(parent.to_path_buf());
                    }
                }
                let mut out = std::fs::File::create(&target).map_err(|e| e.to_string())?;
                std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
                // Preserve only the archive's executable bits. Files are
                // created with the process umask's read/write permissions;
                // setuid, setgid and sticky bits are never restored.
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;

                    let executable = entry.header().mode().unwrap_or_default() & 0o111;
                    if executable != 0 {
                        let mut permissions = std::fs::metadata(&target)
                            .map_err(|e| e.to_string())?
                            .permissions();
                        permissions.set_mode(permissions.mode() | executable);
                        std::fs::set_permissions(&target, permissions)
                            .map_err(|e| format!("解压权限写入失败: {e}"))?;
                    }
                }
            }
            let now = Instant::now();
            let should_emit = last_emit
                .map(|t| now.duration_since(t) >= EXTRACT_PROGRESS_INTERVAL)
                .unwrap_or(true);
            if should_emit {
                last_emit = Some(now);
                let progress = if compressed > 0 {
                    (consumed.load(Ordering::Relaxed) as f64 / compressed as f64).min(1.0)
                } else {
                    0.0
                };
                if tx.blocking_send(progress).is_err() {
                    return Err("cancelled".into());
                }
            } else if tx.is_closed() {
                return Err("cancelled".into());
            }
        }
        Ok(())
    });

    let mut aborted = false;
    while let Some(progress) = rx.recv().await {
        on_tick(progress);
        if flag.load(Ordering::SeqCst) {
            aborted = true;
            break;
        }
    }
    // Drop the receiver before joining so a blocked `blocking_send` unblocks
    // immediately and releases all open file handles before the caller cleans
    // up `dest`.
    drop(rx);
    let result = worker.await.map_err(|e| format!("解压任务异常中止: {e}"))?;
    if aborted || flag.load(Ordering::SeqCst) {
        return Err("cancelled".into());
    }
    result?;
    on_tick(1.0);
    Ok(())
}

/// npm tarballs nest everything under `package/`; drop that single prefix.
/// GitHub codeload tarballs have a `repo-<sha>/` prefix that strips the same
/// way, so the plugin installer reuses this too.
pub(crate) fn strip_first(path: &Path) -> Option<PathBuf> {
    let mut components = path.components();
    components.next()?;
    Some(components.as_path().to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;

    #[tokio::test]
    async fn extract_throttles_many_small_files_and_finishes_at_one() {
        let dir = std::env::temp_dir().join(format!("phl-extract-throttle-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let tgz = dir.join("many.tgz");
        {
            let file = std::fs::File::create(&tgz).unwrap();
            let enc = GzEncoder::new(file, Compression::default());
            let mut tar = tar::Builder::new(enc);
            for i in 0..250 {
                let data = format!("file-{i}");
                let mut header = tar::Header::new_gnu();
                header.set_size(data.len() as u64);
                header.set_mode(0o644);
                header.set_cksum();
                tar.append_data(&mut header, format!("package/f-{i}.txt"), data.as_bytes())
                    .unwrap();
            }
            tar.into_inner().unwrap().finish().unwrap();
        }

        let dest = dir.join("out");
        let ticks = std::sync::Mutex::new(Vec::<f64>::new());
        let flag = Arc::new(AtomicBool::new(false));
        extract(&tgz, &dest, &|p| ticks.lock().unwrap().push(p), &flag)
            .await
            .unwrap();

        let recorded = ticks.into_inner().unwrap();
        assert!(!recorded.is_empty());
        assert_eq!(recorded.last().copied(), Some(1.0));
        assert!(
            recorded.len() < 250,
            "progress ticks should be throttled, got {}",
            recorded.len()
        );
        assert!(dest.join("f-249.txt").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
