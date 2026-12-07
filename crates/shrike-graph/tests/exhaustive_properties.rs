//! Exhaustive property checks for the reachability boundary.
//!
//! Four symbols are enough to cover every directed graph shape in this family:
//! a page entry plus three library modules and the nine possible import edges.
//! Enumerating all 512 edge sets is a proof of the reachability invariant for
//! that bounded domain; the randomized test in `reachability_properties.rs`
//! covers larger, sparser trees outside it.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::path::Path;

use shrike_core::EngineConfig;
use shrike_graph::{GraphSnapshot, analyze_paths, discover_files};
use tempfile::tempdir;

const MODULES: [&str; 3] = ["a", "b", "c"];

fn write(root: &Path, path: &str, content: &str) {
    let full = root.join(path);
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).expect("create parents");
    }
    fs::write(full, content).expect("write fixture");
}

fn analyze(bits: u16) -> GraphSnapshot {
    let temp = tempdir().expect("tempdir");
    let root = temp.path();
    write(
        root,
        "package.json",
        r#"{"name":"exhaustive-app","private":true,"dependencies":{"next":"15.0.0"}}"#,
    );
    write(
        root,
        "tsconfig.json",
        r#"{"compilerOptions":{"strict":true},"include":["app","lib"]}"#,
    );

    // Edge bits: 0..3 page -> a,b,c; 3..9 internal a->b,a->c,b->a,b->c,c->a,c->b.
    let page_edges: Vec<usize> = (0..3).filter(|index| bits & (1 << index) != 0).collect();
    let mut page_imports = String::new();
    let mut page_calls = String::new();
    for index in &page_edges {
        let name = MODULES[*index];
        page_imports.push_str(&format!("import {{ {name} }} from \"../lib/{name}\";\n"));
        page_calls.push_str(&format!("{name}() + "));
    }
    if page_calls.is_empty() {
        page_calls.push('0');
    }
    write(
        root,
        "app/page.tsx",
        &format!("{page_imports}export default function Page() {{ return {page_calls}0; }}\n"),
    );

    for (module_index, module) in MODULES.iter().enumerate() {
        let mut imports = String::new();
        let mut calls = String::new();
        for (target_index, target) in MODULES.iter().enumerate() {
            if module_index == target_index {
                continue;
            }
            let bit = 3 + match (module_index, target_index) {
                (0, 1) => 0,
                (0, 2) => 1,
                (1, 0) => 2,
                (1, 2) => 3,
                (2, 0) => 4,
                (2, 1) => 5,
                _ => unreachable!(),
            };
            if bits & (1 << bit) != 0 {
                imports.push_str(&format!("import {{ {target} }} from \"./{target}\";\n"));
                calls.push_str(&format!("{target}() + "));
            }
        }
        if calls.is_empty() {
            calls.push('1');
        }
        write(
            root,
            &format!("lib/{module}.ts"),
            &format!("{imports}export function {module}() {{ return {calls}0; }}\n"),
        );
    }

    let config = EngineConfig::default();
    let paths = discover_files(root, &config);
    analyze_paths(root, &config, &paths)
}

fn expected_distances(bits: u16) -> BTreeMap<&'static str, usize> {
    // Nodes: 0=page, 1=a, 2=b, 3=c.
    let mut adjacency: Vec<Vec<usize>> = vec![Vec::new(); 4];
    for target in 0..MODULES.len() {
        if bits & (1 << target) != 0 {
            adjacency[0].push(target + 1);
        }
    }
    for source in 0..MODULES.len() {
        for target in 0..MODULES.len() {
            if source == target {
                continue;
            }
            let bit = 3 + match (source, target) {
                (0, 1) => 0,
                (0, 2) => 1,
                (1, 0) => 2,
                (1, 2) => 3,
                (2, 0) => 4,
                (2, 1) => 5,
                _ => unreachable!(),
            };
            if bits & (1 << bit) != 0 {
                adjacency[source + 1].push(target + 1);
            }
        }
    }
    let mut distance = BTreeMap::new();
    let mut queue = VecDeque::from([(0usize, 0usize)]);
    distance.insert(0usize, 0usize);
    while let Some((node, steps)) = queue.pop_front() {
        for &next in &adjacency[node] {
            if let std::collections::btree_map::Entry::Vacant(entry) = distance.entry(next) {
                entry.insert(steps + 1);
                queue.push_back((next, steps + 1));
            }
        }
    }
    distance
        .into_iter()
        .filter_map(|(node, steps)| node.checked_sub(1).map(|index| (MODULES[index], steps)))
        .collect()
}

fn assert_witnesses(snapshot: &GraphSnapshot) {
    let entries: BTreeSet<&str> = snapshot
        .entries
        .iter()
        .map(|entry| entry.symbol.as_str())
        .collect();
    let edges: BTreeSet<(&str, &str)> = snapshot
        .edges
        .iter()
        .map(|edge| (edge.source.as_str(), edge.target.as_str()))
        .collect();
    for witness in &snapshot.witnesses {
        assert_eq!(
            witness.path.last().map(String::as_str),
            Some(witness.symbol.as_str()),
            "witness must end at its symbol: {witness:?}"
        );
        assert!(
            entries.contains(witness.path.first().map(String::as_str).unwrap_or("")),
            "witness must start at an entry: {witness:?}"
        );
        for pair in witness.path.windows(2) {
            assert!(
                edges.contains(&(pair[0].as_str(), pair[1].as_str())),
                "witness has no edge {} -> {}: {witness:?}",
                pair[0],
                pair[1]
            );
        }
    }
}

#[test]
fn all_four_node_import_graphs_preserve_reachability() {
    for bits in 0..(1 << 9) {
        let snapshot = analyze(bits);
        let distances = expected_distances(bits);
        for module in MODULES {
            let key = format!("lib/{module}.ts#{module}");
            if let Some(distance) = distances.get(module) {
                assert!(
                    snapshot.is_live(&key),
                    "bits {bits:#011b}: {key} should be live, live={:?}",
                    snapshot.live
                );
                let witness = snapshot
                    .witnesses
                    .iter()
                    .find(|witness| witness.symbol == key)
                    .unwrap_or_else(|| panic!("bits {bits:#011b}: {key} has no witness"));
                assert_eq!(
                    witness.path.len(),
                    distance + 1,
                    "bits {bits:#011b}: {key} witness is not shortest: {witness:?}"
                );
            } else {
                assert!(
                    snapshot.is_candidate(&key),
                    "bits {bits:#011b}: {key} should be candidate, live={:?}",
                    snapshot.live
                );
            }
        }
        assert!(
            snapshot.live.iter().all(|key| {
                snapshot
                    .witnesses
                    .iter()
                    .any(|witness| witness.symbol == *key)
            }),
            "bits {bits:#011b}: every live symbol needs a witness"
        );
        assert_witnesses(&snapshot);
    }
}
