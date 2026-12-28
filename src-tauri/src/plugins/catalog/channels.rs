use semver::Version;
use serde::{Deserialize, Serialize};

use super::{http_client, Packument, PluginSourceWire, HTTP_TIMEOUT};
use crate::plugins::engines::Requirements;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Channel {
    Stable,
    Beta,
    Alpha,
}

const CHANNELS: [Channel; 3] = [Channel::Stable, Channel::Beta, Channel::Alpha];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelVersion {
    channel: Channel,
    version: String,
    label: String,
    dsh_range: Option<String>,
    requirements: Option<Requirements>,
}

fn classify(version: &str) -> Option<(Version, Channel)> {
    let version = Version::parse(version.strip_prefix('v').unwrap_or(version)).ok()?;
    let channel = if version.pre.is_empty() {
        Channel::Stable
    } else if ["alpha", "dev", "canary", "nightly"]
        .iter()
        .any(|prefix| version.pre.as_str().starts_with(prefix))
    {
        Channel::Alpha
    } else {
        Channel::Beta
    };
    Some((version, channel))
}

// Keep the update list and the channel picker on the same downloadable
// release even if a registry tag is missing or points at a prerelease.
fn npm_version(packument: &Packument, channel: Channel) -> Option<&String> {
    let tags: &[&str] = match channel {
        Channel::Stable => &["latest"],
        Channel::Beta => &["beta", "next"],
        Channel::Alpha => &["alpha", "canary"],
    };
    let usable = |version: &str| {
        classify(version)
            .filter(|(_, kind)| *kind == channel)
            .filter(|_| {
                packument
                    .versions
                    .get(version)
                    .is_some_and(|package| !package.dist.tarball.is_empty())
            })
    };
    tags.iter()
        .find_map(|tag| {
            packument
                .dist_tags
                .get(*tag)
                .filter(|version| usable(version).is_some())
        })
        .or_else(|| {
            packument
                .versions
                .keys()
                .filter_map(|version| usable(version).map(|(parsed, _)| (parsed, version)))
                .max_by(|left, right| left.0.cmp(&right.0))
                .map(|(_, version)| version)
        })
}

pub(super) fn npm_stable_version(packument: &Packument) -> Option<String> {
    npm_version(packument, Channel::Stable).cloned()
}

fn npm_versions(packument: &Packument) -> Vec<ChannelVersion> {
    CHANNELS
        .into_iter()
        .filter_map(|channel| {
            let selected = npm_version(packument, channel)?;
            let requirements = packument.versions[selected].requirements.clone();
            Some(ChannelVersion {
                channel,
                version: selected.clone(),
                label: selected.clone(),
                dsh_range: requirements.engine_range(),
                requirements: Some(requirements),
            })
        })
        .collect()
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
}

pub(crate) async fn load(
    source: PluginSourceWire,
    registry_base: &str,
) -> Result<Vec<ChannelVersion>, String> {
    match source {
        PluginSourceWire::Npm { pkg } => {
            let packument = super::npm_packument(&pkg, registry_base).await?;
            Ok(npm_versions(&packument))
        }
        PluginSourceWire::Github { repo } => {
            let repo = crate::plugins::resolve::sanitize_pkg_path(&repo)?;
            if repo.split('/').count() != 2 || repo.contains('@') {
                return Err("GitHub 仓库标识无效".into());
            }
            let (releases, head) = tokio::join!(
                github_releases(&repo),
                crate::plugins::security::resolve_commit(&repo)
            );
            let releases = match releases {
                Ok(releases) => releases,
                Err(error) if head.is_none() => return Err(error),
                Err(_) => Vec::new(),
            };
            let mut choices = Vec::new();
            for channel in CHANNELS {
                let selected = releases
                    .iter()
                    .filter(|release| {
                        !release.draft && (channel != Channel::Stable || !release.prerelease)
                    })
                    .filter_map(|release| {
                        classify(&release.tag_name)
                            .filter(|(_, kind)| *kind == channel)
                            .map(|(version, _)| (version, &release.tag_name))
                    })
                    .max_by(|left, right| left.0.cmp(&right.0));
                if let Some((_, tag)) = selected {
                    choices.push(ChannelVersion {
                        channel,
                        version: tag.clone(),
                        label: tag.clone(),
                        dsh_range: None,
                        requirements: None,
                    });
                } else if channel == Channel::Alpha {
                    if let Some(sha) = &head {
                        choices.push(ChannelVersion {
                            channel,
                            version: sha.clone(),
                            label: sha[..7].into(),
                            dsh_range: None,
                            requirements: None,
                        });
                    }
                }
            }
            if let Some(stable) = choices
                .iter_mut()
                .find(|item| item.channel == Channel::Stable)
            {
                stable.requirements = github_requirements(&repo, &stable.version).await;
                stable.dsh_range = stable
                    .requirements
                    .as_ref()
                    .and_then(Requirements::engine_range);
            }
            Ok(choices)
        }
        PluginSourceWire::Tarball { .. } => Ok(Vec::new()),
    }
}

async fn github_requirements(repo: &str, reference: &str) -> Option<Requirements> {
    let sha = crate::plugins::security::resolve_commit_at_ref(repo, reference).await?;
    http_client()
        .get(format!(
            "https://raw.githubusercontent.com/{repo}/{sha}/package.json"
        ))
        .timeout(HTTP_TIMEOUT)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .ok()?
        .json()
        .await
        .ok()
}

async fn github_releases(repo: &str) -> Result<Vec<Release>, String> {
    http_client()
        .get(format!(
            "https://api.github.com/repos/{repo}/releases?per_page=50"
        ))
        .timeout(HTTP_TIMEOUT)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| error.to_string())?
        .json()
        .await
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn npm_channels_never_mistake_a_prerelease_latest_tag_for_stable() {
        let metadata = serde_json::json!({
            "dist-tags": {"latest": "2.0.0-rc.1", "alpha": "2.0.0-alpha.2"},
            "versions": {
                "1.2.0": {"dist":{"tarball":"https://example.test/stable.tgz"},"engines":{"dsh":">=0.2.0"}},
                "2.0.0-rc.1": {"dist":{"tarball":"https://example.test/beta.tgz"}},
                "2.0.0-alpha.2": {"dist":{"tarball":"https://example.test/alpha.tgz"}}
            }
        });
        let packument = serde_json::from_value(metadata).unwrap();
        let choices = npm_versions(&packument);
        assert_eq!(npm_stable_version(&packument).as_deref(), Some("1.2.0"));
        assert_eq!(
            choices
                .iter()
                .map(|item| (item.channel, item.version.as_str()))
                .collect::<Vec<_>>(),
            vec![
                (Channel::Stable, "1.2.0"),
                (Channel::Beta, "2.0.0-rc.1"),
                (Channel::Alpha, "2.0.0-alpha.2")
            ]
        );
        assert_eq!(choices[0].dsh_range.as_deref(), Some(">=0.2.0"));
    }

    #[test]
    fn stable_check_requires_a_downloadable_version() {
        let mut packument: Packument = serde_json::from_value(serde_json::json!({
            "dist-tags": {"latest": "3.0.0"},
            "versions": {
                "3.0.0": {},
                "2.0.0-beta.1": {"dist": {"tarball": "https://example.test/beta.tgz"}},
                "1.0.0": {"dist": {"tarball": "https://example.test/stable.tgz"}}
            }
        }))
        .unwrap();
        assert_eq!(npm_stable_version(&packument).as_deref(), Some("1.0.0"));
        packument.versions.remove("1.0.0");
        assert_eq!(npm_stable_version(&packument), None);
    }
}
