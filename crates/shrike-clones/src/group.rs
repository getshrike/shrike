//! Clone grouping, maximal-match filtering, families, and candidate-safe
//! output ordering.

use std::collections::{BTreeMap, BTreeSet};

use rayon::prelude::*;
use shrike_core::{DEFAULT_REPORT_SCHEMA_VERSION, hash_bytes, is_declaration_file};

use crate::index;
use crate::lexer::{Token, lex};
use crate::tokens::{Normalization, normalize};
use crate::types::{
    CloneGroup, CloneInput, CloneInstance, DuplicationDiagnostic, DuplicationOptions,
    DuplicationReport, DuplicationSummary, OptionsRecord,
};

/// A verified maximal match.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Match {
    file: usize,
    start: usize,
    length: usize,
}

struct FileStream {
    path: String,
    lines: u32,
    tokens: Vec<String>,
    raw: Vec<Token>,
}

fn extension(path: &str) -> &str {
    path.rsplit_once('.').map_or("", |(_, extension)| extension)
}

fn eligible(input: &CloneInput, diagnostics: &mut Vec<DuplicationDiagnostic>) -> bool {
    let extension = extension(&input.path).to_ascii_lowercase();
    if matches!(extension.as_str(), "vue" | "svelte" | "astro") {
        diagnostics.push(DuplicationDiagnostic {
            code: "styling_unparsed_component".to_string(),
            message: "framework component bodies are not parsed; excluded from clone detection"
                .to_string(),
            category: shrike_core::DiagnosticCategory::Parse,
            actionable: true,
            file: Some(input.path.clone()),
        });
        return false;
    }
    if !matches!(
        extension.as_str(),
        "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs"
    ) {
        return false;
    }
    if is_declaration_file(&input.path) {
        return false;
    }
    if input.generated {
        diagnostics.push(DuplicationDiagnostic {
            code: "generated_file".to_string(),
            message: "generated files are excluded from clone detection".to_string(),
            category: shrike_core::DiagnosticCategory::Other,
            actionable: false,
            file: Some(input.path.clone()),
        });
        return false;
    }
    if input.parse_status != "ok" {
        diagnostics.push(DuplicationDiagnostic {
            code: "unparsed_file".to_string(),
            message: "file has a parse error and is excluded from clone detection".to_string(),
            category: shrike_core::DiagnosticCategory::Parse,
            actionable: true,
            file: Some(input.path.clone()),
        });
        return false;
    }
    if input.source.len() > 1_048_576 {
        diagnostics.push(DuplicationDiagnostic {
            code: "file_too_large".to_string(),
            message: "files over 1 MB are excluded from clone detection".to_string(),
            category: shrike_core::DiagnosticCategory::Other,
            actionable: true,
            file: Some(input.path.clone()),
        });
        return false;
    }
    true
}

fn line_span(raw: &[Token], start: usize, length: usize) -> (u32, u32) {
    let first = &raw[start];
    let last = &raw[start + length - 1];
    (first.span.line, last.span.end_line.max(last.span.line))
}

fn fingerprint(tokens: &[String]) -> String {
    let mut input = String::new();
    for token in tokens {
        input.push_str(token);
        input.push('\u{0}');
    }
    let hash = hash_bytes(input.as_bytes());
    let hex = hash.split_once(':').map_or(hash.as_str(), |(_, hex)| hex);
    format!("dup:{}", &hex[..16])
}

/// Extend a match to the right while tokens are equal.
fn extend(
    left: &FileStream,
    right: &FileStream,
    left_start: usize,
    right_start: usize,
    minimum: usize,
) -> usize {
    let mut length = minimum;
    while left_start + length < left.tokens.len()
        && right_start + length < right.tokens.len()
        && left.tokens[left_start + length] == right.tokens[right_start + length]
    {
        length += 1;
    }
    length
}

fn maximal(matches: &mut Vec<Match>) {
    matches.sort_unstable();
    matches.dedup();
    let mut keep: Vec<Match> = Vec::with_capacity(matches.len());
    for candidate in matches.iter() {
        // A match is contained when another match in the same file starts at or
        // before it and ends at or after it.
        let contained = matches.iter().any(|other| {
            other.file == candidate.file
                && other.start <= candidate.start
                && other.start + other.length >= candidate.start + candidate.length
                && (other.start < candidate.start || other.length > candidate.length)
        });
        if !contained {
            keep.push(candidate.clone());
        }
    }
    keep.sort_unstable();
    keep.dedup();
    *matches = keep;
}

fn similarity(left: &[String], right: &[String]) -> u32 {
    if left.is_empty() || right.is_empty() {
        return 0;
    }
    let length = left.len().min(right.len());
    let equal = left.iter().zip(right).filter(|(a, b)| a == b).count();
    u32::try_from(equal * 10_000 / length).unwrap_or(0)
}

/// Union-find for family assignment.
struct Families {
    parent: Vec<usize>,
}

impl Families {
    fn new(count: usize) -> Self {
        Self {
            parent: (0..count).collect(),
        }
    }

    fn find(&mut self, index: usize) -> usize {
        if self.parent[index] != index {
            let root = self.find(self.parent[index]);
            self.parent[index] = root;
        }
        self.parent[index]
    }

    fn union(&mut self, left: usize, right: usize) {
        let left = self.find(left);
        let right = self.find(right);
        if left != right {
            self.parent[right] = left;
        }
    }
}

fn families(groups: &mut [CloneGroup]) {
    let mut union = Families::new(groups.len());
    let file_sets: Vec<BTreeSet<&str>> = groups
        .iter()
        .map(|group| {
            group
                .instances
                .iter()
                .map(|item| item.file.as_str())
                .collect()
        })
        .collect();
    for left in 0..groups.len() {
        for right in (left + 1)..groups.len() {
            let shared_files = file_sets[left].intersection(&file_sets[right]).count();
            let overlaps = groups[left].instances.iter().any(|a| {
                groups[right].instances.iter().any(|b| {
                    a.file == b.file && a.start_line <= b.end_line && b.start_line <= a.end_line
                })
            });
            if shared_files >= 2 || overlaps {
                union.union(left, right);
            }
        }
    }
    let mut ids: BTreeMap<usize, Vec<String>> = BTreeMap::new();
    for (index, group) in groups.iter().enumerate() {
        ids.entry(union.find(index))
            .or_default()
            .push(group.id.clone());
    }
    let mut family_ids: BTreeMap<usize, String> = BTreeMap::new();
    for (root, mut members) in ids {
        members.sort();
        let joined = members.join("\u{0}");
        let hash = hash_bytes(joined.as_bytes());
        let hex = hash.split_once(':').map_or(hash.as_str(), |(_, hex)| hex);
        family_ids.insert(root, format!("fam:{}", &hex[..16]));
    }
    for (index, group) in groups.iter_mut().enumerate() {
        group.family = family_ids
            .get(&union.find(index))
            .cloned()
            .unwrap_or_default();
    }
}

/// Detect clone groups.
#[must_use]
pub fn detect(
    inputs: &[CloneInput],
    options: &DuplicationOptions,
    graph_hash: &str,
) -> DuplicationReport {
    let mut diagnostics = Vec::new();
    let eligible_inputs: Vec<&CloneInput> = inputs
        .iter()
        .filter(|input| eligible(input, &mut diagnostics))
        .collect();

    let streams: Vec<FileStream> = eligible_inputs
        .par_iter()
        .map(|input| {
            let raw = lex(&input.source);
            let tokens = normalize(&raw, options.mode);
            FileStream {
                path: input.path.clone(),
                lines: input.lines,
                tokens,
                raw,
            }
        })
        .collect();

    let total_tokens: u64 = streams
        .iter()
        .map(|stream| u64::try_from(stream.tokens.len()).unwrap_or(0))
        .sum();
    let total_lines: u32 = streams.iter().map(|stream| stream.lines).sum();

    let window = options.min_tokens.max(1);
    let index = index::build(
        &streams
            .iter()
            .map(|stream| stream.tokens.clone())
            .collect::<Vec<_>>(),
        window,
    );

    let mut matches: Vec<Match> = Vec::new();
    for occurrences in index.values() {
        if occurrences.len() < 2 {
            continue;
        }
        // Bound the quadratic pair scan. A bucket this large is either a very
        // common boilerplate window or generated code; reporting the first
        // `max_instances` occurrences is enough and deterministic.
        let capped = &occurrences[..occurrences.len().min(options.max_instances)];
        for (left_index, (left_file, left_start)) in capped.iter().enumerate() {
            for (right_file, right_start) in &capped[(left_index + 1)..] {
                if left_file == right_file {
                    continue;
                }
                let left = &streams[*left_file];
                let right = &streams[*right_file];
                let length = extend(left, right, *left_start, *right_start, window);
                matches.push(Match {
                    file: *left_file,
                    start: *left_start,
                    length,
                });
                matches.push(Match {
                    file: *right_file,
                    start: *right_start,
                    length,
                });
            }
        }
    }
    maximal(&mut matches);

    // Group verified matches by their normalized token sequence.
    let mut grouped: BTreeMap<String, Vec<Match>> = BTreeMap::new();
    for item in &matches {
        let stream = &streams[item.file];
        let slice = &stream.tokens[item.start..item.start + item.length];
        grouped
            .entry(fingerprint(slice))
            .or_default()
            .push(item.clone());
    }

    let mut groups: Vec<CloneGroup> = Vec::new();
    for (id, instances) in grouped {
        if instances.len() < 2 {
            continue;
        }
        let first = &streams[instances[0].file];
        let slice = &first.tokens[instances[0].start..instances[0].start + instances[0].length];
        let mut records: Vec<CloneInstance> = instances
            .iter()
            .map(|item| {
                let stream = &streams[item.file];
                let (start_line, end_line) = line_span(&stream.raw, item.start, item.length);
                let start = stream.raw[item.start].span.start;
                let end = stream.raw[item.start + item.length - 1].span.end;
                CloneInstance {
                    file: stream.path.clone(),
                    start_line,
                    end_line,
                    start,
                    end,
                }
            })
            .collect();
        records.sort();
        records.dedup();
        if records.len() < 2 {
            continue;
        }
        let lines = records
            .iter()
            .map(|record| record.end_line.saturating_sub(record.start_line) + 1)
            .max()
            .unwrap_or(0);
        if lines < options.min_lines || slice.len() < options.min_tokens {
            continue;
        }
        groups.push(CloneGroup {
            id,
            lines,
            tokens: slice.len(),
            instances: records,
            family: String::new(),
        });
    }

    if options.near || options.mode == Normalization::Weak {
        near_merge(&mut groups, &streams);
    }

    groups.sort_by(|left, right| {
        right
            .lines
            .cmp(&left.lines)
            .then_with(|| right.instances.len().cmp(&left.instances.len()))
            .then_with(|| left.id.cmp(&right.id))
    });
    groups.truncate(options.max_groups);
    for group in &mut groups {
        group.instances.truncate(options.max_instances);
    }
    families(&mut groups);

    let instance_count: u32 = groups
        .iter()
        .map(|group| u32::try_from(group.instances.len()).unwrap_or(0))
        .sum();
    let duplicated_lines: u32 = groups
        .iter()
        .map(|group| {
            group
                .lines
                .saturating_mul(u32::try_from(group.instances.len().saturating_sub(1)).unwrap_or(0))
        })
        .sum();
    let duplicated_basis_points = if total_lines == 0 {
        0
    } else {
        u32::try_from(u64::from(duplicated_lines) * 10_000 / u64::from(total_lines)).unwrap_or(0)
    };

    DuplicationReport {
        schema_version: DEFAULT_REPORT_SCHEMA_VERSION.to_string(),
        graph_hash: graph_hash.to_string(),
        options: OptionsRecord {
            mode: options.mode.as_str().to_string(),
            near: options.near,
            min_lines: options.min_lines,
            min_tokens: options.min_tokens,
            max_groups: options.max_groups,
        },
        summary: DuplicationSummary {
            files: u32::try_from(streams.len()).unwrap_or(0),
            tokens: total_tokens,
            lines: total_lines,
            groups: u32::try_from(groups.len()).unwrap_or(0),
            instances: instance_count,
            duplicated_lines,
            duplicated_basis_points,
        },
        clone_groups: groups,
        diagnostics,
    }
}

/// Merge groups whose token streams are nearly identical (Type-3). The merge is
/// bounded: it only compares groups with similar lengths and stops at the first
/// qualifying pair, so the output stays deterministic and cheap.
fn near_merge(groups: &mut Vec<CloneGroup>, streams: &[FileStream]) {
    let mut merged: Vec<CloneGroup> = Vec::new();
    let mut consumed = vec![false; groups.len()];
    for left in 0..groups.len() {
        if consumed[left] {
            continue;
        }
        let mut group = groups[left].clone();
        let left_slice = group_slice(&group, streams);
        for right in (left + 1)..groups.len() {
            if consumed[right] {
                continue;
            }
            let right_slice = group_slice(&groups[right], streams);
            if left_slice.is_empty() || right_slice.is_empty() {
                continue;
            }
            let length_delta = left_slice.len().abs_diff(right_slice.len());
            if length_delta * 10 > left_slice.len().max(right_slice.len()) {
                continue;
            }
            if similarity(&left_slice, &right_slice) >= 9_000 {
                group
                    .instances
                    .extend(groups[right].instances.iter().cloned());
                group.instances.sort();
                group.instances.dedup();
                consumed[right] = true;
            }
        }
        merged.push(group);
    }
    *groups = merged;
}

fn group_slice(group: &CloneGroup, streams: &[FileStream]) -> Vec<String> {
    let Some(first) = group.instances.first() else {
        return Vec::new();
    };
    let Some(stream) = streams.iter().find(|stream| stream.path == first.file) else {
        return Vec::new();
    };
    // The group records byte spans; find the token range that produced them.
    let start = stream
        .raw
        .iter()
        .position(|token| token.span.start == first.start);
    let end = stream
        .raw
        .iter()
        .position(|token| token.span.end == first.end);
    match (start, end) {
        (Some(start), Some(end)) if end >= start => stream.tokens[start..=end].to_vec(),
        _ => Vec::new(),
    }
}
