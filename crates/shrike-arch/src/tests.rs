use super::*;
use shrike_graph::GraphSnapshot;

fn snapshot() -> GraphSnapshot {
    serde_json::from_value(serde_json::json!({
            "schemaVersion": "1.0",
            "protocolVersion": "1.0",
            "toolVersion": "0.0.0",
            "configHash": "blake3:00",
            "resolverHash": "blake3:00",
            "files": [
                {"path": "src/ui/a.ts", "contentHash": "blake3:00", "moduleKind": "esm", "parseStatus": "ok", "generated": false, "package": "@probe/ui", "publicApi": false, "lines": 10},
                {"path": "src/data/b.ts", "contentHash": "blake3:00", "moduleKind": "esm", "parseStatus": "ok", "generated": false, "package": "@probe/data", "publicApi": false, "lines": 10}
            ],
            "symbols": [
                {"key": "src/ui/a.ts#a", "name": "a", "kind": "function", "file": "src/ui/a.ts", "span": {"start": 0, "end": 1, "line": 1, "column": 1}, "exported": true, "entry": false, "publicApi": false, "generated": false, "typeOnly": false, "lines": 1},
                {"key": "src/data/b.ts#b", "name": "b", "kind": "function", "file": "src/data/b.ts", "span": {"start": 0, "end": 1, "line": 1, "column": 1}, "exported": true, "entry": false, "publicApi": false, "generated": false, "typeOnly": false, "lines": 1}
            ],
            "modules": [],
            "entries": [],
            "edges": [
                {"source": "src/ui/a.ts#a", "target": "src/data/b.ts#b", "kind": "import", "certainty": "certain", "file": "src/ui/a.ts", "span": {"start": 0, "end": 1, "line": 1, "column": 1}}
            ],
            "sccs": [["src/ui/a.ts#a", "src/data/b.ts#b"]],
            "live": [],
            "candidates": [],
            "unusedFiles": [],
            "internalOnly": [],
            "witnesses": [],
            "proofs": [],
            "unknowns": [],
            "diagnostics": [],
            "graphHash": "blake3:11"
        }))
        .expect("fixture")
}

#[test]
fn reports_cycles_from_sccs() {
    let report = analyze(&snapshot(), &ArchOptions::default());
    assert_eq!(report.summary.cycles, 1);
    assert_eq!(report.cycles[0].size, 2);
    assert!(report.cycles[0].id.starts_with("cyc:"));
}

#[test]
fn a_cycle_groups_its_files_by_workspace_package() {
    let report = analyze(&snapshot(), &ArchOptions::default());
    assert_eq!(
        report.cycles[0].packages,
        vec!["@probe/data".to_string(), "@probe/ui".to_string()]
    );
}

#[test]
fn three_file_cycle_keeps_every_file() {
    let mut snapshot = snapshot();
    snapshot.files.push(
        serde_json::from_value(serde_json::json!({
            "path": "src/lib/c.ts", "contentHash": "blake3:00", "moduleKind": "esm",
            "parseStatus": "ok", "generated": false, "publicApi": false, "lines": 10
        }))
        .expect("file"),
    );
    snapshot.symbols.push(
        serde_json::from_value(serde_json::json!({
            "key": "src/lib/c.ts#c", "name": "c", "kind": "function", "file": "src/lib/c.ts",
            "span": {"start": 0, "end": 1, "line": 1, "column": 1}, "exported": true,
            "entry": false, "publicApi": false, "generated": false, "typeOnly": false, "lines": 1
        }))
        .expect("symbol"),
    );
    snapshot.sccs = vec![vec![
        "src/ui/a.ts#a".to_string(),
        "src/data/b.ts#b".to_string(),
        "src/lib/c.ts#c".to_string(),
    ]];
    let report = analyze(&snapshot, &ArchOptions::default());
    assert_eq!(report.summary.cycles, 1);
    assert_eq!(report.cycles[0].size, 3);
    assert_eq!(
        report.cycles[0].files,
        vec!["src/data/b.ts", "src/lib/c.ts", "src/ui/a.ts"]
    );
}

#[test]
fn a_single_symbol_scc_without_a_self_edge_is_not_a_cycle() {
    let mut snapshot = snapshot();
    snapshot.sccs = vec![vec!["src/ui/a.ts#a".to_string()]];
    let report = analyze(&snapshot, &ArchOptions::default());
    assert_eq!(report.summary.cycles, 0);
}

#[test]
fn a_self_loop_is_a_cycle_with_a_two_step_path() {
    let mut snapshot = snapshot();
    snapshot.sccs = vec![vec!["src/ui/a.ts#a".to_string()]];
    let mut edge = snapshot.edges[0].clone();
    edge.source = "src/ui/a.ts#a".to_string();
    edge.target = "src/ui/a.ts#a".to_string();
    snapshot.edges.push(edge);
    let report = analyze(&snapshot, &ArchOptions::default());
    assert_eq!(report.summary.cycles, 1);
    assert_eq!(report.cycles[0].size, 1);
    assert_eq!(
        report.cycles[0].path,
        vec!["src/ui/a.ts#a", "src/ui/a.ts#a"]
    );
}

#[test]
fn a_cycle_reports_its_shortest_closed_path() {
    let mut snapshot = snapshot();
    let mut reverse = snapshot.edges[0].clone();
    reverse.source = "src/data/b.ts#b".to_string();
    reverse.target = "src/ui/a.ts#a".to_string();
    snapshot.edges.push(reverse);
    let report = analyze(&snapshot, &ArchOptions::default());
    assert_eq!(report.summary.cycles, 1);
    assert_eq!(
        report.cycles[0].path,
        vec!["src/data/b.ts#b", "src/ui/a.ts#a", "src/data/b.ts#b"]
    );
}

#[test]
fn policy_rules_forbid_import_specifiers_by_pattern() {
    let mut snapshot = snapshot();
    snapshot.modules.push(
        serde_json::from_value(serde_json::json!({
            "path": "src/ui/a.ts",
            "file": "src/ui/a.ts",
            "specifiers": ["node:child_process", "react"],
            "resolved": [],
            "unresolved": [],
            "external": ["node:child_process", "react"],
            "typeRefs": []
        }))
        .expect("module"),
    );
    snapshot.modules.push(
        serde_json::from_value(serde_json::json!({
            "path": "src/data/b.ts",
            "file": "src/data/b.ts",
            "specifiers": ["node:child_process"],
            "resolved": [],
            "unresolved": [],
            "external": ["node:child_process"],
            "typeRefs": []
        }))
        .expect("module"),
    );
    let options = ArchOptions {
        preset: None,
        zones: Vec::new(),
        policies: vec![PolicyRule::new(
            "no-node-in-client",
            &["src/ui/**"],
            &["child_process"],
        )],
    };
    let report = analyze(&snapshot, &options);
    assert_eq!(report.summary.violations, 1);
    assert_eq!(report.violations[0].source_file, "src/ui/a.ts");
    assert_eq!(report.violations[0].target_file, "node:child_process");
    assert_eq!(report.violations[0].source_zone, "unzoned");
    assert_eq!(report.violations[0].target_zone, "external");
    assert_eq!(
        report.violations[0].rule,
        "no-node-in-client forbids import node:child_process"
    );
}

#[test]
fn the_first_matching_zone_wins() {
    let options = ArchOptions {
        preset: None,
        policies: Vec::new(),
        zones: vec![
            ZoneRule::new("outer", &["src/ui/**"], &[], &["inner"]),
            ZoneRule::new("inner", &["src/**"], &[], &[]),
            ZoneRule::new("data", &["src/data/**"], &[], &[]),
        ],
    };
    let report = analyze(&snapshot(), &options);
    assert_eq!(report.summary.violations, 1);
    assert_eq!(report.violations[0].source_zone, "outer");
}

#[test]
fn guard_file_keeps_only_touching_findings() {
    let snapshot = snapshot();
    let touching = guard_file(&snapshot, &ArchOptions::default(), "src/ui/a.ts");
    assert_eq!(touching.summary.cycles, 1);
    let unrelated = guard_file(&snapshot, &ArchOptions::default(), "src/other.ts");
    assert_eq!(unrelated.summary.cycles, 0);
    assert_eq!(unrelated.summary.violations, 0);
}

#[test]
fn reports_zone_violations() {
    let options = ArchOptions {
        preset: None,
        policies: Vec::new(),
        zones: vec![
            ZoneRule::new("ui", &["src/ui/**"], &[], &[]),
            ZoneRule::new("data", &["src/data/**"], &[], &[]),
        ],
    };
    let report = analyze(&snapshot(), &options);
    assert_eq!(report.summary.violations, 1);
    assert_eq!(report.violations[0].source_zone, "ui");
    assert_eq!(report.violations[0].target_zone, "data");
}

#[test]
fn explicit_allow_permits_an_edge() {
    let options = ArchOptions {
        preset: None,
        policies: Vec::new(),
        zones: vec![
            ZoneRule::new("ui", &["src/ui/**"], &["data"], &[]),
            ZoneRule::new("data", &["src/data/**"], &[], &[]),
        ],
    };
    let report = analyze(&snapshot(), &options);
    assert!(report.violations.is_empty());
}

#[test]
fn deny_wins_over_allow() {
    let options = ArchOptions {
        preset: None,
        policies: Vec::new(),
        zones: vec![
            ZoneRule::new("ui", &["src/ui/**"], &["data"], &["data"]),
            ZoneRule::new("data", &["src/data/**"], &[], &[]),
        ],
    };
    let report = analyze(&snapshot(), &options);
    assert_eq!(report.summary.violations, 1);
}

#[test]
fn unknown_zones_are_reported_not_guessed() {
    let options = ArchOptions {
        preset: None,
        policies: Vec::new(),
        zones: vec![ZoneRule::new("ui", &["src/ui/**"], &[], &[])],
    };
    let report = analyze(&snapshot(), &options);
    assert!(
        report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "unknown_zone")
    );
}

#[test]
fn output_is_deterministic() {
    let first = serde_json::to_vec(&analyze(&snapshot(), &ArchOptions::default())).unwrap();
    let second = serde_json::to_vec(&analyze(&snapshot(), &ArchOptions::default())).unwrap();
    assert_eq!(first, second);
}

const ARCH_FILES: [&str; 3] = ["src/a.ts", "src/b.ts", "src/c.ts"];
const ARCH_SYMBOLS: [&str; 3] = ["src/a.ts#a", "src/b.ts#b", "src/c.ts#c"];

fn reachable(edges: &[[bool; 3]; 3], start: usize) -> [bool; 3] {
    let mut seen = [false; 3];
    let mut stack = vec![start];
    seen[start] = true;
    while let Some(node) = stack.pop() {
        for target in 0..3 {
            if edges[node][target] && !seen[target] {
                seen[target] = true;
                stack.push(target);
            }
        }
    }
    seen
}

/// Independent strongly-connected-component partition, computed by reachability
/// rather than by the graph builder the product uses.
fn independent_sccs(edges: &[[bool; 3]; 3]) -> Vec<Vec<usize>> {
    let mut assigned = [false; 3];
    let mut groups = Vec::new();
    for node in 0..3 {
        if assigned[node] {
            continue;
        }
        let forward = reachable(edges, node);
        let mut group = Vec::new();
        for other in 0..3 {
            if !assigned[other] && forward[other] && reachable(edges, other)[node] {
                group.push(other);
            }
        }
        for &member in &group {
            assigned[member] = true;
        }
        groups.push(group);
    }
    groups
}

fn arch_snapshot(edges: &[[bool; 3]; 3], sccs: &[Vec<usize>]) -> GraphSnapshot {
    let files: Vec<serde_json::Value> = ARCH_FILES
        .iter()
        .enumerate()
        .map(|(index, path)| {
            serde_json::json!({
                "path": path,
                "contentHash": "blake3:00",
                "moduleKind": "esm",
                "parseStatus": "ok",
                "generated": false,
                "package": format!("@probe/{index}"),
                "publicApi": false,
                "lines": 10
            })
        })
        .collect();
    let symbols: Vec<serde_json::Value> = ARCH_SYMBOLS
        .iter()
        .enumerate()
        .map(|(index, key)| {
            serde_json::json!({
                "key": key,
                "name": key.rsplit_once('#').expect("key").1,
                "kind": "function",
                "file": ARCH_FILES[index],
                "span": {"start": 0, "end": 1, "line": 1, "column": 1},
                "exported": true,
                "entry": false,
                "publicApi": false,
                "generated": false,
                "typeOnly": false,
                "lines": 1
            })
        })
        .collect();
    let mut edge_values = Vec::new();
    for source in 0..3 {
        for target in 0..3 {
            if edges[source][target] {
                edge_values.push(serde_json::json!({
                    "source": ARCH_SYMBOLS[source],
                    "target": ARCH_SYMBOLS[target],
                    "kind": "import",
                    "certainty": "certain",
                    "file": ARCH_FILES[source],
                    "span": {"start": 0, "end": 1, "line": 1, "column": 1}
                }));
            }
        }
    }
    let scc_values: Vec<Vec<&str>> = sccs
        .iter()
        .map(|group| group.iter().map(|&node| ARCH_SYMBOLS[node]).collect())
        .collect();
    serde_json::from_value(serde_json::json!({
        "schemaVersion": "1.0",
        "protocolVersion": "1.0",
        "toolVersion": "0.0.0",
        "configHash": "blake3:00",
        "resolverHash": "blake3:00",
        "files": files,
        "symbols": symbols,
        "modules": [],
        "entries": [],
        "edges": edge_values,
        "sccs": scc_values,
        "live": [],
        "candidates": [],
        "unusedFiles": [],
        "internalOnly": [],
        "witnesses": [],
        "proofs": [],
        "unknowns": [],
        "diagnostics": [],
        "graphHash": "blake3:11"
    }))
    .expect("generated snapshot")
}

/// A1: every architecture cycle is the file projection of the non-trivial
/// symbol SCCs, merged only when two SCCs have the identical file set.
///
/// The harness enumerates all 512 directed graphs on three symbols, computes
/// the SCC partition independently by reachability, and checks that the report
/// contains exactly the expected file-keyed cycles with exact symbol, size, and
/// package projections. Each reported path must be a closed walk made of real
/// edges inside its own cycle.
#[test]
fn every_cycle_is_an_scc_projection() {
    let mut graphs_with_cycles = 0;
    let mut graphs_with_multiple_cycles = 0;
    let mut self_loop_cycles = 0;
    let mut three_file_cycles = 0;

    for bits in 0..(1u16 << 9) {
        let mut edges = [[false; 3]; 3];
        for (source, row) in edges.iter_mut().enumerate() {
            for (target, edge) in row.iter_mut().enumerate() {
                *edge = bits & (1 << (source * 3 + target)) != 0;
            }
        }
        let sccs = independent_sccs(&edges);
        let snapshot = arch_snapshot(&edges, &sccs);
        let report = analyze(&snapshot, &ArchOptions::default());

        let mut expected: std::collections::BTreeMap<
            Vec<String>,
            std::collections::BTreeSet<String>,
        > = std::collections::BTreeMap::new();
        for group in &sccs {
            let self_loop = group.len() == 1 && edges[group[0]][group[0]];
            if group.len() == 1 && !self_loop {
                continue;
            }
            let files: Vec<String> = group
                .iter()
                .map(|&node| ARCH_FILES[node].to_string())
                .collect();
            let symbols: std::collections::BTreeSet<String> = group
                .iter()
                .map(|&node| ARCH_SYMBOLS[node].to_string())
                .collect();
            expected.entry(files).or_default().extend(symbols);
        }

        assert_eq!(
            report.summary.cycles as usize,
            report.cycles.len(),
            "bits {bits}: summary does not project the cycles"
        );
        assert_eq!(
            report.cycles.len(),
            expected.len(),
            "bits {bits}: cycle count is not the projected SCC count"
        );
        assert!(report.violations.is_empty());

        let mut ids = std::collections::BTreeSet::new();
        for (files, symbols) in &expected {
            let cycle = report
                .cycles
                .iter()
                .find(|cycle| &cycle.files == files)
                .unwrap_or_else(|| panic!("bits {bits}: missing cycle for {files:?}"));
            assert!(
                ids.insert(cycle.id.as_str()),
                "bits {bits}: duplicate cycle id"
            );
            assert!(cycle.id.starts_with("cyc:"));
            assert_eq!(cycle.size as usize, symbols.len());
            assert_eq!(
                cycle
                    .symbols
                    .iter()
                    .cloned()
                    .collect::<std::collections::BTreeSet<_>>(),
                *symbols
            );
            let mut expected_packages: Vec<String> = files
                .iter()
                .map(|file| {
                    let index = ARCH_FILES
                        .iter()
                        .position(|candidate| candidate == file)
                        .expect("known file");
                    format!("@probe/{index}")
                })
                .collect();
            expected_packages.sort();
            expected_packages.dedup();
            assert_eq!(cycle.packages, expected_packages);

            let start = symbols.iter().next().expect("non-empty cycle");
            assert_eq!(cycle.path.first(), Some(start));
            assert_eq!(cycle.path.last(), Some(start));
            assert!(cycle.path.len() >= 2);
            for window in cycle.path.windows(2) {
                let source = ARCH_SYMBOLS
                    .iter()
                    .position(|symbol| *symbol == window[0])
                    .unwrap_or_else(|| panic!("bits {bits}: path symbol outside the model"));
                let target = ARCH_SYMBOLS
                    .iter()
                    .position(|symbol| *symbol == window[1])
                    .unwrap_or_else(|| panic!("bits {bits}: path symbol outside the model"));
                assert!(
                    edges[source][target],
                    "bits {bits}: path edge {} -> {} does not exist",
                    window[0], window[1]
                );
            }

            self_loop_cycles += usize::from(files.len() == 1);
            three_file_cycles += usize::from(files.len() == 3);
        }

        for pair in report.cycles.windows(2) {
            let (left, right) = (&pair[0], &pair[1]);
            let ordered = left.size > right.size
                || (left.size == right.size
                    && (left.files.first() < right.files.first()
                        || (left.files.first() == right.files.first() && left.id < right.id)));
            assert!(ordered, "bits {bits}: cycles are not canonically ordered");
        }

        if !expected.is_empty() {
            graphs_with_cycles += 1;
        }
        if expected.len() >= 2 {
            graphs_with_multiple_cycles += 1;
        }
    }

    assert!(graphs_with_cycles >= 200, "too few cyclic graphs");
    assert!(
        graphs_with_multiple_cycles >= 50,
        "too few graphs with multiple cycles"
    );
    assert!(self_loop_cycles >= 1, "no self-loop cycle was exercised");
    assert!(three_file_cycles >= 1, "no three-file cycle was exercised");
}
