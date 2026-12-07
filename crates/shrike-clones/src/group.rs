//! Clone grouping, maximal-match filtering, families, and candidate-safe
//! output ordering.

use std::collections::{BTreeMap, BTreeSet};

use rayon::prelude::*;
use shrike_core::{
    DEFAULT_REPORT_SCHEMA_VERSION, FastMap, Span, fast_map, fast_map_with_capacity, hash_bytes,
    hash_joined_hex, is_declaration_file,
};

use crate::index;
use crate::lexer::lex_compact;
use crate::tokens::Normalization;
use crate::types::{
    CloneGroup, CloneInput, CloneInstance, DuplicationDiagnostic, DuplicationOptions,
    DuplicationReport, DuplicationSummary, OptionsRecord,
};

/// A verified maximal match.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Match {
    file: usize,
    start: usize,
    length: usize,
}

struct FileStream {
    path: String,
    lines: u32,
    tokens: Vec<u32>,
    spans: Vec<Span>,
}

fn extension(path: &str) -> &str {
    path.rsplit_once('.').map_or("", |(_, extension)| extension)
}

fn eligible(input: &CloneInput, diagnostics: &mut Vec<DuplicationDiagnostic>) -> bool {
    let ext = extension(&input.path);
    if ext.eq_ignore_ascii_case("vue")
        || ext.eq_ignore_ascii_case("svelte")
        || ext.eq_ignore_ascii_case("astro")
    {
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
    if !(ext.eq_ignore_ascii_case("ts")
        || ext.eq_ignore_ascii_case("tsx")
        || ext.eq_ignore_ascii_case("js")
        || ext.eq_ignore_ascii_case("jsx")
        || ext.eq_ignore_ascii_case("mjs")
        || ext.eq_ignore_ascii_case("cjs"))
    {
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

fn line_span(spans: &[Span], start: usize, length: usize) -> (u32, u32) {
    let first = &spans[start];
    let last = &spans[start + length - 1];
    (first.line, last.end_line.max(last.line))
}

fn fingerprint(tokens: &[u32], id_to_str: &[&str]) -> String {
    let hex = hash_joined_hex(
        tokens.iter().map(|&id| id_to_str[id as usize].as_bytes()),
        b"\0",
    );
    format!("dup:{}", &hex[..16])
}

/// Extend a match to the right while tokens are equal.
#[inline]
fn extend(
    left: &[u32],
    right: &[u32],
    left_start: usize,
    right_start: usize,
    minimum: usize,
) -> usize {
    let mut length = minimum;
    let max_len = (left.len() - left_start).min(right.len() - right_start);
    let left_tail = &left[left_start..left_start + max_len];
    let right_tail = &right[right_start..right_start + max_len];
    while length < max_len && left_tail[length] == right_tail[length] {
        length += 1;
    }
    length
}

fn maximal(matches: &mut Vec<Match>) {
    matches.par_sort_unstable_by(|left, right| {
        left.file
            .cmp(&right.file)
            .then_with(|| left.start.cmp(&right.start))
            .then_with(|| right.length.cmp(&left.length))
    });
    matches.dedup();
    let mut current_file = usize::MAX;
    let mut max_end = 0usize;
    matches.retain(|candidate| {
        if candidate.file != current_file {
            current_file = candidate.file;
            max_end = 0;
        }
        let end = candidate.start + candidate.length;
        if end > max_end {
            max_end = end;
            true
        } else {
            false
        }
    });
}

fn similarity(left: &[u32], right: &[u32]) -> u32 {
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

    let strict = options.mode == Normalization::Strict;
    let lexed: Vec<(&CloneInput, Vec<Span>, Vec<&str>)> = eligible_inputs
        .par_iter()
        .map(|&input| {
            let (spans, slices) = lex_compact(&input.source, strict);
            (input, spans, slices)
        })
        .collect();

    let mut intern: FastMap<&str, u32> = fast_map();
    let mut id_to_str: Vec<&str> = Vec::new();
    let mut id_hashes: Vec<u64> = Vec::new();
    let mut streams: Vec<FileStream> = Vec::with_capacity(lexed.len());
    for (input, spans, slices) in lexed {
        let mut tokens = Vec::with_capacity(slices.len());
        for slice in slices {
            let id = if let Some(&existing) = intern.get(slice) {
                existing
            } else {
                let next = u32::try_from(id_to_str.len()).unwrap_or(u32::MAX);
                intern.insert(slice, next);
                id_to_str.push(slice);
                id_hashes.push(index::token_hash(slice));
                next
            };
            tokens.push(id);
        }
        streams.push(FileStream {
            path: input.path.clone(),
            lines: input.lines,
            tokens,
            spans,
        });
    }

    let total_tokens: u64 = streams
        .iter()
        .map(|stream| u64::try_from(stream.tokens.len()).unwrap_or(0))
        .sum();
    let total_lines: u32 = streams.iter().map(|stream| stream.lines).sum();

    let window = options.min_tokens.max(1);
    let token_slices: Vec<&[u32]> = streams
        .iter()
        .map(|stream| stream.tokens.as_slice())
        .collect();
    let buckets = index::build_buckets(&token_slices, &id_hashes, window);

    let mut matches: Vec<Match> = buckets
        .into_par_iter()
        .flat_map_iter(|occurrences| {
            let capped_len = occurrences.len().min(options.max_instances);
            let capped = &occurrences[..capped_len];
            let mut local = Vec::new();
            for (left_index, &(left_file, left_start)) in capped.iter().enumerate() {
                for &(right_file, right_start) in &capped[(left_index + 1)..] {
                    if left_file == right_file {
                        continue;
                    }
                    let length = extend(
                        &streams[left_file].tokens,
                        &streams[right_file].tokens,
                        left_start,
                        right_start,
                        window,
                    );
                    local.push(Match {
                        file: left_file,
                        start: left_start,
                        length,
                    });
                    local.push(Match {
                        file: right_file,
                        start: right_start,
                        length,
                    });
                }
            }
            local
        })
        .collect();
    maximal(&mut matches);

    // Compute match fingerprints in parallel, then group deterministically.
    let fingerprinted: Vec<(String, Match)> = matches
        .par_iter()
        .map(|&item| {
            let stream = &streams[item.file];
            let slice = &stream.tokens[item.start..item.start + item.length];
            (fingerprint(slice, &id_to_str), item)
        })
        .collect();
    let mut grouped: BTreeMap<String, Vec<Match>> = BTreeMap::new();
    for (id, item) in fingerprinted {
        grouped.entry(id).or_default().push(item);
    }

    let mut groups: Vec<CloneGroup> = Vec::new();
    for (id, instances) in grouped {
        if instances.len() < 2 {
            continue;
        }
        let token_len = instances[0].length;
        let mut records: Vec<CloneInstance> = instances
            .iter()
            .map(|item| {
                let stream = &streams[item.file];
                let (start_line, end_line) = line_span(&stream.spans, item.start, item.length);
                let start = stream.spans[item.start].start;
                let end = stream.spans[item.start + item.length - 1].end;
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
        if lines < options.min_lines || token_len < options.min_tokens {
            continue;
        }
        groups.push(CloneGroup {
            id,
            lines,
            tokens: token_len,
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
    let mut stream_by_path: FastMap<&str, usize> = fast_map_with_capacity(streams.len());
    for (idx, stream) in streams.iter().enumerate() {
        stream_by_path.insert(stream.path.as_str(), idx);
    }
    let slices: Vec<&[u32]> = groups
        .iter()
        .map(|group| group_slice(group, streams, &stream_by_path))
        .collect();
    let mut merged: Vec<CloneGroup> = Vec::new();
    let mut consumed = vec![false; groups.len()];
    for left in 0..groups.len() {
        if consumed[left] {
            continue;
        }
        let mut group = groups[left].clone();
        let left_slice = slices[left];
        for right in (left + 1)..groups.len() {
            if consumed[right] {
                continue;
            }
            let right_slice = slices[right];
            if left_slice.is_empty() || right_slice.is_empty() {
                continue;
            }
            let length_delta = left_slice.len().abs_diff(right_slice.len());
            if length_delta * 10 > left_slice.len().max(right_slice.len()) {
                continue;
            }
            if similarity(left_slice, right_slice) >= 9_000 {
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

fn group_slice<'a>(
    group: &CloneGroup,
    streams: &'a [FileStream],
    stream_by_path: &FastMap<&str, usize>,
) -> &'a [u32] {
    let Some(first) = group.instances.first() else {
        return &[];
    };
    let Some(&stream_idx) = stream_by_path.get(first.file.as_str()) else {
        return &[];
    };
    let stream = &streams[stream_idx];
    // Spans are strictly ordered by byte offset inside a file.
    let start = stream
        .spans
        .binary_search_by_key(&first.start, |span| span.start)
        .ok();
    let end = stream
        .spans
        .binary_search_by_key(&first.end, |span| span.end)
        .ok();
    match (start, end) {
        (Some(start), Some(end)) if end >= start => &stream.tokens[start..=end],
        _ => &[],
    }
}
