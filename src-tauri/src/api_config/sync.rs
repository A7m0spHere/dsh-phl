//! Instance-side API materialization: merging the global library into an
//! instance's active configuration, reading it back, and the live-snapshot view
//! the UI diffs against.

use std::path::Path;

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::State;

use super::document::Document;
use super::{
    bound_provider_ids, instance_env, valid_env_name, valid_provider_name, ApiBinding, ApiConfig,
    DefaultModel, ModelRef, Provider, AGENT_DEFAULT_MODEL, LLM_SECTION,
};
use crate::credentials::{CredentialStore, Creds};
use crate::launch::{ensure_launch_available, probe_process, Processes, Registry};
use crate::paths::PhlState;
use crate::resources::{Resource, ResourceLocks};
use serde_yaml::{Mapping, Value};

/* ------------------------------ resolution ----------------------------- */

/// The materialization unit: the exact provider map + default-model value the
/// binding produces for a library state. Deterministic, so the hash doubles as
/// the drift fingerprint and the merge payload.
pub(crate) fn resolve_sections(
    config: &ApiConfig,
    binding: &ApiBinding,
) -> Result<(serde_yaml::Mapping, serde_yaml::Value), String> {
    let providers: Vec<&Provider> = match binding.inheritance.as_str() {
        "default" => config.providers.iter().filter(|p| p.enabled).collect(),
        "custom" => {
            let mut out = Vec::new();
            for id in &binding.provider_ids {
                let p = config
                    .providers
                    .iter()
                    .find(|p| &p.id == id)
                    .ok_or_else(|| format!("绑定引用的供应商已不在全局库中: {id}"))?;
                if p.enabled {
                    out.push(p);
                }
            }
            out
        }
        other => return Err(format!("未知的继承模式: {other}")),
    };

    let mut map = serde_yaml::Mapping::new();
    for p in &providers {
        for model in &p.models {
            model.validate_capabilities()?;
        }
        if !valid_provider_name(&p.name) {
            return Err(format!("非法的供应商标识名: {}", p.name));
        }
        if !valid_env_name(&p.api_key_env) {
            return Err("API 密钥环境变量名无效".into());
        }
        let mut entry = serde_yaml::Mapping::new();
        if let Some(api) = p.api.as_deref().filter(|s| !s.is_empty()) {
            entry.insert("api".into(), api.into());
        }
        if let Some(base) = p.base_url.as_deref().filter(|s| !s.is_empty()) {
            entry.insert("baseURL".into(), base.into());
        }
        entry.insert("apiKeyEnv".into(), p.api_key_env.as_str().into());
        if !p.models.is_empty() {
            let models: Vec<serde_yaml::Value> = p
                .models
                .iter()
                .map(|m| {
                    let mut mm = serde_yaml::Mapping::new();
                    mm.insert("id".into(), m.id.as_str().into());
                    if let Some(n) = m.name.as_deref().filter(|s| !s.is_empty()) {
                        mm.insert("name".into(), n.into());
                    }
                    if let Some(cw) = m.context_window {
                        mm.insert("contextWindow".into(), cw.into());
                    }
                    if let Some(mt) = m.max_tokens {
                        mm.insert("maxTokens".into(), mt.into());
                    }
                    if let Some(input) = &m.input {
                        mm.insert(
                            "input".into(),
                            serde_yaml::to_value(input).expect("input is serializable"),
                        );
                    }
                    if let Some(efforts) = &m.reasoning_efforts {
                        mm.insert(
                            "reasoningEfforts".into(),
                            serde_yaml::to_value(efforts).expect("efforts are serializable"),
                        );
                    }
                    serde_yaml::Value::Mapping(mm)
                })
                .collect();
            entry.insert("models".into(), serde_yaml::Value::Sequence(models));
        }
        map.insert(p.name.as_str().into(), serde_yaml::Value::Mapping(entry));
    }

    let default = binding
        .default_model
        .as_ref()
        .or(config.default_model.as_ref());
    let default_value = match default {
        Some(d) => {
            let mut mm = serde_yaml::Mapping::new();
            mm.insert("provider".into(), d.provider_name.as_str().into());
            mm.insert("model".into(), d.model.as_str().into());
            if let Some(re) = d.reasoning_effort.as_deref().filter(|s| !s.is_empty()) {
                mm.insert("reasoningEffort".into(), re.into());
            }
            serde_yaml::Value::Mapping(mm)
        }
        // With no default model anywhere in the chain, emit Null: writing an
        // empty `agent-default-model` would override DSH's own defaulting.
        None => serde_yaml::Value::Null,
    };

    Ok((map, default_value))
}

/// Stable fingerprint over the resolved sections; `serde_yaml::Value` has no
/// `Hash`, so serialize canonically and digest that.
pub(crate) fn sections_hash(
    llm: &serde_yaml::Mapping,
    default_model: &serde_yaml::Value,
) -> String {
    let joined = format!(
        "{}\u{1}{}",
        serde_yaml::to_string(&serde_yaml::Value::Mapping(llm.clone())).unwrap_or_default(),
        serde_yaml::to_string(default_model).unwrap_or_default(),
    );
    hex::encode(Sha256::digest(joined.as_bytes()))
}

/* ------------------------------ yaml merge ----------------------------- */

/// Insert/overwrite the managed sections in a live doc. The single writer for
/// sync, reconcile and create alike — one code path means the drift check and
/// the actual write can never disagree about what "in sync" means.
pub(crate) fn merge_sections(
    doc: &mut serde_yaml::Value,
    llm: &serde_yaml::Mapping,
    default_model: &serde_yaml::Value,
) -> Result<(), String> {
    let map = doc
        .as_mapping_mut()
        .ok_or_else(|| "模型配置顶层不是映射，拒绝改写".to_string())?;
    if !llm.is_empty() {
        let section = map
            .entry(LLM_SECTION.into())
            .or_insert_with(|| serde_yaml::Value::Mapping(serde_yaml::Mapping::new()));
        if !section.is_mapping() {
            return Err("llm-pi-ai 段不是映射，拒绝改写".into());
        }
        let providers = section
            .as_mapping_mut()
            .unwrap()
            .entry("providers".into())
            .or_insert_with(|| serde_yaml::Value::Mapping(serde_yaml::Mapping::new()));
        if !providers.is_mapping() {
            return Err("providers 段不是映射，拒绝改写".into());
        }
        let providers = providers.as_mapping_mut().unwrap();
        for (name, value) in llm {
            let target = providers
                .entry(name.clone())
                .or_insert_with(|| Value::Mapping(Mapping::new()));
            merge_provider(target, value)?;
        }
    }
    if !default_model.is_null() {
        let entry = map
            .entry(AGENT_DEFAULT_MODEL.into())
            .or_insert_with(|| Value::Mapping(Mapping::new()));
        merge_fields(
            entry,
            default_model,
            &["provider", "model", "reasoningEffort"],
        )?;
    }
    Ok(())
}

// The library owns only its declared fields. Preserve custom transport
// options, headers, unmanaged models, and extra keys on known models.
fn merge_fields(target: &mut Value, incoming: &Value, owned: &[&str]) -> Result<(), String> {
    let dst = target
        .as_mapping_mut()
        .ok_or("模型配置不是映射，拒绝覆盖")?;
    let src = incoming.as_mapping().ok_or("模型配置格式无效")?;
    for &field in owned {
        if let Some(v) = src.get(field) {
            dst.insert(field.into(), v.clone());
        } else {
            dst.remove(field);
        }
    }
    Ok(())
}

fn merge_provider(target: &mut Value, incoming: &Value) -> Result<(), String> {
    // DSH sends profile headers to the configured endpoint. Never transfer
    // them to a different origin, or discard user-owned values to force a sync.
    let has_headers = target.get("headers").is_some_and(|headers| {
        !headers.is_null() && !headers.as_mapping().is_some_and(Mapping::is_empty)
    });
    if has_headers
        && !super::models::same_http_origin(
            target.get("baseURL").and_then(Value::as_str),
            incoming.get("baseURL").and_then(Value::as_str),
        )
    {
        return Err("实例含自定义请求头，无法确认新旧端点同源。请在 DSH 中核对请求头和端点后再同步，原文件已保留。".into());
    }
    merge_fields(target, incoming, &["api", "baseURL", "apiKeyEnv"])?;
    let Some(models) = incoming.get("models").and_then(Value::as_sequence) else {
        return Ok(());
    };
    let current = target
        .as_mapping_mut()
        .ok_or("供应商格式无效")?
        .entry("models".into())
        .or_insert_with(|| Value::Sequence(vec![]))
        .as_sequence_mut()
        .ok_or("models 不是列表，拒绝覆盖")?;
    let mut seen = std::collections::HashSet::new();
    for model in models {
        let id = model
            .get("id")
            .and_then(Value::as_str)
            .ok_or("模型缺少 id")?;
        if !seen.insert(id) {
            return Err("全局库存在重复模型 id，拒绝覆盖".into());
        }
        let mut matches = current
            .iter_mut()
            .filter(|m| m.get("id").and_then(Value::as_str) == Some(id));
        if let Some(item) = matches.next() {
            if matches.next().is_some() {
                return Err("实例中存在重复模型 id，拒绝覆盖".into());
            }
            merge_fields(
                item,
                model,
                &[
                    "name",
                    "contextWindow",
                    "maxTokens",
                    "input",
                    "reasoningEfforts",
                ],
            )?;
        } else {
            current.push(model.clone());
        }
    }
    Ok(())
}

pub(crate) async fn read_settings(dir: &Path) -> Result<Value, String> {
    Ok(Document::load(dir).await?.effective)
}

fn revision(doc: &Value) -> Result<String, String> {
    let yaml = serde_yaml::to_string(doc).map_err(|_| "无法核对模型配置")?;
    Ok(hex::encode(Sha256::digest(yaml.as_bytes())))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn sync_instance_api(
    phl: State<'_, PhlState>,
    locks: State<'_, ResourceLocks>,
    processes: State<'_, Processes>,
    registry: State<'_, Registry>,
    instance_id: String,
    binding: ApiBinding,
    config: ApiConfig,
    expected_revision: String,
) -> Result<ApiBinding, String> {
    let _guard = locks
        .acquire(&[Resource::Instance(instance_id.clone())])
        .map_err(|e| e.to_string())?;
    let root = phl.root();
    let dir = crate::instances::instance_dir(&root, &instance_id)?;
    let profile =
        crate::instances::writable_profile_dir(&root, &instance_id, "同步模型配置进").await?;
    ensure_launch_available(&processes, &registry, &instance_id, probe_process)?;
    crate::plugins::matrix::ensure_launch_ready(&root, &instance_id).await?;
    if crate::instances::snapshot::has_pending_restore(&dir).await? {
        return Err("实例有待恢复的快照还原，请先完成恢复".into());
    }
    crate::plugins::install::recover_profile_transaction(&profile).await?;
    materialize(&dir, &binding, &config, false, Some(&expected_revision)).await
}

#[cfg(test)]
pub(crate) async fn sync_inner(
    dir: &Path,
    binding: &ApiBinding,
    config: &ApiConfig,
) -> Result<ApiBinding, String> {
    materialize(dir, binding, config, false, None).await
}

pub(super) async fn materialize(
    dir: &Path,
    binding: &ApiBinding,
    config: &ApiConfig,
    only_if_empty: bool,
    expected_revision: Option<&str>,
) -> Result<ApiBinding, String> {
    if binding.inheritance == "none" {
        return Err("该实例未由 PHL 托管 API 配置，接管后才能同步".into());
    }
    let (llm, default_model) = resolve_sections(config, binding)?;
    let current = Document::load(dir).await?;
    current.check_writable()?;
    if let Some(expected) = expected_revision {
        if expected != revision(&current.effective)? {
            return Err("模型配置已变化，请刷新并核对后重试".into());
        }
    }
    let mut doc = current.effective.clone();
    if only_if_empty && (doc.get(LLM_SECTION).is_some() || doc.get(AGENT_DEFAULT_MODEL).is_some()) {
        return Err("实例已有模型配置，请确认后手动同步".into());
    }
    if doc.is_null() {
        doc = Value::Mapping(Mapping::new());
    }
    merge_sections(&mut doc, &llm, &default_model)?;
    current.save(dir, &doc).await?;
    let mut applied = binding.clone();
    applied.synced_at = Some(crate::versions::now_iso());
    applied.synced_hash = Some(sections_hash(&llm, &default_model));
    Ok(applied)
}

/// Reads an instance's live model settings back into library-shaped providers
/// — the seed flow for "I already configured this instance in the DSH UI".
#[tauri::command]
pub async fn import_instance_api(
    phl: State<'_, PhlState>,
    instance_id: String,
) -> Result<Option<ApiConfig>, String> {
    let dir = crate::instances::instance_dir(&phl.root(), &instance_id)?;
    import_inner(&dir).await
}

pub(crate) async fn import_inner(dir: &Path) -> Result<Option<ApiConfig>, String> {
    let current = Document::load(dir).await?;
    if let Some(reason) = current.conflict {
        return Err(reason);
    }
    import_effective(&current.effective)
}

fn import_effective(doc: &Value) -> Result<Option<ApiConfig>, String> {
    if doc.is_null() {
        return Ok(None);
    }

    let providers_val = doc
        .get(LLM_SECTION)
        .and_then(|s| s.get("providers"))
        .and_then(|p| p.as_mapping())
        .cloned()
        .unwrap_or_default();
    let mut providers = Vec::new();
    for (name, value) in providers_val {
        let Some(name) = name.as_str() else { continue };
        let Some(vm) = value.as_mapping() else {
            continue;
        };
        let get_str = |k: &str| vm.get(k).and_then(|v| v.as_str()).map(str::to_string);
        let models = vm
            .get("models")
            .and_then(|m| m.as_sequence())
            .map(|seq| {
                seq.iter()
                    .filter_map(|m| {
                        let id = m.get("id")?.as_str()?.to_string();
                        Some(ModelRef {
                            id,
                            name: m.get("name").and_then(|v| v.as_str()).map(str::to_string),
                            context_window: m.get("contextWindow").and_then(|v| v.as_u64()),
                            max_tokens: m.get("maxTokens").and_then(|v| v.as_u64()),
                            input: m
                                .get("input")
                                .cloned()
                                .and_then(|v| serde_yaml::from_value(v).ok()),
                            reasoning_efforts: m
                                .get("reasoningEfforts")
                                .cloned()
                                .and_then(|v| serde_yaml::from_value(v).ok()),
                            ..Default::default()
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        providers.push(Provider {
            id: format!("imported-{name}"),
            name: name.to_string(),
            kind: "custom".into(),
            notes: None,
            api: get_str("api"),
            base_url: get_str("baseURL"),
            // Without a reference DSH has nothing to read; fall back to a
            // conventional variable name the user can point at later.
            api_key_env: get_str("apiKeyEnv").unwrap_or_else(|| {
                format!(
                    "DSH_{}_API_KEY",
                    name.to_uppercase().replace(['-', '.'], "_")
                )
            }),
            // A live settings.yaml never contains the key itself (DSH keeps
            // it in credentials/env), so an import can only produce a name.
            // The store flag is wired by the load path, not the import.
            api_key: None,
            has_stored_credential: false,
            models,
            enabled: true,
        });
    }

    let default_model = doc
        .get(AGENT_DEFAULT_MODEL)
        .and_then(|v| v.as_mapping())
        .map(|m| DefaultModel {
            provider_name: m
                .get("provider")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            model: m
                .get("model")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
            reasoning_effort: m
                .get("reasoningEffort")
                .and_then(|v| v.as_str())
                .map(str::to_string),
        });

    if providers.is_empty() && default_model.is_none() {
        return Ok(None);
    }
    Ok(Some(ApiConfig {
        version: 1,
        updated_at: crate::versions::now_iso(),
        default_provider_id: providers.first().map(|p| p.id.clone()),
        default_model,
        providers,
    }))
}

/* ---------------------------- live snapshot ----------------------------- */

/// Everything the frontend needs to render one instance's *actual* API state
/// and the actions on it: the parsed file (for per-provider comparison),
/// whether the merge would change anything ("local changes" — including
/// deletions, which a content-by-content compare alone would miss), whether
/// the default model specifically diverges, and the env-var presence hints.
///
/// This replaced the old `instance_api_status`: with launch-time rewriting
/// gone, the file is the truth and the UI must show the truth plus a
/// diff-against-library, not just a drifted boolean.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceLiveSnapshot {
    pub revision: String,
    pub inheritance: String,
    /// Reason that the current model configuration cannot be safely written.
    pub conflict: Option<String>,
    /// What the active DSH layers actually contain. `None` = no file yet.
    pub live: Option<ApiConfig>,
    /// Merging the binding + library into the live file would change it.
    pub local_changes: bool,
    /// `agent-default-model` in the file differs from what the chain says
    /// (and the chain does set one — otherwise nothing is managed there).
    pub default_model_changed: bool,
    /// Bound providers whose `apiKeyEnv` is set nowhere PHL can see.
    pub missing_keys: Vec<String>,
}

#[tauri::command]
pub async fn instance_live_snapshot(
    phl: State<'_, PhlState>,
    creds: State<'_, Creds>,
    instance_id: String,
    binding: ApiBinding,
    config: ApiConfig,
) -> Result<InstanceLiveSnapshot, String> {
    snapshot_inner(&phl.root(), &instance_id, &binding, &config, &creds).await
}

pub(crate) async fn snapshot_inner(
    root: &Path,
    instance_id: &str,
    binding: &ApiBinding,
    config: &ApiConfig,
    creds: &Creds,
) -> Result<InstanceLiveSnapshot, String> {
    let dir = crate::instances::instance_dir(root, instance_id)?;
    let managed = binding.inheritance != "none";

    let current = Document::load(&dir).await?;
    let revision = revision(&current.effective)?;
    let live = import_effective(&current.effective)?;
    let mut doc = current.effective;
    let mut merge_conflict = None;
    let mut local_changes = false;
    let mut default_model_changed = false;
    // Existing model settings must be protected even before the first sync.
    if managed && (binding.synced_hash.is_some() || live.is_some()) {
        if let Ok((llm, default_model)) = resolve_sections(config, binding) {
            if doc.is_null() {
                doc = Value::Mapping(Mapping::new());
            }
            let before = doc.clone();
            merge_conflict = merge_sections(&mut doc, &llm, &default_model).err();
            local_changes = merge_conflict.is_some() || doc != before;
            default_model_changed = before.get(AGENT_DEFAULT_MODEL) != doc.get(AGENT_DEFAULT_MODEL);
        } else {
            local_changes = true;
        }
    }

    let mut missing_keys: Vec<String> = Vec::new();
    if managed {
        // A key is "present" when the library stores one for this provider
        // (launch injects it) or the environment already defines the
        // referenced variable — instance env counts too.
        let env_extra = instance_env(root, instance_id).await;
        for id in bound_provider_ids(config, binding) {
            let Some(p) = config.providers.iter().find(|p| p.id == id) else {
                continue;
            };
            let stored = p
                .api_key
                .as_deref()
                .map(|k| !k.trim().is_empty())
                .unwrap_or(false);
            let in_store = creds
                .get(&p.id)
                .ok()
                .flatten()
                .map(|k| !k.trim().is_empty())
                .unwrap_or(false);
            if !stored
                && !in_store
                && std::env::var(&p.api_key_env).is_err()
                && !env_extra.contains_key(&p.api_key_env)
            {
                missing_keys.push(p.api_key_env.clone());
            }
        }
        missing_keys.sort();
        missing_keys.dedup();
    }

    Ok(InstanceLiveSnapshot {
        revision,
        inheritance: binding.inheritance.clone(),
        conflict: current.conflict.or(merge_conflict).or_else(|| {
            current
                .external
                .then(|| "外部实例由 DSH 自行管理，PHL 仅读取配置。".into())
        }),
        live,
        local_changes,
        default_model_changed,
        missing_keys,
    })
}
