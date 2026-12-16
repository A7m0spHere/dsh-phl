//! The DSH settings plugin moved from settings.yaml to Cordis overrides in
//! 0.1.7-alpha.1. The old file is an import queue there, never a sync target.
//! See @deepseek-ai/dsh-settings importLegacyDocument and dsh-config-editor.

use super::{AGENT_DEFAULT_MODEL, LLM_SECTION};
use crate::instances::{home_of, is_external, load_manifest, InstanceManifest};
use serde_yaml::{Mapping, Value};
use std::path::{Path, PathBuf};

const SECTIONS: [&str; 2] = [LLM_SECTION, AGENT_DEFAULT_MODEL];
const PATCH: &str = "cordis.patch.yml";
const CONFLICT: &str = "模型配置含无法安全合并的 YAML 内容，请在 DSH 中检查。已保留原文件。";

pub(crate) fn uses_profile(version_id: &str) -> Result<bool, String> {
    let v = crate::plugins::engines::bare_dsh_version(version_id)
        .ok_or("无法确定 DSH 版本，请先绑定版本再同步模型配置")?;
    Ok((v.major, v.minor, v.patch) >= (0, 1, 7))
}

async fn read_optional(path: &Path) -> Result<Option<String>, String> {
    match tokio::fs::read_to_string(path).await {
        Ok(raw) => Ok(Some(raw)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("无法读取模型配置文件：{e}")),
    }
}

fn parse(raw: &str) -> Result<Value, String> {
    // Parser diagnostics can quote credentials from user-owned YAML.
    serde_yaml::from_str(raw).map_err(|_| "模型配置 YAML 解析失败，已保留原文件".into())
}

fn rows(raw: Option<&str>) -> Result<Vec<Value>, String> {
    match raw.map(parse).transpose()? {
        None => Ok(vec![]),
        Some(Value::Sequence(rows)) => Ok(rows),
        _ => Err("cordis.patch.yml 顶层必须为数组，请先检查配置".into()),
    }
}

fn managed_id(row: &Value) -> Option<&'static str> {
    let id = row.get("id")?.as_str()?;
    SECTIONS.into_iter().find(|&key| key == id)
}

// A config override replaces the whole entry, it does not recursively merge.
// Reject selectors we cannot interpret rather than editing the wrong entry.
fn sections(rows: &[Value]) -> Result<Mapping, String> {
    let mut sections = Mapping::new();
    for row in rows {
        let map = row.as_mapping().ok_or(CONFLICT)?;
        if let Some(insert) = map.get("insert") {
            if insert
                .as_sequence()
                .is_some_and(|items| items.iter().any(|item| managed_id(item).is_some()))
            {
                return Err(CONFLICT.into());
            }
        }
        if matches!(
            map.get("name").and_then(Value::as_str),
            Some("@deepseek-ai/dsh-llm-pi-ai" | "@deepseek-ai/dsh-agent-default-model")
        ) {
            return Err(CONFLICT.into());
        }
        let Some(key) = managed_id(row) else { continue };
        if row
            .get("disabled")
            .is_some_and(|v| v.as_bool() != Some(false))
            || row.get("remove").is_some()
            || row.get("insert").is_some()
        {
            return Err("模型插件已停用或有自定义加载规则，请先在 DSH 中核对".into());
        }
        let Some(config) = row.get("config") else {
            continue;
        };
        if !config.is_mapping() || sections.insert(key.into(), config.clone()).is_some() {
            return Err(CONFLICT.into());
        }
    }
    Ok(sections)
}

/// A snapshot of the exact files that determined the effective settings.
#[derive(PartialEq)]
pub(crate) struct Document {
    path: PathBuf,
    raw: Option<String>,
    profile: Option<Vec<Value>>,
    pub(super) effective: Value,
    pub(crate) conflict: Option<String>,
    pub(super) external: bool,
}

impl Document {
    pub(super) async fn load(dir: &Path) -> Result<Self, String> {
        let manifest = load_manifest(dir, "API").await?;
        Self::from_manifest(dir, &manifest).await
    }

    pub(crate) async fn from_manifest(
        dir: &Path,
        manifest: &InstanceManifest,
    ) -> Result<Self, String> {
        let home = home_of(dir, manifest);
        let external = is_external(manifest);
        let legacy = home.join("settings.yaml");
        if !uses_profile(&manifest.version_id)? {
            let raw = read_optional(&legacy).await?;
            let effective = raw.as_deref().map(parse).transpose()?.unwrap_or_default();
            return Ok(Self {
                path: legacy,
                raw,
                profile: None,
                effective,
                conflict: None,
                external,
            });
        }
        if manifest.profile != "web" {
            return Err("请先将实例 Profile 切换为 web".into());
        }
        if manifest
            .args
            .iter()
            .any(|a| a == "--patch" || a.starts_with("--patch="))
        {
            return Err("启动参数另有 --patch 覆盖，无法确认模型配置，请在 DSH 中核对".into());
        }
        let path = home.join("profiles/web").join(PATCH);
        let raw = read_optional(&path).await?;
        let profile = rows(raw.as_deref())?;
        let mut active = sections(&profile)?;
        let home_rows = rows(read_optional(&home.join(PATCH)).await?.as_deref())?;
        let overrides = sections(&home_rows)?;
        let mut conflict = (!overrides.is_empty()).then(|| {
            "DSH_HOME/cordis.patch.yml 覆盖了模型设置。已显示上层配置，请先在 DSH 中处理覆盖。"
                .to_string()
        });
        for (key, value) in overrides {
            active.insert(key, value);
        }
        if read_optional(&legacy).await?.is_some() {
            conflict = Some(
                "检测到待迁移的 settings.yaml，请先在隔离副本中启动 DSH 并核对迁移结果。".into(),
            );
        } else if let Some(imported) = read_optional(&home.join("settings.yaml.imported")).await? {
            let backup = parse(&imported)?;
            if SECTIONS
                .iter()
                .any(|&key| backup.get(key).is_some() && !active.contains_key(key))
            {
                conflict = Some("迁移备份中有当前配置缺少的模型段。请核对 DSH 日志和 settings.yaml.imported，确认迁移完整后再同步。".into());
            }
        }
        Ok(Self {
            path,
            raw,
            profile: Some(profile),
            effective: Value::Mapping(active),
            conflict,
            external,
        })
    }

    pub(super) fn check_writable(&self) -> Result<(), String> {
        if self.external {
            return Err("外部实例由 DSH 自行管理，不能写入模型配置".into());
        }
        if let Some(reason) = &self.conflict {
            return Err(reason.clone());
        }
        Ok(())
    }

    pub(super) async fn save(&self, dir: &Path, merged: &Value) -> Result<(), String> {
        self.check_writable()?;
        if merged == &self.effective {
            return Ok(());
        }
        let body = if let Some(profile) = &self.profile {
            render_patch(self.raw.as_deref().unwrap_or(""), profile, merged)?
        } else {
            serde_yaml::to_string(merged).map_err(|_| CONFLICT)?
        };
        if self.profile.is_none() && parse(&body)? != *merged {
            return Err(CONFLICT.into());
        }
        // Never follow links into another instance or replace a linked patch.
        let parent = self.path.parent().ok_or(CONFLICT)?;
        for path in self.path.ancestors() {
            match tokio::fs::symlink_metadata(path).await {
                Ok(meta) if meta.file_type().is_symlink() => {
                    return Err("模型配置路径包含链接，拒绝写入".into())
                }
                Ok(_) => (),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(e) => return Err(format!("无法检查模型配置路径：{e}")),
            }
            if path == dir {
                break;
            }
        }
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| e.to_string())?;
        crate::paths::ensure_under_root(dir, parent)?;
        // PHL holds Resource::Instance. Recheck for an intervening edit by
        // another application after staging and before atomic replacement.
        let mut temp = tempfile::Builder::new()
            .prefix(".phl-api-")
            .tempfile_in(parent)
            .map_err(|e| format!("无法暂存模型配置：{e}"))?;
        use std::io::Write;
        temp.write_all(body.as_bytes())
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|e| format!("无法暂存模型配置：{e}"))?;
        if Self::load(dir).await? != *self {
            return Err("模型配置已在其他位置修改，请刷新后重试".into());
        }
        temp.persist(&self.path)
            .map_err(|e| format!("无法保存模型配置：{}", e.error))?;
        let saved = Self::load(dir).await?;
        saved.check_writable()?;
        if saved.effective != *merged {
            return Err("模型配置写入后回读不一致，请在 DSH 中检查".into());
        }
        Ok(())
    }
}

fn encode_row(row: &Value) -> Result<String, String> {
    serde_yaml::to_string(&vec![row]).map_err(|_| CONFLICT.into())
}

// Splice only changed top-level entries. A parse of the final document must
// equal the intended sequence, including every unowned plugin and its order.
fn render_patch(raw: &str, before: &[Value], merged: &Value) -> Result<String, String> {
    let mut after = before.to_vec();
    for key in SECTIONS {
        let Some(config) = merged.get(key) else {
            continue;
        };
        if let Some(row) = after
            .iter_mut()
            .find(|row| managed_id(row) == Some(key) && row.get("config").is_some())
        {
            row["config"] = config.clone();
        } else {
            let mut row = Mapping::new();
            row.insert("id".into(), key.into());
            row.insert("config".into(), config.clone());
            after.push(Value::Mapping(row));
        }
    }
    let mut text = String::new();
    let mut offset = 0;
    let mut spans = Vec::new();
    for line in raw.split_inclusive('\n') {
        if line.starts_with("- ") || line.trim_end() == "-" {
            spans.push(offset);
        }
        if before.is_empty() && line.trim_end() != "[]" {
            text.push_str(line);
        }
        offset += line.len();
    }
    if spans.len() != before.len() {
        return Err(CONFLICT.into());
    }
    if let Some(&start) = spans.first() {
        text.push_str(&raw[..start]);
    }
    spans.push(raw.len());
    for (index, span) in spans.windows(2).enumerate() {
        let block = &raw[span[0]..span[1]];
        if before[index] == after[index] {
            text.push_str(block);
        } else {
            if block.contains(['#', '&', '*', '!']) || block.contains("<<:") {
                return Err(CONFLICT.into());
            }
            text.push_str(&encode_row(&after[index])?);
        }
    }
    for row in &after[before.len()..] {
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(&encode_row(row)?);
    }
    if rows(Some(&text))? != after || Value::Mapping(sections(&after)?) != *merged {
        return Err(CONFLICT.into());
    }
    Ok(text)
}
