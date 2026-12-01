//! Serializable flag records.

use serde::{Deserialize, Serialize};

use shrike_core::Span;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FlagInput {
    pub path: String,
    pub source: String,
    pub generated: bool,
    pub parse_status: String,
    pub test_file: bool,
}

impl FlagInput {
    #[must_use]
    pub fn new(
        path: impl Into<String>,
        source: impl Into<String>,
        generated: bool,
        parse_status: impl Into<String>,
        test_file: bool,
    ) -> Self {
        Self {
            path: path.into(),
            source: source.into(),
            generated,
            parse_status: parse_status.into(),
            test_file,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FlagsOptions {
    pub providers: Vec<String>,
    pub max_age_days: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagReadSite {
    pub file: String,
    pub span: Span,
    pub provider: String,
}

/// A literal-constant guard whose dead path can be removed exactly.
///
/// The engine only emits this when the live path is empty, so the whole `if`
/// statement can be deleted without rewriting or re-scoping the surviving
/// branch. Anything more complex stays advisory.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagBranch {
    pub file: String,
    /// Span of the whole `if` statement.
    pub span: Span,
    /// `then` or `else`: the branch that never executes.
    pub dead: String,
    /// Exact span of the whole `if` statement, present only when deleting it is
    /// safe. The CLI requires this to act.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removal_span: Option<Span>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagRecord {
    pub name: String,
    pub provider: String,
    pub state: String,
    pub read_sites: Vec<FlagReadSite>,
    pub retirement: Vec<String>,
    pub dynamic: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub branches: Vec<FlagBranch>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagsDiagnostic {
    pub code: String,
    pub message: String,
    pub category: shrike_core::DiagnosticCategory,
    pub actionable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagsSummary {
    pub flags: u32,
    pub retirable: u32,
    pub dynamic_files: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagsReport {
    pub schema_version: String,
    pub graph_hash: String,
    pub flags: Vec<FlagRecord>,
    pub summary: FlagsSummary,
    pub diagnostics: Vec<FlagsDiagnostic>,
}
