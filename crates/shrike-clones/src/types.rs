//! Serializable duplication records.

use serde::{Deserialize, Serialize};

use crate::tokens::Normalization;

/// One source file offered to the clone detector.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CloneInput {
    pub path: String,
    pub source: String,
    pub generated: bool,
    pub parse_status: String,
    pub lines: u32,
}

impl CloneInput {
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
#[serde(rename_all = "camelCase", default)]
pub struct DuplicationOptions {
    pub mode: Normalization,
    pub near: bool,
    pub min_lines: u32,
    pub min_tokens: usize,
    pub max_groups: usize,
    pub max_instances: usize,
}

impl Default for DuplicationOptions {
    fn default() -> Self {
        Self {
            mode: Normalization::Mild,
            near: false,
            min_lines: 5,
            min_tokens: 50,
            max_groups: 1000,
            max_instances: 50,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OptionsRecord {
    pub mode: String,
    pub near: bool,
    pub min_lines: u32,
    pub min_tokens: usize,
    pub max_groups: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloneInstance {
    pub file: String,
    pub start_line: u32,
    pub end_line: u32,
    pub start: u32,
    pub end: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloneGroup {
    pub id: String,
    pub lines: u32,
    pub tokens: usize,
    pub instances: Vec<CloneInstance>,
    pub family: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicationSummary {
    pub files: u32,
    pub tokens: u64,
    pub lines: u32,
    pub groups: u32,
    pub instances: u32,
    pub duplicated_lines: u32,
    /// Duplicated lines as basis points of analyzed lines.
    pub duplicated_basis_points: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicationDiagnostic {
    pub code: String,
    pub message: String,
    pub category: shrike_core::DiagnosticCategory,
    pub actionable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicationReport {
    pub schema_version: String,
    pub graph_hash: String,
    pub options: OptionsRecord,
    pub summary: DuplicationSummary,
    pub clone_groups: Vec<CloneGroup>,
    pub diagnostics: Vec<DuplicationDiagnostic>,
}
