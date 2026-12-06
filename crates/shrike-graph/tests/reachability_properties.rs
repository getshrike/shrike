//! Property tests for the reachability invariants.
//!
//! The graph is the safety boundary for every deletion claim: a symbol is live
//! only with a witness path from an entry, a candidate has no witness, and the
//! two sets never overlap. These cases generate source trees deterministically
//! and check those invariants on the resulting snapshot.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use shrike_core::EngineConfig;
use shrike_graph::{GraphSnapshot, analyze_paths, discover_files};
use tempfile::tempdir;

fn write(root: &Path, path: &str, content: &str) {
    let full = root.join(path);
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).expect("create parents");
    }
    fs::write(full, content).expect("write fixture");
}

fn analyze(files: &[(&str, &str)]) -> GraphSnapshot {
    let temp = tempdir().expect("tempdir");
    let root = temp.path();
    write(
        root,
        "package.json",
        r#"{"name":"property-app","private":true,"dependencies":{"next":"15.0.0"}}"#,
    );
    write(
        root,
        "tsconfig.json",
        r#"{"compilerOptions":{"strict":true},"include":["app","lib"]}"#,
    );
    for (path, content) in files {
        write(root, path, content);
    }
    let config = EngineConfig::default();
    let paths = discover_files(root, &config);
    analyze_paths(root, &config, &paths)
}

fn witnesses(snapshot: &GraphSnapshot) -> BTreeMap<String, Vec<String>> {
    snapshot
        .witnesses
        .iter()
        .map(|witness| (witness.symbol.clone(), witness.path.clone()))
        .collect()
}

fn entry_symbols(snapshot: &GraphSnapshot) -> BTreeSet<String> {
    snapshot
        .entries
        .iter()
        .map(|entry| entry.symbol.clone())
        .collect()
}

fn edge_pairs(snapshot: &GraphSnapshot) -> BTreeSet<(String, String)> {
    snapshot
        .edges
        .iter()
        .map(|edge| (edge.source.clone(), edge.target.clone()))
        .collect()
}

fn assert_reachability_invariants(snapshot: &GraphSnapshot) {
    let live: BTreeSet<&str> = snapshot.live.iter().map(String::as_str).collect();
    let candidates: BTreeSet<&str> = snapshot.candidates.iter().map(String::as_str).collect();
    assert!(
        live.is_disjoint(&candidates),
        "live and candidate symbols overlap"
    );

    let known: BTreeSet<&str> = snapshot
        .symbols
        .iter()
        .map(|symbol| symbol.key.as_str())
        .collect();
    for key in &live {
        assert!(
            known.contains(key),
            "live symbol {key} has no symbol record"
        );
    }
    for key in &candidates {
        assert!(
            known.contains(key),
            "candidate symbol {key} has no symbol record"
        );
    }

    let witnesses = witnesses(snapshot);
    let entries = entry_symbols(snapshot);
    let edges = edge_pairs(snapshot);
    for symbol in &snapshot.live {
        let path = witnesses
            .get(symbol)
            .unwrap_or_else(|| panic!("live symbol {symbol} has no witness"));
        assert!(!path.is_empty(), "witness for {symbol} is empty");
        assert_eq!(
            path.last(),
            Some(symbol),
            "witness for {symbol} must end at it"
        );
        assert!(
            entries.contains(&path[0]),
            "witness for {symbol} must start at an entry, got {:?}",
            path[0]
        );
        for pair in path.windows(2) {
            assert!(
                edges.contains(&(pair[0].clone(), pair[1].clone())),
                "witness for {symbol} has no edge {} -> {}",
                pair[0],
                pair[1]
            );
        }
    }

    let proofed: BTreeSet<&str> = snapshot
        .proofs
        .iter()
        .map(|proof| proof.symbol.as_str())
        .collect();
    for symbol in &snapshot.candidates {
        assert!(
            proofed.contains(symbol.as_str()),
            "candidate {symbol} has no proof"
        );
        assert!(
            !witnesses.contains_key(symbol),
            "candidate {symbol} must not have a witness"
        );
    }
}

#[test]
fn reachability_witnesses_are_complete_and_well_formed() {
    let snapshot = analyze(&[
        (
            "app/page.tsx",
            "import { first } from \"../lib/first\";\n\
             import { second } from \"../lib/second\";\n\
             export default function Page() { return first() + second(); }\n",
        ),
        (
            "lib/first.ts",
            "import { helper } from \"./helper\";\n\
             export function first() { return helper(); }\n",
        ),
        ("lib/helper.ts", "export function helper() { return 1; }\n"),
        ("lib/second.ts", "export function second() { return 2; }\n"),
        ("lib/dead.ts", "export function dead() { return 3; }\n"),
    ]);
    assert!(
        snapshot.is_live("app/page.tsx#default"),
        "{:?}",
        snapshot.live
    );
    assert!(
        snapshot.is_live("lib/first.ts#first"),
        "{:?}",
        snapshot.live
    );
    assert!(
        snapshot.is_live("lib/helper.ts#helper"),
        "{:?}",
        snapshot.live
    );
    assert!(
        snapshot.is_live("lib/second.ts#second"),
        "{:?}",
        snapshot.live
    );
    assert!(
        snapshot.is_candidate("lib/dead.ts#dead"),
        "{:?}",
        snapshot.candidates
    );
    assert_reachability_invariants(&snapshot);
}

#[test]
fn adding_a_reference_moves_an_export_from_dead_to_live() {
    let dead = analyze(&[
        (
            "app/page.tsx",
            "export default function Page() { return 1; }\n",
        ),
        ("lib/value.ts", "export const value = 1;\n"),
    ]);
    assert!(
        dead.is_candidate("lib/value.ts#value"),
        "{:?}",
        dead.candidates
    );

    let live = analyze(&[
        (
            "app/page.tsx",
            "import { value } from \"../lib/value\";\n\
             export default function Page() { return value; }\n",
        ),
        ("lib/value.ts", "export const value = 1;\n"),
    ]);
    assert!(live.is_live("lib/value.ts#value"), "{:?}", live.live);
    assert!(!live.is_candidate("lib/value.ts#value"));
    assert_reachability_invariants(&live);
}

#[test]
fn removing_the_only_reference_returns_the_export_to_dead() {
    let live = analyze(&[
        (
            "app/page.tsx",
            "import { value } from \"../lib/value\";\n\
             export default function Page() { return value; }\n",
        ),
        ("lib/value.ts", "export const value = 1;\n"),
    ]);
    assert!(live.is_live("lib/value.ts#value"));
    assert_reachability_invariants(&live);

    let dead = analyze(&[
        (
            "app/page.tsx",
            "export default function Page() { return 1; }\n",
        ),
        ("lib/value.ts", "export const value = 1;\n"),
    ]);
    assert!(
        dead.is_candidate("lib/value.ts#value"),
        "{:?}",
        dead.candidates
    );
    assert_reachability_invariants(&dead);
}

#[test]
fn namespace_imports_keep_every_used_member_live() {
    let snapshot = analyze(&[
        (
            "app/page.tsx",
            "import * as api from \"../lib/api\";\n\
             export default function Page() { return api.used(); }\n",
        ),
        (
            "lib/api.ts",
            "export function used() { return helper(); }\n\
             export function helper() { return 1; }\n\
             export function unused() { return 2; }\n",
        ),
    ]);
    assert!(snapshot.is_live("lib/api.ts#used"), "{:?}", snapshot.live);
    assert!(snapshot.is_live("lib/api.ts#helper"), "{:?}", snapshot.live);
    assert!(
        snapshot.is_candidate("lib/api.ts#unused"),
        "{:?}",
        snapshot.candidates
    );
    assert_reachability_invariants(&snapshot);
}

#[test]
fn enum_member_reads_keep_the_enum_live() {
    let snapshot = analyze(&[
        (
            "app/page.tsx",
            "import { label } from \"../lib/colors\";\n\
             export default function Page() { return label(); }\n",
        ),
        (
            "lib/colors.ts",
            "export enum Color { Red = \"red\", Blue = \"blue\" }\n\
             export function label() { return Color.Red; }\n\
             export enum Unused { Green = \"green\" }\n",
        ),
    ]);
    assert!(
        snapshot.is_live("lib/colors.ts#label"),
        "{:?}",
        snapshot.live
    );
    assert!(
        snapshot.is_live("lib/colors.ts#Color"),
        "enum reads must keep the enum live: {:?}",
        snapshot.live
    );
    assert!(
        snapshot.is_candidate("lib/colors.ts#Unused"),
        "{:?}",
        snapshot.candidates
    );
    assert_reachability_invariants(&snapshot);
}

#[test]
fn internal_only_requires_no_live_cross_file_use() {
    let snapshot = analyze(&[
        (
            "app/page.tsx",
            "import { used } from \"../lib/api\";\n\
             export default function Page() { return used(); }\n",
        ),
        (
            "lib/api.ts",
            "export function used() { return helper(); }\n\
             export function helper() { return 1; }\n",
        ),
    ]);
    assert!(snapshot.is_live("lib/api.ts#used"), "{:?}", snapshot.live);
    assert!(snapshot.is_live("lib/api.ts#helper"), "{:?}", snapshot.live);
    assert!(
        snapshot
            .internal_only
            .iter()
            .any(|key| key == "lib/api.ts#helper"),
        "a helper used only inside its module is internal: {:?}",
        snapshot.internal_only
    );
    assert!(
        !snapshot
            .internal_only
            .iter()
            .any(|key| key == "lib/api.ts#used"),
        "an export imported by an entry is external: {:?}",
        snapshot.internal_only
    );
    assert_reachability_invariants(&snapshot);
}

#[test]
fn generated_import_graphs_preserve_the_reachability_invariants() {
    let mut state = 0x1234_5678_9abc_def0_u64;
    let mut next = || {
        state = state
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        state
    };
    for round in 0..12 {
        let modules = 3 + (next() % 6) as usize;
        let reachable: Vec<bool> = (0..modules).map(|_| next() % 2 == 0).collect();
        let mut files: Vec<(String, String)> = Vec::new();
        let mut imports = String::new();
        let mut calls = String::new();
        for (index, reachable) in reachable.iter().enumerate() {
            if *reachable {
                imports.push_str(&format!(
                    "import {{ value{index} }} from \"../lib/m{index}\";\n"
                ));
                calls.push_str(&format!("value{index}() + "));
            }
            files.push((
                format!("lib/m{index}.ts"),
                format!("export function value{index}() {{ return {index}; }}\n"),
            ));
        }
        if calls.is_empty() {
            calls.push('0');
        }
        files.push((
            "app/page.tsx".to_string(),
            format!("{imports}export default function Page() {{ return {calls}0; }}\n"),
        ));
        let borrowed: Vec<(&str, &str)> = files
            .iter()
            .map(|(path, content)| (path.as_str(), content.as_str()))
            .collect();
        let snapshot = analyze(&borrowed);
        assert!(
            snapshot.is_live("app/page.tsx#default"),
            "round {round}: page is not live"
        );
        for (index, reachable) in reachable.iter().enumerate() {
            let key = format!("lib/m{index}.ts#value{index}");
            if *reachable {
                assert!(
                    snapshot.is_live(&key),
                    "round {round}: {key} should be live"
                );
            } else {
                assert!(
                    snapshot.is_candidate(&key),
                    "round {round}: {key} should be dead, live={:?}",
                    snapshot.live
                );
            }
        }
        assert_reachability_invariants(&snapshot);
    }
}

/// Finite model of namespace value uses. A namespace binding consumed as a
/// value (spread, array, alias, shorthand, call argument, return, destructure)
/// must link the consumer to every export of the target module and witness
/// each export from a consumer entry, never as its own witness. A static or
/// literal-computed member read must resolve only the read export instead of
/// widening the module.
#[test]
fn every_module_level_namespace_value_shape_reaches_every_export() {
    let value_shapes = [
        (
            "spread",
            "const holder = { ...lib };\nexport default function Page() { return holder; }\n",
        ),
        (
            "array",
            "const holder = [lib];\nexport default function Page() { return holder; }\n",
        ),
        (
            "alias",
            "const holder = lib;\nexport default function Page() { return holder; }\n",
        ),
        (
            "shorthand",
            "const holder = { lib };\nexport default function Page() { return holder; }\n",
        ),
        (
            "call",
            "collect(lib);\nexport default function Page() { return null; }\n",
        ),
        (
            "return",
            "function pass() { return lib; }\nexport default function Page() { return pass(); }\n",
        ),
        (
            "destructure",
            "const { used } = lib;\nexport default function Page() { return used; }\n",
        ),
    ];
    let member_shapes = [
        (
            "member",
            "export default function Page() { return lib.used; }\n",
        ),
        (
            "computed",
            "export default function Page() { return lib[\"used\"]; }\n",
        ),
    ];
    let mut files: Vec<(String, String)> = vec![(
        "lib/collect.ts".to_string(),
        "export function collect(value: unknown) { return value; }\n".to_string(),
    )];
    for (name, body) in &value_shapes {
        files.push((
            format!("lib/lib-{name}.ts"),
            "export const used = 1;\nexport const other = 2;\n".to_string(),
        ));
        files.push((
            format!("app/{name}/page.tsx"),
            format!(
                "import * as lib from \"../../lib/lib-{name}\";\nimport {{ collect }} from \"../../lib/collect\";\n{body}"
            ),
        ));
    }
    for (name, body) in &member_shapes {
        files.push((
            format!("lib/lib-{name}.ts"),
            "export const used = 1;\nexport const other = 2;\n".to_string(),
        ));
        files.push((
            format!("app/{name}/page.tsx"),
            format!(
                "import * as lib from \"../../lib/lib-{name}\";\nimport {{ collect }} from \"../../lib/collect\";\n{body}"
            ),
        ));
    }
    let borrowed: Vec<(&str, &str)> = files
        .iter()
        .map(|(path, content)| (path.as_str(), content.as_str()))
        .collect();
    let snapshot = analyze(&borrowed);

    for (name, _) in &value_shapes {
        let target = format!("lib/lib-{name}.ts");
        assert!(
            !snapshot.unknowns.iter().any(|unknown| {
                unknown.file == target
                    && unknown.reason.contains("namespace import used as a value")
            }),
            "{name} widened instead of linking known exports: {:?}",
            snapshot.unknowns
        );
        let entries = [
            format!("app/{name}/page.tsx#__module__"),
            format!("app/{name}/page.tsx#default"),
        ];
        for export in ["used", "other"] {
            let symbol = format!("lib/lib-{name}.ts#{export}");
            assert!(
                snapshot.is_live(&symbol),
                "{name} {export} should be live: {:?}",
                snapshot.candidates
            );
            let witness = snapshot
                .witnesses
                .iter()
                .find(|witness| witness.symbol == symbol)
                .unwrap_or_else(|| panic!("{name} {export} has no witness"));
            assert!(
                witness.path.len() > 1,
                "{name} {export} must not be its own witness: {witness:?}"
            );
            assert!(
                entries.contains(&witness.path[0]),
                "{name} {export} witness should start at a consumer entry: {witness:?}"
            );
            assert_eq!(
                witness.path.last().map(String::as_str),
                Some(symbol.as_str()),
                "{name} {export}: {witness:?}"
            );
        }
    }

    for (name, _) in &member_shapes {
        let used = format!("lib/lib-{name}.ts#used");
        let other = format!("lib/lib-{name}.ts#other");
        assert!(
            snapshot.is_live(&used),
            "{name} should resolve the read member: {:?}",
            snapshot.candidates
        );
        let witness = snapshot
            .witnesses
            .iter()
            .find(|witness| witness.symbol == used)
            .unwrap_or_else(|| panic!("{name} used has no witness"));
        assert!(
            witness
                .path
                .contains(&format!("app/{name}/page.tsx#default")),
            "{name} witness should pass through the page: {witness:?}"
        );
        assert!(
            snapshot.is_candidate(&other),
            "{name} must not widen to an unread export: {:?}",
            snapshot.live
        );
        assert!(
            !snapshot
                .unknowns
                .iter()
                .any(|unknown| unknown.file == format!("lib/lib-{name}.ts")),
            "{name} should resolve without an unknown: {:?}",
            snapshot.unknowns
        );
    }
}
