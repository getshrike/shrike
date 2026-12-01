//! Serializable styling records.

use serde::{Deserialize, Serialize};

use shrike_core::Span;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CssInput {
    pub path: String,
    pub source: String,
    /// `css`, `module`, or a source file extension.
    pub kind: String,
    pub parse_status: String,
}

impl CssInput {
    #[must_use]
    pub fn new(
        path: impl Into<String>,
        source: impl Into<String>,
        kind: impl Into<String>,
        parse_status: impl Into<String>,
    ) -> Self {
        Self {
            path: path.into(),
            source: source.into(),
            kind: kind.into(),
            parse_status: parse_status.into(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StyleOptions {
    pub scope: String,
    pub allow_unused: bool,
}

impl Default for StyleOptions {
    fn default() -> Self {
        Self {
            scope: "module".to_string(),
            allow_unused: false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnusedClass {
    pub name: String,
    pub file: String,
    pub span: Span,
    /// Exact span of the whole rule, present only when deleting the rule cannot
    /// remove a selector that is still in use. The CLI requires this to act.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removal_span: Option<Span>,
    pub deletable: bool,
    pub reason: String,
}

/// One unused keyframes, `@font-face`, or custom-property definition.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnusedCssItem {
    pub name: String,
    pub file: String,
    pub span: Span,
    /// Exact whole-block or whole-line span, present only when removing it
    /// cannot take a live declaration with it. The CLI requires this to act.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removal_span: Option<Span>,
    pub deletable: bool,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateBlock {
    pub fingerprint: String,
    pub selectors: Vec<String>,
    pub files: Vec<String>,
    pub lines: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrokenReference {
    pub kind: String,
    pub name: String,
    pub file: String,
    pub span: Span,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StyleDiagnostic {
    pub code: String,
    pub message: String,
    pub category: shrike_core::DiagnosticCategory,
    pub actionable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StyleSummary {
    pub classes: u32,
    pub unused: u32,
    pub duplicates: u32,
    pub broken_references: u32,
    pub unused_keyframes: u32,
    pub unused_font_faces: u32,
    pub unused_tokens: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StyleReport {
    pub schema_version: String,
    pub graph_hash: String,
    pub unused_classes: Vec<UnusedClass>,
    pub unused_keyframes: Vec<UnusedCssItem>,
    pub unused_font_faces: Vec<UnusedCssItem>,
    pub unused_tokens: Vec<UnusedCssItem>,
    pub duplicate_blocks: Vec<DuplicateBlock>,
    pub broken_references: Vec<BrokenReference>,
    pub summary: StyleSummary,
    pub diagnostics: Vec<StyleDiagnostic>,
}
