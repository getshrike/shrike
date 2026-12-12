//! Property tests for the snapshot serializer and graph hash.
//!
//! The snapshot is the engine/host contract: a serialization drift or a hash
//! that ignores a field would make cache keys and delta comparisons lie. These
//! cases generate varied snapshots deterministically and check the invariants
//! that the hand-written serializer relies on.

use shrike_core::Span;
use shrike_graph::{
    EdgeRecord, EntryRecord, FileRecord, GraphSnapshot, ModuleRecord, ProofRecord, SymbolRecord,
    UnknownRecord, WitnessRecord, rehash_snapshot, snapshot_json,
};
use shrike_syntax::{DeadBranchRecord, ParseStatus};

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        self.0
    }

    fn below(&mut self, bound: u64) -> u64 {
        self.next() % bound
    }

    fn text(&mut self, prefix: &str) -> String {
        format!("{prefix}{}", self.below(10_000))
    }
}

fn span(rng: &mut Rng) -> Span {
    let start = u32::try_from(rng.below(10_000)).unwrap_or(0);
    let end = start + u32::try_from(rng.below(20)).unwrap_or(0);
    Span {
        start,
        end,
        line: 1 + u32::try_from(rng.below(500)).unwrap_or(0),
        column: 1 + u32::try_from(rng.below(80)).unwrap_or(0),
        end_line: 1 + u32::try_from(rng.below(500)).unwrap_or(0),
    }
}

fn file(rng: &mut Rng) -> FileRecord {
    FileRecord {
        path: rng.text("src/file"),
        content_hash: rng.text("blake3:"),
        module_kind: "esm".to_string(),
        parse_status: match rng.below(3) {
            0 => ParseStatus::Ok,
            1 => ParseStatus::Error,
            _ => ParseStatus::Skipped,
        },
        generated: rng.below(2) == 0,
        package: (rng.below(2) == 0).then(|| rng.text("pkg")),
        public_api: rng.below(2) == 0,
        lines: u32::try_from(rng.below(1_000)).unwrap_or(0),
        dead_branches: (0..rng.below(3))
            .map(|_| DeadBranchRecord {
                test: if rng.below(2) == 0 { "true" } else { "false" }.to_string(),
                branch: if rng.below(2) == 0 { "then" } else { "else" }.to_string(),
                span: span(rng),
                removal_span: span(rng),
            })
            .collect(),
    }
}

fn symbol(rng: &mut Rng) -> SymbolRecord {
    let file = rng.text("src/file");
    SymbolRecord {
        key: format!("{file}#{}", rng.text("symbol")),
        name: rng.text("symbol"),
        kind: if rng.below(2) == 0 {
            "module"
        } else {
            "function"
        }
        .to_string(),
        file,
        span: span(rng),
        declarator_span: (rng.below(2) == 0).then(|| span(rng)),
        exported: rng.below(2) == 0,
        entry: rng.below(2) == 0,
        public_api: rng.below(2) == 0,
        generated: rng.below(2) == 0,
        type_only: rng.below(2) == 0,
        lines: u32::try_from(rng.below(200)).unwrap_or(0),
        pure_initializer: false,
        module_only_trivial_refs: false,
    }
}

fn edge(rng: &mut Rng) -> EdgeRecord {
    EdgeRecord {
        source: rng.text("src/a.ts#"),
        target: rng.text("src/b.ts#"),
        kind: if rng.below(2) == 0 {
            "import"
        } else {
            "reference"
        }
        .to_string(),
        certainty: "certain".to_string(),
        file: rng.text("src/a.ts"),
        span: span(rng),
    }
}

fn snapshot(rng: &mut Rng) -> GraphSnapshot {
    let files: Vec<FileRecord> = (0..rng.below(6)).map(|_| file(rng)).collect();
    let symbols: Vec<SymbolRecord> = (0..rng.below(8)).map(|_| symbol(rng)).collect();
    let modules: Vec<ModuleRecord> = (0..rng.below(4))
        .map(|_| ModuleRecord {
            path: rng.text("src/module"),
            file: rng.text("src/file"),
            specifiers: vec![rng.text("./dep")],
            resolved: vec![rng.text("src/dep")],
            unresolved: Vec::new(),
            external: Vec::new(),
            type_refs: Vec::new(),
        })
        .collect();
    let entries: Vec<EntryRecord> = (0..rng.below(3))
        .map(|_| EntryRecord {
            symbol: rng.text("src/page.ts#"),
            framework: "next".to_string(),
            kind: "page".to_string(),
            route: Some(rng.text("/route")),
            runtime: "server".to_string(),
            certainty: "certain".to_string(),
        })
        .collect();
    let edges: Vec<EdgeRecord> = (0..rng.below(8)).map(|_| edge(rng)).collect();
    let sccs: Vec<Vec<String>> = (0..rng.below(3))
        .map(|_| (0..rng.below(4)).map(|_| rng.text("src/a.ts#")).collect())
        .collect();
    let live: Vec<String> = (0..rng.below(5)).map(|_| rng.text("src/a.ts#")).collect();
    let candidates: Vec<String> = (0..rng.below(5)).map(|_| rng.text("src/a.ts#")).collect();
    let unused_files: Vec<String> = (0..rng.below(3)).map(|_| rng.text("src/file")).collect();
    let internal_only: Vec<String> = (0..rng.below(3)).map(|_| rng.text("src/a.ts#")).collect();
    let witnesses: Vec<WitnessRecord> = (0..rng.below(3))
        .map(|_| WitnessRecord {
            symbol: rng.text("src/a.ts#"),
            path: vec![rng.text("src/entry.ts#"), rng.text("src/a.ts#")],
        })
        .collect();
    let proofs: Vec<ProofRecord> = (0..rng.below(3))
        .map(|_| ProofRecord {
            symbol: rng.text("src/a.ts#"),
            reason: "no witness".to_string(),
            incoming: vec![rng.text("src/b.ts#")],
            outgoing: Vec::new(),
        })
        .collect();
    let unknowns: Vec<UnknownRecord> = (0..rng.below(3))
        .map(|_| UnknownRecord {
            reason: "dynamic".to_string(),
            scope: "file".to_string(),
            package: None,
            file: rng.text("src/file"),
            span: span(rng),
        })
        .collect();
    GraphSnapshot {
        schema_version: "1".to_string(),
        protocol_version: shrike_core::PROTOCOL_VERSION.to_string(),
        tool_version: shrike_core::TOOL_VERSION.to_string(),
        config_hash: rng.text("blake3:config"),
        resolver_hash: rng.text("blake3:resolver"),
        files,
        symbols,
        modules,
        entries,
        edges,
        sccs,
        live,
        candidates,
        unused_files,
        internal_only,
        witnesses,
        proofs,
        unknowns,
        diagnostics: (0..rng.below(3))
            .map(|_| {
                shrike_core::Diagnostic::warning(
                    shrike_core::DiagnosticCategory::Other,
                    rng.below(2) == 0,
                    rng.text("code"),
                    rng.text("message"),
                )
            })
            .collect(),
        graph_hash: String::new(),
    }
}

#[test]
fn snapshot_json_matches_serde_and_roundtrips() {
    let mut rng = Rng(0x5eed);
    for _ in 0..64 {
        let snapshot = snapshot(&mut rng);
        let custom = snapshot_json(&snapshot);
        let serde = serde_json::to_string(&snapshot).expect("snapshot serializes");
        assert_eq!(custom, serde, "custom serializer must match serde_json");
        let parsed: GraphSnapshot = serde_json::from_str(&custom).expect("snapshot parses");
        assert_eq!(
            snapshot_json(&parsed),
            custom,
            "serialize/parse/serialize must be stable"
        );
    }
}

#[test]
fn rehash_is_deterministic() {
    let mut rng = Rng(0xc0ffee);
    for _ in 0..64 {
        let mut snapshot = snapshot(&mut rng);
        rehash_snapshot(&mut snapshot);
        let first = snapshot.graph_hash.clone();
        rehash_snapshot(&mut snapshot);
        assert_eq!(snapshot.graph_hash, first);
        assert!(first.starts_with("blake3:"));
    }
}

#[test]
fn graph_hash_covers_graph_shape_but_not_derived_evidence() {
    let mut base = snapshot(&mut Rng(0xabcdef));
    rehash_snapshot(&mut base);
    let base_hash = base.graph_hash.clone();

    let mut included: Vec<(&str, GraphSnapshot)> = Vec::new();
    let mut changed = base.clone();
    changed.schema_version.push('x');
    included.push(("schemaVersion", changed));
    let mut changed = base.clone();
    changed.config_hash.push('x');
    included.push(("configHash", changed));
    let mut changed = base.clone();
    changed.resolver_hash.push('x');
    included.push(("resolverHash", changed));
    let mut changed = base.clone();
    changed.files.push(file(&mut Rng(1)));
    included.push(("files", changed));
    let mut changed = base.clone();
    changed.symbols.push(symbol(&mut Rng(2)));
    included.push(("symbols", changed));
    let mut changed = base.clone();
    changed.modules.push(ModuleRecord {
        path: "src/new.ts".to_string(),
        file: "src/new.ts".to_string(),
        specifiers: Vec::new(),
        resolved: Vec::new(),
        unresolved: Vec::new(),
        external: Vec::new(),
        type_refs: Vec::new(),
    });
    included.push(("modules", changed));
    let mut changed = base.clone();
    changed.entries.push(EntryRecord {
        symbol: "src/new.ts#page".to_string(),
        framework: "next".to_string(),
        kind: "page".to_string(),
        route: Some("/new".to_string()),
        runtime: "server".to_string(),
        certainty: "certain".to_string(),
    });
    included.push(("entries", changed));
    let mut changed = base.clone();
    changed.edges.push(edge(&mut Rng(3)));
    included.push(("edges", changed));
    let mut changed = base.clone();
    changed.sccs.push(vec!["src/a.ts#a".to_string()]);
    included.push(("sccs", changed));
    let mut changed = base.clone();
    changed.live.push("src/a.ts#live".to_string());
    included.push(("live", changed));
    let mut changed = base.clone();
    changed.candidates.push("src/a.ts#candidate".to_string());
    included.push(("candidates", changed));
    let mut changed = base.clone();
    changed.unknowns.push(UnknownRecord {
        reason: "dynamic".to_string(),
        scope: "file".to_string(),
        package: None,
        file: "src/new.ts".to_string(),
        span: Span::default(),
    });
    included.push(("unknowns", changed));

    for (name, mut snapshot) in included {
        rehash_snapshot(&mut snapshot);
        assert_ne!(
            snapshot.graph_hash, base_hash,
            "{name} must change the hash"
        );
    }

    let mut excluded: Vec<(&str, GraphSnapshot)> = Vec::new();
    let mut changed = base.clone();
    changed.unused_files.push("src/dead.ts".to_string());
    excluded.push(("unusedFiles", changed));
    let mut changed = base.clone();
    changed.internal_only.push("src/a.ts#internal".to_string());
    excluded.push(("internalOnly", changed));
    let mut changed = base.clone();
    changed.witnesses.push(WitnessRecord {
        symbol: "src/a.ts#a".to_string(),
        path: Vec::new(),
    });
    excluded.push(("witnesses", changed));
    let mut changed = base.clone();
    changed.proofs.push(ProofRecord {
        symbol: "src/a.ts#a".to_string(),
        reason: "no witness".to_string(),
        incoming: Vec::new(),
        outgoing: Vec::new(),
    });
    excluded.push(("proofs", changed));
    let mut changed = base.clone();
    changed.diagnostics.push(shrike_core::Diagnostic::warning(
        shrike_core::DiagnosticCategory::Other,
        true,
        "test",
        "message",
    ));
    excluded.push(("diagnostics", changed));

    for (name, mut snapshot) in excluded {
        rehash_snapshot(&mut snapshot);
        assert_eq!(
            snapshot.graph_hash, base_hash,
            "{name} is derived evidence and must not change the graph hash"
        );
    }
}
