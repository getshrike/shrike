//! Property tests for whole-graph delta semantics.
//!
//! These cases encode the invariants that make a delta safe to act on: an
//! unchanged graph reports nothing, a removed use reports the dependent, a
//! revert does not keep claiming the dependent, and an incomparable pair fails
//! closed instead of inventing deletions.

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
