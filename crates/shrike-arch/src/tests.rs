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
