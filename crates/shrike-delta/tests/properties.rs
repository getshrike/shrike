//! Property tests for whole-graph delta semantics.
//!
//! These cases encode the invariants that make a delta safe to act on: an
//! unchanged graph reports nothing, a removed use reports the dependent, a
//! revert does not keep claiming the dependent, and an incomparable pair fails
//! closed instead of inventing deletions.

use std::collections::BTreeSet;

use shrike_core::{PROTOCOL_VERSION, Span, TOOL_VERSION};
use shrike_delta::compute_delta;
use shrike_graph::{
    EdgeRecord, EntryRecord, FileRecord, GraphSnapshot, SymbolRecord, WitnessRecord,
    rehash_snapshot,
};
use shrike_syntax::ParseStatus;

const USED: &str = "lib.ts#used";
const MAIN: &str = "app.ts#main";

fn file(path: &str, hash: &str, lines: u32) -> FileRecord {
    FileRecord {
        path: path.to_string(),
        content_hash: hash.to_string(),
        module_kind: "esm".to_string(),
        parse_status: ParseStatus::Ok,
        generated: false,
        package: None,
        public_api: false,
        lines,
        dead_branches: Vec::new(),
    }
}

fn symbol(key: &str, file: &str, lines: u32) -> SymbolRecord {
    SymbolRecord {
        key: key.to_string(),
        name: key.split('#').nth(1).unwrap_or(key).to_string(),
        kind: "function".to_string(),
        file: file.to_string(),
        span: Span::default(),
        declarator_span: None,
        exported: true,
        entry: key == MAIN,
        public_api: false,
        generated: false,
        type_only: false,
        lines,
        pure_initializer: false,
        module_only_trivial_refs: false,
    }
}

fn snapshot(
    live: &[&str],
    candidates: &[&str],
    edges: &[(&str, &str)],
    witness: Option<&[&str]>,
) -> GraphSnapshot {
    let mut snapshot = GraphSnapshot {
        schema_version: shrike_core::SNAPSHOT_SCHEMA_VERSION.to_string(),
        protocol_version: PROTOCOL_VERSION.to_string(),
        tool_version: TOOL_VERSION.to_string(),
        config_hash: "blake3:config".to_string(),
        resolver_hash: "blake3:resolver".to_string(),
        files: vec![
            file("app.ts", "blake3:app", 10),
            file("lib.ts", "blake3:lib", 20),
        ],
        symbols: vec![symbol(MAIN, "app.ts", 10), symbol(USED, "lib.ts", 20)],
        modules: Vec::new(),
        entries: vec![EntryRecord {
            symbol: MAIN.to_string(),
            framework: "next".to_string(),
            kind: "page".to_string(),
            route: Some("/".to_string()),
            runtime: "server".to_string(),
            certainty: "certain".to_string(),
        }],
        edges: edges
            .iter()
            .map(|(source, target)| EdgeRecord {
                source: (*source).to_string(),
                target: (*target).to_string(),
                kind: "import".to_string(),
                certainty: "certain".to_string(),
                file: source.split('#').next().unwrap_or(source).to_string(),
                span: Span::default(),
            })
            .collect(),
        sccs: Vec::new(),
        live: live.iter().map(|value| (*value).to_string()).collect(),
        candidates: candidates
            .iter()
            .map(|value| (*value).to_string())
            .collect(),
        unused_files: Vec::new(),
        internal_only: Vec::new(),
        witnesses: witness
            .map(|path| {
                vec![WitnessRecord {
                    symbol: USED.to_string(),
                    path: path.iter().map(|value| (*value).to_string()).collect(),
                }]
            })
            .unwrap_or_default(),
        proofs: Vec::new(),
        unknowns: Vec::new(),
        diagnostics: Vec::new(),
        graph_hash: String::new(),
    };
    rehash_snapshot(&mut snapshot);
    snapshot
}

fn base() -> GraphSnapshot {
    snapshot(&[MAIN, USED], &[], &[(MAIN, USED)], Some(&[MAIN, USED]))
}

fn head_without_use() -> GraphSnapshot {
    snapshot(&[MAIN], &[USED], &[], None)
}

fn delta(base: &GraphSnapshot, head: &GraphSnapshot) -> shrike_delta::DeltaReport {
    compute_delta(
        base,
        head,
        Some("main".to_string()),
        "base-commit".to_string(),
        "head-commit".to_string(),
        false,
    )
}

struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(
            seed.wrapping_mul(0x9E37_79B9_7F4A_7C15)
                .wrapping_add(0xBF58_476D_1CE4_E5B9),
        )
    }

    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        self.0
    }

    fn below(&mut self, bound: usize) -> usize {
        (self.next() >> 33) as usize % bound
    }
}

/// Build an arbitrary, self-consistent snapshot for the fixed-point property.
fn generated_snapshot(rng: &mut Rng) -> GraphSnapshot {
    let file_count = 1 + rng.below(4);
    let files: Vec<String> = (0..file_count)
        .map(|index| format!("src/f{index}.ts"))
        .collect();
    let symbol_count = 2 + rng.below(7);
    let mut symbols = Vec::new();
    let mut keys = Vec::new();
    for index in 0..symbol_count {
        let path = files[rng.below(files.len())].clone();
        let key = format!("{path}#s{index}");
        keys.push(key.clone());
        symbols.push(symbol(&key, &path, 1 + rng.below(20) as u32));
    }

    let mut pairs = BTreeSet::new();
    let mut edges = Vec::new();
    for _ in 0..rng.below(symbol_count * 2 + 1) {
        let source = keys[rng.below(keys.len())].clone();
        let target = keys[rng.below(keys.len())].clone();
        if source == target || !pairs.insert((source.clone(), target.clone())) {
            continue;
        }
        let file = source.split('#').next().unwrap_or(&source).to_string();
        edges.push(EdgeRecord {
            source,
            target,
            kind: if rng.below(2) == 0 {
                "import".to_string()
            } else {
                "reference".to_string()
            },
            certainty: "certain".to_string(),
            file,
            span: Span::default(),
        });
    }

    let mut live = Vec::new();
    let mut candidates = Vec::new();
    let mut witnesses = Vec::new();
    for (index, key) in keys.iter().enumerate() {
        // The first symbol is always live and the last is always a candidate,
        // so a self-delta has real work to do if the fixed-point logic breaks.
        if index == keys.len() - 1 || (index > 0 && rng.below(4) == 0) {
            candidates.push(key.clone());
        } else {
            live.push(key.clone());
            witnesses.push(WitnessRecord {
                symbol: key.clone(),
                path: vec![key.clone()],
            });
        }
    }

    let mut snapshot = GraphSnapshot {
        schema_version: shrike_core::SNAPSHOT_SCHEMA_VERSION.to_string(),
        protocol_version: PROTOCOL_VERSION.to_string(),
        tool_version: TOOL_VERSION.to_string(),
        config_hash: "blake3:config".to_string(),
        resolver_hash: "blake3:resolver".to_string(),
        files: files
            .iter()
            .enumerate()
            .map(|(index, path)| file(path, "blake3:generated", 1 + index as u32))
            .collect(),
        symbols,
        modules: Vec::new(),
        entries: Vec::new(),
        edges,
        sccs: Vec::new(),
        live,
        candidates,
        unused_files: Vec::new(),
        internal_only: Vec::new(),
        witnesses,
        proofs: Vec::new(),
        unknowns: Vec::new(),
        diagnostics: Vec::new(),
        graph_hash: String::new(),
    };
    rehash_snapshot(&mut snapshot);
    snapshot
}

/// A chain `MAIN -> s0 -> ... -> sN` where `live` names the live prefix.
fn chain(length: usize, live: usize) -> GraphSnapshot {
    assert!(live <= length);
    let mut keys = Vec::new();
    for index in 0..length {
        keys.push(format!("lib.ts#s{index}"));
    }
    let mut symbols = vec![symbol(MAIN, "app.ts", 10)];
    symbols.extend(keys.iter().map(|key| symbol(key, "lib.ts", 1)));
    let edges = (0..live)
        .map(|index| EdgeRecord {
            source: if index == 0 {
                MAIN.to_string()
            } else {
                keys[index - 1].clone()
            },
            target: keys[index].clone(),
            kind: "import".to_string(),
            certainty: "certain".to_string(),
            file: if index == 0 { "app.ts" } else { "lib.ts" }.to_string(),
            span: Span::default(),
        })
        .collect();

    let mut snapshot = GraphSnapshot {
        schema_version: shrike_core::SNAPSHOT_SCHEMA_VERSION.to_string(),
        protocol_version: PROTOCOL_VERSION.to_string(),
        tool_version: TOOL_VERSION.to_string(),
        config_hash: "blake3:config".to_string(),
        resolver_hash: "blake3:resolver".to_string(),
        files: vec![
            file("app.ts", "blake3:app", 10),
            file("lib.ts", "blake3:lib", length as u32),
        ],
        symbols,
        modules: Vec::new(),
        entries: vec![EntryRecord {
            symbol: MAIN.to_string(),
            framework: "next".to_string(),
            kind: "page".to_string(),
            route: Some("/".to_string()),
            runtime: "server".to_string(),
            certainty: "certain".to_string(),
        }],
        edges,
        sccs: Vec::new(),
        live: std::iter::once(MAIN.to_string())
            .chain(keys[..live].iter().cloned())
            .collect(),
        candidates: keys[live..].to_vec(),
        unused_files: Vec::new(),
        internal_only: Vec::new(),
        witnesses: keys[..live]
            .iter()
            .enumerate()
            .map(|(index, key)| WitnessRecord {
                symbol: key.clone(),
                path: std::iter::once(MAIN.to_string())
                    .chain(keys[..=index].iter().cloned())
                    .collect(),
            })
            .collect(),
        proofs: Vec::new(),
        unknowns: Vec::new(),
        diagnostics: Vec::new(),
        graph_hash: String::new(),
    };
    rehash_snapshot(&mut snapshot);
    snapshot
}

#[test]
fn unchanged_graph_reports_nothing() {
    let base = base();
    let report = delta(&base, &base);
    assert!(report.incomparable.is_none());
    assert!(report.is_empty());
    assert!(report.newly_dead.is_empty());
    assert!(report.newly_dead_files.is_empty());
    assert_eq!(report.cascade.symbols, 0);
    assert_eq!(report.hash(), delta(&base, &base).hash());
}

#[test]
fn every_snapshot_is_a_fixed_point_of_its_own_delta() {
    let mut saw_live = false;
    let mut saw_candidate = false;
    for seed in 0..128 {
        let mut rng = Rng::new(seed);
        let snapshot = generated_snapshot(&mut rng);
        saw_live |= !snapshot.live.is_empty();
        saw_candidate |= !snapshot.candidates.is_empty();
        let first = delta(&snapshot, &snapshot);
        let second = delta(&snapshot, &snapshot);
        assert!(first.incomparable.is_none(), "seed {seed}");
        assert!(first.is_empty(), "seed {seed}: {:?}", first.newly_dead);
        assert!(first.newly_dead_files.is_empty(), "seed {seed}");
        assert_eq!(first.cascade.symbols, 0, "seed {seed}");
        assert_eq!(first.cascade.files, 0, "seed {seed}");
        assert_eq!(first.cascade.lines, 0, "seed {seed}");
        assert!(first.batches.is_empty(), "seed {seed}");
        assert!(first.diagnostics.is_empty(), "seed {seed}");
        assert_eq!(first.hash(), second.hash(), "seed {seed}: hash");
    }
    assert!(
        saw_live && saw_candidate,
        "the generated corpus must be non-vacuous"
    );
}

#[test]
fn removing_the_only_use_reports_the_dependent() {
    let base = base();
    let head = head_without_use();
    let report = delta(&base, &head);
    assert!(report.incomparable.is_none());
    assert_eq!(report.newly_dead.len(), 1);
    let item = &report.newly_dead[0];
    assert_eq!(item.symbol, USED);
    assert_eq!(item.file, "lib.ts");
    assert_eq!(item.last_witness, vec![MAIN.to_string(), USED.to_string()]);
    assert_eq!(item.trigger.file, "app.ts");
    assert!(
        item.trigger.change.contains("removed import edge"),
        "trigger should name the removed edge, got {:?}",
        item.trigger.change
    );
    assert!(!report.is_empty());
}

#[test]
fn reverting_the_removal_does_not_keep_claiming_the_dependent() {
    let removed = delta(&base(), &head_without_use());
    assert_eq!(removed.newly_dead.len(), 1);
    let restored = delta(&head_without_use(), &base());
    assert!(restored.incomparable.is_none());
    assert!(restored.newly_dead.is_empty());
    assert!(restored.newly_dead_files.is_empty());
}

#[test]
fn incomparable_graphs_fail_closed() {
    let base = base();
    let mut head = head_without_use();
    head.config_hash.push_str("-changed");
    rehash_snapshot(&mut head);
    let report = delta(&base, &head);
    assert!(report.incomparable.is_some());
    assert!(report.newly_dead.is_empty());
    assert!(report.newly_dead_files.is_empty());
    assert_eq!(report.cascade.symbols, 0);
}

#[test]
fn every_removed_chain_edge_reports_its_dependent_with_the_base_witness() {
    for length in 1..=12 {
        for cut in 0..=length {
            let base = chain(length, length);
            let head = chain(length, cut);
            let report = delta(&base, &head);
            assert!(report.incomparable.is_none(), "length {length}, cut {cut}");
            let mut expected: Vec<String> = (cut..length)
                .map(|index| format!("lib.ts#s{index}"))
                .collect();
            expected.sort();
            let actual: Vec<&str> = report
                .newly_dead
                .iter()
                .map(|item| item.symbol.as_str())
                .collect();
            assert_eq!(
                actual,
                expected.iter().map(String::as_str).collect::<Vec<_>>(),
                "length {length}, cut {cut}"
            );
            for item in &report.newly_dead {
                let index: usize = item
                    .symbol
                    .rsplit('s')
                    .next()
                    .expect("chain suffix")
                    .parse()
                    .expect("chain index");
                assert!(index >= cut && index < length);
                let witness: Vec<String> = std::iter::once(MAIN.to_string())
                    .chain((0..=index).map(|position| format!("lib.ts#s{position}")))
                    .collect();
                assert_eq!(item.last_witness, witness);
                assert_eq!(
                    item.trigger.file,
                    if cut == 0 { "app.ts" } else { "lib.ts" }
                );
                assert!(
                    item.trigger.change.contains("removed import edge"),
                    "length {length}, cut {cut}: {:?}",
                    item.trigger.change
                );
                assert_eq!(item.confidence, "certain");
            }
            assert_eq!(report.cascade.symbols, length - cut);
            assert_eq!(
                report.newly_dead_files,
                if cut == 0 {
                    vec!["lib.ts".to_string()]
                } else {
                    Vec::new()
                }
            );
        }
    }
}

#[test]
fn reverting_a_removed_chain_edge_clears_every_claim() {
    for length in 1..=12 {
        for cut in 0..length {
            let base = chain(length, length);
            let head = chain(length, cut);
            let removed = delta(&base, &head);
            let removed_symbols: BTreeSet<String> = removed
                .newly_dead
                .iter()
                .map(|item| item.symbol.clone())
                .collect();
            assert!(!removed_symbols.is_empty());
            let restored = delta(&head, &base);
            assert!(
                restored.incomparable.is_none(),
                "length {length}, cut {cut}"
            );
            assert!(restored.newly_dead.is_empty(), "length {length}, cut {cut}");
            assert!(
                restored.newly_dead_files.is_empty(),
                "length {length}, cut {cut}"
            );
            assert_eq!(restored.cascade.symbols, 0);
            assert!(restored.batches.is_empty());
            assert!(
                removed_symbols.iter().all(|symbol| !restored
                    .newly_dead
                    .iter()
                    .any(|item| &item.symbol == symbol)),
                "length {length}, cut {cut}: a reverted symbol is still claimed"
            );
        }
    }
}

#[test]
fn every_comparability_field_fails_closed_in_both_directions() {
    for field in 0..5 {
        for side in 0..2 {
            let mut base = chain(4, 4);
            let mut head = chain(4, 2);
            let fragment = {
                let target = if side == 0 { &mut base } else { &mut head };
                match field {
                    0 => {
                        target.config_hash.push_str("-changed");
                        "configuration hash"
                    }
                    1 => {
                        target.resolver_hash.push_str("-changed");
                        "resolver configuration"
                    }
                    2 => {
                        target.protocol_version.push_str("-changed");
                        "protocol version"
                    }
                    3 => {
                        target.tool_version.push_str("-changed");
                        "tool version"
                    }
                    4 => {
                        target.schema_version.push_str("-changed");
                        "snapshot schema version"
                    }
                    _ => unreachable!("five comparability fields"),
                }
            };
            rehash_snapshot(&mut base);
            rehash_snapshot(&mut head);
            let report = delta(&base, &head);
            let incomparable = report
                .incomparable
                .as_ref()
                .unwrap_or_else(|| panic!("field {field}, side {side}: not incomparable"));
            assert!(
                incomparable.reason.contains(fragment),
                "field {field}, side {side}: {}",
                incomparable.reason
            );
            assert_eq!(incomparable.base, base.graph_hash);
            assert_eq!(incomparable.head, head.graph_hash);
            assert!(report.newly_dead.is_empty());
            assert!(report.newly_dead_files.is_empty());
            assert_eq!(report.cascade.symbols, 0);
            assert!(report.batches.is_empty());
            assert_eq!(report.diagnostics.len(), 1);
            assert_eq!(report.diagnostics[0].code, "incomparable");
        }
    }
    let equal = delta(&chain(4, 4), &chain(4, 4));
    assert!(equal.incomparable.is_none());
}

#[test]
fn report_metadata_never_changes_the_item_set() {
    let base = base();
    let head = head_without_use();
    let expected: Vec<String> = delta(&base, &head)
        .newly_dead
        .iter()
        .map(|item| item.symbol.clone())
        .collect();
    for (base_ref, base_commit, head_commit, dirty) in [
        (None, "a", "b", false),
        (Some("main"), "a", "b", false),
        (Some("release"), "c", "d", true),
    ] {
        let report = compute_delta(
            &base,
            &head,
            base_ref.map(str::to_string),
            base_commit.to_string(),
            head_commit.to_string(),
            dirty,
        );
        let actual: Vec<String> = report
            .newly_dead
            .iter()
            .map(|item| item.symbol.clone())
            .collect();
        assert_eq!(actual, expected);
        assert_eq!(report.base.commit, base_commit);
        assert_eq!(report.head.commit, head_commit);
        assert_eq!(report.head.dirty, dirty);
        assert_eq!(report.base.r#ref.as_deref(), base_ref);
    }
}
