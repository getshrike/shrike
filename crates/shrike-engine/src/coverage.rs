//! Deletion coverage: compare a unified diff against planned spans.
//!
//! Port of `packages/verifier/src/deletion.ts` (kept byte-for-byte in
//! semantics, including hunk-collateral rules and the capped
//! out-of-scope detail list) so the host no longer re-implements patch
//! measurement per batch. A passing check does not prove removal; this
//! module fails a batch that retains planned lines under a guard even when
//! every check is green.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct PlannedSpanIn {
    pub(crate) file: String,
    pub(crate) start_line: u32,
    pub(crate) end_line: u32,
    pub(crate) partial_start: bool,
    pub(crate) partial_end: bool,
}

impl Default for PlannedSpanIn {
    fn default() -> Self {
        Self {
            file: String::new(),
            start_line: 0,
            end_line: 0,
            partial_start: false,
            partial_end: false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OutOfScopeDetail {
    pub(crate) file: String,
    pub(crate) line: u32,
    pub(crate) text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CoverageOut {
    pub(crate) planned_lines: u32,
    pub(crate) removed_lines: u32,
    pub(crate) retained_lines: u32,
    pub(crate) added_lines: u32,
    pub(crate) out_of_scope_lines: u32,
    pub(crate) verdict: String,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub(crate) out_of_scope_details: Vec<OutOfScopeDetail>,
}

fn normalize_path(value: &str) -> String {
    let stripped = value
        .strip_prefix("a/")
        .or_else(|| value.strip_prefix("b/"))
        .unwrap_or(value);
    stripped.replace('\\', "/")
}

fn contains_guard(text: &str) -> bool {
    if text.contains("??")
        || text.contains("||")
        || text.contains("fallback")
        || text.contains("deprecated")
    {
        return true;
    }
    let bytes = text.as_bytes();
    let keyword_follows = |start: usize, keyword: &str, terminator: u8| -> bool {
        if !text[start..].starts_with(keyword) {
            return false;
        }
        let mut index = start + keyword.len();
        while index < bytes.len() && (bytes[index] == b' ' || bytes[index] == b'\t') {
            index += 1;
        }
        bytes.get(index) == Some(&terminator)
    };
    for start in 0..bytes.len() {
        if start > 0 && !bytes[start - 1].is_ascii_whitespace() {
            continue;
        }
        if keyword_follows(start, "if", b'(')
            || keyword_follows(start, "catch", b'(')
            || keyword_follows(start, "try", b'{')
        {
            return true;
        }
    }
    false
}

fn is_import_line(text: &str) -> bool {
    let trimmed = text.trim_start();
    if trimmed.starts_with("import") {
        let rest = &trimmed["import".len()..];
        return rest.is_empty() || rest.starts_with([' ', '\t', '"', '\'', '(', '{', '*']);
    }
    if let Some(rest) = trimmed.strip_prefix("export") {
        let rest = rest.trim_start();
        return rest.starts_with('*') || (rest.starts_with('{') && rest.contains("} from"));
    }
    false
}

fn merge_ranges(ranges: &mut [(u32, u32)]) -> u32 {
    ranges.sort();
    let mut total = 0u32;
    let mut current: Option<(u32, u32)> = None;
    for &(start, end) in ranges.iter() {
        match current {
            None => current = Some((start, end)),
            Some((cur_start, cur_end)) if start <= cur_end.saturating_add(1) => {
                current = Some((cur_start, cur_end.max(end)));
            }
            Some((cur_start, cur_end)) => {
                total += cur_end - cur_start + 1;
                current = Some((start, end));
            }
        }
    }
    if let Some((start, end)) = current {
        total += end - start + 1;
    }
    total
}

fn hunk_old_start(header: &str) -> Option<u32> {
    // `@@ -1,3 +1,0 @@` — parse the first integer after "-".
    let dash = header.find('-')?;
    let rest = &header[dash + 1..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

#[must_use]
pub(crate) fn measure(
    patch: &str,
    planned: &[PlannedSpanIn],
    file_scope: Option<&BTreeSet<String>>,
) -> CoverageOut {
    let mut spans: BTreeMap<&str, Vec<&PlannedSpanIn>> = BTreeMap::new();
    for span in planned {
        spans.entry(span.file.as_str()).or_default().push(span);
    }
    let mut planned_lines = 0u32;
    let mut required_lines = 0u32;
    for file_spans in spans.values() {
        let mut all: Vec<(u32, u32)> = file_spans
            .iter()
            .map(|span| {
                let start = span.start_line.max(1);
                (start, span.end_line.max(start))
            })
            .collect();
        planned_lines += merge_ranges(&mut all);
        let mut required: Vec<(u32, u32)> = file_spans
            .iter()
            .filter_map(|span| {
                let start = span.start_line.max(1);
                let end = span.end_line.max(start);
                let req_start = start + u32::from(span.partial_start);
                let req_end = end.saturating_sub(u32::from(span.partial_end));
                (req_start <= req_end).then_some((req_start, req_end))
            })
            .collect();
        required_lines += merge_ranges(&mut required);
    }

    let in_planned = |file: &str, line: u32| -> bool {
        spans.get(file).is_some_and(|file_spans| {
            file_spans
                .iter()
                .any(|span| line >= span.start_line && line <= span.end_line)
        })
    };
    let in_required = |file: &str, line: u32| -> bool {
        spans.get(file).is_some_and(|file_spans| {
            file_spans.iter().any(|span| {
                let start = span.start_line.max(1) + u32::from(span.partial_start);
                let end = span
                    .end_line
                    .max(span.start_line.max(1))
                    .saturating_sub(u32::from(span.partial_end));
                line >= start && line <= end
            })
        })
    };
    let blank_adjacent = |file: &str, line: u32| -> bool {
        spans.get(file).is_some_and(|file_spans| {
            file_spans
                .iter()
                .any(|span| line + 1 == span.start_line || line == span.end_line + 1)
        })
    };

    let mut file = String::new();
    let mut old_line = 0u32;
    let mut removed_lines = 0u32;
    let mut required_removed = 0u32;
    let mut added_lines = 0u32;
    let mut out_of_scope_lines = 0u32;
    let mut guarded = false;
    let mut details: Vec<OutOfScopeDetail> = Vec::new();

    let mut hunk: Vec<(String, u32)> = Vec::new();
    let mut flush = |hunk: &mut Vec<(String, u32)>,
                     file: &str,
                     removed: &mut u32,
                     required_removed: &mut u32,
                     added: &mut u32,
                     oos: &mut u32,
                     guarded: &mut bool,
                     details: &mut Vec<OutOfScopeDetail>| {
        if hunk.is_empty() {
            return;
        }
        let has_planned_removal = file_scope.is_none()
            && hunk
                .iter()
                .any(|(raw, line)| raw.starts_with('-') && in_planned(file, *line));
        for (raw, line) in hunk.drain(..) {
            if let Some(text) = raw.strip_prefix('-') {
                if let Some(scope) = file_scope {
                    if scope.contains(file) {
                        *removed += 1;
                        *required_removed += 1;
                    } else {
                        *oos += 1;
                        if details.len() < 10 {
                            details.push(OutOfScopeDetail {
                                file: file.to_string(),
                                line,
                                text: text.trim().chars().take(120).collect(),
                            });
                        }
                    }
                } else if in_planned(file, line) {
                    *removed += 1;
                    if in_required(file, line) {
                        *required_removed += 1;
                    }
                } else if text.trim().is_empty()
                    && (blank_adjacent(file, line) || has_planned_removal)
                {
                    *removed += 1;
                } else if has_planned_removal && is_import_line(text) {
                    *removed += 1;
                } else {
                    *oos += 1;
                    if details.len() < 10 {
                        details.push(OutOfScopeDetail {
                            file: file.to_string(),
                            line,
                            text: text.trim().chars().take(120).collect(),
                        });
                    }
                }
            } else if let Some(text) = raw.strip_prefix('+') {
                *added += 1;
                if contains_guard(text) {
                    *guarded = true;
                }
            }
        }
    };

    for raw in patch.split('\n') {
        if let Some(rest) = raw.strip_prefix("diff --git ") {
            flush(
                &mut hunk,
                &file,
                &mut removed_lines,
                &mut required_removed,
                &mut added_lines,
                &mut out_of_scope_lines,
                &mut guarded,
                &mut details,
            );
            // Linear scan from the TS original: the last ` b/` separates the
            // new path, with fallback to earlier separators.
            let after = rest.strip_prefix("a/").unwrap_or(rest);
            let mut split = after.rfind(" b/");
            while let Some(index) = split {
                if index + 3 < after.len() {
                    break;
                }
                split = after[..index].rfind(" b/");
            }
            file = match split {
                Some(index) if index + 3 < after.len() => normalize_path(&after[index + 3..]),
                _ => String::new(),
            };
            continue;
        }
        if raw.starts_with("+++ ") || raw.starts_with("--- ") {
            continue;
        }
        if raw.starts_with("@@") {
            flush(
                &mut hunk,
                &file,
                &mut removed_lines,
                &mut required_removed,
                &mut added_lines,
                &mut out_of_scope_lines,
                &mut guarded,
                &mut details,
            );
            if let Some(start) = hunk_old_start(raw) {
                old_line = start;
            }
            continue;
        }
        if raw.starts_with("\\ No newline") {
            continue;
        }
        if raw.starts_with('-') || raw.starts_with('+') || raw.starts_with(' ') {
            hunk.push((raw.to_string(), old_line));
            if !raw.starts_with('+') {
                old_line += 1;
            }
        }
    }
    flush(
        &mut hunk,
        &file,
        &mut removed_lines,
        &mut required_removed,
        &mut added_lines,
        &mut out_of_scope_lines,
        &mut guarded,
        &mut details,
    );

    let (planned_lines, required_lines) = if file_scope.is_some() {
        (removed_lines, removed_lines)
    } else {
        (planned_lines, required_lines)
    };
    let retained_lines = required_lines.saturating_sub(required_removed);
    let verdict = if out_of_scope_lines > 0 {
        "out-of-scope-deletion"
    } else if retained_lines > 0 && guarded {
        "guard-and-go"
    } else if planned_lines > 0 && removed_lines == 0 {
        "incomplete-deletion"
    } else if required_lines > 0 && (required_removed as f64) < 0.95 * (required_lines as f64) {
        "incomplete-deletion"
    } else {
        "complete"
    };
    CoverageOut {
        planned_lines,
        removed_lines,
        retained_lines,
        added_lines,
        out_of_scope_lines,
        verdict: verdict.to_string(),
        out_of_scope_details: details,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn span(file: &str, start: u32, end: u32) -> PlannedSpanIn {
        PlannedSpanIn {
            file: file.to_string(),
            start_line: start,
            end_line: end,
            partial_start: false,
            partial_end: false,
        }
    }

    fn patch(body: &str) -> String {
        format!("diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n{body}")
    }

    #[test]
    fn complete_deletion_counts_planned_lines() {
        let out = measure(
            &patch("@@ -1,3 +1,0 @@\n-a\n-b\n-c\n"),
            &[span("src/a.ts", 1, 3)],
            None,
        );
        assert_eq!(out.planned_lines, 3);
        assert_eq!(out.removed_lines, 3);
        assert_eq!(out.verdict, "complete");
        assert!(out.out_of_scope_details.is_empty());
    }

    #[test]
    fn unplanned_line_is_out_of_scope_with_details() {
        let out = measure(
            &patch("@@ -1,2 +1,0 @@\n-a\n-other\n"),
            &[span("src/a.ts", 1, 1)],
            None,
        );
        assert_eq!(out.out_of_scope_lines, 1);
        assert_eq!(out.verdict, "out-of-scope-deletion");
        assert_eq!(
            out.out_of_scope_details,
            vec![OutOfScopeDetail {
                file: "src/a.ts".to_string(),
                line: 2,
                text: "other".to_string(),
            }]
        );
    }

    #[test]
    fn import_rewrite_in_planned_hunk_is_collateral() {
        let out = measure(
            &patch(
                "@@ -1,5 +1,2 @@\n-import { used, deadCfg } from \"./x\";\n+import { used } from \"./x\";\n const y = 1;\n-export function dead() {\n-  return 2;\n-}\n",
            ),
            &[span("src/a.ts", 3, 5)],
            None,
        );
        assert_eq!(out.out_of_scope_lines, 0);
        assert_eq!(out.verdict, "complete");
    }

    #[test]
    fn import_removal_alone_stays_out_of_scope() {
        let out = measure(
            &patch(
                "@@ -1,3 +1,2 @@\n-import { dead } from \"./x\";\n const y = 1;\n const z = 2;\n",
            ),
            &[span("src/a.ts", 3, 3)],
            None,
        );
        assert_eq!(out.out_of_scope_lines, 1);
        assert_eq!(out.verdict, "out-of-scope-deletion");
        assert_eq!(out.out_of_scope_details[0].line, 1);
    }

    #[test]
    fn guard_and_go_when_retained_under_guard() {
        let out = measure(
            &patch(
                "@@ -1,3 +1,7 @@\n a\n b\n c\n+if (false) {\n+  a();\n+}\n+try { b(); } catch {}\n",
            ),
            &[span("src/a.ts", 1, 3)],
            None,
        );
        assert_eq!(out.retained_lines, 3);
        assert_eq!(out.verdict, "guard-and-go");
    }
}
