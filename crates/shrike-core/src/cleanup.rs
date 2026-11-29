//! Unified cleanup candidate model.
//!
//! Every analysis that can lead to a cleanup decision projects into
//! [`CleanupCandidate`]. The model deliberately keeps evidence as a list
//! instead of a score: what supports a candidate, what contradicts it, what
//! could not be checked, and how complete each signal is. A new analysis may
//! add evidence or suppress a candidate, but only the reachability proof plus
//! host verification can authorize a deletion.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::hash::hash_bytes;

/// What kind of unnecessary code a candidate describes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CleanupKind {
    UnusedExport,
    UnusedFile,
    UnusedDependency,
    MisplacedDependency,
    UnusedMember,
    UnusedCss,
    UnusedAsset,
    UnusedI18nKey,
    UnusedEnvVar,
    UnusedConfigKey,
    UnusedRoute,
    DeadTest,
    UnusedStory,
    UnusedFixture,
    StaleFlag,
    DeadBranch,
    GuardAndGo,
    DuplicateCode,
    PublicApiReduction,
}

impl CleanupKind {
    /// Stable kebab-case name used in artifacts and candidate IDs.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UnusedExport => "unused-export",
            Self::UnusedFile => "unused-file",
            Self::UnusedDependency => "unused-dependency",
            Self::MisplacedDependency => "misplaced-dependency",
            Self::UnusedMember => "unused-member",
            Self::UnusedCss => "unused-css",
            Self::UnusedAsset => "unused-asset",
            Self::UnusedI18nKey => "unused-i18n-key",
            Self::UnusedEnvVar => "unused-env-var",
            Self::UnusedConfigKey => "unused-config-key",
            Self::UnusedRoute => "unused-route",
            Self::DeadTest => "dead-test",
            Self::UnusedStory => "unused-story",
            Self::UnusedFixture => "unused-fixture",
            Self::StaleFlag => "stale-flag",
            Self::DeadBranch => "dead-branch",
            Self::GuardAndGo => "guard-and-go",
            Self::DuplicateCode => "duplicate-code",
            Self::PublicApiReduction => "public-api-reduction",
        }
    }

    /// The default action for this kind. Callers may override it with a more
    /// specific action such as `delete-dead-instance` or `merge-duplicate`.
    #[must_use]
    pub const fn default_action(self) -> &'static str {
        match self {
            Self::UnusedExport => "delete-symbol",
            Self::UnusedFile => "delete-file",
            Self::UnusedDependency => "remove-dependency",
            Self::MisplacedDependency => "move-dependency",
            Self::UnusedMember => "remove-member",
            Self::UnusedCss => "remove-css-class",
            Self::UnusedAsset => "remove-asset",
            Self::UnusedI18nKey => "remove-i18n-key",
            Self::UnusedEnvVar => "remove-env-var",
            Self::UnusedConfigKey => "remove-config-key",
            Self::UnusedRoute => "remove-route",
            Self::DeadTest => "remove-test",
            Self::UnusedStory => "remove-story",
            Self::UnusedFixture => "remove-fixture",
            Self::StaleFlag => "remove-flag-branch",
            Self::DeadBranch => "remove-branch",
            Self::GuardAndGo => "remove-guarded-code",
            Self::DuplicateCode => "merge-duplicate",
            Self::PublicApiReduction => "reduce-public-api",
        }
    }

    /// Whether this kind is emitted by the base graph projection.
    #[must_use]
    pub const fn is_graph_kind(self) -> bool {
        matches!(
            self,
            Self::UnusedExport
                | Self::UnusedFile
                | Self::UnusedMember
                | Self::GuardAndGo
                | Self::DuplicateCode
        )
    }
}

/// Confidence in a cleanup candidate.
///
/// `Proven` is reserved for the reachability proof with complete evidence and a
/// verification plan. `Blocked` means an unknown edge, contradiction, or policy
/// prevents deletion.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Confidence {
    Proven,
    Strong,
    Probable,
    Blocked,
}

impl Confidence {
    /// The minimum confidence accepted by a cleanup threshold.
    #[must_use]
    pub fn at_least(self, threshold: Self) -> bool {
        // Ordered from least to most authoritative. `Blocked` is never
        // accepted, regardless of the threshold.
        if self == Self::Blocked {
            return false;
        }
        match threshold {
            Self::Proven => self == Self::Proven,
            Self::Strong => matches!(self, Self::Proven | Self::Strong),
            Self::Probable => matches!(self, Self::Proven | Self::Strong | Self::Probable),
            Self::Blocked => false,
        }
    }
}

/// Whether an evidence item supports, contradicts, or cannot decide a
/// candidate.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EvidenceStatus {
    Supports,
    Contradicts,
    Unknown,
}

/// One piece of evidence for a candidate.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    /// `reachability`, `type-check`, `runtime`, `coverage`, `build`, ...
    pub kind: String,
    pub status: EvidenceStatus,
    /// `engine`, `tsc`, `v8`, `build`, `tests`, ...
    pub source: String,
    /// `complete`, `partial`, or `unavailable`.
    pub coverage: String,
    /// Human-readable, deterministic detail. Never contains source text.
    pub detail: String,
}

impl Evidence {
    #[must_use]
    pub fn supporting(
        kind: impl Into<String>,
        source: impl Into<String>,
        coverage: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            kind: kind.into(),
            status: EvidenceStatus::Supports,
            source: source.into(),
            coverage: coverage.into(),
            detail: detail.into(),
        }
    }

    #[must_use]
    pub fn contradicting(
        kind: impl Into<String>,
        source: impl Into<String>,
        coverage: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            kind: kind.into(),
            status: EvidenceStatus::Contradicts,
            source: source.into(),
            coverage: coverage.into(),
            detail: detail.into(),
        }
    }

    #[must_use]
    pub fn unknown(
        kind: impl Into<String>,
        source: impl Into<String>,
        coverage: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            kind: kind.into(),
            status: EvidenceStatus::Unknown,
            source: source.into(),
            coverage: coverage.into(),
            detail: detail.into(),
        }
    }
}

/// A check that could not be performed and what the user can provide to close
/// it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceGap {
    /// `dynamic-import`, `computed-access`, `runtime-covered`, ...
    pub kind: String,
    pub reason: String,
    pub remediation: String,
}

impl EvidenceGap {
    #[must_use]
    pub fn new(
        kind: impl Into<String>,
        reason: impl Into<String>,
        remediation: impl Into<String>,
    ) -> Self {
        Self {
            kind: kind.into(),
            reason: reason.into(),
            remediation: remediation.into(),
        }
    }

    /// Gaps that must block deletion even when the static proof is sound.
    #[must_use]
    pub fn blocks_deletion(&self) -> bool {
        matches!(
            self.kind.as_str(),
            "dynamic-import"
                | "computed-access"
                | "reflection"
                | "public-api"
                | "runtime-covered"
                | "type-live"
                | "build-present"
                | "route"
                | "unparsed"
                | "parse-error"
                | "compiler-error"
                | "policy"
                | "flag-unproven"
        )
    }
}

/// Deterministic impact of removing a candidate.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Impact {
    pub lines: u32,
    pub bytes: u64,
    pub symbols: u32,
    pub files: u32,
    pub dependencies: u32,
    /// Estimated context tokens recovered from deleting the code. This is a
    /// deterministic estimate (`lines * 12`), never a model measurement.
    pub context_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_bytes: Option<u64>,
    pub routes: u32,
}

impl Impact {
    #[must_use]
    pub fn from_lines(lines: u32) -> Self {
        Self {
            lines,
            context_tokens: u64::from(lines) * 12,
            ..Self::default()
        }
    }
}

/// Risk factors that affect how a deletion should be verified.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Risk {
    pub public_api: bool,
    pub runtime_hot: bool,
    /// `covered`, `uncovered`, or `unknown`.
    pub test_coverage: String,
    /// Commit count in a host-side churn window. No timestamps.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub churn: Option<u32>,
    pub dynamic: bool,
}

/// The checks and assertions the host runs for a candidate.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerificationPlan {
    pub checks: Vec<String>,
    pub tests: Vec<String>,
    pub removal_assertion: bool,
    pub require_evidence: Vec<String>,
    pub bisect: bool,
}

/// One unified cleanup candidate.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupCandidate {
    /// Content-addressed, stable across runs and machines.
    pub id: String,
    pub kind: CleanupKind,
    /// Symbol key, file path, package name, CSS class, flag name, ...
    pub subject: String,
    pub confidence: Confidence,
    pub evidence: Vec<Evidence>,
    pub gaps: Vec<EvidenceGap>,
    /// `delete-symbol`, `merge-duplicate`, `remove-dependency`, ...
    pub action: String,
    pub impact: Impact,
    pub risk: Risk,
    pub verification: VerificationPlan,
}

/// The non-identity parts of a candidate: what removing it costs, what risk it
/// carries, and how the host verifies the removal.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CandidateDetails {
    pub impact: Impact,
    pub risk: Risk,
    pub verification: VerificationPlan,
}

impl CleanupCandidate {
    /// Build a candidate and compute its content-addressed ID.
    #[must_use]
    pub fn new(
        kind: CleanupKind,
        subject: impl Into<String>,
        action: impl Into<String>,
        evidence: Vec<Evidence>,
        gaps: Vec<EvidenceGap>,
        details: CandidateDetails,
    ) -> Self {
        let subject = subject.into();
        let action = action.into();
        let confidence = confidence_from_evidence(&evidence, &gaps, &details.verification);
        let id = candidate_id(kind, &subject, &action, &evidence);
        Self {
            id,
            kind,
            subject,
            confidence,
            evidence,
            gaps,
            action,
            impact: details.impact,
            risk: details.risk,
            verification: details.verification,
        }
    }

    /// Whether this candidate may proceed to the verified deletion pipeline.
    #[must_use]
    pub fn is_actionable(&self) -> bool {
        self.confidence != Confidence::Blocked
    }

    /// Whether the candidate's evidence is contradicted or blocked.
    #[must_use]
    pub fn is_blocked(&self) -> bool {
        self.confidence == Confidence::Blocked
    }
}

/// Stable candidate ID: `cand:` plus the first 16 hex characters of
/// BLAKE3(kind + subject + action + sorted evidence kinds).
#[must_use]
pub fn candidate_id(
    kind: CleanupKind,
    subject: &str,
    action: &str,
    evidence: &[Evidence],
) -> String {
    let kinds: BTreeSet<&str> = evidence.iter().map(|item| item.kind.as_str()).collect();
    let mut input = String::new();
    input.push_str(kind.as_str());
    input.push('\0');
    input.push_str(subject);
    input.push('\0');
    input.push_str(action);
    input.push('\0');
    for evidence_kind in kinds {
        input.push_str(evidence_kind);
        input.push('\0');
    }
    let hash = hash_bytes(input.as_bytes());
    let hex = hash.split_once(':').map_or(hash.as_str(), |(_, hex)| hex);
    format!("cand:{}", &hex[..16])
}

/// Compute confidence from evidence and gaps.
///
/// A contradiction always wins. A blocking gap also wins. Without a
/// reachability support, a candidate can be at most `Probable`. `Proven`
/// requires complete supporting evidence and an available verification plan.
#[must_use]
pub fn confidence_from_evidence(
    evidence: &[Evidence],
    gaps: &[EvidenceGap],
    verification: &VerificationPlan,
) -> Confidence {
    if evidence
        .iter()
        .any(|item| item.status == EvidenceStatus::Contradicts)
    {
        return Confidence::Blocked;
    }
    if gaps.iter().any(EvidenceGap::blocks_deletion) {
        return Confidence::Blocked;
    }
    let reachability = evidence.iter().any(|item| {
        item.kind == "reachability"
            && item.status == EvidenceStatus::Supports
            && item.coverage == "complete"
    });
    if !reachability {
        return Confidence::Probable;
    }
    let complete = evidence
        .iter()
        .all(|item| item.status != EvidenceStatus::Unknown && item.coverage != "unavailable");
    let verification_available = !verification.checks.is_empty();
    if complete && gaps.is_empty() && verification_available {
        return Confidence::Proven;
    }
    if gaps.len() <= 1 {
        Confidence::Strong
    } else {
        Confidence::Probable
    }
}

/// Evidence kinds sorted and deduplicated, used by the cleanup report summary.
#[must_use]
pub fn evidence_summary(candidates: &[CleanupCandidate]) -> Vec<EvidenceKindCount> {
    let mut counts: std::collections::BTreeMap<&str, u32> = std::collections::BTreeMap::new();
    for candidate in candidates {
        for item in &candidate.evidence {
            *counts.entry(item.kind.as_str()).or_default() += 1;
        }
    }
    counts
        .into_iter()
        .map(|(kind, count)| EvidenceKindCount {
            kind: kind.to_string(),
            count,
        })
        .collect()
}

/// One evidence kind and how many candidates it appears on.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceKindCount {
    pub kind: String,
    pub count: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan() -> VerificationPlan {
        VerificationPlan {
            checks: vec!["typecheck".into(), "test".into()],
            tests: Vec::new(),
            removal_assertion: true,
            require_evidence: vec!["reachability".into()],
            bisect: true,
        }
    }

    fn reachability() -> Evidence {
        Evidence::supporting(
            "reachability",
            "engine",
            "complete",
            "no witness from any entry",
        )
    }

    #[test]
    fn ids_are_stable_and_ignore_evidence_order() {
        let a = candidate_id(
            CleanupKind::UnusedExport,
            "src/a.ts#foo",
            "delete-symbol",
            &[
                reachability(),
                Evidence::supporting("build", "build", "complete", "absent"),
            ],
        );
        let b = candidate_id(
            CleanupKind::UnusedExport,
            "src/a.ts#foo",
            "delete-symbol",
            &[
                Evidence::supporting("build", "build", "complete", "absent"),
                reachability(),
            ],
        );
        assert_eq!(a, b);
        assert!(a.starts_with("cand:"));
        assert_eq!(a.len(), "cand:".len() + 16);
        let different = candidate_id(
            CleanupKind::UnusedExport,
            "src/a.ts#bar",
            "delete-symbol",
            &[reachability()],
        );
        assert_ne!(a, different);
    }

    #[test]
    fn contradictions_block() {
        let candidate = CleanupCandidate::new(
            CleanupKind::UnusedExport,
            "src/a.ts#foo",
            "delete-symbol",
            vec![
                reachability(),
                Evidence::contradicting("runtime", "v8", "complete", "function ran"),
            ],
            Vec::new(),
            CandidateDetails {
                impact: Impact::from_lines(4),
                risk: Risk::default(),
                verification: plan(),
            },
        );
        assert_eq!(candidate.confidence, Confidence::Blocked);
        assert!(!candidate.is_actionable());
    }

    #[test]
    fn blocking_gaps_win_over_proof() {
        let candidate = CleanupCandidate::new(
            CleanupKind::UnusedExport,
            "src/a.ts#foo",
            "delete-symbol",
            vec![reachability()],
            vec![EvidenceGap::new(
                "computed-access",
                "obj[key]",
                "remove the computed access",
            )],
            CandidateDetails {
                impact: Impact::from_lines(4),
                risk: Risk::default(),
                verification: plan(),
            },
        );
        assert_eq!(candidate.confidence, Confidence::Blocked);
    }

    #[test]
    fn proven_requires_complete_evidence_and_plan() {
        let proven = CleanupCandidate::new(
            CleanupKind::UnusedExport,
            "src/a.ts#foo",
            "delete-symbol",
            vec![reachability()],
            Vec::new(),
            CandidateDetails {
                impact: Impact::from_lines(4),
                risk: Risk::default(),
                verification: plan(),
            },
        );
        assert_eq!(proven.confidence, Confidence::Proven);
        let no_plan = CleanupCandidate::new(
            CleanupKind::UnusedExport,
            "src/a.ts#foo",
            "delete-symbol",
            vec![reachability()],
            Vec::new(),
            CandidateDetails {
                impact: Impact::from_lines(4),
                risk: Risk::default(),
                verification: VerificationPlan::default(),
            },
        );
        assert_eq!(no_plan.confidence, Confidence::Strong);
        let gap = CleanupCandidate::new(
            CleanupKind::UnusedExport,
            "src/a.ts#foo",
            "delete-symbol",
            vec![reachability()],
            vec![EvidenceGap::new(
                "coverage",
                "no runtime data",
                "run the tests with coverage",
            )],
            CandidateDetails {
                impact: Impact::from_lines(4),
                risk: Risk::default(),
                verification: plan(),
            },
        );
        assert_eq!(gap.confidence, Confidence::Strong);
    }

    #[test]
    fn missing_reachability_caps_at_probable() {
        let candidate = CleanupCandidate::new(
            CleanupKind::DuplicateCode,
            "dup:abc",
            "merge-duplicate",
            vec![Evidence::supporting(
                "duplication",
                "engine",
                "complete",
                "17 lines",
            )],
            Vec::new(),
            CandidateDetails {
                impact: Impact::from_lines(17),
                risk: Risk::default(),
                verification: plan(),
            },
        );
        assert_eq!(candidate.confidence, Confidence::Probable);
    }

    #[test]
    fn thresholds_never_accept_blocked() {
        assert!(!Confidence::Blocked.at_least(Confidence::Probable));
        assert!(Confidence::Strong.at_least(Confidence::Strong));
        assert!(!Confidence::Probable.at_least(Confidence::Strong));
        assert!(Confidence::Proven.at_least(Confidence::Proven));
    }

    #[test]
    fn evidence_summary_is_sorted() {
        let candidate = CleanupCandidate::new(
            CleanupKind::UnusedExport,
            "src/a.ts#foo",
            "delete-symbol",
            vec![
                reachability(),
                Evidence::supporting("build", "build", "complete", "absent"),
            ],
            Vec::new(),
            CandidateDetails {
                impact: Impact::from_lines(4),
                risk: Risk::default(),
                verification: plan(),
            },
        );
        let summary = evidence_summary(&[candidate]);
        assert_eq!(summary[0].kind, "build");
        assert_eq!(summary[1].kind, "reachability");
    }
}
