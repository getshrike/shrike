use std::collections::{BTreeSet, HashMap, HashSet};

use shrike_core::{DEFAULT_REPORT_SCHEMA_VERSION, Diagnostic};
use shrike_graph::GraphSnapshot;

use crate::attribute::{DeltaIndex, attribute, comparability};
use crate::cascade::{cascade_closure, partition_with_symbols};
use crate::types::{Cascade, CommitRef, DeltaItem, DeltaReport, HeadRef, Incomparable};

/// Compare two snapshots. Comparability failures produce a report with
/// `incomparable` set and no deletion claims.
#[must_use]
pub fn compute_delta(
    base: &GraphSnapshot,
    head: &GraphSnapshot,
    base_ref: Option<String>,
    base_commit: String,
    head_commit: String,
    dirty: bool,
) -> DeltaReport {
    let mut diagnostics = Vec::new();
    let incomparable = comparability(base, head);
    if let Some(reason) = &incomparable {
        diagnostics.push(Diagnostic::warning(
            shrike_core::DiagnosticCategory::Other,
            true,
            "incomparable",
            reason.clone(),
        ));
        return DeltaReport {
            schema_version: DEFAULT_REPORT_SCHEMA_VERSION.to_string(),
            base: CommitRef {
                r#ref: base_ref,
                commit: base_commit,
            },
            head: HeadRef {
                commit: head_commit,
                dirty,
            },
            newly_dead: Vec::new(),
            newly_dead_files: Vec::new(),
            cascade: Cascade {
                symbols: 0,
                files: 0,
                lines: 0,
            },
            batches: Vec::new(),
            incomparable: Some(Incomparable {
                reason: reason.clone(),
                base: base.graph_hash.clone(),
                head: head.graph_hash.clone(),
            }),
            diagnostics,
        };
    }

    let base_live: HashSet<&str> = base.live.iter().map(String::as_str).collect();
    let head_live: HashSet<&str> = head.live.iter().map(String::as_str).collect();
    let base_symbols: HashMap<&str, &shrike_graph::SymbolRecord> = base
        .symbols
        .iter()
        .map(|symbol| (symbol.key.as_str(), symbol))
        .collect();
    let head_symbols: HashMap<&str, &shrike_graph::SymbolRecord> = head
        .symbols
        .iter()
        .map(|symbol| (symbol.key.as_str(), symbol))
        .collect();
    let base_witnesses: HashMap<&str, &[String]> = base
        .witnesses
        .iter()
        .map(|witness| (witness.symbol.as_str(), witness.path.as_slice()))
        .collect();
    let head_edges: HashSet<(&str, &str, &str)> = head
        .edges
        .iter()
        .map(|edge| {
            (
                edge.source.as_str(),
                edge.target.as_str(),
                edge.kind.as_str(),
            )
        })
        .collect();
    let mut base_edges_by_pair: HashMap<(&str, &str), Vec<&str>> = HashMap::new();
    for edge in &base.edges {
        base_edges_by_pair
            .entry((edge.source.as_str(), edge.target.as_str()))
            .or_default()
            .push(edge.kind.as_str());
    }
    for kinds in base_edges_by_pair.values_mut() {
        if kinds.len() > 1 {
            kinds.sort_unstable();
            kinds.dedup();
        }
    }
    let base_files: HashMap<&str, &str> = base
        .files
        .iter()
        .map(|file| (file.path.as_str(), file.content_hash.as_str()))
        .collect();
    let head_files: HashMap<&str, &str> = head
        .files
        .iter()
        .map(|file| (file.path.as_str(), file.content_hash.as_str()))
        .collect();
    let base_route_entry_files: HashSet<&str> = base
        .entries
        .iter()
        .filter(|entry| entry.route.is_some())
        .filter_map(|entry| {
            base_symbols
                .get(entry.symbol.as_str())
                .map(|symbol| symbol.file.as_str())
        })
        .collect();
    let index = DeltaIndex {
        base_edges_by_pair,
        head_edges,
        base_symbols,
        head_symbols,
        base_files,
        head_files,
        base_route_entry_files,
    };

    let mut items = Vec::new();
    let head_candidates: HashSet<&str> = head.candidates.iter().map(String::as_str).collect();
    for symbol in &head.symbols {
        if head_live.contains(symbol.key.as_str()) {
            continue;
        }
        if !head_candidates.contains(symbol.key.as_str()) {
            continue;
        }
        let Some(base_symbol) = index.base_symbols.get(symbol.key.as_str()) else {
            continue;
        };
        if !base_live.contains(symbol.key.as_str()) {
            continue;
        }
        let witness: Vec<String> = base_witnesses
            .get(symbol.key.as_str())
            .map(|path| path.to_vec())
            .unwrap_or_default();
        let (trigger, confidence) = attribute(&witness, &index);
        let _ = base_symbol;
        items.push(DeltaItem {
            symbol: symbol.key.clone(),
            kind: symbol.kind.clone(),
            file: symbol.file.clone(),
            last_witness: witness,
            trigger,
            confidence,
            estimated_lines: symbol.lines,
        });
    }
    items.sort_by(|a, b| a.file.cmp(&b.file).then_with(|| a.symbol.cmp(&b.symbol)));

    let delta_symbols: BTreeSet<String> = items.iter().map(|item| item.symbol.clone()).collect();
    let cascade_set = cascade_closure(head, &delta_symbols);
    let mut cascade_files: HashSet<&str> = HashSet::new();
    let mut cascade_lines = 0_u32;
    for key in &cascade_set {
        if let Some(symbol) = index.head_symbols.get(key.as_str()) {
            cascade_files.insert(symbol.file.as_str());
            cascade_lines += symbol.lines;
        }
    }
    let cascade = Cascade {
        symbols: cascade_set.len(),
        files: cascade_files.len(),
        lines: cascade_lines,
    };

    let delta_symbol_set: HashSet<&str> = items.iter().map(|item| item.symbol.as_str()).collect();
    let mut files_with_delta: HashSet<&str> = HashSet::new();
    let mut files_with_live: HashSet<&str> = HashSet::new();
    for symbol in &head.symbols {
        let key = symbol.key.as_str();
        if delta_symbol_set.contains(key) {
            files_with_delta.insert(symbol.file.as_str());
        }
        if head_live.contains(key) {
            files_with_live.insert(symbol.file.as_str());
        }
    }
    let newly_dead_files: Vec<String> = head
        .files
        .iter()
        .filter(|file| {
            let path = file.path.as_str();
            files_with_delta.contains(path) && !files_with_live.contains(path)
        })
        .map(|file| file.path.clone())
        .collect();

    let batches = partition_with_symbols(head, &cascade_set, &index.head_symbols);

    DeltaReport {
        schema_version: DEFAULT_REPORT_SCHEMA_VERSION.to_string(),
        base: CommitRef {
            r#ref: base_ref,
            commit: base_commit,
        },
        head: HeadRef {
            commit: head_commit,
            dirty,
        },
        newly_dead: items,
        newly_dead_files,
        cascade,
        batches,
        incomparable: None,
        diagnostics,
    }
}
