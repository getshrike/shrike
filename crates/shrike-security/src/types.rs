//! Serializable security records.

use serde::{Deserialize, Serialize};

use shrike_core::Span;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SecurityInput {
    pub path: String,
    pub source: String,
    pub generated: bool,
    pub parse_status: String,
}

impl SecurityInput {
    #[must_use]
    pub fn new(
        path: impl Into<String>,
        source: impl Into<String>,
        generated: bool,
        parse_status: impl Into<String>,
    ) -> Self {
        Self {
            path: path.into(),
            source: source.into(),
            generated,
            parse_status: parse_status.into(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityCandidate {
    pub source: String,
    pub sink: String,
    pub path: Vec<String>,
    pub sanitized: bool,
    pub confidence: String,
    pub file: String,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityBlindSpot {
    pub kind: String,
    pub reason: String,
    pub file: String,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityDiagnostic {
    pub code: String,
    pub message: String,
    pub category: shrike_core::DiagnosticCategory,
    pub actionable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecuritySummary {
    pub candidates: u32,
    pub sanitized: u32,
    pub blind_spots: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityReport {
    pub schema_version: String,
    pub graph_hash: String,
    pub candidates: Vec<SecurityCandidate>,
    pub blind_spots: Vec<SecurityBlindSpot>,
    pub summary: SecuritySummary,
    pub diagnostics: Vec<SecurityDiagnostic>,
}
