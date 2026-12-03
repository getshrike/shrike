//! Diagnostics are structured, deterministic records. They are data, not logs.
//!
//! `category` and `actionable` are set by the producer. The host groups by the
//! declared category; it never re-derives meaning from a code string or an
//! English message.

use serde::{Deserialize, Serialize};

use crate::span::Span;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Error,
    Warning,
    Info,
}

/// The cause of a diagnostic. Serialized as kebab-case so the wire value is
/// the same closed set the host and schema agree on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DiagnosticCategory {
    Parse,
    AssetImport,
    UnresolvedImport,
    Boundary,
    Routing,
    React,
    Next,
    Types,
    BuildEvidence,
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub code: String,
    pub severity: Severity,
    pub message: String,
    pub category: DiagnosticCategory,
    pub actionable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub span: Option<Span>,
    /// Exact span a verified removal action may delete. Only diagnostics that
    /// are safe to promote carry it; advisory findings leave it unset.
    #[serde(
        default,
        rename = "removalSpan",
        skip_serializing_if = "Option::is_none"
    )]
    pub removal_span: Option<Span>,
}

impl Diagnostic {
    #[must_use]
    pub fn error(
        category: DiagnosticCategory,
        actionable: bool,
        code: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            code: code.into(),
            severity: Severity::Error,
            message: message.into(),
            category,
            actionable,
            file: None,
            span: None,
            removal_span: None,
        }
    }

    #[must_use]
    pub fn warning(
        category: DiagnosticCategory,
        actionable: bool,
        code: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            code: code.into(),
            severity: Severity::Warning,
            message: message.into(),
            category,
            actionable,
            file: None,
            span: None,
            removal_span: None,
        }
    }

    #[must_use]
    pub fn info(
        category: DiagnosticCategory,
        actionable: bool,
        code: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            code: code.into(),
            severity: Severity::Info,
            message: message.into(),
            category,
            actionable,
            file: None,
            span: None,
            removal_span: None,
        }
    }

    #[must_use]
    pub fn in_file(mut self, file: impl Into<String>) -> Self {
        self.file = Some(file.into());
        self
    }

    #[must_use]
    pub fn at(mut self, span: Span) -> Self {
        self.span = Some(span);
        self
    }

    /// Mark this diagnostic as safe for the verified member-removal action.
    #[must_use]
    pub fn removing(mut self, span: Span) -> Self {
        self.removal_span = Some(span);
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn categories_serialize_to_the_closed_wire_set() {
        let cases = [
            (DiagnosticCategory::Parse, "parse"),
            (DiagnosticCategory::AssetImport, "asset-import"),
            (DiagnosticCategory::UnresolvedImport, "unresolved-import"),
            (DiagnosticCategory::Boundary, "boundary"),
            (DiagnosticCategory::Routing, "routing"),
            (DiagnosticCategory::React, "react"),
            (DiagnosticCategory::Next, "next"),
            (DiagnosticCategory::Types, "types"),
            (DiagnosticCategory::BuildEvidence, "build-evidence"),
            (DiagnosticCategory::Other, "other"),
        ];
        for (category, wire) in cases {
            assert_eq!(
                serde_json::to_string(&category).expect("serialize"),
                format!("\"{wire}\"")
            );
            assert_eq!(
                serde_json::from_str::<DiagnosticCategory>(&format!("\"{wire}\"")).expect("parse"),
                category
            );
        }
    }

    #[test]
    fn diagnostic_carries_its_own_meaning() {
        let diagnostic = Diagnostic::warning(
            DiagnosticCategory::UnresolvedImport,
            true,
            "unresolved_import",
            "cannot resolve `./x`",
        );
        let value = serde_json::to_value(&diagnostic).expect("serialize");
        assert_eq!(value["category"], "unresolved-import");
        assert_eq!(value["actionable"], true);
        assert_eq!(value["severity"], "warning");
    }
}
