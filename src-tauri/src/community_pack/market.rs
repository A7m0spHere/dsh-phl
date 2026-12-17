//! A deliberately narrow PackMarket adapter. The catalogue, archive, and
//! optional dependency installation are three separate trust boundaries.
use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use reqwest::{redirect, Client, Response, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::State;
use tempfile::NamedTempFile;

use super::{description_text, plan, CommunityPackPreview};
use crate::paths::{ensure_under_root, PhlState};

const INDEX: &str = "https://dsh-packforge.github.io/dsh-pack-market/index.json";
const INDEX_LIMIT: u64 = 2 * 1024 * 1024;
const PACK_LIMIT: u64 = 64 * 1024 * 1024;
const ROW_LIMIT: usize = 500;
const CACHE_BYTES: u64 = 256 * 1024 * 1024;
const CACHE_ENTRIES: usize = 128;
static STAGING: AtomicBool = AtomicBool::new(false);

/// Hold through the blocking commit too; if the async waiter is dropped,
/// the background worker still owns the slot until it has stopped writing.
struct StagingSlot<'a>(&'a AtomicBool);

impl<'a> StagingSlot<'a> {
    fn take(flag: &'a AtomicBool) -> Result<Self, String> {
        flag.compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .map(|_| Self(flag))
            .map_err(|_| "正在准备另一份社区整合包，请稍后再试".into())
    }
}

impl Drop for StagingSlot<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Index {
    schema_version: u32,
    modpacks: Vec<serde_json::Value>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    id: String,
    owner: String,
    repo: String,
    name: String,
    version: String,
    display_name: serde_json::Value,
    #[serde(default)]
    dsh_version: Option<String>,
    #[serde(default = "profile")]
    r#type: String,
    manifest_version: Option<u32>,
    #[serde(default)]
    launcher_restricted: bool,
    download_url: String,
    sha256: String,
    size: u64,
}

fn profile() -> String {
    "profile".into()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketCard {
    id: String,
    display_name: String,
    publisher: String,
    version: String,
    dsh_version: Option<String>,
    sha256: String,
    size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketCatalog {
    packs: Vec<MarketCard>,
    excluded: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketPreview {
    path: String,
    preview: CommunityPackPreview,
}

fn gh_segment(s: &str, allow_dot: bool) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && s != "."
        && s != ".."
        && s.bytes().all(|b| {
            b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || (allow_dot && b == b'.')
        })
}

fn plain_https(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.fragment().is_none()
}

fn release_url(entry: &Entry) -> Option<Url> {
    let url = Url::parse(&entry.download_url).ok()?;
    if !plain_https(&url) || url.host_str() != Some("github.com") || url.query().is_some() {
        return None;
    }
    let mut path = url.path_segments()?;
    if !path.next()?.eq_ignore_ascii_case(&entry.owner)
        || !path.next()?.eq_ignore_ascii_case(&entry.repo)
        || path.next()? != "releases"
        || path.next()? != "download"
    {
        return None;
    }
    let tag = path.next()?;
    let file = path.next()?;
    if !gh_segment(tag, true)
        || !gh_segment(file, true)
        || !file.ends_with(".dspack")
        || path.next().is_some()
    {
        return None;
    }
    Some(url)
}

fn load_index(bytes: &[u8]) -> Result<(Vec<Entry>, usize), String> {
    let index: Index = serde_json::from_slice(bytes).map_err(|_| "整合包目录 JSON 无效")?;
    if index.schema_version != 2 || index.modpacks.len() > ROW_LIMIT {
        return Err("整合包目录版本不支持或条目过多".into());
    }
    let mut entries = Vec::new();
    let mut keys = HashSet::new();
    let mut ids = HashSet::new();
    let mut excluded = 0;
    for raw in index.modpacks {
        let Ok(mut entry) = serde_json::from_value::<Entry>(raw) else {
            excluded += 1;
            continue;
        };
        let name_ok = !entry.name.is_empty()
            && entry.name.len() <= 128
            && entry
                .name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !name_ok
            || !gh_segment(&entry.owner, false)
            || !gh_segment(&entry.repo, true)
            || entry.id != format!("{}.{}", entry.owner, entry.repo)
            || entry.version.len() > 80
            || semver::Version::parse(&entry.version).is_err()
            || entry.dsh_version.as_deref().is_some_and(|v| {
                !v.is_empty() && (v.len() > 80 || semver::Version::parse(v).is_err())
            })
            || !matches!(entry.manifest_version, Some(4 | 5))
            || entry.r#type != "profile"
            || entry.launcher_restricted
            || entry.size == 0
            || entry.size > PACK_LIMIT
            || entry.sha256.len() != 64
            || !entry.sha256.bytes().all(|b| b.is_ascii_hexdigit())
            || release_url(&entry).is_none()
        {
            excluded += 1;
            continue;
        }
        if !keys.insert((entry.name.clone(), entry.version.clone()))
            || !ids.insert(entry.id.to_ascii_lowercase())
        {
            return Err("整合包目录有重复条目，未载入".into());
        }
        entry.sha256.make_ascii_lowercase();
        entries.push(entry);
    }
    Ok((entries, excluded))
}

fn client(archive: bool) -> Result<Client, String> {
    Client::builder()
        .user_agent("PHL PackMarket")
        .https_only(true)
        .no_gzip()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(if archive { 35 } else { 12 }))
        .redirect(if archive {
            redirect::Policy::custom(|attempt| {
                let url = attempt.url();
                if attempt.previous().len() == 1
                    && plain_https(url)
                    && matches!(
                        url.host_str(),
                        Some(
                            "release-assets.githubusercontent.com"
                                | "objects.githubusercontent.com"
                        )
                    )
                {
                    attempt.follow()
                } else {
                    attempt.error("Unsupported release asset redirect")
                }
            })
        } else {
            redirect::Policy::none()
        })
        .build()
        .map_err(|_| "无法创建整合包目录网络连接".to_string())
}

async fn fetch(client: Client, url: Url) -> Result<Response, String> {
    client
        .get(url)
        .send()
        .await
        .ok()
        .filter(|r| r.status().is_success())
        .ok_or_else(|| "整合包来源暂时无法访问，请检查网络后重试".into())
}

async fn index() -> Result<(Vec<Entry>, usize), String> {
    let url = Url::parse(INDEX).expect("fixed market URL");
    let mut response = fetch(client(false)?, url).await?;
    if response.content_length().is_some_and(|n| n > INDEX_LIMIT) {
        return Err("整合包目录太大，未载入".into());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "整合包目录读取失败")? {
        if body.len() as u64 + chunk.len() as u64 > INDEX_LIMIT {
            return Err("整合包目录太大，未载入".into());
        }
        body.extend_from_slice(&chunk);
    }
    load_index(&body)
}

fn card(entry: Entry) -> MarketCard {
    let display_name = description_text(&Some(entry.display_name))
        .filter(|v| !v.trim().is_empty())
        .map(|v| v.chars().take(150).collect())
        .unwrap_or(entry.name);
    MarketCard {
        id: entry.id,
        display_name,
        publisher: format!("{}/{}", entry.owner, entry.repo),
        version: entry.version,
        dsh_version: entry.dsh_version,
        sha256: entry.sha256,
        size: entry.size,
    }
}

#[tauri::command]
pub async fn list_pack_market() -> Result<MarketCatalog, String> {
    let (entries, excluded) = index().await?;
    Ok(MarketCatalog {
        packs: entries.into_iter().map(card).collect(),
        excluded,
    })
}

/// Before creating a staging file, keep the parent under the selected data
/// root. The cache is disposable and independent of instance writes.
fn cache_dir(root: &Path) -> Result<PathBuf, String> {
    let cache = root.join("cache");
    let dir = cache.join("pack-market");
    std::fs::create_dir_all(root).map_err(|_| "无法打开 PHL 数据目录")?;
    ensure_under_root(root, &cache)?;
    std::fs::create_dir_all(&cache).map_err(|_| "无法建立整合包缓存目录")?;
    ensure_under_root(root, &dir)?;
    std::fs::create_dir_all(&dir).map_err(|_| "无法建立整合包缓存目录")?;
    ensure_under_root(root, &dir)?;
    Ok(dir)
}

/// The selected archive counts toward the high-water mark even if a file
/// with the same digest already exists. No pruning here: other previews may
/// still need their staged archives, and explicit cleanup is in Settings.
fn check_cache_capacity(
    dir: &Path,
    new_size: u64,
    max_bytes: u64,
    max_entries: usize,
) -> Result<(), String> {
    let full = "社区整合包缓存已达上限。请在「设置」清理下载缓存后再试";
    let invalid = "无法核对社区整合包缓存，请检查 PHL 数据目录";
    let mut bytes = new_size;
    if bytes > max_bytes || max_entries == 0 {
        return Err(full.into());
    }
    for (index, child) in std::fs::read_dir(dir).map_err(|_| invalid)?.enumerate() {
        // The new staging file consumes one more entry. Never walk more
        // than the allowed count, even if unsupported files exist.
        if index >= max_entries - 1 {
            return Err(full.into());
        }
        let child = child.map_err(|_| invalid)?;
        if !child.file_type().map_err(|_| invalid)?.is_file() {
            return Err(invalid.into());
        }
        bytes = bytes
            .checked_add(child.metadata().map_err(|_| invalid)?.len())
            .ok_or(full)?;
        if bytes > max_bytes {
            return Err(full.into());
        }
    }
    Ok(())
}

fn check_preview(entry: &Entry, preview: &CommunityPackPreview) -> Result<(), String> {
    let expected_dsh = entry.dsh_version.as_deref().filter(|v| !v.is_empty());
    if preview.pack_size != entry.size
        || preview.pack_sha256 != entry.sha256
        || preview.name != entry.name
        || preview.version != entry.version
        || preview.pack_type != entry.r#type
        || Some(preview.manifest_version) != entry.manifest_version
        || expected_dsh.is_some_and(|v| preview.dsh_version.as_deref() != Some(v))
    {
        return Err("下载内容与整合包目录不一致，已阻止导入".into());
    }
    Ok(())
}

/// The UI passes only identity and digest, never a URL or a destination
/// path. Re-fetch the catalogue and require the selected revision to agree.
#[tauri::command]
pub async fn stage_pack_market(
    phl: State<'_, PhlState>,
    id: String,
    version: String,
    sha256: String,
) -> Result<MarketPreview, String> {
    if id.len() > 201 || version.len() > 80 || sha256.len() != 64 {
        return Err("整合包选择无效".into());
    }
    let slot = StagingSlot::take(&STAGING)?;
    let (entries, _) = index().await?;
    let entry = entries
        .into_iter()
        .find(|e| e.id == id && e.version == version && e.sha256 == sha256)
        .ok_or("整合包目录已经更新，请返回刷新后再选择")?;
    let root = phl.root();
    let dir = cache_dir(&root)?;
    check_cache_capacity(&dir, entry.size, CACHE_BYTES, CACHE_ENTRIES)?;
    let url = release_url(&entry).ok_or("整合包下载地址不受支持")?;
    let mut response = fetch(client(true)?, url).await?;
    if response.content_length().is_some_and(|n| n != entry.size) {
        return Err("整合包文件大小与目录不一致，未继续".into());
    }
    let mut staged = NamedTempFile::new_in(&dir).map_err(|_| "无法暂存整合包")?;
    let mut size = 0;
    let mut digest = Sha256::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "整合包下载中断")? {
        size += chunk.len() as u64;
        if size > entry.size {
            return Err("整合包文件大小超出目录声明，已停止下载".into());
        }
        digest.update(&chunk);
        staged.write_all(&chunk).map_err(|_| "整合包暂存失败")?;
    }
    if size != entry.size || hex::encode(digest.finalize()) != entry.sha256 {
        return Err("整合包 SHA-256 或文件大小与目录不一致，未继续".into());
    }
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        finalize_staged_archive(&dir, staged, &entry)
    })
    .await
    .map_err(|_| "整合包预览未完成，请重试")?
}

fn finalize_staged_archive(
    dir: &Path,
    staged: NamedTempFile,
    entry: &Entry,
) -> Result<MarketPreview, String> {
    let preview = plan::build_preview(staged.path())?;
    check_preview(entry, &preview)?;
    // A blocked preview is informative, but no blocked archive needs to
    // be kept in the cache; install independently rejects blocked plans.
    if !preview.blocked.is_empty() {
        return Ok(MarketPreview {
            path: String::new(),
            preview,
        });
    }
    let path = dir.join(format!("{}.dspack", entry.sha256));
    let display_path = path
        .to_str()
        .ok_or("整合包缓存路径包含无法识别的字符")?
        .to_owned();
    staged.persist(path).map_err(|_| "无法保存已核对的整合包")?;
    Ok(MarketPreview {
        path: display_path,
        preview,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn entry() -> Value {
        json!({
            "manifestVersion": 5,
            "type": "profile",
            "name": "example",
            "version": "3.0.0",
            "displayName": {"zh-CN": "示例"},
            "dshVersion": "0.1.7-rc.2",
            "downloadUrl": "https://github.com/test/example/releases/download/v3.0.0/example.dspack",
            "sha256": "A".repeat(64),
            "size": 375,
            "id": "test.example",
            "owner": "test",
            "repo": "example",
        })
    }

    fn catalog(rows: Vec<Value>) -> Vec<u8> {
        serde_json::to_vec(&json!({"schemaVersion": 2, "modpacks": rows})).unwrap()
    }

    #[test]
    fn supports_localized_cards_and_canonical_hash() {
        let (mut rows, excluded) = load_index(&catalog(vec![entry()])).unwrap();
        assert_eq!(excluded, 0);
        let card = card(rows.remove(0));
        assert_eq!(card.display_name, "示例");
        assert_eq!(card.sha256, "a".repeat(64));
    }

    #[test]
    fn rejects_non_github_sources_unsafe_paths_and_unsupported_entries() {
        let mut rows = Vec::new();
        for url in [
            "http://github.com/test/example/releases/download/v3.0.0/example.dspack",
            "https://github.com.evil.test/test/example/releases/download/v3.0.0/example.dspack",
            "https://user@github.com/test/example/releases/download/v3.0.0/example.dspack",
            "https://github.com/other/example/releases/download/v3.0.0/example.dspack",
            "https://github.com/test/example/releases/download/v3.0.0/file%2fexample.dspack",
            "https://github.com/test/example/releases/download/v3.0.0/example.dspack?redirect=bad",
        ] {
            let mut row = entry();
            row["downloadUrl"] = json!(url);
            rows.push(row);
        }
        for (key, value) in [
            ("type", json!("dshhome")),
            ("launcherRestricted", json!(true)),
            ("sha256", json!("bad")),
            ("size", json!(PACK_LIMIT + 1)),
            ("manifestVersion", json!(3)),
        ] {
            let mut row = entry();
            row[key] = value;
            rows.push(row);
        }
        let count = rows.len();
        let (accepted, excluded) = load_index(&catalog(rows)).unwrap();
        assert!(accepted.is_empty());
        assert_eq!(excluded, count);
        assert!(load_index(br#"{"schemaVersion":1,"modpacks":[]}"#).is_err());
    }

    #[test]
    fn refuses_ambiguous_catalog_entries() {
        assert!(load_index(&catalog(vec![entry(), entry()])).is_err());
    }

    #[test]
    fn cache_counts_both_bytes_and_entries_without_deleting() {
        let dir = tempfile::tempdir().unwrap();
        let one = dir.path().join("first.dspack");
        let two = dir.path().join("second.dspack");
        std::fs::write(&one, b"1234").unwrap();
        assert!(check_cache_capacity(dir.path(), 6, 10, 2).is_ok());
        assert!(check_cache_capacity(dir.path(), 7, 10, 2).is_err());
        std::fs::write(&two, b"1").unwrap();
        assert!(check_cache_capacity(dir.path(), 1, 10, 2).is_err());
        assert!(one.exists() && two.exists());
        std::fs::create_dir(dir.path().join("nested")).unwrap();
        assert!(check_cache_capacity(dir.path(), 1, 10, 10).is_err());
    }

    #[test]
    fn staging_slot_rejects_overlap_until_writer_drops_it() {
        let flag = AtomicBool::new(false);
        let first = StagingSlot::take(&flag).unwrap();
        assert!(StagingSlot::take(&flag).is_err());
        drop(first);
        assert!(StagingSlot::take(&flag).is_ok());
    }

    #[test]
    fn verified_bytes_cannot_substitute_a_different_version() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("fixture.dspack");
        let mut archive = zip::ZipWriter::new(std::fs::File::create(&file).unwrap());
        let opts = zip::write::SimpleFileOptions::default();
        archive.start_file("dspack.json", opts).unwrap();
        archive
            .write_all(br#"{"format":"dspack","version":3}"#)
            .unwrap();
        archive.start_file("manifest.json", opts).unwrap();
        archive
            .write_all(
                br#"{
              "manifestVersion":5, "type":"profile", "name":"example",
              "version":"2.8.1", "displayName":{"en-US":"Example"},
              "dshVersion":"0.1.7-rc.2", "bundles":[], "dependencies":{}
            }"#,
            )
            .unwrap();
        archive.finish().unwrap();
        let preview = plan::build_preview(&file).unwrap();
        assert_eq!(preview.display_name.as_deref(), Some("Example"));
        let mut row: Entry = serde_json::from_value(entry()).unwrap();
        row.size = preview.pack_size;
        row.sha256 = preview.pack_sha256.clone();
        assert!(check_preview(&row, &preview)
            .unwrap_err()
            .contains("目录不一致"));
        row.version = preview.version.clone();
        assert!(check_preview(&row, &preview).is_ok());
    }

    /// Feed the production parser a manually collected copy of the actual
    /// public index. CI never calls the internet and no Release asset is read.
    #[test]
    #[ignore = "opt-in local snapshot of public PackMarket index; no packages"]
    fn accepts_deployed_index_snapshot() {
        let snapshot = std::env::var_os("PHL_PACK_MARKET_TEST_INDEX").expect("local JSON path");
        let bytes = std::fs::read(snapshot).expect("read harvested index JSON");
        let raw: Index = serde_json::from_slice(&bytes).expect("PackMarket schema");
        assert_eq!(raw.schema_version, 2);
        let (entries, excluded) = load_index(&bytes).expect("production PackMarket parser");
        assert_eq!(entries.len() + excluded, raw.modpacks.len());
        assert!(
            !entries.is_empty(),
            "current index yields no supported card"
        );
        println!(
            "{} accepted PackMarket cards, {excluded} excluded",
            entries.len()
        );
    }

    fn data_only_archive(dir: &Path, manifest: Value) -> (NamedTempFile, Entry) {
        let mut staged = NamedTempFile::new_in(dir).unwrap();
        let mut archive = zip::ZipWriter::new(staged.as_file_mut());
        let opts = zip::write::SimpleFileOptions::default();
        for (name, content) in [
            (
                "dspack.json",
                br#"{"format":"dspack","version":3}"#.to_vec(),
            ),
            ("manifest.json", serde_json::to_vec(&manifest).unwrap()),
            (
                "overrides/acceptance.txt",
                b"local no-dependency acceptance fixture".to_vec(),
            ),
        ] {
            archive.start_file(name, opts).unwrap();
            archive.write_all(&content).unwrap();
        }
        archive.finish().unwrap();
        let bytes = std::fs::read(staged.path()).unwrap();
        let mut proposed = entry();
        proposed["sha256"] = json!(hex::encode(Sha256::digest(&bytes)));
        proposed["size"] = json!(bytes.len());
        let (mut entries, excluded) = load_index(&catalog(vec![proposed])).unwrap();
        assert_eq!(excluded, 0);
        (staged, entries.remove(0))
    }

    fn data_only_manifest() -> Value {
        json!({
            "manifestVersion": 5,
            "type": "profile",
            "name": "example",
            "version": "3.0.0",
            "dshVersion": "0.1.7-rc.2",
            "bundles": [],
            "dependencies": {},
        })
    }

    #[tokio::test]
    async fn staged_profile_import_commits_only_after_explicit_confirmation() {
        use crate::community_pack::install::{install_inner, CommunityInstallRequest};
        use std::sync::Arc;

        let root = tempfile::tempdir().unwrap();
        let prior = root.path().join("instances/prior");
        std::fs::create_dir_all(&prior).unwrap();
        std::fs::write(prior.join("untouched"), b"prior user data").unwrap();

        let dir = cache_dir(root.path()).unwrap();
        let (staged, entry) = data_only_archive(&dir, data_only_manifest());
        check_cache_capacity(&dir, 0, CACHE_BYTES, CACHE_ENTRIES).unwrap();
        let staged_preview = finalize_staged_archive(&dir, staged, &entry).unwrap();
        let cache_path = PathBuf::from(&staged_preview.path);
        assert!(cache_path.starts_with(&dir) && cache_path.is_file());
        assert_eq!(staged_preview.preview.pack_sha256, entry.sha256);
        assert!(staged_preview.preview.dependencies.is_empty());

        let dest = root.path().join("instances/market-test");
        assert!(!dest.exists(), "staging must not create an instance");

        // A host install marker only: no real DSH or runtime, no npm
        // dependencies, no executable or skills in the synthetic archive.
        let version = root.path().join("versions/0.1.7-rc.2");
        std::fs::create_dir_all(&version).unwrap();
        std::fs::write(
            version.join("phl-install.json"),
            br#"{"version":"0.1.7-rc.2","installedAt":"2026-01-01T00:00:00Z"}"#,
        )
        .unwrap();
        let outcome = install_inner(
            root.path(),
            &crate::instances::trial::tests::task(),
            &Arc::new(AtomicBool::new(false)),
            CommunityInstallRequest {
                instance: serde_json::from_value(json!({
                    "schemaVersion": 2,
                    "id": "market-test",
                    "name": "Market acceptance fixture",
                    "kind": "sandbox",
                    "hue": 0,
                    "versionId": "",
                    "runtimeId": "node-system",
                    "port": 8101,
                    "autoPort": false,
                    "profile": "web",
                    "createdAt": "2026-01-01T00:00:00Z",
                }))
                .unwrap(),
                path: staged_preview.path,
                pack_sha256: staged_preview.preview.pack_sha256,
                dsh_version: "0.1.7-rc.2".into(),
                install_dependencies: true,
                allow_missing: false,
            },
            &|_| {},
        )
        .await
        .unwrap();
        assert_eq!(outcome.readiness, "readyToLaunch");
        assert_eq!(outcome.dependencies_installed, 0);
        assert_eq!(outcome.sessions_imported, 0);
        assert_eq!(
            std::fs::read(dest.join("dsh-home/profiles/web/acceptance.txt")).unwrap(),
            b"local no-dependency acceptance fixture"
        );
        assert_eq!(
            std::fs::read(prior.join("untouched")).unwrap(),
            b"prior user data"
        );
        let marker: Value =
            serde_json::from_slice(&std::fs::read(dest.join("phl-import.json")).unwrap()).unwrap();
        assert_eq!(marker["packSha256"], entry.sha256);
        assert_eq!(marker["stage"], "ready");
    }

    #[test]
    fn blocked_market_archive_never_persists() {
        let root = tempfile::tempdir().unwrap();
        let dir = cache_dir(root.path()).unwrap();
        let mut manifest = data_only_manifest();
        manifest["launchers"] = json!({"other-launcher": "1.0.0"});
        let (staged, entry) = data_only_archive(&dir, manifest);
        let preview = finalize_staged_archive(&dir, staged, &entry).unwrap();
        assert!(preview.path.is_empty());
        assert!(!preview.preview.blocked.is_empty());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        assert!(!root.path().join("instances").exists());
    }
}
