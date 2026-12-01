//! Serializable architecture records.

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoneRule {
    pub name: String,
    pub include: Vec<String>,
    pub allow: Vec<String>,
    pub deny: Vec<String>,
}

impl ZoneRule {
    #[must_use]
    pub fn new(name: &str, include: &[&str], allow: &[&str], deny: &[&str]) -> Self {
        Self {
            name: name.to_string(),
            include: include.iter().map(|value| (*value).to_string()).collect(),
            allow: allow.iter().map(|value| (*value).to_string()).collect(),
            deny: deny.iter().map(|value| (*value).to_string()).collect(),
        }
    }
}

/// A forbidden-import policy. `include` selects source files and `deny_imports`
/// holds glob patterns matched against static, dynamic, and `require()`
/// specifiers. A match is policy evidence, never deletion authority.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyRule {
    pub name: String,
    pub include: Vec<String>,
    pub deny_imports: Vec<String>,
}

impl PolicyRule {
    #[must_use]
    pub fn new(name: &str, include: &[&str], deny_imports: &[&str]) -> Self {
        Self {
            name: name.to_string(),
            include: include.iter().map(|value| (*value).to_string()).collect(),
            deny_imports: deny_imports
                .iter()
                .map(|value| (*value).to_string())
                .collect(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ArchOptions {
    pub preset: Option<String>,
    pub zones: Vec<ZoneRule>,
    pub policies: Vec<PolicyRule>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CycleRecord {
    pub id: String,
    pub size: u32,
    pub files: Vec<String>,
    /// Distinct workspace package names that own the files in the cycle,
    /// sorted. Empty when the files are outside a workspace package.
    pub packages: Vec<String>,
    pub symbols: Vec<String>,
    /// Shortest closed symbol walk through the cycle, starting and ending at
    /// the lexicographically smallest symbol.
    pub path: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViolationRecord {
    pub source: String,
    pub target: String,
    pub source_file: String,
    pub target_file: String,
    pub source_zone: String,
    pub target_zone: String,
    pub rule: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchDiagnostic {
    pub code: String,
    pub message: String,
    pub category: shrike_core::DiagnosticCategory,
    pub actionable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchSummary {
    pub cycles: u32,
    pub violations: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchReport {
    pub schema_version: String,
    pub graph_hash: String,
    pub cycles: Vec<CycleRecord>,
    pub violations: Vec<ViolationRecord>,
    pub summary: ArchSummary,
    pub diagnostics: Vec<ArchDiagnostic>,
}
