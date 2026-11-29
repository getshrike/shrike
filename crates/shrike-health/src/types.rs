//! Serializable health records.

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HealthInput {
    pub path: String,
    pub source: String,
    pub generated: bool,
    pub parse_status: String,
    pub lines: u32,
}

impl HealthInput {
    #[must_use]
    pub fn new(
        path: impl Into<String>,
        source: impl Into<String>,
        generated: bool,
        parse_status: impl Into<String>,
        lines: u32,
    ) -> Self {
        Self {
            path: path.into(),
            source: source.into(),
            generated,
            parse_status: parse_status.into(),
            lines,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthCoverage {
    pub symbol: String,
    /// Covered basis points in `0..=10000`.
    pub covered_basis_points: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChurn {
    pub file: String,
    pub commits: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthOptions {
    pub complexity_threshold: u32,
    pub crap_threshold: u32,
    pub hotspots: bool,
    /// Per-function coverage used to compute CRAP. Empty means unknown.
    #[serde(default)]
    pub coverage: Vec<HealthCoverage>,
    /// Host-side churn used for hotspots. Empty means no hotspot scores.
    #[serde(default)]
    pub churn: Vec<FileChurn>,
}

impl Default for HealthOptions {
    fn default() -> Self {
        Self {
            complexity_threshold: 20,
            crap_threshold: 30,
            hotspots: false,
            coverage: Vec::new(),
            churn: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FunctionHealth {
    pub symbol: String,
    pub file: String,
    pub cyclomatic: u32,
    pub cognitive: u32,
    pub lines: u32,
    pub params: u32,
    pub nesting: u32,
    /// CRAP score in basis points when coverage is known. `None` means the
    /// metric is unknown, not zero.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crap_basis_points: Option<u64>,
    pub start_line: u32,
    pub end_line: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHealth {
    pub path: String,
    pub functions: u32,
    pub lines: u32,
    pub max_cyclomatic: u32,
    pub max_cognitive: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hotspot {
    pub symbol: String,
    pub file: String,
    pub cyclomatic: u32,
    pub churn: u32,
    pub score: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthSummary {
    pub functions: u32,
    pub files: u32,
    pub high_complexity: u32,
    pub high_crap: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthReport {
    pub schema_version: String,
    pub graph_hash: String,
    pub functions: Vec<FunctionHealth>,
    pub files: Vec<FileHealth>,
    pub hotspots: Vec<Hotspot>,
    pub summary: HealthSummary,
}
