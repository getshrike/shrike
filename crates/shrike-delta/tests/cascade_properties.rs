//! Cascade property: removing a caller kills the whole dependency chain.
//!
//! The historical bug deleted only the first orphan and left its own
//! dependents behind, so the next batch started from a broken tree. For every
//! chain length in this harness, the delta must report every link and the
//! cascade estimate must cover the same symbols.

use std::collections::BTreeSet;

use shrike_core::{PROTOCOL_VERSION, SNAPSHOT_SCHEMA_VERSION, Span, TOOL_VERSION};
use shrike_delta::compute_delta;
use shrike_graph::{EdgeRecord, GraphSnapshot, SymbolRecord, rehash_snapshot};

const MAIN: &str = "app.ts#main";

fn symbol(key: &str, file: &str) -> SymbolRecord {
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
        lines: 1,
        pure_initializer: false,
        module_only_trivial_refs: false,
    }
}

fn snapshot(length: usize, live: bool, with_edges: bool) -> GraphSnapshot {
    let mut symbols = vec![symbol(MAIN, "app.ts")];
    let mut keys = Vec::new();
    for index in 0..length {
        let key = format!("lib.ts#s{index}");
        keys.push(key.clone());
        symbols.push(symbol(&key, "lib.ts"));
    }
    let mut edges = Vec::new();
    if with_edges {
        edges.push(edge(MAIN, &keys[0]));
        for pair in keys.windows(2) {
            edges.push(edge(&pair[0], &pair[1]));
        }
    }
    let mut snapshot = GraphSnapshot {
        schema_version: SNAPSHOT_SCHEMA_VERSION.to_string(),
        protocol_version: PROTOCOL_VERSION.to_string(),
        tool_version: TOOL_VERSION.to_string(),
        config_hash: "blake3:config".to_string(),
        resolver_hash: "blake3:resolver".to_string(),
        files: Vec::new(),
        symbols,
        modules: Vec::new(),
        entries: Vec::new(),
        edges,
        sccs: Vec::new(),
        live: if live {
            std::iter::once(MAIN.to_string())
                .chain(keys.clone())
                .collect()
        } else {
            vec![MAIN.to_string()]
        },
        candidates: if live { Vec::new() } else { keys.clone() },
        unused_files: Vec::new(),
        internal_only: Vec::new(),
        witnesses: if live {
            keys.iter()
                .enumerate()
                .map(|(index, key)| shrike_graph::WitnessRecord {
                    symbol: key.clone(),
                    path: std::iter::once(MAIN.to_string())
                        .chain(keys[..=index].iter().cloned())
                        .collect(),
                })
                .collect()
        } else {
            Vec::new()
        },
        proofs: Vec::new(),
        unknowns: Vec::new(),
        diagnostics: Vec::new(),
        graph_hash: String::new(),
    };
    rehash_snapshot(&mut snapshot);
    snapshot
}

fn edge(source: &str, target: &str) -> EdgeRecord {
    EdgeRecord {
        source: source.to_string(),
        target: target.to_string(),
        kind: "import".to_string(),
        certainty: "certain".to_string(),
        file: source.split('#').next().unwrap_or(source).to_string(),
        span: Span::default(),
    }
}

#[test]
fn every_chain_length_cascades_the_whole_chain() {
    for length in 1..=12 {
        let base = snapshot(length, true, true);
        let head = snapshot(length, false, false);
        let report = compute_delta(
            &base,
            &head,
            Some("main".to_string()),
            "base".to_string(),
            "head".to_string(),
            false,
        );
        assert!(report.incomparable.is_none());
        assert_eq!(
            report.newly_dead.len(),
            length,
            "length {length}: every link must be newly dead"
        );
        let expected: BTreeSet<String> = (0..length)
            .map(|index| format!("lib.ts#s{index}"))
            .collect();
        let actual: BTreeSet<&str> = report
            .newly_dead
            .iter()
            .map(|item| item.symbol.as_str())
            .collect();
        assert_eq!(
            actual,
            expected.iter().map(String::as_str).collect(),
            "length {length}: wrong links reported"
        );
        for item in &report.newly_dead {
            let index: usize = item
                .symbol
                .rsplit('s')
                .next()
                .expect("suffix")
                .parse()
                .expect("chain index");
            assert_eq!(item.file, "lib.ts");
            assert_eq!(item.last_witness.len(), index + 2);
        }
        assert_eq!(
            report.cascade.symbols, length,
            "length {length}: cascade must cover every link"
        );
        assert_eq!(report.cascade.files, 1);
        assert_eq!(report.cascade.lines as usize, length);
        assert_eq!(report.batches.len(), 1);
        assert_eq!(report.batches[0].symbols, length);
    }
}
