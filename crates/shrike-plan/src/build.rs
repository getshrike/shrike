use std::collections::{BTreeMap, BTreeSet};

use shrike_core::{DEFAULT_REPORT_SCHEMA_VERSION, EngineConfig, hash_json, short_hash};
use shrike_delta::DeltaReport;
use shrike_graph::GraphSnapshot;

use crate::types::{BlockedItem, DeletionPlan, PlanBatch, PlanPolicy, PlanTotals};

#[must_use]
pub fn build_plan(
    snapshot: &GraphSnapshot,
    delta: &DeltaReport,
    config: &EngineConfig,
) -> DeletionPlan {
    let mut blocked: Vec<BlockedItem> = snapshot
        .proofs
        .iter()
        .filter(|proof| proof.reason.contains("public API") || proof.reason.contains("generated"))
        .map(|proof| BlockedItem {
            symbol: proof.symbol.clone(),
            reason: proof.reason.clone(),
        })
        .collect();
    blocked.sort_by(|a, b| a.symbol.cmp(&b.symbol));
    blocked.dedup_by(|a, b| a.symbol == b.symbol);

    let mut selected: BTreeSet<String> = delta
        .newly_dead
        .iter()
        .map(|item| item.symbol.clone())
        .collect();
    // Include cascade candidates that are reachable only through the delta.
    let delta_symbols: BTreeSet<String> = selected.clone();
    let mut reverse: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for edge in &snapshot.edges {
        reverse.entry(&edge.target).or_default().push(&edge.source);
    }
    let candidates: BTreeSet<&str> = snapshot.candidates.iter().map(String::as_str).collect();
    let by_key: BTreeMap<&str, &shrike_graph::SymbolRecord> = snapshot
        .symbols
        .iter()
        .map(|symbol| (symbol.key.as_str(), symbol))
        .collect();
    let mut queue: Vec<String> = delta_symbols.iter().cloned().collect();
    while let Some(symbol) = queue.pop() {
        if let Some(dependents) = reverse.get(symbol.as_str()) {
            for dependent in dependents {
                if candidates.contains(dependent) && selected.insert((*dependent).to_string()) {
                    queue.push((*dependent).to_string());
                }
            }
        }
    }

    let groups = shrike_graph::deletion_groups(snapshot, &selected);
    let mut units: Vec<(String, Vec<String>, Vec<String>)> = groups
        .into_iter()
        .filter_map(|group| {
            let mut symbols: Vec<String> = group
                .into_iter()
                .filter(|key| by_key.contains_key(key.as_str()))
                .collect();
            if symbols.is_empty() {
                return None;
            }
            symbols.sort();
            let mut files: Vec<String> = symbols
                .iter()
                .filter_map(|key| by_key.get(key.as_str()).copied())
                .map(|symbol| symbol.file.clone())
                .collect();
            files.sort();
            files.dedup();
            Some((files.first().cloned().unwrap_or_default(), symbols, files))
        })
        .collect();
    units.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.1.cmp(&right.1)));

    let max_symbols = config.batch_policy.max_symbols.max(1) as usize;
    let max_files = config.batch_policy.max_files.max(1) as usize;
    let mut groups: Vec<(Vec<String>, Vec<String>, u32)> = Vec::new();
    let mut current_symbols: Vec<String> = Vec::new();
    let mut current_files: Vec<String> = Vec::new();
    let flush = |symbols: &mut Vec<String>,
                 files: &mut Vec<String>,
                 groups: &mut Vec<(Vec<String>, Vec<String>, u32)>| {
        if symbols.is_empty() {
            return;
        }
        symbols.sort();
        symbols.dedup();
        files.sort();
        files.dedup();
        let lines: u32 = symbols
            .iter()
            .filter_map(|key| by_key.get(key.as_str()).copied())
            .map(|symbol| symbol.lines)
            .sum();
        groups.push((std::mem::take(symbols), std::mem::take(files), lines));
    };
    for (_sort, symbols, files) in units {
        let new_files = files
            .iter()
            .filter(|file| !current_files.contains(*file))
            .count();
        if !current_symbols.is_empty()
            && (current_symbols.len() + symbols.len() > max_symbols
                || current_files.len() + new_files > max_files)
        {
            flush(&mut current_symbols, &mut current_files, &mut groups);
        }
        current_symbols.extend(symbols);
        for file in files {
            if !current_files.contains(&file) {
                current_files.push(file);
            }
        }
    }
    flush(&mut current_symbols, &mut current_files, &mut groups);

    // The plan seed is content-addressed before any id is minted, so a batch
    // id cannot depend on list position. Sorted symbols are the batch identity.
    let delta_hash = delta.hash();
    // `selected` is a BTreeSet, so the seed does not inherit the input order
    // of the delta items. The wire `delta_hash` is kept as plan metadata.
    let seed = hash_json(&(&selected, &groups, &blocked, &config.config_hash()));
    let plan_id = format!("plan_{}", short_hash(&seed));
    let mut batches: Vec<PlanBatch> = groups
        .into_iter()
        .map(|(symbols, files, lines)| PlanBatch {
            id: format!(
                "batch_{}",
                short_hash(&hash_json(&(plan_id.clone(), &symbols)))
            ),
            symbols,
            files,
            lines,
            patch: String::new(),
        })
        .collect();
    batches.sort_by(|left, right| left.id.cmp(&right.id));

    let total_symbols: usize = batches.iter().map(|batch| batch.symbols.len()).sum();
    let total_files: usize = batches
        .iter()
        .flat_map(|batch| batch.files.iter())
        .collect::<BTreeSet<_>>()
        .len();
    let total_lines: u32 = batches.iter().map(|batch| batch.lines).sum();
    DeletionPlan {
        schema_version: DEFAULT_REPORT_SCHEMA_VERSION.to_string(),
        id: plan_id,
        base: delta.base.clone(),
        head: delta.head.clone(),
        delta_hash,
        totals: PlanTotals {
            symbols: total_symbols,
            files: total_files,
            lines: total_lines,
        },
        batches,
        blocked,
        policy: PlanPolicy {
            entry_policy: match config.entry_policy {
                shrike_core::EntryPolicy::Local => "local".to_string(),
                shrike_core::EntryPolicy::Production => "production".to_string(),
            },
            max_symbols: config.batch_policy.max_symbols,
            max_files: config.batch_policy.max_files,
            allow_oversized: config.batch_policy.allow_oversized,
        },
        diagnostics: delta.diagnostics.clone(),
    }
}
