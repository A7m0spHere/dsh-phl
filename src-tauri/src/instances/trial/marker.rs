//! The trial copy's own record (`phl-trial.json`): which plan created it and
//! what was true at commit time.
//!
//! Two consumers depend on it. The idempotent retry reports the RECORDED
//! outcome instead of inventing a fresh success (R2-03); and the plan-identity
//! check refuses to treat a copy created by another plan as this plan's
//! result. The plan's own knobs (version, runtime, port, scope, workspace)
//! ride along so a retry can be verified against the copy's commit-time facts
//! rather than against re-derived live state (R3-02). Every field except the
//! plan id defaults: a marker written before this shape still reads, and the
//! instance manifest then carries the version/runtime/port.

use std::path::Path;

use super::TrialOutcome;
use crate::instances::{build_record, load_manifest, InstanceManifest};

/// `readiness` for a marker that predates the field: the honest fallback —
/// the copy's own link failures were recorded, and credentials were never a
/// copy-time concern.
fn default_readiness() -> String {
    "readyToLaunch".into()
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrialMarker {
    pub plan_id: String,
    #[serde(default)]
    pub target_version: String,
    #[serde(default)]
    pub target_runtime_id: String,
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub workspace: String,
    #[serde(default)]
    pub allocated_port: u16,
    /// Defaults like every non-identity field: a marker written before this
    /// shape must still parse, or `read_trial_marker` returns None and the
    /// idempotent retry refuses the copy as a foreign plan — the exact
    /// scenario the module doc promises cannot happen.
    #[serde(default = "default_readiness")]
    pub readiness: String,
    #[serde(default)]
    pub link_failures: Vec<String>,
    /// Real profile packages that differed from the target tree at commit
    /// time (see `mismatched_profile_packages`); defaults for markers written
    /// before the field existed.
    #[serde(default)]
    pub mismatched_packages: Vec<String>,
}

/// Stage both transaction records before publishing the copy in one rename.
pub(super) async fn publish_trial_copy(
    staging: &Path,
    dest: &Path,
    manifest: &InstanceManifest,
    marker: &TrialMarker,
    flag: &std::sync::atomic::AtomicBool,
) -> Result<(), String> {
    let result = async {
        super::super::manifest::write_manifest(staging, manifest).await?;
        let bytes = serde_json::to_vec_pretty(marker).map_err(|error| error.to_string())?;
        crate::paths::write_durable(&staging.join("phl-trial.json"), &bytes)?;
        if crate::versions::cancelled(flag) {
            return Err("cancelled".into());
        }
        tokio::fs::rename(staging, dest)
            .await
            .map_err(|error| format!("无法放置实例目录: {error}"))
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_dir_all(staging).await;
    }
    result
}

#[cfg(test)]
pub(super) async fn write_trial_marker(dest: &Path, marker: &TrialMarker) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(marker).map_err(|error| error.to_string())?;
    crate::paths::write_durable(&dest.join("phl-trial.json"), &bytes)
}

pub(crate) async fn read_trial_marker(dest: &Path) -> Option<TrialMarker> {
    let raw = tokio::fs::read_to_string(dest.join("phl-trial.json"))
        .await
        .ok()?;
    serde_json::from_str(&raw).ok()
}

/// The outcome a committed copy reports for a retry (R2-03/R3-02): its
/// persisted record, not a reconstructed one. The manifest is read fresh so
/// the record reflects the copy as it is now.
pub(crate) async fn recorded_outcome(dest: &Path, id: &str) -> Result<TrialOutcome, String> {
    let manifest = load_manifest(dest, id).await?;
    Ok(recorded_outcome_with(dest, manifest).await)
}

/// The same, for callers already holding the copy's manifest.
pub(crate) async fn recorded_outcome_with(dest: &Path, manifest: InstanceManifest) -> TrialOutcome {
    let marker = read_trial_marker(dest).await;
    let (readiness, link_failures, mismatched_packages, mut notes) = match marker {
        Some(m) => (
            m.readiness,
            m.link_failures,
            m.mismatched_packages,
            Vec::new(),
        ),
        // An older PHL could publish a copy before its marker, or the marker
        // could have been removed since creation. Don't invent an outcome.
        None => (
            super::readiness_of(&manifest, &[]),
            Vec::new(),
            Vec::new(),
            vec!["副本的提交记录缺失，状态按当前清单判断；如需确认请重新预览".to_string()],
        ),
    };
    notes.push("该计划的副本已存在：本次为重复提交，未创建新实例".to_string());
    TrialOutcome {
        record: build_record(dest, manifest).await,
        committed: true,
        readiness,
        link_redirects: 0,
        link_failures,
        sessions_imported: 0,
        notes,
        mismatched_packages,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::instances::trial::tests::seed_source;
    use std::sync::atomic::AtomicBool;

    #[tokio::test]
    async fn trial_copy_never_publishes_without_its_marker() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let source = seed_source(root, "daily").await;
        let mut manifest = load_manifest(&source, "daily").await.unwrap();
        manifest.id = "copy".into();
        let marker: TrialMarker = serde_json::from_value(serde_json::json!({
            "planId": "selected-plan"
        }))
        .unwrap();
        let staging = root.join("instances/.phl-trial-copy");
        let dest = root.join("instances/copy");
        let flag = AtomicBool::new(false);

        // Simulate a marker write failure without relying on permissions or sleeps.
        std::fs::create_dir_all(staging.join("phl-trial.json")).unwrap();
        assert!(
            publish_trial_copy(&staging, &dest, &manifest, &marker, &flag)
                .await
                .is_err()
        );
        assert!(!dest.exists() && !staging.exists());

        std::fs::create_dir(&staging).unwrap();
        flag.store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            publish_trial_copy(&staging, &dest, &manifest, &marker, &flag)
                .await
                .unwrap_err(),
            "cancelled"
        );
        assert!(!dest.exists() && !staging.exists());

        std::fs::create_dir(&staging).unwrap();
        flag.store(false, std::sync::atomic::Ordering::SeqCst);
        publish_trial_copy(&staging, &dest, &manifest, &marker, &flag)
            .await
            .unwrap();
        assert_eq!(
            read_trial_marker(&dest).await.unwrap().plan_id,
            "selected-plan"
        );
        assert_eq!(load_manifest(&dest, "copy").await.unwrap().id, "copy");
    }
}
