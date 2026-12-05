//! Regression: namespace value reads must carry a witness from the entry.
//!
//! A namespace import spread into a value (`const all = { ...lib }`) used to
//! seed every export of the target module as a root. That kept the exports out
//! of `candidates`, but `shrike why` printed each export as its own witness
//! instead of the use site. The use site is known, so it should be an edge.

use std::fs;
use std::path::{Path, PathBuf};

use shrike_core::EngineConfig;
use shrike_graph::{GraphSnapshot, analyze_paths, discover_files};

fn corpus_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/must-not-report")
}

fn analyze(root: &Path) -> GraphSnapshot {
    let config = EngineConfig::default();
    let files = discover_files(root, &config);
    analyze_paths(root, &config, &files)
}

#[test]
fn namespace_value_uses_record_a_witness_from_the_entry() {
    // Regression for the namespace-widening counterexample: a namespace value
    // (`const all = { ...lib }`) used to seed every export as a root, so `why`
    // printed the export as its own witness. The exports must now be reached
    // through the use site.
    let root = corpus_root().join("cases/namespace-value-dependency");
    assert!(root.is_dir(), "missing corpus case at {}", root.display());
    let snapshot = analyze(&root);
    let witness = snapshot
        .witnesses
        .iter()
        .find(|witness| witness.symbol == "src/lib.ts#Unused")
        .expect("namespace export has a witness");
    assert!(
        witness.path.len() > 1,
        "namespace export should not be its own witness: {witness:?}"
    );
    assert_eq!(
        witness.path.first().map(String::as_str),
        Some("app/page.tsx#default")
    );
    assert!(
        witness.path.contains(&"app/page.tsx#all".to_string()),
        "witness should pass through the namespace value: {witness:?}"
    );
    assert!(
        !snapshot
            .unknowns
            .iter()
            .any(|unknown| unknown.file == "src/lib.ts"
                && unknown.reason.contains("namespace import used as a value")),
        "known namespace exports should be edge-linked, not widened: {:?}",
        snapshot.unknowns
    );
}
