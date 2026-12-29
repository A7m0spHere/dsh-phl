//! Catalog sources: the npm packument for `@deepseek-ai/dsh` and the GitHub
//! Releases listing, merged into one version list (T-105 Batch F, split from
//! the former monolithic versions.rs).

use std::collections::HashMap;
use std::time::Duration;

use serde::Deserialize;

use super::{
    http_client, DshVersionMeta, VersionSourceMeta, DSH_PACKAGE, DSH_PACKAGE_RAW, GITHUB_RELEASES,
    HTTP_TIMEOUT,
};

#[tauri::command]
pub async fn list_dsh_versions(registry_base: String) -> Result<Vec<DshVersionMeta>, String> {
    let client = http_client();
    // CN registry choice implies the user also wants CN-friendly GitHub access.
    let prefer_mirror = registry_base.contains("npmmirror");
    // Fetch npm packument and GitHub releases in parallel: the two sources are
    // independent, so waiting sequentially doubled catalog latency.
    let (npm_res, github_res) = tokio::join!(
        npm_catalog(&client, &registry_base),
        github_releases(&client, prefer_mirror),
    );
    // `newest_npm` is the newest *installable* version; it drives the legacy
    // line below, not the「最新」badge (see mark_upstream_latest).
    let (npm, newest_npm) = npm_res?;
    let github = github_res.unwrap_or_else(|e| {
        eprintln!("[phl] github releases unavailable, npm-only catalog: {e}");
        HashMap::new()
    });

    let npm_names: std::collections::HashSet<String> =
        npm.iter().map(|(ver, _)| ver.clone()).collect();
    let mut out: Vec<DshVersionMeta> = npm
        .into_iter()
        .map(|(ver, entry)| {
            // A version line older than the latest minor is the previous
            // maintenance line — treat it as legacy. Anchored on the newest
            // *published* version rather than on the badge's winner: a release
            // npm has not taken yet must not mark every installable version
            // legacy, which is what the wizard's default pick reads.
            let legacy = entry
                .semver
                .as_ref()
                .zip(newest_npm.as_ref())
                .map(|(v, newest)| v.minor < newest.minor)
                .unwrap_or(false);
            let (released_at, notes) = match github.get(&ver) {
                Some(rel) => (rel.published_at.clone(), rel.notes.clone()),
                None => (entry.published_at.clone(), Vec::new()),
            };
            DshVersionMeta {
                id: format!("dsh-{ver}"),
                name: ver,
                channel: entry.channel,
                released_at,
                size: entry.size,
                requires_node: entry.requires_node,
                node_range: entry.node_range,
                notes,
                latest: false, // decided by mark_upstream_latest over the merged list
                legacy,
                pending_publish: false,
                source: Some(VersionSourceMeta {
                    tarball: entry.tarball,
                    integrity: entry.integrity,
                }),
            }
        })
        .collect();

    // GitHub releases the team has cut but not published to npm yet. They
    // join the list as read-only rows so "GitHub is ahead" is visible. The
    // legacy flag stays false — it marks a *maintenance line behind what is
    // installable*, and these npm-less rows belong to no such line. `latest`
    // is decided for the whole list below.
    for (ver, rel) in github.iter().filter(|(ver, _)| !npm_names.contains(*ver)) {
        let Some(sem) = parse_semver(ver) else {
            continue;
        };
        if is_zero_placeholder_version(ver, Some(&sem)) {
            continue;
        }
        // The 0.1.2-rc.1 line was published 15 minutes after each GitHub tag
        // historically; a day-old absence is an upstream decision, so say
        // *when* it was cut rather than implying it is imminent.
        let channel = match sem.pre.as_str() {
            "" => "stable",
            p if p.starts_with("rc") => "rc",
            _ => "alpha",
        }
        .to_string();
        out.push(DshVersionMeta {
            id: format!("dsh-{ver}"),
            name: ver.clone(),
            channel,
            released_at: rel.published_at.clone(),
            size: 0,
            requires_node: Vec::new(),
            node_range: None,
            notes: rel.notes.clone(),
            latest: false, // decided by mark_upstream_latest over the merged list
            legacy: false,
            pending_publish: true,
            source: None,
        });
    }

    // One badge decision, over every source. It has to run here, after the
    // GitHub-ahead rows have joined: see `mark_upstream_latest`.
    out.sort_by(|a, b| {
        parse_semver(&b.name)
            .unwrap_or_else(|| semver::Version::new(0, 0, 0))
            .cmp(&parse_semver(&a.name).unwrap_or_else(|| semver::Version::new(0, 0, 0)))
    });
    // Last, on the assembled list: the badge has to land on the row the list
    // shows first, and only here is every row — npm and GitHub-only — present.
    mark_upstream_latest(&mut out);
    Ok(out)
}

/* --------------------------- catalog sources --------------------------- */

pub(crate) struct NpmEntry {
    channel: String,
    published_at: String,
    size: u64,
    /// Node majors from the package's `engines.node`; empty means the
    /// registry did not declare one, which is "unknown", not "none".
    requires_node: Vec<u32>,
    node_range: Option<String>,
    tarball: String,
    integrity: Option<String>,
    semver: Option<semver::Version>,
}

pub(crate) fn parse_semver(v: &str) -> Option<semver::Version> {
    semver::Version::parse(v).ok()
}

#[derive(Deserialize)]
struct Packument {
    #[serde(rename = "dist-tags")]
    // Shape of the packument; the badge intentionally does NOT follow
    // dist-tags.latest (see mark_upstream_latest), so nothing consumes it now.
    #[allow(dead_code)]
    dist_tags: HashMap<String, String>,
    #[serde(default)]
    time: HashMap<String, String>,
    versions: HashMap<String, PackumentVersion>,
}

#[derive(Deserialize)]
struct PackumentVersion {
    #[serde(default)]
    dist: NpmDist,
    #[serde(default)]
    engines: Engines,
    /// Executable entrypoints declared by the package. Real `@deepseek-ai/dsh`
    /// releases always publish `bin` (`{"dsh": "lib/bin.js"}`), while empty
    /// trusted-publishing bootstrap packages (e.g. `0.0.0-stage.1`) omit it.
    #[serde(default)]
    bin: Option<serde_json::Value>,
}

impl PackumentVersion {
    fn has_usable_bin(&self) -> bool {
        match self.bin.as_ref() {
            Some(serde_json::Value::String(s)) => !s.trim().is_empty(),
            Some(serde_json::Value::Object(map)) => map.iter().any(|(k, v)| {
                !k.trim().is_empty() && v.as_str().is_some_and(|s| !s.trim().is_empty())
            }),
            _ => false,
        }
    }
}

/// Placeholder versions such as `0.0.0-stage.1` used to bootstrap npm OIDC
/// trusted publishing are never installable DSH releases.
fn is_zero_placeholder_version(ver: &str, sem: Option<&semver::Version>) -> bool {
    sem.is_some_and(|v| v.major == 0 && v.minor == 0 && v.patch == 0)
        || ver == "0.0.0"
        || ver.starts_with("0.0.0-")
}

/// Exclude npm placeholder/bootstrap packages (either `0.0.0` / `0.0.0-*` or
/// lacking any usable `bin` declaration) so they never surface as installable
/// DSH versions.
fn is_placeholder_npm_version(
    ver: &str,
    sem: Option<&semver::Version>,
    pv: &PackumentVersion,
) -> bool {
    is_zero_placeholder_version(ver, sem) || !pv.has_usable_bin()
}

#[derive(Deserialize, Default)]
struct Engines {
    #[serde(default)]
    node: Option<String>,
}

#[derive(Deserialize, Default)]
struct NpmDist {
    #[serde(default)]
    tarball: String,
    #[serde(default)]
    integrity: Option<String>,
    /// npm spells this `unpackedSize`; without the rename it silently stayed
    /// `None` and every version reported a size of 0.
    #[serde(default, rename = "unpackedSize")]
    unpacked_size: Option<u64>,
}

/// `engines.node` is a semver *range* ("^20 || >=22"), but older clients
/// use concrete majors for display. Probing candidate majors is more
/// honest than trying to invert the range: `>=18.17` has to keep counting 18
/// as supported, which a naive lower-bound read would get wrong.
///
/// The npm syntax expansion lives in ONE place (`range::parse_npm_range`) —
/// `||` alternatives, partial operands like `>=18.17` and wildcards all
/// work here for the same reason they work in the plugin engines check.
pub(crate) fn majors_from_engines(range: &str) -> Vec<u32> {
    let Some(reqs) = super::range::parse_npm_range(range) else {
        return Vec::new();
    };
    (14u32..=34)
        .filter(|major| {
            [0u64, 12, 17, 99].iter().any(|&minor| {
                let candidate = semver::Version::new(u64::from(*major), minor, 0);
                reqs.iter().any(|req| req.matches(&candidate))
            })
        })
        .collect()
}

type NpmCatalogResult = Result<(Vec<(String, NpmEntry)>, Option<semver::Version>), String>;

pub(crate) async fn npm_catalog(client: &reqwest::Client, registry_base: &str) -> NpmCatalogResult {
    let url = format!("{registry_base}/{DSH_PACKAGE}");
    let packument: Packument = client
        .get(&url)
        .timeout(HTTP_TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("npm registry 请求失败: {e}"))?
        .error_for_status()
        .map_err(|e| format!("npm registry 返回错误: {e}"))?
        .json()
        .await
        .map_err(|e| format!("npm registry 响应解析失败: {e}"))?;

    parse_npm_catalog(packument)
}

fn parse_npm_catalog(packument: Packument) -> NpmCatalogResult {
    let mut out = Vec::new();
    for (ver, pv) in packument.versions {
        let sem = parse_semver(&ver);
        if is_placeholder_npm_version(&ver, sem.as_ref(), &pv) {
            continue;
        }
        let channel = match sem.as_ref().map(|s| s.pre.as_str()) {
            Some(pre) if pre.starts_with("rc") => "rc".to_string(),
            Some(pre) if pre.starts_with("alpha") || pre.starts_with("beta") => "alpha".to_string(),
            Some(_) => "alpha".to_string(),
            None => "stable".to_string(),
        };
        let published_at = packument
            .time
            .get(&ver)
            .cloned()
            .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".into());
        // The registry does not publish the tarball's compressed size, and
        // probing every version with a range request cost one HTTP round
        // trip per published version on every catalog load. `unpackedSize`
        // is the honest cheap answer; the exact byte count arrives from the
        // response's `content-length` when the version is actually installed.
        let size = pv.dist.unpacked_size.unwrap_or(0);
        let requires_node = pv
            .engines
            .node
            .as_deref()
            .map(majors_from_engines)
            .unwrap_or_default();
        out.push((
            ver,
            NpmEntry {
                channel,
                published_at,
                size,
                requires_node,
                node_range: pv.engines.node,
                tarball: pv.dist.tarball,
                integrity: pv.dist.integrity,
                semver: sem,
            },
        ));
    }
    if out.is_empty() {
        return Err(format!(
            "npm registry 上没有找到 {DSH_PACKAGE_RAW} 的任何版本"
        ));
    }
    let newest = newest_semver(&out);
    Ok((out, newest))
}

/// The npm catalog's newest installable release anchors legacy-line warnings.
/// GitHub-only rows affect the upstream "latest" badge but must not make every
/// npm-backed version appear legacy while publication is catching up.
fn newest_semver(out: &[(String, NpmEntry)]) -> Option<semver::Version> {
    out.iter()
        .filter_map(|(_, entry)| entry.semver.clone())
        .max()
}

/// The「最新」badge marks upstream's newest release: the highest version in
/// the *merged* catalog. That is also the row the sorted list shows first, so
/// badge, list order and the wizard's default selection keep the agreement the
/// alpha.5 notes promised. Two rules it deliberately is not:
///
/// - not npm's `latest` dist-tag, which stays behind while prereleases ship
///   under `next` (rc.2 out, badge stuck on rc.1 — 2026-09-11 report);
/// - not "newest installable" either, because upstream cuts the GitHub release
///   before publishing the package. Deciding this on npm rows alone froze the
///   badge one row down for the whole publish lag (2026-09-17 report: GitHub
///   had 0.1.6-alpha.2, npm stopped at 0.1.6-alpha.1, so「最新」sat under the
///   newer row and read as a stale badge).
///
/// Whether the marked row can be installed stays a separate signal —
/// `pending_publish` drives the「npm 未收录」badge and the source-build action.
/// Names that do not parse as semver never take the badge.
fn mark_upstream_latest(out: &mut [DshVersionMeta]) {
    let newest = out.iter().filter_map(|v| parse_semver(&v.name)).max();
    for v in out.iter_mut() {
        v.latest = match (&newest, parse_semver(&v.name)) {
            (Some(newest), Some(sem)) => sem == *newest,
            _ => false,
        };
    }
}

#[cfg(test)]
mod latest_badge_tests {
    use super::*;

    fn meta(name: &str, pending_publish: bool) -> DshVersionMeta {
        DshVersionMeta {
            id: format!("dsh-{name}"),
            name: name.to_string(),
            channel: "rc".into(),
            released_at: "2026-09-10T00:00:00.000Z".into(),
            size: if pending_publish { 0 } else { 1 },
            requires_node: vec![],
            node_range: None,
            notes: vec![],
            latest: false,
            legacy: false,
            pending_publish,
            source: None,
        }
    }

    fn flagged(out: &[DshVersionMeta]) -> Vec<&str> {
        out.iter()
            .filter(|v| v.latest)
            .map(|v| v.name.as_str())
            .collect()
    }

    fn npm_entry(version: &str) -> (String, NpmEntry) {
        (
            version.to_string(),
            NpmEntry {
                channel: "rc".into(),
                published_at: "2026-09-10T00:00:00.000Z".into(),
                size: 1,
                requires_node: vec![],
                node_range: None,
                tarball: format!("https://registry/{version}.tgz"),
                integrity: None,
                semver: parse_semver(version),
            },
        )
    }

    #[test]
    fn badge_follows_highest_version_not_the_dist_tag() {
        let mut out = vec![
            meta("0.1.5-rc.1", false),
            meta("0.1.5-rc.2", false),
            meta("0.1.3-alpha.2", false),
        ];
        mark_upstream_latest(&mut out);
        assert_eq!(flagged(&out), vec!["0.1.5-rc.2"]);
    }

    #[test]
    fn github_only_release_takes_badge_while_still_uninstallable() {
        let mut out = vec![
            meta("0.1.7-alpha.2", true),
            meta("0.1.7-alpha.1", false),
            meta("0.1.6-alpha.2", false),
        ];
        mark_upstream_latest(&mut out);
        assert_eq!(flagged(&out), vec!["0.1.7-alpha.2"]);
        assert!(out[0].pending_publish);
        assert!(out[0].source.is_none());
    }

    #[test]
    fn stable_outranks_its_own_prereleases() {
        let mut out = vec![
            meta("0.1.5-rc.2", false),
            meta("0.1.4", false),
            meta("0.1.5", false),
        ];
        mark_upstream_latest(&mut out);
        assert_eq!(flagged(&out), vec!["0.1.5"]);
    }

    #[test]
    fn unparsable_and_empty_catalogs_yield_no_badge_and_clear_stale_flags() {
        let mut out = vec![meta("not-a-version", false), meta("0.1.0-rc.3", false)];
        mark_upstream_latest(&mut out);
        assert_eq!(flagged(&out), vec!["0.1.0-rc.3"]);

        let mut stale = vec![meta("not-a-version", false)];
        stale[0].latest = true;
        mark_upstream_latest(&mut stale);
        assert!(flagged(&stale).is_empty());

        let mut empty: Vec<DshVersionMeta> = vec![];
        mark_upstream_latest(&mut empty);
        assert!(flagged(&empty).is_empty());
    }

    #[test]
    fn npm_newest_semver_remains_the_legacy_anchor() {
        let out = vec![
            npm_entry("0.1.5-rc.1"),
            npm_entry("0.1.5-rc.2"),
            npm_entry("bad"),
        ];
        let newest = newest_semver(&out);
        assert_eq!(newest.map(|v| v.to_string()).as_deref(), Some("0.1.5-rc.2"));
        assert!(newest_semver(&[]).is_none());
    }

    #[test]
    fn filters_trusted_publishing_placeholder_and_binless_versions() {
        let packument: Packument = serde_json::from_value(serde_json::json!({
            "dist-tags": {
                "latest": "0.4.0-rc.1",
                "stage": "0.0.0-stage.1"
            },
            "time": {
                "0.4.0-rc.1": "2026-12-26T16:31:22.367Z",
                "0.0.1-rc.1": "2026-08-01T00:00:00.000Z",
                "0.0.0-stage.1": "2026-12-27T15:02:40.837Z",
                "0.0.0-stage.2": "2026-12-27T16:00:00.000Z",
                "0.4.0-empty.1": "2026-12-27T17:00:00.000Z",
                "0.4.0-empty.2": "2026-12-27T17:01:00.000Z"
            },
            "versions": {
                "0.4.0-rc.1": {
                    "bin": { "dsh": "lib/bin.js" },
                    "engines": { "node": "^24.22.3 || >=26.13.1" },
                    "dist": {
                        "tarball": "https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.4.0-rc.1.tgz",
                        "unpackedSize": 11300436
                    }
                },
                "0.0.1-rc.1": {
                    "bin": "lib/bin.js",
                    "dist": {
                        "tarball": "https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.0.1-rc.1.tgz",
                        "unpackedSize": 91756
                    }
                },
                "0.0.0-stage.1": {
                    "dist": {
                        "tarball": "https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.0.0-stage.1.tgz",
                        "unpackedSize": 363
                    }
                },
                "0.0.0-stage.2": {
                    "bin": { "dsh": "lib/bin.js" },
                    "dist": {
                        "tarball": "https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.0.0-stage.2.tgz",
                        "unpackedSize": 500
                    }
                },
                "0.4.0-empty.1": {
                    "dist": {
                        "tarball": "https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.4.0-empty.1.tgz",
                        "unpackedSize": 363
                    }
                },
                "0.4.0-empty.2": {
                    "bin": {},
                    "dist": {
                        "tarball": "https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.4.0-empty.2.tgz",
                        "unpackedSize": 363
                    }
                }
            }
        }))
        .unwrap();

        let (entries, newest) = parse_npm_catalog(packument).unwrap();
        let mut names: Vec<&str> = entries.iter().map(|(v, _)| v.as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, vec!["0.0.1-rc.1", "0.4.0-rc.1"]);
        assert_eq!(newest.map(|v| v.to_string()).as_deref(), Some("0.4.0-rc.1"));
    }

    #[test]
    fn placeholder_only_packument_errors_as_empty_catalog() {
        let packument: Packument = serde_json::from_value(serde_json::json!({
            "dist-tags": { "stage": "0.0.0-stage.1" },
            "versions": {
                "0.0.0-stage.1": {
                    "dist": {
                        "tarball": "https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.0.0-stage.1.tgz",
                        "unpackedSize": 363
                    }
                }
            }
        }))
        .unwrap();

        let err = parse_npm_catalog(packument).err().unwrap();
        assert!(err.contains(DSH_PACKAGE_RAW));
    }
}

#[derive(Deserialize)]
struct GhRelease {
    tag_name: String,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    body: Option<String>,
}

pub(crate) struct GhInfo {
    published_at: String,
    notes: Vec<String>,
}

/// Release bodies are raw markdown aimed at GitHub rendering. Strip the
/// markup so the version list shows plain sentences: headings, rules, image
/// tags and language-switch links carry no information on their own.
fn clean_note_line(line: &str) -> String {
    let text = line.trim();
    if text.is_empty() || text.starts_with('#') || text == "---" {
        return String::new();
    }
    // `[中文](#anchor)`-style language switches are pure chrome.
    if text.starts_with('[') && text.ends_with(')') && text.contains("](") {
        return String::new();
    }
    // Drop HTML tags (`<h3 id="…">`, `</h3>`, `<img …>`).
    let mut out = String::with_capacity(text.len());
    let mut in_tag = false;
    for ch in text.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            c if !in_tag => out.push(c),
            _ => {}
        }
    }
    let cleaned = out
        .trim()
        .trim_start_matches("- ")
        .trim_start_matches("* ")
        .trim();
    cleaned.to_string()
}

/// Brief grace window when a fallback source answers before the preferred one:
/// keeps preference order when both are healthy, without waiting out the full
/// 8-second timeout of an unreachable source.
const PREFERRED_GITHUB_GRACE: Duration = Duration::from_millis(350);

fn github_release_candidates(prefer_mirror: bool) -> Vec<String> {
    const MIRRORS: &[&str] = &["https://gh-proxy.com/"];
    let mirrors = MIRRORS.iter().map(|m| format!("{m}{GITHUB_RELEASES}"));
    if prefer_mirror {
        mirrors
            .chain(std::iter::once(GITHUB_RELEASES.to_string()))
            .collect()
    } else {
        std::iter::once(GITHUB_RELEASES.to_string())
            .chain(mirrors)
            .collect()
    }
}

async fn race_github_sources<F, Fut>(
    candidates: Vec<String>,
    preferred_grace: Duration,
    fetch: F,
) -> Result<HashMap<String, GhInfo>, String>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<HashMap<String, GhInfo>, String>> + Send + 'static,
{
    let total = candidates.len();
    if total == 0 {
        return Err("没有可用的 GitHub 源".into());
    }

    let mut set = tokio::task::JoinSet::new();
    for (idx, url) in candidates.into_iter().enumerate() {
        let fut = fetch(url);
        set.spawn(async move { (idx, fut.await) });
    }

    let mut settled = vec![false; total];
    let mut best: Option<(usize, HashMap<String, GhInfo>)> = None;
    let mut last_err = String::from("没有可用的 GitHub 源");
    let mut grace_deadline: Option<tokio::time::Instant> = None;

    loop {
        let joined = match grace_deadline {
            Some(deadline) => match tokio::time::timeout_at(deadline, set.join_next()).await {
                Ok(Some(res)) => res,
                Ok(None) | Err(_) => break,
            },
            None => match set.join_next().await {
                Some(res) => res,
                None => break,
            },
        };

        match joined {
            Ok((idx, Ok(map))) => {
                settled[idx] = true;
                if best.as_ref().is_none_or(|(best_idx, _)| idx < *best_idx) {
                    best = Some((idx, map));
                }
            }
            Ok((idx, Err(e))) => {
                settled[idx] = true;
                eprintln!("[phl] github source failed: {e}");
                last_err = e;
            }
            Err(e) => {
                eprintln!("[phl] github source task crashed: {e}");
            }
        }

        if let Some((best_idx, _)) = &best {
            if settled[..*best_idx].iter().all(|&done| done) {
                break;
            }
            grace_deadline.get_or_insert_with(|| tokio::time::Instant::now() + preferred_grace);
        }
    }

    set.abort_all();
    match best {
        Some((_, map)) => Ok(map),
        None => Err(last_err),
    }
}

pub(crate) async fn github_releases(
    client: &reqwest::Client,
    prefer_mirror: bool,
) -> Result<HashMap<String, GhInfo>, String> {
    // api.github.com is unreachable for many CN networks, while prefix mirrors
    // can be slow or down outside CN. Keep both in preference order, race them
    // in parallel, and return as soon as the preferred source succeeds (or
    // after a short grace window when the fallback answers first).
    let candidates = github_release_candidates(prefer_mirror);
    race_github_sources(candidates, PREFERRED_GITHUB_GRACE, |url| {
        fetch_github_releases(client.clone(), url)
    })
    .await
}

async fn fetch_github_releases(
    client: reqwest::Client,
    url: String,
) -> Result<HashMap<String, GhInfo>, String> {
    let releases: Vec<GhRelease> = client
        .get(&url)
        // GitHub is frequently unreachable behind CN proxies; fail fast and
        // let the next source (or npm-only) carry the catalog instead.
        .timeout(Duration::from_secs(8))
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("GitHub 请求失败: {e}"))?
        .error_for_status()
        .map_err(|e| format!("GitHub 返回错误: {e}"))?
        .json()
        .await
        .map_err(|e| format!("GitHub 响应解析失败: {e}"))?;

    let mut out = HashMap::new();
    for release in releases {
        // Tags look like `dsh-v0.1.2-alpha.3`.
        let Some(version) = release.tag_name.strip_prefix("dsh-v") else {
            continue;
        };
        let notes = release
            .body
            .unwrap_or_default()
            .lines()
            .map(clean_note_line)
            .filter(|l| !l.is_empty())
            .take(6)
            .collect();
        out.insert(
            version.to_string(),
            GhInfo {
                published_at: release.published_at.unwrap_or_default(),
                notes,
            },
        );
    }
    Ok(out)
}

#[cfg(test)]
mod github_race_tests {
    use super::*;
    use std::time::Instant;

    fn sample_map(tag: &str) -> HashMap<String, GhInfo> {
        let mut map = HashMap::new();
        map.insert(
            tag.to_string(),
            GhInfo {
                published_at: "2026-12-13T00:00:00Z".into(),
                notes: vec![],
            },
        );
        map
    }

    #[test]
    fn candidate_order_respects_preference_and_keeps_fallback() {
        let cn = github_release_candidates(true);
        assert_eq!(cn.len(), 2);
        assert!(cn[0].starts_with("https://gh-proxy.com/"));
        assert_eq!(cn[1], GITHUB_RELEASES);

        let global = github_release_candidates(false);
        assert_eq!(global.len(), 2);
        assert_eq!(global[0], GITHUB_RELEASES);
        assert!(global[1].starts_with("https://gh-proxy.com/"));
    }

    #[tokio::test]
    async fn preferred_success_returns_immediately_without_waiting_on_stalled_fallback() {
        let started = Instant::now();
        let res = race_github_sources(
            vec!["preferred".into(), "stalled".into()],
            Duration::from_millis(200),
            |url| async move {
                if url == "preferred" {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    Ok(sample_map("preferred"))
                } else {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    Ok(sample_map("stalled"))
                }
            },
        )
        .await
        .unwrap();
        assert!(res.contains_key("preferred"));
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "must not wait for stalled fallback, took {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn fallback_wins_after_brief_grace_when_preferred_stalls() {
        let started = Instant::now();
        let res = race_github_sources(
            vec!["stalled".into(), "fallback".into()],
            Duration::from_millis(80),
            |url| async move {
                if url == "fallback" {
                    tokio::time::sleep(Duration::from_millis(15)).await;
                    Ok(sample_map("fallback"))
                } else {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    Ok(sample_map("stalled"))
                }
            },
        )
        .await
        .unwrap();
        assert!(res.contains_key("fallback"));
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "must not wait 8s when fallback already answered, took {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn preferred_still_wins_when_it_arrives_within_grace() {
        let res = race_github_sources(
            vec!["preferred".into(), "fallback".into()],
            Duration::from_millis(300),
            |url| async move {
                if url == "fallback" {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    Ok(sample_map("fallback"))
                } else {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    Ok(sample_map("preferred"))
                }
            },
        )
        .await
        .unwrap();
        assert!(res.contains_key("preferred"));
    }

    #[tokio::test]
    async fn fallback_returns_immediately_after_preferred_fails() {
        let started = Instant::now();
        let res = race_github_sources(
            vec!["failed".into(), "fallback".into()],
            Duration::from_secs(5),
            |url| async move {
                if url == "failed" {
                    Err("boom".into())
                } else {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    Ok(sample_map("fallback"))
                }
            },
        )
        .await
        .unwrap();
        assert!(res.contains_key("fallback"));
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "should not wait grace once preferred already failed, took {:?}",
            started.elapsed()
        );
    }
}
