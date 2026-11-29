//! Source-to-sink scanning with a limited sanitizer model.

use shrike_core::LineIndex;

use crate::types::{
    SecurityBlindSpot, SecurityCandidate, SecurityDiagnostic, SecurityInput, SecurityReport,
    SecuritySummary,
};

const SOURCES: &[&str] = &[
    "req.query",
    "req.body",
    "req.params",
    "request.query",
    "request.body",
    "request.params",
    "process.argv",
    "process.env",
    "window.location",
    "document.location",
    "postMessage",
    "document.cookie",
    "cookies.get",
    "headers.get",
    "searchParams.get",
];

const SINKS: &[(&str, &str)] = &[
    ("child_process.exec(", "exec"),
    ("child_process.execSync(", "exec"),
    ("child_process.spawn(", "spawn"),
    ("child_process.spawnSync(", "spawn"),
    ("exec(", "exec"),
    ("execSync(", "exec"),
    ("spawn(", "spawn"),
    ("eval(", "eval"),
    ("new Function(", "new-function"),
    ("dangerouslySetInnerHTML", "dangerouslySetInnerHTML"),
    (".innerHTML", "innerHTML"),
    ("document.write(", "document.write"),
    ("fetch(", "fetch"),
    ("fs.readFile(", "fs-path"),
    ("fs.writeFile(", "fs-path"),
    ("fs.unlink(", "fs-path"),
    (".query(", "sql"),
    (".execute(", "sql"),
];

const SANITIZERS: &[&str] = &[
    "parseInt",
    "parseFloat",
    "Number(",
    "encodeURIComponent",
    "encodeURI",
    "escapeHtml",
    "sanitize",
    "validate",
    "zod",
    "yup",
    "joi",
    "parameterized",
    "prepare(",
    "path.resolve",
    "startsWith(",
];

fn argument_span(source: &str, start: usize) -> usize {
    let bytes = source.as_bytes();
    let mut index = start;
    let mut depth = 0usize;
    while index < bytes.len() {
        match bytes[index] {
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => {
                if depth == 0 {
                    return index;
                }
                depth -= 1;
            }
            b';' | b'\n' if depth == 0 => return index,
            _ => {}
        }
        index += 1;
    }
    bytes.len()
}

fn contains_any(haystack: &str, needles: &[&str]) -> Option<String> {
    needles
        .iter()
        .find(|needle| haystack.contains(**needle))
        .map(|needle| (*needle).to_string())
}

/// A minimal, file-local taint model for single assignments. It is deliberately
/// conservative: only direct assignments whose right-hand side names a source
/// are tracked, and anything else is left unknown.
#[derive(Clone, Debug, Default)]
struct Taint {
    source: Option<String>,
    sanitized: bool,
}

fn taint_map(source: &str) -> std::collections::BTreeMap<String, Taint> {
    let mut map = std::collections::BTreeMap::new();
    for line in source.lines() {
        let trimmed = line.trim();
        let Some(rest) = trimmed
            .strip_prefix("const ")
            .or_else(|| trimmed.strip_prefix("let "))
            .or_else(|| trimmed.strip_prefix("var "))
        else {
            continue;
        };
        let Some((name, value)) = rest.split_once('=') else {
            continue;
        };
        let name = name.trim();
        if name.is_empty()
            || !name
                .chars()
                .all(|ch| ch.is_alphanumeric() || ch == '_' || ch == '$')
        {
            continue;
        }
        let source_match = contains_any(value, SOURCES);
        let sanitizer = contains_any(value, SANITIZERS).is_some();
        if source_match.is_some() || sanitizer {
            map.insert(
                name.to_string(),
                Taint {
                    source: source_match,
                    sanitized: sanitizer,
                },
            );
        }
    }
    map
}

fn taint_for(argument: &str, taints: &std::collections::BTreeMap<String, Taint>) -> Option<Taint> {
    let name = argument
        .trim()
        .trim_end_matches(|ch: char| ch == ';' || ch == ')' || ch.is_whitespace());
    taints.get(name).cloned()
}

fn enclosing_name(source: &str, position: usize) -> String {
    let prefix = &source[..position];
    for marker in ["function ", "const ", "let ", "var "] {
        if let Some(index) = prefix.rfind(marker) {
            let rest = &prefix[index + marker.len()..];
            let name: String = rest
                .chars()
                .take_while(|ch| ch.is_alphanumeric() || *ch == '_' || *ch == '$')
                .collect();
            if !name.is_empty() {
                return name;
            }
        }
    }
    "anonymous".to_string()
}

/// Analyze one repository's source inputs.
#[must_use]
pub fn analyze(inputs: &[SecurityInput], graph_hash: &str) -> SecurityReport {
    let mut candidates = Vec::new();
    let mut blind_spots = Vec::new();
    let mut diagnostics = Vec::new();

    for input in inputs {
        if input.generated || input.parse_status != "ok" {
            continue;
        }
        let index = LineIndex::new(&input.source);
        let taints = taint_map(&input.source);
        for (needle, sink) in SINKS {
            let mut rest = input.source.as_str();
            let mut base = 0usize;
            while let Some(position) = rest.find(needle) {
                let absolute = base + position;
                let argument_start = absolute + needle.len();
                let end = argument_span(&input.source, argument_start);
                let argument = &input.source[argument_start..end];
                let span = index.span(&input.source, absolute as u32, end as u32);
                let taint = taint_for(argument, &taints);
                let source_match = contains_any(argument, SOURCES)
                    .or_else(|| taint.as_ref().and_then(|taint| taint.source.clone()));
                let sanitizer = contains_any(argument, SANITIZERS).is_some()
                    || taint.as_ref().is_some_and(|taint| taint.sanitized);
                match source_match {
                    Some(source) => {
                        candidates.push(SecurityCandidate {
                            source: source.to_string(),
                            sink: (*sink).to_string(),
                            path: vec![format!(
                                "{}#{}",
                                input.path,
                                enclosing_name(&input.source, absolute)
                            )],
                            sanitized: sanitizer,
                            confidence: if sanitizer {
                                "unknown".to_string()
                            } else {
                                "probable".to_string()
                            },
                            file: input.path.clone(),
                            span,
                        });
                    }
                    None => {
                        let trimmed = argument.trim();
                        if !trimmed.is_empty()
                            && !trimmed.starts_with('"')
                            && !trimmed.starts_with('\'')
                            && !trimmed.chars().all(|ch| ch.is_ascii_digit())
                            && !taints.contains_key(trimmed)
                        {
                            blind_spots.push(SecurityBlindSpot {
                                kind: "dynamic-sink".to_string(),
                                reason: format!(
                                    "{sink} receives a value with no statically visible source"
                                ),
                                file: input.path.clone(),
                                span,
                            });
                        }
                    }
                }
                base = absolute + needle.len();
                rest = &input.source[base..];
            }
        }
    }

    candidates.sort_by(|left, right| {
        left.file
            .cmp(&right.file)
            .then_with(|| left.span.start.cmp(&right.span.start))
            .then_with(|| left.sink.cmp(&right.sink))
            .then_with(|| left.source.cmp(&right.source))
    });
    candidates.dedup_by(|left, right| {
        left.file == right.file && left.span.start == right.span.start && left.sink == right.sink
    });
    blind_spots.sort_by(|left, right| {
        left.file
            .cmp(&right.file)
            .then_with(|| left.span.start.cmp(&right.span.start))
            .then_with(|| left.kind.cmp(&right.kind))
    });
    blind_spots.dedup_by(|left, right| {
        left.file == right.file && left.span.start == right.span.start && left.kind == right.kind
    });

    if candidates.is_empty() && blind_spots.is_empty() {
        diagnostics.push(SecurityDiagnostic {
            code: "security_no_findings".to_string(),
            message: "no source-to-sink candidates were found".to_string(),
            file: None,
        });
    }

    let sanitized = candidates
        .iter()
        .filter(|candidate| candidate.sanitized)
        .count();
    SecurityReport {
        schema_version: "1.0".to_string(),
        graph_hash: graph_hash.to_string(),
        summary: SecuritySummary {
            candidates: u32::try_from(candidates.len()).unwrap_or(0),
            sanitized: u32::try_from(sanitized).unwrap_or(0),
            blind_spots: u32::try_from(blind_spots.len()).unwrap_or(0),
        },
        candidates,
        blind_spots,
        diagnostics,
    }
}
