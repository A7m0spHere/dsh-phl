//! PHL only compares declarations. DSH decides what actually loads. The
//! preflight and the guarded swap each consult the target package's own
//! identity and the instance's current, read-only compatibility.json.

use std::path::Path;

use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::EngineVerdict::{self, Compatible, Incompatible, Unknown};

fn empty_fields() -> Value {
    Value::Object(Default::default())
}

/// Only these fields of a release cross the bridge. Explicit null/malformed
/// declarations must not be confused with absent fields.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Requirements {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default = "empty_fields")]
    pub engines: Value,
    #[serde(default = "empty_fields")]
    pub peer_dependencies: Value,
}

fn exact(text: &str) -> bool {
    text.len() <= 256
        && Version::parse(text).is_ok_and(|v| {
            [v.major, v.minor, v.patch]
                .into_iter()
                .all(|n| n <= 9_007_199_254_740_991)
                && v.to_string() == text
        })
}

fn npm_name(name: &str) -> bool {
    fn segment(part: &str) -> bool {
        let basic = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
        part.bytes().next().is_some_and(basic)
            && part.bytes().all(|b| basic(b) || b"._-".contains(&b))
    }
    match name.strip_prefix('@') {
        Some(scoped) => scoped
            .split_once('/')
            .is_some_and(|(scope, pkg)| segment(scope) && segment(pkg)),
        None => segment(name),
    }
}

/// Per-action cache, never shared between instances or retained across
/// preview and installation. A missing or corrupt file grants nothing.
#[derive(Default)]
pub(super) struct Grants(Option<Value>);

impl Grants {
    async fn allows(&mut self, profile: &Path, package: &Requirements, dsh: &Version) -> bool {
        let (Some(name), Some(version)) = (&package.name, &package.version) else {
            return false;
        };
        if !npm_name(name) || !exact(version) {
            return false;
        }
        if self.0.is_none() {
            self.0 = Some(
                tokio::fs::read(profile.join("compatibility.json"))
                    .await
                    .ok()
                    .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                    .unwrap_or(Value::Null),
            );
        }
        let key = format!("{name}@{version}");
        let Some(list) = self
            .0
            .as_ref()
            .and_then(|map| map.get(&key))
            .and_then(Value::as_array)
        else {
            return false;
        };
        let runtime = dsh.to_string();
        list.iter().all(|v| v.as_str().is_some_and(exact))
            && list.iter().any(|v| v.as_str() == Some(&runtime))
    }
}

fn dsh_peer(name: &str) -> bool {
    name == "@deepseek-ai/dsh" || name.starts_with("@deepseek-ai/dsh-")
}

impl Requirements {
    pub(super) async fn read(dir: &Path) -> Option<Self> {
        let bytes = tokio::fs::read(dir.join("package.json")).await.ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    pub(crate) fn engine_range(&self) -> Option<String> {
        let text = self.engines.get("dsh")?.as_str()?.trim();
        (!text.is_empty()).then(|| text.to_owned())
    }

    fn declarations(&self) -> Result<Vec<(&str, &str)>, &'static str> {
        let engines = self.engines.as_object().ok_or("engines 不是对象")?;
        if let Some(value) = engines.get("dsh") {
            return Ok(vec![(
                "engines.dsh",
                value.as_str().ok_or("engines.dsh 不是字符串")?,
            )]);
        }
        let peers = self
            .peer_dependencies
            .as_object()
            .ok_or("peerDependencies 不是对象")?;
        let mut deps = Vec::new();
        for (name, raw) in peers {
            let range = raw.as_str().ok_or("peerDependencies 包含非字符串声明")?;
            if dsh_peer(name) {
                deps.push((name.as_str(), range));
            }
        }
        Ok(deps)
    }

    /// No profile lookups for a single install or matching declarations.
    /// Exemptions are only meaningful for actual version mismatches.
    pub(super) async fn check(
        &self,
        dsh: Option<&Version>,
        grants: Option<(&Path, &mut Grants)>,
    ) -> (EngineVerdict, String) {
        let Some(dsh) = dsh else {
            return (Unknown, "实例未绑定可解析的 DSH 版本，未验证".into());
        };
        let declarations = match self.declarations() {
            Err(error) => return (Incompatible, format!("插件清单格式错误，{error}")),
            Ok(fields) if fields.is_empty() => {
                return (Unknown, "插件未声明 DSH 版本要求，未验证".into())
            }
            Ok(fields) => fields,
        };
        let mut conflicts = Vec::new();
        let mut unverified = false;
        for (field, range) in declarations {
            if field != "engines.dsh"
                && matches!(range, "workspace:^" | "workspace:~" | "workspace:*")
            {
                continue;
            }
            match requirement_matches(range, dsh) {
                Some(true) => {}
                Some(false) => conflicts.push(format!("{field}「{range}」")),
                None => unverified = true,
            }
        }
        if conflicts.is_empty() {
            return if unverified {
                (Unknown, "无法解析全部版本要求，未验证".into())
            } else {
                (
                    Compatible,
                    format!("DSH {dsh} 在声明范围内，实际加载结果以 DSH 为准"),
                )
            };
        }
        let reason = format!("DSH {dsh} 不满足 {}", conflicts.join("、"));
        if let Some((profile, grants)) = grants {
            if grants.allows(profile, self, dsh).await {
                return (
                    Unknown,
                    format!("{reason}。已有精确版本豁免，实际运行未验证"),
                );
            }
        }
        (Incompatible, reason)
    }
}

/// Known invalid package specs are rejected by app-boot. Ranges outside
/// PHL's parser subset must stay unverified rather than block an update.
fn requirement_matches(range: &str, dsh: &Version) -> Option<bool> {
    let range = range.trim();
    match crate::versions::matches_plugin_range(range, dsh) {
        Some(matches) => Some(matches),
        None if crate::versions::range::unsupported_plugin_range(range) => None,
        None => Some(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn declarations_match_dsh_prerelease_and_peer_rules() {
        let rc = Version::parse("0.3.0-rc.2").unwrap();
        for (manifest, expected) in [
            (
                json!({"engines":{"dsh":"*"},"peerDependencies":{"@deepseek-ai/dsh":"^9"}}),
                Compatible,
            ),
            (
                json!({"peerDependencies":{"@deepseek-ai/dsh-base":"workspace:*","@deepseek-ai/dsh":"*"}}),
                Compatible,
            ),
            (
                json!({"peerDependencies":{"@deepseek-ai/dsh":"*","@deepseek-ai/dsh-base":"^9"}}),
                Incompatible,
            ),
            (json!({"engines":{"dsh":"workspace:^"}}), Incompatible),
            (json!({"engines":{"dsh":null}}), Incompatible),
            (json!({"peerDependencies":{"unrelated":"^9"}}), Unknown),
            (json!({}), Unknown),
        ] {
            let target: Requirements = serde_json::from_value(manifest.clone()).unwrap();
            assert_eq!(
                target.check(Some(&rc), None).await.0,
                expected,
                "{manifest}"
            );
        }
    }

    #[tokio::test]
    async fn invalid_ranges_are_deferred_in_preview_and_staging_unless_exempted() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let dir = root.join("instances/test");
        let profile = dir.join("dsh-home/profiles/web");
        let stage = root.join("stage");
        std::fs::create_dir_all(&profile).unwrap();
        std::fs::create_dir_all(&stage).unwrap();
        std::fs::write(
            dir.join("instance.json"),
            json!({
                "schemaVersion":2, "id":"test", "name":"test", "kind":"sandbox",
                "hue":0, "versionId":"dsh-0.3.0-rc.2", "runtimeId":"node-system",
                "port":3000, "autoPort":true, "profile":"web", "createdAt":""
            })
            .to_string(),
        )
        .unwrap();
        let rc = Version::parse("0.3.0-rc.2").unwrap();
        for (range, expected) in [
            ("not-a-range", Incompatible),
            (">=0.2.0, <0.4.0", Incompatible),
            (">=0.1 || broken-range", Incompatible),
            ("0.3.0+", Incompatible),
            ("0.3.0-rc.2+build.1", Unknown),
            ("0.3.x-rc.2", Unknown),
            ("*", Compatible),
        ] {
            let manifest = json!({"name":"fixture","version":"1.0.0","engines":{"dsh":range}});
            std::fs::write(stage.join("package.json"), manifest.to_string()).unwrap();
            let req: Requirements = serde_json::from_value(manifest).unwrap();
            let preview = super::super::preview_target(root, "test", &req)
                .await
                .unwrap();
            assert_eq!(preview.0, expected, "{range}");
            let staged = super::super::check_staged(&stage, &profile, Some(&rc), true).await;
            if expected == Incompatible {
                assert!(staged.is_err(), "{range}");
                let grant = profile.join("compatibility.json");
                std::fs::write(&grant, r#"{"fixture@1.0.0":["0.3.0-rc.2"]}"#).unwrap();
                assert_eq!(
                    super::super::preview_target(root, "test", &req)
                        .await
                        .unwrap()
                        .0,
                    Unknown
                );
                assert_eq!(
                    super::super::check_staged(&stage, &profile, Some(&rc), true)
                        .await
                        .unwrap()
                        .1,
                    Unknown
                );
                std::fs::remove_file(grant).unwrap();
            } else {
                assert_eq!(staged.unwrap().1, expected, "{range}");
            }
        }
    }

    #[tokio::test]
    async fn exact_exemption_is_read_only_and_scoped_to_profile_and_version() {
        let profile = tempfile::tempdir().unwrap();
        let stage = tempfile::tempdir().unwrap();
        let path = profile.path().join("compatibility.json");
        let text = r#"{"test-plugin@1.0.0":["0.3.0-rc.2"]}"#;
        std::fs::write(&path, text).unwrap();
        std::fs::write(
            stage.path().join("package.json"),
            r#"{"name":"test-plugin","version":"1.0.0","engines":{"dsh":"^9"}}"#,
        )
        .unwrap();
        let rc = Version::parse("0.3.0-rc.2").unwrap();
        let other = Version::parse("0.3.0-rc.1").unwrap();
        let result = super::super::check_staged(stage.path(), profile.path(), Some(&rc), true)
            .await
            .unwrap();
        assert_eq!(result.1, Unknown);
        assert!(
            super::super::check_staged(stage.path(), profile.path(), Some(&other), true)
                .await
                .is_err()
        );
        assert!(
            super::super::check_staged(stage.path(), stage.path(), Some(&rc), true)
                .await
                .is_err()
        );
        assert_eq!(std::fs::read_to_string(path).unwrap(), text);
    }
}
