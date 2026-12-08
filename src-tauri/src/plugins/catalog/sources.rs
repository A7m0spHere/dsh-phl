use std::collections::HashMap;
use std::path::Path;

use serde::Serialize;
use serde_json::Value;

use super::super::resolve::repo_slug;
use super::{http_client, PluginMeta, PluginSourceWire, REGISTRY_TIMEOUT};

const MAX_RESPONSE: usize = 16 * 1024 * 1024;

#[derive(Debug, Serialize)]
pub struct CatalogSourceStatus {
    pub name: &'static str,
    pub state: &'static str,
    pub count: usize,
}

impl CatalogSourceStatus {
    pub fn available(name: &'static str, cache: bool, count: usize) -> Self {
        Self {
            name,
            state: if cache { "cache" } else { "live" },
            count,
        }
    }

    pub fn unavailable(name: &'static str) -> Self {
        Self {
            name,
            state: "unavailable",
            count: 0,
        }
    }
}

pub(super) struct Dataset {
    pub status: CatalogSourceStatus,
    pub plugins: Vec<PluginMeta>,
}

type Parse = fn(&Value) -> Option<Vec<PluginMeta>>;

pub(super) async fn load(cache: &Path) -> [Dataset; 3] {
    let (market, community, github) = tokio::join!(
        load_source(cache, "dsh-market", &[
            "https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json",
            "https://dshmarket.com/index.json",
        ], market_index),
        load_source(cache, "dsh-plug.in", &["https://dsh-plug.in/api/plugins.json"], plug_in),
        load_source(cache, "GitHub", &[
            "https://api.github.com/search/repositories?q=topic%3Adsh-plugin+archived%3Afalse&sort=stars&per_page=100",
        ], github_search),
    );
    [market, community, github]
}

async fn fetch(url: &str) -> Option<Vec<u8>> {
    let mut response = http_client()
        .get(url)
        .timeout(REGISTRY_TIMEOUT)
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > MAX_RESPONSE {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    Some(bytes)
}

async fn load_source(cache: &Path, name: &'static str, urls: &[&str], parse: Parse) -> Dataset {
    let cache_path = cache.join(format!("plugin-index-{name}.json"));
    for url in urls {
        let Some(bytes) = fetch(url).await else {
            continue;
        };
        if let Some(plugins) = parse_bytes(&bytes, parse) {
            if tokio::fs::create_dir_all(cache).await.is_ok() {
                let _ = crate::paths::write_durable(&cache_path, &bytes);
            }
            return Dataset {
                status: CatalogSourceStatus::available(name, false, plugins.len()),
                plugins,
            };
        }
    }
    if let Ok(bytes) = tokio::fs::read(cache_path).await {
        if let Some(plugins) = parse_bytes(&bytes, parse) {
            return Dataset {
                status: CatalogSourceStatus::available(name, true, plugins.len()),
                plugins,
            };
        }
    }
    Dataset {
        status: CatalogSourceStatus::unavailable(name),
        plugins: Vec::new(),
    }
}

fn parse_bytes(bytes: &[u8], parse: Parse) -> Option<Vec<PluginMeta>> {
    if bytes.len() > MAX_RESPONSE {
        return None;
    }
    parse(&serde_json::from_slice(bytes).ok()?)
}

pub(super) fn package_name(value: &str) -> Option<&str> {
    let value = value.trim();
    super::super::resolve::sanitize_pkg_path(value).ok()?;
    let valid = if let Some(scoped) = value.strip_prefix('@') {
        scoped
            .split_once('/')
            .is_some_and(|(scope, name)| !scope.contains('@') && !name.contains(['/', '@']))
    } else {
        !value.contains(['/', '@'])
    };
    valid.then_some(value)
}

fn localized(value: &Value) -> &str {
    value
        .as_str()
        .or_else(|| value["zh"].as_str())
        .or_else(|| value["zh-CN"].as_str())
        .or_else(|| value["en"].as_str())
        .or_else(|| value["en-US"].as_str())
        .unwrap_or_default()
}

fn make_plugin(
    catalog: &'static str,
    repo: Option<&str>,
    npm: Option<&str>,
    title: &str,
    summary: &str,
) -> Option<PluginMeta> {
    let id = npm.or(repo)?.to_ascii_lowercase();
    let official = repo.is_some_and(|name| name.to_ascii_lowercase().starts_with("deepseek-ai/"))
        || npm.is_some_and(|name| name.starts_with("@deepseek-ai/"));
    Some(PluginMeta {
        name: if title.is_empty() {
            id.rsplit('/').next().unwrap_or(&id).into()
        } else {
            title.into()
        },
        author: repo
            .and_then(|name| name.split_once('/'))
            .map(|(owner, _)| owner)
            .unwrap_or(catalog)
            .into(),
        source: if let Some(pkg) = npm {
            PluginSourceWire::Npm { pkg: pkg.into() }
        } else {
            PluginSourceWire::Github { repo: repo?.into() }
        },
        repo_url: repo.map(|repo| format!("https://github.com/{repo}")),
        id,
        summary: summary.into(),
        summary_en: None,
        screenshots: Vec::new(),
        category: "dev".into(),
        official,
        downloads: 0,
        stars: None,
        added_at: None,
        releases: Vec::new(),
        catalogs: vec![catalog.into()],
        conflicting_catalogs: Vec::new(),
    })
}

fn market_index(value: &Value) -> Option<Vec<PluginMeta>> {
    if value["format"].as_u64()? != 1 {
        return None;
    }
    Some(
        value["plugins"]
            .as_array()?
            .iter()
            .filter_map(|entry| {
                let repo = entry["repository"]["url"].as_str().and_then(repo_slug);
                let has_npm_version = entry["versions"].as_array().is_some_and(|versions| {
                    versions
                        .iter()
                        .any(|version| version["source"]["type"] == "npm")
                });
                let npm = has_npm_version
                    .then(|| entry["name"].as_str().and_then(package_name))
                    .flatten();
                let mut plugin = make_plugin(
                    "dsh-market",
                    repo,
                    npm,
                    localized(&entry["title"]),
                    localized(&entry["description"]),
                )?;
                if let Some(category) = entry["metadata"]["category"].as_str() {
                    plugin.category = category.into();
                }
                Some(plugin)
            })
            .collect(),
    )
}

fn plug_in(value: &Value) -> Option<Vec<PluginMeta>> {
    Some(
        value
            .as_array()?
            .iter()
            .filter_map(|entry| {
                let repo = entry["urls"]["repository"].as_str().and_then(repo_slug);
                let npm = entry["id"].as_str().and_then(package_name);
                let summary = entry["description"]
                    .as_array()
                    .and_then(|items| {
                        items
                            .iter()
                            .find(|item| item["language"] == "zh-CN")
                            .or_else(|| items.first())
                    })
                    .and_then(|item| item["content"].as_str())
                    .unwrap_or_default();
                make_plugin("dsh-plug.in", repo, npm, localized(&entry["name"]), summary)
            })
            .collect(),
    )
}

fn github_search(value: &Value) -> Option<Vec<PluginMeta>> {
    Some(
        value["items"]
            .as_array()?
            .iter()
            .filter_map(|entry| {
                let mut plugin = make_plugin(
                    "GitHub",
                    entry["full_name"].as_str().and_then(repo_slug),
                    None,
                    localized(&entry["name"]),
                    localized(&entry["description"]),
                )?;
                plugin.stars = entry["stargazers_count"].as_u64();
                Some(plugin)
            })
            .collect(),
    )
}

fn repo_root(url: &str) -> Option<String> {
    let path = url.strip_prefix("https://github.com/")?;
    let mut parts = path.split('/');
    let slug = format!("{}/{}", parts.next()?, parts.next()?);
    repo_slug(&slug).map(str::to_ascii_lowercase)
}

pub(super) fn merge(datasets: Vec<Vec<PluginMeta>>) -> Vec<PluginMeta> {
    let (packages, others): (Vec<_>, Vec<_>) = datasets
        .into_iter()
        .flatten()
        .partition(|plugin| matches!(plugin.source, PluginSourceWire::Npm { .. }));
    let mut out = Vec::new();
    let mut indices = HashMap::new();

    for mut plugin in packages {
        let PluginSourceWire::Npm { pkg } = &plugin.source else {
            unreachable!("partition keeps npm sources here");
        };
        let id = pkg.to_ascii_lowercase();
        plugin.id.clone_from(&id);
        insert(&mut out, &mut indices, id, plugin);
    }
    let mut npm_repos: HashMap<String, Option<String>> = HashMap::new();
    for plugin in &out {
        if let Some(repo) = plugin.repo_url.as_deref().and_then(repo_root) {
            let package = npm_repos
                .entry(repo)
                .or_insert_with(|| Some(plugin.id.clone()));
            if package.as_ref() != Some(&plugin.id) {
                *package = None;
            }
        }
    }
    for mut plugin in others {
        // A repo-level result can enrich a single known package. When the repo
        // has several packages, it does not identify any one of their installs.
        let package = match &plugin.source {
            PluginSourceWire::Github { repo } => repo_slug(repo)
                .and_then(|repo| npm_repos.get(&repo.to_ascii_lowercase()))
                .and_then(Option::as_ref),
            _ => None,
        };
        if let Some(package) = package {
            let existing = &mut out[indices[package]];
            add_catalogs(&mut existing.catalogs, plugin.catalogs);
            continue;
        }
        plugin.id.make_ascii_lowercase();
        insert(&mut out, &mut indices, plugin.id.clone(), plugin);
    }
    out.sort_by(|left, right| {
        right
            .downloads
            .cmp(&left.downloads)
            .then(left.id.cmp(&right.id))
    });
    out
}

fn insert(
    out: &mut Vec<PluginMeta>,
    indices: &mut HashMap<String, usize>,
    id: String,
    plugin: PluginMeta,
) {
    let index = *indices.entry(id).or_insert(out.len());
    if let Some(existing) = out.get_mut(index) {
        let existing_repo = existing.repo_url.as_deref().and_then(repo_root);
        let incoming_repo = plugin.repo_url.as_deref().and_then(repo_root);
        if !super::super::resolve::same_source(&existing.source, &plugin.source)
            || matches!((&existing_repo, &incoming_repo), (Some(a), Some(b)) if a != b)
        {
            add_catalogs(&mut existing.conflicting_catalogs, plugin.catalogs);
        } else {
            if existing.repo_url.is_none() {
                existing.repo_url = plugin.repo_url;
            }
            add_catalogs(&mut existing.catalogs, plugin.catalogs);
        }
    } else {
        out.push(plugin);
    }
}

fn add_catalogs(target: &mut Vec<String>, incoming: Vec<String>) {
    for source in incoming {
        if !target.contains(&source) {
            target.push(source);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates_from_different_catalog_formats_share_a_single_install_identity() {
        let a = market_index(&serde_json::json!({"format":1,"plugins":[{
            "name":"@team/demo", "title":"curated", "repository":{"url":"https://github.com/team/demo"},
            "versions":[{"source":{"type":"npm"}}]
        }]})).unwrap();
        let b = plug_in(
            &serde_json::json!([{"id":"@team/demo","name":{"zh-CN":"社区"},
            "urls":{"repository":"https://github.com/Team/Demo.git"}}]),
        )
        .unwrap();
        let c =
            github_search(&serde_json::json!({"items":[{"full_name":"team/demo","name":"demo"}]}))
                .unwrap();
        let merged = merge(vec![a, b, c]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].id, "@team/demo");
        assert_eq!(merged[0].catalogs, ["dsh-market", "dsh-plug.in", "GitHub"]);
        assert_eq!(
            merged[0].source,
            PluginSourceWire::Npm {
                pkg: "@team/demo".into()
            }
        );
        assert!(repo_slug("https://example.test/team/demo").is_none());
        assert!(market_index(&serde_json::json!({"format":2,"plugins":[]})).is_none());
    }

    #[test]
    fn contradictory_package_repo_claim_keeps_the_selected_source() {
        let a = make_plugin("primary", Some("OwnerA/demo"), Some("@team/demo"), "", "").unwrap();
        let b = make_plugin("other", Some("OwnerB/demo"), Some("@team/demo"), "", "").unwrap();
        let c = make_plugin("GitHub", Some("ownerb/demo"), None, "", "").unwrap();
        let merged = merge(vec![vec![a], vec![b], vec![c]]);
        let package = merged
            .iter()
            .find(|plugin| plugin.id == "@team/demo")
            .unwrap();
        assert_eq!(package.catalogs, ["primary"]);
        assert_eq!(package.conflicting_catalogs, ["other"]);
        assert!(merged
            .iter()
            .any(|plugin| plugin.id == "ownerb/demo" && plugin.catalogs == ["GitHub"]));
    }

    #[test]
    fn npm_packages_in_one_repo_keep_their_own_sources_and_ids() {
        let repo = "314857493/dsh-vision";
        let route = "dsh-vision-proxy-route";
        let eyes = "dsh-vision-free-eyes";
        let entry = |name| {
            serde_json::json!({
                "name": name,
                "repository": {"url": format!("https://github.com/{repo}")},
                "versions": [{"source": {"type": "npm"}}]
            })
        };
        let market =
            market_index(&serde_json::json!({"format": 1, "plugins": [entry(route), entry(eyes)]}))
                .unwrap();
        let other = make_plugin("awesome-dsh-plugin", Some(repo), Some(route), "", "").unwrap();
        let github = make_plugin("GitHub", Some(repo), None, "", "").unwrap();
        let merged = merge(vec![vec![other], market, vec![github]]);

        for (name, catalogs) in [
            (route, vec!["awesome-dsh-plugin", "dsh-market"]),
            (eyes, vec!["dsh-market"]),
        ] {
            let package = merged.iter().find(|plugin| plugin.id == name).unwrap();
            assert_eq!(package.source, PluginSourceWire::Npm { pkg: name.into() });
            assert_eq!(package.catalogs, catalogs);
        }
        let repo_entry = merged.iter().find(|plugin| plugin.id == repo).unwrap();
        assert_eq!(repo_entry.catalogs, ["GitHub"]);
    }
}
