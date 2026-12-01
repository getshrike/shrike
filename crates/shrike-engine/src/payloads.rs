use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use shrike_core::EngineConfig;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CacheManifest {
    pub(crate) version: u32,
    pub(crate) entries: BTreeMap<String, ManifestEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManifestEntry {
    pub(crate) size: u64,
    pub(crate) mtime_ns: u128,
    pub(crate) hash: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AnalyzePayload {
    pub(crate) root: String,
    #[serde(default)]
    pub(crate) config: EngineConfig,
    #[serde(default)]
    pub(crate) cache_dir: Option<String>,
    /// Analyze the commit tree instead of the working tree.
    #[serde(default)]
    pub(crate) git_commit: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn analyze_payload_accepts_an_optional_git_commit() {
        let payload: AnalyzePayload = serde_json::from_value(serde_json::json!({
            "root": "/repo",
            "gitCommit": "0123456789abcdef0123456789abcdef01234567",
        }))
        .expect("payload");
        assert_eq!(
            payload.git_commit.as_deref(),
            Some("0123456789abcdef0123456789abcdef01234567")
        );

        let worktree: AnalyzePayload =
            serde_json::from_value(serde_json::json!({ "root": "/repo" })).expect("payload");
        assert!(worktree.git_commit.is_none());
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeltaPayload {
    pub(crate) base_snapshot: shrike_graph::GraphSnapshot,
    pub(crate) head_snapshot: shrike_graph::GraphSnapshot,
    #[serde(default)]
    pub(crate) base_ref: Option<String>,
    pub(crate) base_commit: String,
    pub(crate) head_commit: String,
    #[serde(default)]
    pub(crate) dirty: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GuardPayload {
    pub(crate) base_root: String,
    pub(crate) head_root: String,
    pub(crate) base_snapshot: shrike_graph::GraphSnapshot,
    pub(crate) head_snapshot: shrike_graph::GraphSnapshot,
    /// Read base sources from this commit tree instead of `base_root`.
    #[serde(default)]
    pub(crate) git_commit: Option<String>,
}

/// Discover workspace package manifests under a repository root.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManifestsPayload {
    pub(crate) root: String,
}

/// Read source text for repository-relative paths from a commit tree.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SourcesPayload {
    pub(crate) root: String,
    pub(crate) git_commit: String,
    pub(crate) paths: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlanPayload {
    pub(crate) snapshot: shrike_graph::GraphSnapshot,
    pub(crate) delta: shrike_delta::DeltaReport,
    #[serde(default)]
    pub(crate) config: EngineConfig,
}

/// Byte-exact source edits for the host's deletion applier.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EditsPayload {
    pub(crate) root: String,
    #[serde(default)]
    pub(crate) snapshot: crate::edits::Snapshot,
    #[serde(default)]
    pub(crate) symbols: Vec<String>,
    #[serde(default)]
    pub(crate) whole_files: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProofPayload {
    pub(crate) snapshot: shrike_graph::GraphSnapshot,
    pub(crate) symbol: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BuildPayload {
    pub(crate) snapshot: shrike_graph::GraphSnapshot,
    pub(crate) build: shrike_evidence::BuildEvidence,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CleanupPayload {
    pub(crate) snapshot: shrike_graph::GraphSnapshot,
    #[serde(default)]
    pub(crate) options: crate::cleanup::CleanupOptions,
    /// Required only when `options.duplicates` is true; the engine then runs
    /// the opt-in clone analysis against the repository.
    #[serde(default)]
    pub(crate) root: Option<String>,
    #[serde(default)]
    pub(crate) config: EngineConfig,
    #[serde(default)]
    pub(crate) cache_dir: Option<String>,
}

/// Payload shared by opt-in analyses that read source from the repository.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DupesPayload {
    pub(crate) root: String,
    #[serde(default)]
    pub(crate) config: EngineConfig,
    #[serde(default)]
    pub(crate) cache_dir: Option<String>,
    #[serde(default)]
    pub(crate) options: shrike_clones::DuplicationOptions,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HealthPayload {
    pub(crate) root: String,
    #[serde(default)]
    pub(crate) config: EngineConfig,
    #[serde(default)]
    pub(crate) cache_dir: Option<String>,
    #[serde(default)]
    pub(crate) options: shrike_health::HealthOptions,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchPayload {
    pub(crate) root: String,
    #[serde(default)]
    pub(crate) config: EngineConfig,
    #[serde(default)]
    pub(crate) cache_dir: Option<String>,
    #[serde(default)]
    pub(crate) options: shrike_arch::ArchOptions,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FlagsPayload {
    pub(crate) root: String,
    #[serde(default)]
    pub(crate) config: EngineConfig,
    #[serde(default)]
    pub(crate) cache_dir: Option<String>,
    #[serde(default)]
    pub(crate) options: shrike_flags::FlagsOptions,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StylePayload {
    pub(crate) root: String,
    #[serde(default)]
    pub(crate) config: EngineConfig,
    #[serde(default)]
    pub(crate) cache_dir: Option<String>,
    #[serde(default)]
    pub(crate) options: shrike_css::StyleOptions,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SecurityPayload {
    pub(crate) root: String,
    #[serde(default)]
    pub(crate) config: EngineConfig,
    #[serde(default)]
    pub(crate) cache_dir: Option<String>,
}
