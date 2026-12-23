//! Property tests over the must-not-report corpus.
//!
//! Each corpus case is a real regression that once produced a false positive.
//! Instead of replaying one fixed tree, these tests treat the whole corpus as a
//! property source: every protected symbol must stay out of `candidates`, the
//! reachability proof must be internally consistent, and a semantics-preserving
//! edit (one trailing newline per text file) must not change any classification.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use shrike_core::{EngineConfig, file_of_symbol_key};
use shrike_graph::{GraphSnapshot, analyze_paths, discover_files};
use tempfile::tempdir;

#[derive(Deserialize)]
struct Manifest {
    entries: Vec<Entry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    id: String,
    category: String,
    protected: Vec<Protected>,
    #[serde(default)]
    must_report: Vec<String>,
    #[serde(default)]
    internal_only: Vec<String>,
    #[serde(default)]
    unused_files: Vec<String>,
    #[serde(default)]
    used_files: Vec<String>,
}

#[derive(Deserialize)]
struct Protected {
    symbol: String,
    reason: String,
}

fn corpus_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/must-not-report")
}

fn case_dir(entry: &Entry) -> PathBuf {
    corpus_root().join("cases").join(&entry.id)
}

fn analyze(root: &Path) -> GraphSnapshot {
    let config = EngineConfig::default();
    let files = discover_files(root, &config);
    analyze_paths(root, &config, &files)
}

fn set(values: &[String]) -> BTreeSet<&str> {
    values.iter().map(String::as_str).collect()
}

fn witness_map(snapshot: &GraphSnapshot) -> BTreeMap<&str, &[String]> {
    snapshot
        .witnesses
        .iter()
        .map(|witness| (witness.symbol.as_str(), witness.path.as_slice()))
        .collect()
}

/// Symbols the analyzer deliberately treats as roots when a dynamic construct
/// can reach them. A singleton witness is valid for these and for entries; any
/// other live symbol must carry a path from an entry.
fn widening_roots(snapshot: &GraphSnapshot) -> BTreeSet<&str> {
    let mut roots = BTreeSet::new();
    let package_by_file: BTreeMap<&str, &str> = snapshot
        .files
        .iter()
        .filter_map(|file| {
            file.package
                .as_deref()
                .map(|package| (file.path.as_str(), package))
        })
        .collect();
    for unknown in &snapshot.unknowns {
        match unknown.scope.as_str() {
            "repo" => {
                for symbol in &snapshot.symbols {
                    roots.insert(symbol.key.as_str());
                }
            }
            "package" => {
                let Some(package) = unknown.package.as_deref() else {
                    continue;
                };
                for symbol in &snapshot.symbols {
                    if package_by_file.get(symbol.file.as_str()) == Some(&package) {
                        roots.insert(symbol.key.as_str());
                    }
                }
            }
            "module" => {
                // Analysis widens the module's exports, not private symbols.
                for symbol in &snapshot.symbols {
                    if symbol.file == unknown.file && symbol.exported {
                        roots.insert(symbol.key.as_str());
                    }
                }
            }
            "file" => {
                for symbol in &snapshot.symbols {
                    if symbol.file == unknown.file {
                        roots.insert(symbol.key.as_str());
                    }
                }
            }
            _ => {}
        }
    }
    roots
}

/// Minimum edge distance from the entries, then from the widening roots for
/// whatever no entry reaches. Reachability is seeded only by those two
/// families, so this is an independent model of the BFS that produced `live`.
fn reachable_distances(snapshot: &GraphSnapshot) -> BTreeMap<&str, usize> {
    let mut outgoing: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for edge in &snapshot.edges {
        outgoing
            .entry(edge.source.as_str())
            .or_default()
            .push(edge.target.as_str());
    }
    let entries: BTreeSet<&str> = snapshot
        .entries
        .iter()
        .map(|record| record.symbol.as_str())
        .collect();
    let mut distances: BTreeMap<&str, usize> = BTreeMap::new();
    let mut queue: VecDeque<&str> = VecDeque::new();
    for roots in [entries, widening_roots(snapshot)] {
        for root in roots {
            if !distances.contains_key(root) {
                distances.insert(root, 0);
                queue.push_back(root);
            }
        }
        while let Some(source) = queue.pop_front() {
            let distance = distances[source] + 1;
            for target in outgoing.get(source).into_iter().flatten() {
                if let std::collections::btree_map::Entry::Vacant(slot) = distances.entry(target) {
                    slot.insert(distance);
                    queue.push_back(target);
                }
            }
        }
    }
    distances
}

/// Decorated-class symbol keys, recomputed from the case sources: the
/// snapshot carries no decorated flag, so the independent model re-parses.
fn decorated_class_keys(entry: &Entry, snapshot: &GraphSnapshot) -> BTreeSet<String> {
    let root = case_dir(entry);
    let mut keys = BTreeSet::new();
    for file in &snapshot.files {
        if let Ok(source) = fs::read_to_string(root.join(&file.path)) {
            let summary = shrike_syntax::parse_source(&file.path, &source);
            for class in summary.classes.iter().filter(|class| class.decorated) {
                keys.insert(format!(
                    "{}#{}",
                    file.path,
                    if class.default {
                        "default"
                    } else {
                        class.name.as_str()
                    }
                ));
            }
        }
    }
    keys
}

/// The candidate filter is a predicate over the snapshot, not an independent
/// classification. Recompute it to catch a symbol that is neither live, nor a
/// candidate, nor protected by a documented rule.
fn expected_candidates<'a>(entry: &Entry, snapshot: &'a GraphSnapshot) -> BTreeSet<&'a str> {
    let live: BTreeSet<&str> = snapshot.live.iter().map(String::as_str).collect();
    let parsed: BTreeSet<&str> = snapshot
        .files
        .iter()
        .filter(|file| file.parse_status == shrike_syntax::ParseStatus::Ok)
        .map(|file| file.path.as_str())
        .collect();
    let decorated = decorated_class_keys(entry, snapshot);
    snapshot
        .symbols
        .iter()
        .filter(|symbol| !live.contains(symbol.key.as_str()))
        .filter(|symbol| symbol.kind != "module")
        .filter(|symbol| !symbol.entry && !symbol.public_api && !symbol.generated)
        .filter(|symbol| !decorated.contains(symbol.key.as_str()))
        .filter(|symbol| parsed.contains(symbol.file.as_str()))
        .map(|symbol| symbol.key.as_str())
        .collect()
}

/// `unusedFiles` is exactly the R7 predicate, never a partial view.
fn expected_unused_files(snapshot: &GraphSnapshot) -> BTreeSet<&str> {
    let entry_files: BTreeSet<&str> = snapshot
        .entries
        .iter()
        .map(|record| file_of_symbol_key(record.symbol.as_str()))
        .collect();
    let incoming_files: BTreeSet<&str> = snapshot
        .edges
        .iter()
        .filter(|edge| file_of_symbol_key(&edge.source) != file_of_symbol_key(&edge.target))
        .map(|edge| file_of_symbol_key(&edge.target))
        .collect();
    let live: BTreeSet<&str> = snapshot.live.iter().map(String::as_str).collect();
    snapshot
        .files
        .iter()
        .filter(|file| file.parse_status == shrike_syntax::ParseStatus::Ok)
        .filter(|file| file.module_kind != "html")
        .filter(|file| !file.public_api && !file.generated)
        .filter(|file| !entry_files.contains(file.path.as_str()))
        .filter(|file| !incoming_files.contains(file.path.as_str()))
        .filter(|file| !live.contains(format!("{}#__module__", file.path).as_str()))
        .map(|file| file.path.as_str())
        .collect()
}

/// Independent model of the `internalOnly` rule: an exported, live binding is
/// internal-only exactly when no live (or unknown) cross-file use reaches it,
/// including through same-file re-export and type-to-type reference chains.
fn expected_internal_only(snapshot: &GraphSnapshot) -> BTreeSet<&str> {
    let known: BTreeSet<&str> = snapshot.symbols.iter().map(|s| s.key.as_str()).collect();
    let live: BTreeSet<&str> = snapshot.live.iter().map(String::as_str).collect();
    let type_only: BTreeSet<&str> = snapshot
        .symbols
        .iter()
        .filter(|symbol| symbol.type_only)
        .map(|symbol| symbol.key.as_str())
        .collect();
    let counts_as_external = |key: &str| !known.contains(key) || live.contains(key);

    let mut external: BTreeSet<&str> = BTreeSet::new();
    let mut propagates: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for edge in &snapshot.edges {
        if file_of_symbol_key(&edge.source) != file_of_symbol_key(&edge.target) {
            if counts_as_external(edge.source.as_str()) {
                external.insert(edge.target.as_str());
            }
            continue;
        }
        let forwards = edge.kind == "re-export"
            || (edge.kind == "reference"
                && type_only.contains(edge.source.as_str())
                && type_only.contains(edge.target.as_str()));
        if forwards {
            propagates
                .entry(edge.source.as_str())
                .or_default()
                .push(edge.target.as_str());
        }
    }
    let mut queue: VecDeque<&str> = external.iter().copied().collect();
    while let Some(source) = queue.pop_front() {
        if !counts_as_external(source) {
            continue;
        }
        if let Some(targets) = propagates.get(source) {
            for target in targets {
                if external.insert(target) {
                    queue.push_back(target);
                }
            }
        }
    }
    snapshot
        .symbols
        .iter()
        .filter(|symbol| {
            symbol.exported
                && !symbol.entry
                && !symbol.public_api
                && !symbol.generated
                && live.contains(symbol.key.as_str())
                && !external.contains(symbol.key.as_str())
        })
        .map(|symbol| symbol.key.as_str())
        .collect()
}

fn assert_snapshot_invariants(entry: &Entry, snapshot: &GraphSnapshot) {
    let symbols: BTreeSet<&str> = snapshot
        .symbols
        .iter()
        .map(|symbol| symbol.key.as_str())
        .collect();
    let live = set(&snapshot.live);
    let candidates = set(&snapshot.candidates);
    let internal_only = set(&snapshot.internal_only);
    let unused = set(&snapshot.unused_files);

    assert!(
        live.is_disjoint(&candidates),
        "{}: live and candidate sets overlap",
        entry.id
    );
    for key in &live {
        assert!(
            symbols.contains(key),
            "{}: live symbol {key} has no record",
            entry.id
        );
    }
    for key in &candidates {
        assert!(
            symbols.contains(key),
            "{}: candidate symbol {key} has no record",
            entry.id
        );
    }

    assert_eq!(
        candidates,
        expected_candidates(entry, snapshot),
        "{}: candidates are not exactly the unprotected non-live symbols",
        entry.id
    );

    let witnesses = witness_map(snapshot);
    let entries: BTreeSet<&str> = snapshot
        .entries
        .iter()
        .map(|record| record.symbol.as_str())
        .collect();
    let widening = widening_roots(snapshot);
    let distances = reachable_distances(snapshot);
    let edges: BTreeSet<(&str, &str)> = snapshot
        .edges
        .iter()
        .map(|edge| (edge.source.as_str(), edge.target.as_str()))
        .collect();
    for key in &live {
        let path = witnesses
            .get(key)
            .unwrap_or_else(|| panic!("{}: live symbol {key} has no witness", entry.id));
        assert!(!path.is_empty(), "{}: witness for {key} is empty", entry.id);
        assert_eq!(
            path.last().map(String::as_str),
            Some(*key),
            "{}: witness for {key} must end at it",
            entry.id
        );
        let distance = distances.get(key).copied().unwrap_or_else(|| {
            panic!(
                "{}: live symbol {key} is not reachable from any root",
                entry.id
            )
        });
        assert_eq!(
            path.len() - 1,
            distance,
            "{}: witness for {key} is not shortest",
            entry.id
        );
        if path.len() == 1 {
            assert!(
                entries.contains(key) || widening.contains(key),
                "{}: singleton witness for {key} is neither an entry nor a widening root",
                entry.id
            );
            continue;
        }
        assert!(
            entries.contains(path[0].as_str()) || widening.contains(path[0].as_str()),
            "{}: witness for {key} must start at an entry or a widening root, got {}",
            entry.id,
            path[0]
        );
        for pair in path.windows(2) {
            assert!(
                edges.contains(&(pair[0].as_str(), pair[1].as_str())),
                "{}: witness for {key} has no edge {} -> {}",
                entry.id,
                pair[0],
                pair[1]
            );
        }
    }

    let proofs: BTreeSet<&str> = snapshot
        .proofs
        .iter()
        .map(|proof| proof.symbol.as_str())
        .collect();
    for key in &candidates {
        assert!(
            proofs.contains(key),
            "{}: candidate {key} has no proof",
            entry.id
        );
        assert!(
            !witnesses.contains_key(key),
            "{}: candidate {key} must not have a witness",
            entry.id
        );
    }
    for proof in &snapshot.proofs {
        if !candidates.contains(proof.symbol.as_str()) {
            continue;
        }
        for source in &proof.incoming {
            assert!(
                edges.contains(&(source.as_str(), proof.symbol.as_str())),
                "{}: proof for {} names a missing incoming edge from {source}",
                entry.id,
                proof.symbol
            );
        }
        for target in &proof.outgoing {
            assert!(
                edges.contains(&(proof.symbol.as_str(), target.as_str())),
                "{}: proof for {} names a missing outgoing edge to {target}",
                entry.id,
                proof.symbol
            );
        }
    }
    // Reachability is closed under edges: if a live symbol has an edge to a
    // symbol, that target must be live too. A counterexample here means the
    // BFS and the recorded edge stream disagree.
    for (source, target) in &edges {
        if live.contains(source) {
            // Pure-initializer locals referenced only at module level are
            // deliberately not credited by reachability (see the BFS skip in
            // builder/analysis.rs), so their module edge is the one lawful
            // live -> non-live edge.
            let pure_module_edge = snapshot
                .symbols
                .iter()
                .find(|symbol| symbol.key == *target)
                .is_some_and(|symbol| {
                    symbol.pure_initializer
                        && !symbol.exported
                        && symbol.kind == "variable"
                        && *source == shrike_core::module_symbol_key(&symbol.file).as_str()
                });
            if pure_module_edge {
                continue;
            }
            assert!(
                live.contains(target),
                "{}: live {source} has an edge to non-live {target}",
                entry.id
            );
        }
    }

    assert_eq!(
        unused,
        expected_unused_files(snapshot),
        "{}: unusedFiles is not exactly the R7 predicate",
        entry.id
    );
    assert_eq!(
        internal_only,
        expected_internal_only(snapshot),
        "{}: internalOnly is not exactly the no-external-use set",
        entry.id
    );
    for key in &internal_only {
        let symbol = snapshot
            .symbols
            .iter()
            .find(|symbol| symbol.key == *key)
            .unwrap_or_else(|| panic!("{}: internal-only {key} has no record", entry.id));
        assert!(
            live.contains(key),
            "{}: internal-only {key} is not live",
            entry.id
        );
        assert!(
            symbol.exported && !symbol.entry && !symbol.public_api && !symbol.generated,
            "{}: {key} is not eligible for internalOnly",
            entry.id
        );
    }

    for item in &entry.protected {
        let key = item.symbol.as_str();
        assert!(
            symbols.contains(key),
            "{}: protected symbol {key} has no record ({})",
            entry.id,
            item.reason
        );
        assert!(
            !candidates.contains(key),
            "{}: protected symbol {key} is a candidate ({})",
            entry.id,
            item.reason
        );
    }
    for key in &entry.must_report {
        assert!(
            candidates.contains(key.as_str()),
            "{}: must-report symbol {key} is not a candidate",
            entry.id
        );
        assert!(
            !live.contains(key.as_str()),
            "{}: must-report symbol {key} is live",
            entry.id
        );
    }
    for key in &entry.internal_only {
        assert!(
            internal_only.contains(key.as_str()),
            "{}: expected internal-only symbol {key} is not reported",
            entry.id
        );
        assert!(
            live.contains(key.as_str()),
            "{}: internal-only symbol {key} is not live",
            entry.id
        );
    }
    for file in &entry.unused_files {
        assert!(
            unused.contains(file.as_str()),
            "{}: expected unused file {file} is not reported",
            entry.id
        );
    }
    for file in &entry.used_files {
        assert!(
            !unused.contains(file.as_str()),
            "{}: expected used file {file} is reported unused",
            entry.id
        );
    }
}

fn copy_tree(source: &Path, dest: &Path) {
    for item in fs::read_dir(source).expect("read corpus case") {
        let item = item.expect("read corpus entry");
        let name = item.file_name();
        if name == ".shrike" || name == "node_modules" {
            continue;
        }
        let path = item.path();
        let target = dest.join(&name);
        if path.is_dir() {
            fs::create_dir_all(&target).expect("create transformed directory");
            copy_tree(&path, &target);
        } else {
            fs::copy(&path, &target).expect("copy corpus file");
        }
    }
}

fn trailing_newline_variant(entry: &Entry) -> tempfile::TempDir {
    let temp = tempdir().expect("tempdir");
    copy_tree(&case_dir(entry), temp.path());
    append_newlines(temp.path());
    temp
}

fn leading_comment_variant(entry: &Entry) -> tempfile::TempDir {
    let temp = tempdir().expect("tempdir");
    copy_tree(&case_dir(entry), temp.path());
    prepend_source_comments(temp.path());
    temp
}

fn prepend_source_comments(directory: &Path) {
    for item in fs::read_dir(directory).expect("read transformed case") {
        let item = item.expect("read transformed entry");
        let path = item.path();
        if path.is_dir() {
            prepend_source_comments(&path);
            continue;
        }
        let source = matches!(
            path.extension().and_then(|extension| extension.to_str()),
            Some("ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs")
        );
        if !source {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        // A shebang must stay on the first line; comments are legal before a
        // directive prologue, so `"use client"` and `"use strict"` still work.
        if text.starts_with("#!") {
            continue;
        }
        fs::write(&path, format!("// shrike corpus mutation\n{text}"))
            .expect("prepend source comment");
    }
}

fn append_newlines(directory: &Path) {
    for item in fs::read_dir(directory).expect("read transformed case") {
        let item = item.expect("read transformed entry");
        let path = item.path();
        if path.is_dir() {
            append_newlines(&path);
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        fs::write(&path, format!("{text}\n")).expect("append trailing newline");
    }
}

fn classification(snapshot: &GraphSnapshot) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut live = snapshot.live.clone();
    let mut candidates = snapshot.candidates.clone();
    let mut unused = snapshot.unused_files.clone();
    live.sort();
    candidates.sort();
    unused.sort();
    (live, candidates, unused)
}

#[test]
fn every_corpus_case_keeps_its_protected_symbols_out_of_candidates() {
    let manifest: Manifest = serde_json::from_str(
        &fs::read_to_string(corpus_root().join("manifest.json")).expect("read manifest"),
    )
    .expect("parse manifest");
    assert!(
        manifest.entries.len() >= 300,
        "corpus should stay broad, got {}",
        manifest.entries.len()
    );
    for entry in &manifest.entries {
        let snapshot = analyze(&case_dir(entry));
        assert_snapshot_invariants(entry, &snapshot);
    }
}

#[test]
fn namespace_value_uses_record_a_witness_from_the_entry() {
    // Regression for the namespace-widening counterexample: a namespace value
    // (`const all = { ...lib }`) used to seed every export as a root, so `why`
    // printed the export as its own witness. The exports must now be reached
    // through the use site.
    let root = corpus_root().join("cases/namespace-value-dependency");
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

#[test]
fn trailing_newlines_do_not_change_corpus_classification() {
    let manifest: Manifest = serde_json::from_str(
        &fs::read_to_string(corpus_root().join("manifest.json")).expect("read manifest"),
    )
    .expect("parse manifest");
    for entry in &manifest.entries {
        let original = analyze(&case_dir(entry));
        let variant = trailing_newline_variant(entry);
        let transformed = analyze(variant.path());
        assert_eq!(
            classification(&original),
            classification(&transformed),
            "{} ({}) changed classification after a trailing newline",
            entry.id,
            entry.category
        );
    }
}

#[test]
fn leading_comments_do_not_change_corpus_classification() {
    let manifest: Manifest = serde_json::from_str(
        &fs::read_to_string(corpus_root().join("manifest.json")).expect("read manifest"),
    )
    .expect("parse manifest");
    for entry in &manifest.entries {
        let original = analyze(&case_dir(entry));
        let variant = leading_comment_variant(entry);
        let transformed = analyze(variant.path());
        assert_eq!(
            classification(&original),
            classification(&transformed),
            "{} ({}) changed classification after a leading comment",
            entry.id,
            entry.category
        );
    }
}
