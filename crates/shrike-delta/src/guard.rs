//! Guard-and-Go detection.
//!
//! The measured agent failure is not a missed deletion: it is a deletion that
//! keeps the declaration and wraps the old call path in a guard. This module
//! only runs on a delta and only reports a symbol that was live in the base,
//! is dead in the head, and still exists in the head under a newly introduced
//! guard.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use shrike_core::{DEFAULT_REPORT_SCHEMA_VERSION, Span};
use shrike_graph::GraphSnapshot;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardDetails {
    pub symbol: String,
    pub base_witness: Vec<String>,
    pub head_guard: String,
    pub retained_lines: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardFinding {
    pub code: String,
    pub severity: String,
    pub file: String,
    pub span: Span,
    pub details: GuardDetails,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardReport {
    pub schema_version: String,
    pub findings: Vec<GuardFinding>,
    pub summary: GuardSummary,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardSummary {
    pub findings: u32,
    pub suppressed: u32,
}

const GUARD_TOKENS: &[&str] = &[
    "if (", "if(", "try {", "try{", "catch", "??", "||", "fallback", "return",
];

/// Provider reads that make a guard a legitimate feature flag rather than a
/// Guard-and-Go. The flags analysis owns retirement; the guard pass must not
/// call a flag read dead code.
const FEATURE_FLAG_TOKENS: &[&str] = &[
    "useFeature(",
    "getFeatureValue(",
    "boolVariation(",
    "stringVariation(",
    "numberVariation(",
    "jsonVariation(",
    "variation(",
    "isFeatureEnabled(",
    "getVariant(",
    "hasFeature(",
    "getFeatureFlag(",
    "getTreatment(",
];

fn looks_like_feature_flag(guard: &str) -> bool {
    FEATURE_FLAG_TOKENS
        .iter()
        .any(|token| guard.contains(token))
}

fn deprecated(source: &str, span: &Span) -> bool {
    source
        .get(..span.start as usize)
        .unwrap_or_default()
        .lines()
        .rev()
        .take(5)
        .any(|line| line.contains("@deprecated"))
}

fn guard_line(source: &str, span: &Span) -> Option<String> {
    // The span is byte-based and comes from the head snapshot, so a shorter
    // base file must not panic. Include the declaration and the three lines
    // before it so a guard inserted around the old path is visible.
    let before = source
        .get(..span.start as usize)
        .unwrap_or_default()
        .lines()
        .rev()
        .take(3)
        .collect::<Vec<_>>();
    let declaration = source
        .get(span.start as usize..span.end as usize)
        .unwrap_or_default();
    let mut text = before.into_iter().rev().collect::<Vec<_>>().join("\n");
    text.push('\n');
    text.push_str(declaration);
    for token in GUARD_TOKENS {
        if text.contains(token) {
            let line = text
                .lines()
                .find(|line| line.contains(token))
                .unwrap_or(token)
                .trim()
                .to_string();
            return Some(line);
        }
    }
    None
}

fn ignored(source: &str) -> bool {
    source
        .lines()
        .any(|line| line.contains("shrike-ignore guard-and-go"))
}

/// Detect Guard-and-Go findings for newly dead symbols that remain declared.
#[must_use]
pub fn detect_guard_and_go(
    base: &GraphSnapshot,
    head: &GraphSnapshot,
    base_sources: &BTreeMap<String, String>,
    head_sources: &BTreeMap<String, String>,
) -> GuardReport {
    let mut findings = Vec::new();
    let mut suppressed = 0_u32;
    let base_live: HashSet<&str> = base.live.iter().map(String::as_str).collect();
    let head_live: HashSet<&str> = head.live.iter().map(String::as_str).collect();
    let head_dts_files: HashSet<&str> = head
        .files
        .iter()
        .filter(|file| file.module_kind == "dts")
        .map(|file| file.path.as_str())
        .collect();
    let base_witnesses: HashMap<&str, &[String]> = base
        .witnesses
        .iter()
        .map(|witness| (witness.symbol.as_str(), witness.path.as_slice()))
        .collect();
    for symbol in &head.symbols {
        if !base_live.contains(symbol.key.as_str()) || head_live.contains(symbol.key.as_str()) {
            continue;
        }
        // A public API, entry, generated, type-only, or module record is never
        // a Guard-and-Go subject: it is either protected already or not a
        // declaration the agent retained behind a guard.
        if symbol.public_api
            || symbol.entry
            || symbol.generated
            || symbol.type_only
            || symbol.kind == "module"
        {
            continue;
        }
        let Some(head_source) = head_sources.get(&symbol.file) else {
            continue;
        };
        if head_dts_files.contains(symbol.file.as_str()) {
            continue;
        }
        if ignored(head_source) || deprecated(head_source, &symbol.span) {
            suppressed += 1;
            continue;
        }
        let base_source = base_sources.get(&symbol.file);
        let base_guard = base_source.and_then(|source| guard_line(source, &symbol.span));
        let Some(head_guard) = guard_line(head_source, &symbol.span) else {
            continue;
        };
        // A guard that already existed in the base is not a Guard-and-Go.
        if base_guard.as_deref() == Some(head_guard.as_str()) {
            continue;
        }
        // A provider-backed flag guard is retirement evidence for the flags
        // analysis, not an agent retaining dead code.
        if looks_like_feature_flag(&head_guard) {
            suppressed += 1;
            continue;
        }
        let witness = base_witnesses
            .get(symbol.key.as_str())
            .map_or_else(Vec::new, |path| path.to_vec());
        findings.push(GuardFinding {
            code: "guard_and_go".to_string(),
            severity: "warning".to_string(),
            file: symbol.file.clone(),
            span: symbol.span,
            details: GuardDetails {
                symbol: symbol.key.clone(),
                base_witness: witness,
                head_guard,
                retained_lines: symbol.lines,
            },
        });
    }
    findings.sort_by(|left, right| {
        left.file
            .cmp(&right.file)
            .then_with(|| left.span.start.cmp(&right.span.start))
            .then_with(|| left.details.symbol.cmp(&right.details.symbol))
    });
    GuardReport {
        schema_version: DEFAULT_REPORT_SCHEMA_VERSION.to_string(),
        summary: GuardSummary {
            findings: u32::try_from(findings.len()).unwrap_or(0),
            suppressed,
        },
        findings,
    }
}
