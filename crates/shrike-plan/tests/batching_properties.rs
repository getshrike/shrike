//! Exhaustive property checks for deletion batching.
//!
//! The historical failure was a declaration and its barrel specifier landing in
//! different batches: the first batch deleted the declaration while the live
//! barrel still named it. This harness enumerates every subset of a small graph
//! with three declarations, their three re-exports, and two unrelated symbols,
//! so the grouping rule is checked for all 256 inputs rather than one layout.

use std::collections::{BTreeSet, HashMap};

use shrike_core::{
    BatchPolicy, DEFAULT_REPORT_SCHEMA_VERSION, EngineConfig, PROTOCOL_VERSION, Span,
};
use shrike_delta::{Cascade, CommitRef, DeltaItem, DeltaReport, HeadRef, Trigger};
use shrike_graph::{EdgeRecord, GraphSnapshot, SymbolRecord, deletion_groups};
use shrike_plan::build_plan;

const DECLS: [&str; 3] = ["d0", "d1", "d2"];
const UNRELATED: [&str; 2] = ["u0", "u1"];

fn symbol(file: &str, name: &str, kind: &str) -> SymbolRecord {
    SymbolRecord {
        key: format!("{file}#{name}"),
        name: name.to_string(),
        kind: kind.to_string(),
        file: file.to_string(),
        span: Span::new(0, 1, 1, 1),
        declarator_span: None,
        exported: true,
        entry: false,
        public_api: false,
        generated: false,
        type_only: false,
        lines: 1,
        pure_initializer: false,
        module_only_trivial_refs: false,
    }
}

fn re_export(name: &str) -> EdgeRecord {
    EdgeRecord {
        source: format!("lib/index.ts#{name}"),
        target: format!("lib/a.ts#{name}"),
        kind: "re-export".to_string(),
        certainty: "certain".to_string(),
        file: "lib/index.ts".to_string(),
        span: Span::new(0, 1, 1, 1),
    }
}

fn all_symbols() -> Vec<SymbolRecord> {
    let mut symbols = Vec::new();
    for name in DECLS {
        symbols.push(symbol("lib/a.ts", name, "function"));
        symbols.push(symbol("lib/index.ts", name, "re-export"));
    }
    for name in UNRELATED {
        symbols.push(symbol("lib/b.ts", name, "function"));
    }
    symbols
}

fn snapshot_with_edges(symbols: Vec<SymbolRecord>, edges: Vec<EdgeRecord>) -> GraphSnapshot {
    GraphSnapshot {
        schema_version: DEFAULT_REPORT_SCHEMA_VERSION.to_string(),
        protocol_version: PROTOCOL_VERSION.to_string(),
        tool_version: "test".to_string(),
        config_hash: "config".to_string(),
        resolver_hash: "resolver".to_string(),
        files: Vec::new(),
        symbols,
        modules: Vec::new(),
        entries: Vec::new(),
        edges,
        sccs: Vec::new(),
        live: Vec::new(),
        candidates: Vec::new(),
        unused_files: Vec::new(),
        internal_only: Vec::new(),
        witnesses: Vec::new(),
        proofs: Vec::new(),
        unknowns: Vec::new(),
        diagnostics: Vec::new(),
        graph_hash: "graph".to_string(),
    }
}

fn snapshot(symbols: Vec<SymbolRecord>) -> GraphSnapshot {
    snapshot_with_edges(symbols, DECLS.iter().map(|name| re_export(name)).collect())
}

fn item(record: &SymbolRecord) -> DeltaItem {
    DeltaItem {
        symbol: record.key.clone(),
        kind: record.kind.clone(),
        file: record.file.clone(),
        last_witness: Vec::new(),
        trigger: Trigger {
            file: record.file.clone(),
            kind: "reference".to_string(),
            change: "removed".to_string(),
            certainty: "certain".to_string(),
        },
        confidence: "certain".to_string(),
        estimated_lines: record.lines,
    }
}

fn delta(selected: &[&SymbolRecord]) -> DeltaReport {
    DeltaReport {
        schema_version: DEFAULT_REPORT_SCHEMA_VERSION.to_string(),
        base: CommitRef {
            r#ref: None,
            commit: "a".to_string(),
        },
        head: HeadRef {
            commit: "b".to_string(),
            dirty: false,
        },
        newly_dead: selected.iter().map(|record| item(record)).collect(),
        newly_dead_files: Vec::new(),
        cascade: Cascade {
            symbols: 0,
            files: 0,
            lines: 0,
        },
        batches: Vec::new(),
        incomparable: None,
        diagnostics: Vec::new(),
    }
}

fn selected(mask: u16, symbols: &[SymbolRecord]) -> BTreeSet<String> {
    symbols
        .iter()
        .enumerate()
        .filter(|(index, _)| mask & (1 << index) != 0)
        .map(|(_, symbol)| symbol.key.clone())
        .collect()
}

#[test]
fn every_subset_keeps_declarations_with_their_barrel_specifiers() {
    let symbols = all_symbols();
    let config = EngineConfig::default();
    for mask in 0..(1 << symbols.len()) {
        let chosen = selected(mask, &symbols);
        let chosen_symbols: Vec<&SymbolRecord> = symbols
            .iter()
            .filter(|symbol| chosen.contains(&symbol.key))
            .collect();
        let snapshot = snapshot(symbols.clone());
        let plan = build_plan(&snapshot, &delta(&chosen_symbols), &config);

        let mut seen: HashMap<&str, usize> = HashMap::new();
        for (index, batch) in plan.batches.iter().enumerate() {
            for key in &batch.symbols {
                let previous = seen.insert(key.as_str(), index);
                assert!(
                    previous.is_none(),
                    "mask {mask:#011b}: {key} appears in more than one batch"
                );
            }
        }
        assert_eq!(
            seen.len(),
            chosen.len(),
            "mask {mask:#011b}: plan does not cover every selected symbol, seen={seen:?}"
        );
        for key in &chosen {
            assert!(
                seen.contains_key(key.as_str()),
                "mask {mask:#011b}: selected {key} is missing from the plan"
            );
        }
        for name in DECLS {
            let declaration = format!("lib/a.ts#{name}");
            let alias = format!("lib/index.ts#{name}");
            if chosen.contains(&declaration) && chosen.contains(&alias) {
                assert_eq!(
                    seen.get(declaration.as_str()),
                    seen.get(alias.as_str()),
                    "mask {mask:#011b}: {declaration} and its specifier {alias} split batches"
                );
            }
        }
    }
}

#[test]
fn every_subset_has_an_order_independent_plan() {
    let mut symbols = all_symbols();
    let config = EngineConfig::default();
    for mask in 0..(1 << symbols.len()) {
        let chosen = selected(mask, &symbols);
        let chosen_symbols: Vec<&SymbolRecord> = symbols
            .iter()
            .filter(|symbol| chosen.contains(&symbol.key))
            .collect();
        let forward = build_plan(&snapshot(symbols.clone()), &delta(&chosen_symbols), &config);

        symbols.reverse();
        let chosen_symbols: Vec<&SymbolRecord> = symbols
            .iter()
            .filter(|symbol| chosen.contains(&symbol.key))
            .collect();
        let reversed = build_plan(&snapshot(symbols.clone()), &delta(&chosen_symbols), &config);
        symbols.reverse();

        assert_eq!(
            forward.id, reversed.id,
            "mask {mask:#011b}: plan id depends on input order"
        );
        assert_eq!(
            serde_json::to_value(&forward.batches).expect("forward batches"),
            serde_json::to_value(&reversed.batches).expect("reversed batches"),
            "mask {mask:#011b}: batches depend on input order"
        );
    }
}

fn symbol_counts(files: &[(&str, usize)]) -> Vec<SymbolRecord> {
    files
        .iter()
        .flat_map(|(file, count)| {
            (0..*count).map(move |index| symbol(file, &format!("s{index}"), "function"))
        })
        .collect()
}

/// The capacity contract is not "every batch fits the caps". A deletion group
/// is indivisible: splitting it could delete a declaration while its barrel
/// specifier waits in another batch. The contract is that only an indivisible
/// group may exceed a cap, and then it is alone in its batch.
#[test]
fn every_batch_fits_capacity_or_is_one_indivisible_group() {
    let symbols = symbol_counts(&[("lib/a.ts", 3), ("lib/b.ts", 2), ("lib/c.ts", 1)]);
    let mut config = EngineConfig::default();
    config.batch_policy = BatchPolicy {
        max_symbols: 2,
        max_files: 1,
        ..config.batch_policy
    };
    for mask in 0..(1 << symbols.len()) {
        let chosen = selected(mask, &symbols);
        let chosen_symbols: Vec<&SymbolRecord> = symbols
            .iter()
            .filter(|symbol| chosen.contains(&symbol.key))
            .collect();
        let snapshot = snapshot(symbols.clone());
        let plan = build_plan(&snapshot, &delta(&chosen_symbols), &config);
        let groups = deletion_groups(&snapshot, &chosen);
        for batch in &plan.batches {
            let files: BTreeSet<&str> = batch.files.iter().map(String::as_str).collect();
            if batch.symbols.len() <= 2 && files.len() <= 1 {
                continue;
            }
            let batch_set: BTreeSet<&str> = batch.symbols.iter().map(String::as_str).collect();
            assert!(
                groups.iter().any(|group| {
                    group.iter().map(String::as_str).collect::<BTreeSet<_>>() == batch_set
                }),
                "mask {mask:#08b}: an over-capacity batch is not one indivisible group: {batch:?}"
            );
        }
    }
}

#[test]
fn every_file_is_counted_once_toward_the_file_budget() {
    for file_count in 1..=5 {
        for per_file in 1..=6 {
            let symbols: Vec<SymbolRecord> = (0..file_count)
                .flat_map(|file| {
                    (0..per_file).map(move |index| {
                        symbol(&format!("lib/f{file}.ts"), &format!("s{index}"), "function")
                    })
                })
                .collect();
            let snapshot = snapshot(symbols.clone());
            let chosen_symbols: Vec<&SymbolRecord> = symbols.iter().collect();
            let mut config = EngineConfig::default();
            config.batch_policy = BatchPolicy {
                max_symbols: 50,
                max_files: 1,
                ..config.batch_policy
            };
            let plan = build_plan(&snapshot, &delta(&chosen_symbols), &config);
            assert_eq!(
                plan.batches.len(),
                file_count,
                "file_count {file_count}, per_file {per_file}: a repeated file consumed the budget"
            );
            for batch in &plan.batches {
                assert_eq!(batch.files.len(), 1);
                assert_eq!(batch.symbols.len(), per_file);
            }
        }
    }
}

#[test]
fn every_barrel_unit_keeps_only_its_own_target() {
    for target_count in 1..=8 {
        let mut symbols = Vec::new();
        let mut edges = Vec::new();
        for index in 0..target_count {
            let target_file = format!("lib/t{index}.ts");
            let alias = format!("a{index}");
            // Each target group is larger than half the symbol cap, so two
            // unrelated barrel targets cannot share a batch by capacity.
            for symbol_index in 0..30 {
                symbols.push(symbol(
                    &target_file,
                    &format!("s{symbol_index}"),
                    "function",
                ));
            }
            symbols.push(symbol("lib/index.ts", &alias, "re-export"));
            edges.push(EdgeRecord {
                source: format!("lib/index.ts#{alias}"),
                target: format!("{target_file}#s0"),
                kind: "re-export".to_string(),
                certainty: "certain".to_string(),
                file: "lib/index.ts".to_string(),
                span: Span::new(0, 1, 1, 1),
            });
        }
        let snapshot = snapshot_with_edges(symbols.clone(), edges);
        let chosen_symbols: Vec<&SymbolRecord> = symbols.iter().collect();
        let mut config = EngineConfig::default();
        config.batch_policy = BatchPolicy {
            max_symbols: 40,
            max_files: 8,
            ..config.batch_policy
        };
        let plan = build_plan(&snapshot, &delta(&chosen_symbols), &config);
        assert_eq!(
            plan.batches.len(),
            target_count,
            "targets {target_count}: one barrel merged unrelated targets"
        );
        for index in 0..target_count {
            let alias = format!("lib/index.ts#a{index}");
            let target = format!("lib/t{index}.ts#s0");
            let batch = plan
                .batches
                .iter()
                .find(|batch| batch.symbols.contains(&alias))
                .unwrap_or_else(|| panic!("targets {target_count}: alias {alias} not planned"));
            assert!(batch.symbols.contains(&target));
            for other in (0..target_count).filter(|other| *other != index) {
                assert!(
                    !batch.symbols.contains(&format!("lib/index.ts#a{other}")),
                    "targets {target_count}: alias {index} merged with alias {other}"
                );
                assert!(
                    !batch.symbols.contains(&format!("lib/t{other}.ts#s0")),
                    "targets {target_count}: target {index} merged with target {other}"
                );
            }
        }
    }
}

/// Four indivisible groups of 3, 3, 2, and 2 symbols with `maxSymbols: 5`
/// admit a two-batch partition (`3+2` twice), but the file-order greedy packer
/// emits three (`3`, `3+2`, `2`). This pins the documented limit: the planner
/// promises coverage, non-splitting, and capacity except for one group, not a
/// minimal batch count. Replace this pin with an optimality proof if the packer
/// changes.
#[test]
fn file_order_packing_is_not_minimal() {
    let symbols = symbol_counts(&[
        ("lib/a.ts", 3),
        ("lib/b.ts", 3),
        ("lib/c.ts", 2),
        ("lib/d.ts", 2),
    ]);
    let mut config = EngineConfig::default();
    config.batch_policy = BatchPolicy {
        max_symbols: 5,
        max_files: 10,
        ..config.batch_policy
    };
    let snapshot = snapshot(symbols.clone());
    let chosen: Vec<&SymbolRecord> = symbols.iter().collect();
    let plan = build_plan(&snapshot, &delta(&chosen), &config);
    assert_eq!(plan.totals.symbols, 10);
    let lower_bound = 10_usize.div_ceil(5);
    assert_eq!(lower_bound, 2);
    assert_eq!(
        plan.batches.len(),
        3,
        "greedy packing changed; update the plan-optimality invariant and counterexample log"
    );
    assert!(
        plan.batches.len() > lower_bound,
        "the counterexample no longer shows a non-minimal plan"
    );
}

/// A dead file importing a dead export of a still-live file is one closure:
/// deleting the export in an earlier batch would break the importer's
/// remaining references and fail every intermediate check.
#[test]
fn dead_importer_and_importee_share_a_group() {
    let symbols = vec![
        symbol("src/dead-file.ts", "deadFn", "function"),
        symbol("src/live.ts", "helper", "function"),
        symbol("src/live.ts", "liveFn", "function"),
        symbol("src/other.ts", "unrelated", "function"),
    ];
    let edges = vec![EdgeRecord {
        source: "src/dead-file.ts#deadFn".to_string(),
        target: "src/live.ts#helper".to_string(),
        kind: "import".to_string(),
        certainty: "certain".to_string(),
        file: "src/dead-file.ts".to_string(),
        span: Span::new(0, 1, 1, 1),
    }];
    let snapshot = snapshot_with_edges(symbols.clone(), edges);
    let chosen: BTreeSet<String> = [
        "src/dead-file.ts#deadFn",
        "src/live.ts#helper",
        "src/other.ts#unrelated",
    ]
    .into_iter()
    .map(str::to_string)
    .collect();
    let groups = deletion_groups(&snapshot, &chosen);
    assert!(
        groups
            .iter()
            .any(|group| group.contains("src/dead-file.ts#deadFn")
                && group.contains("src/live.ts#helper")),
        "importer and importee must group together: {groups:?}"
    );
    assert!(
        groups
            .iter()
            .all(|group| !group.contains("src/live.ts#liveFn")),
        "an unselected live symbol never joins a group: {groups:?}"
    );

    let chosen_symbols: Vec<&SymbolRecord> = symbols
        .iter()
        .filter(|symbol| chosen.contains(&symbol.key))
        .collect();
    let mut config = EngineConfig::default();
    config.batch_policy = BatchPolicy {
        max_symbols: 2,
        max_files: 10,
        ..config.batch_policy
    };
    let plan = build_plan(&snapshot, &delta(&chosen_symbols), &config);
    let batch = plan
        .batches
        .iter()
        .find(|batch| {
            batch
                .symbols
                .iter()
                .any(|key| key == "src/dead-file.ts#deadFn")
        })
        .expect("dead importer is planned");
    assert!(
        batch.symbols.iter().any(|key| key == "src/live.ts#helper"),
        "importer and importee must share a batch: {batch:?}"
    );
    assert!(
        !batch
            .symbols
            .iter()
            .any(|key| key == "src/other.ts#unrelated"),
        "an unrelated symbol stays in its own batch: {batch:?}"
    );
}
