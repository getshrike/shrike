use std::collections::BTreeSet;

use super::*;

#[test]
fn batch_impact_uses_orphan_spans_not_file_lines() {
    let directory = tempfile::tempdir().expect("tempdir");
    std::fs::create_dir_all(directory.path().join("src")).expect("mkdir");
    std::fs::write(
        directory.path().join("src/a.ts"),
        "export const one = 1;\n\nexport const two = () => {\n  return 2;\n};\n",
    )
    .expect("write");
    let snapshot = shrike_graph::analyze_paths(
        directory.path(),
        &shrike_core::EngineConfig::default(),
        &["src/a.ts".to_string()],
    );
    let one = snapshot.symbol("src/a.ts#one").expect("symbol");
    let file = snapshot
        .files
        .iter()
        .find(|file| file.path == "src/a.ts")
        .expect("file");
    assert!(file.lines > one.lines);
    let batches =
        crate::cascade::partition(&snapshot, &BTreeSet::from(["src/a.ts#one".to_string()]));
    assert_eq!(batches.len(), 1);
    assert_eq!(batches[0].lines, one.lines);
    assert_eq!(batches[0].symbols, 1);
    assert_eq!(batches[0].files, 1);
}

#[test]
fn partition_keeps_a_declaration_with_its_re_export() {
    let directory = tempfile::tempdir().expect("tempdir");
    std::fs::create_dir_all(directory.path().join("src")).expect("mkdir");
    std::fs::write(
        directory.path().join("src/a.ts"),
        "export function dead() { return 1; }\n",
    )
    .expect("write");
    std::fs::write(
        directory.path().join("src/index.ts"),
        "export { dead } from \"./a.ts\";\nexport const live = 1;\n",
    )
    .expect("write");
    let snapshot = shrike_graph::analyze_paths(
        directory.path(),
        &shrike_core::EngineConfig::default(),
        &["src/a.ts".to_string(), "src/index.ts".to_string()],
    );
    assert!(snapshot.symbol("src/index.ts#dead").is_some());
    let batches = crate::cascade::partition(
        &snapshot,
        &BTreeSet::from(["src/a.ts#dead".to_string(), "src/index.ts#dead".to_string()]),
    );
    assert_eq!(batches.len(), 1);
    assert_eq!(batches[0].symbols, 2);
    assert_eq!(batches[0].files, 2);
}

#[test]
fn empty_snapshots_are_comparable_and_empty() {
    let snapshot = shrike_graph::build_snapshot(
        std::path::Path::new("."),
        Vec::new(),
        &shrike_core::EngineConfig::default(),
    );
    let delta = compute_delta(&snapshot, &snapshot, None, "a".into(), "b".into(), false);
    assert!(delta.is_empty());
    assert!(delta.incomparable.is_none());
}

fn analyze_dir(root: &std::path::Path) -> shrike_graph::GraphSnapshot {
    shrike_graph::analyze_paths(
        root,
        &shrike_core::EngineConfig::default(),
        &["src/a.ts".to_string(), "app/page.tsx".to_string()],
    )
}

fn guard_sources(root: &std::path::Path) -> std::collections::BTreeMap<String, String> {
    std::collections::BTreeMap::from([(
        "src/a.ts".to_string(),
        std::fs::read_to_string(root.join("src/a.ts")).expect("source"),
    )])
}

#[test]
fn guard_and_go_flags_retained_dead_declaration() {
    let base_dir = tempfile::tempdir().expect("base");
    let head_dir = tempfile::tempdir().expect("head");
    for directory in [&base_dir, &head_dir] {
        std::fs::create_dir_all(directory.path().join("src")).expect("mkdir");
        std::fs::create_dir_all(directory.path().join("app")).expect("mkdir");
        std::fs::write(
            directory.path().join("app/page.tsx"),
            "import { caller } from \"../src/a\";\nexport default function Page() { return caller(); }\n",
        )
        .expect("page write");
    }
    std::fs::write(
        base_dir.path().join("src/a.ts"),
        "export function oldPath() {\n  return 1;\n}\nexport function caller() {\n  return oldPath();\n}\n",
    )
    .expect("base write");
    std::fs::write(
        head_dir.path().join("src/a.ts"),
        "export function oldPath() {\n  if (false) {\n    return 1;\n  }\n}\n",
    )
    .expect("head write");
    let base = analyze_dir(base_dir.path());
    let head = analyze_dir(head_dir.path());
    assert!(base.is_live("src/a.ts#oldPath"));
    assert!(!head.is_live("src/a.ts#oldPath"));
    let report = crate::detect_guard_and_go(
        &base,
        &head,
        &guard_sources(base_dir.path()),
        &guard_sources(head_dir.path()),
    );
    assert_eq!(report.summary.findings, 1, "{report:?}");
    let finding = &report.findings[0];
    assert_eq!(finding.code, "guard_and_go");
    assert_eq!(finding.details.symbol, "src/a.ts#oldPath");
    assert!(finding.details.head_guard.contains("if ("));
    assert!(finding.details.retained_lines > 0);
    assert!(!finding.details.base_witness.is_empty());
}

#[test]
fn guard_and_go_ignores_a_deleted_declaration() {
    let base_dir = tempfile::tempdir().expect("base");
    let head_dir = tempfile::tempdir().expect("head");
    for directory in [&base_dir, &head_dir] {
        std::fs::create_dir_all(directory.path().join("src")).expect("mkdir");
        std::fs::create_dir_all(directory.path().join("app")).expect("mkdir");
        std::fs::write(
            directory.path().join("app/page.tsx"),
            "import { caller } from \"../src/a\";\nexport default function Page() { return caller(); }\n",
        )
        .expect("page write");
    }
    std::fs::write(
        base_dir.path().join("src/a.ts"),
        "export function oldPath() {\n  return 1;\n}\nexport function caller() {\n  return oldPath();\n}\n",
    )
    .expect("base write");
    std::fs::write(head_dir.path().join("src/a.ts"), "export const keep = 1;\n")
        .expect("head write");
    let base = analyze_dir(base_dir.path());
    let head = analyze_dir(head_dir.path());
    let report = crate::detect_guard_and_go(
        &base,
        &head,
        &guard_sources(base_dir.path()),
        &guard_sources(head_dir.path()),
    );
    assert_eq!(report.summary.findings, 0, "{report:?}");
}

#[test]
fn guard_and_go_ignores_an_existing_guard() {
    let base_dir = tempfile::tempdir().expect("base");
    let head_dir = tempfile::tempdir().expect("head");
    for directory in [&base_dir, &head_dir] {
        std::fs::create_dir_all(directory.path().join("src")).expect("mkdir");
    }
    let guarded = "export function oldPath() {\n  if (featureEnabled) {\n    return 1;\n  }\n}\n";
    std::fs::write(
        base_dir.path().join("src/a.ts"),
        format!("{guarded}export function caller() {{\n  return oldPath();\n}}\n"),
    )
    .expect("base write");
    std::fs::write(head_dir.path().join("src/a.ts"), guarded).expect("head write");
    let base = analyze_dir(base_dir.path());
    let head = analyze_dir(head_dir.path());
    let report = crate::detect_guard_and_go(
        &base,
        &head,
        &guard_sources(base_dir.path()),
        &guard_sources(head_dir.path()),
    );
    assert_eq!(report.summary.findings, 0, "{report:?}");
}

#[test]
fn guard_and_go_ignores_a_feature_flag_guard() {
    let base_dir = tempfile::tempdir().expect("base");
    let head_dir = tempfile::tempdir().expect("head");
    for directory in [&base_dir, &head_dir] {
        std::fs::create_dir_all(directory.path().join("src")).expect("mkdir");
        std::fs::create_dir_all(directory.path().join("app")).expect("mkdir");
        std::fs::write(
            directory.path().join("app/page.tsx"),
            "import { caller } from \"../src/a\";\nexport default function Page() { return caller(); }\n",
        )
        .expect("page write");
    }
    std::fs::write(
        base_dir.path().join("src/a.ts"),
        "export function oldPath() {\n  return 1;\n}\nexport function caller() {\n  return oldPath();\n}\n",
    )
    .expect("base write");
    std::fs::write(
        head_dir.path().join("src/a.ts"),
        "export function oldPath() {\n  if (useFeature(\"new-path\")) {\n    return 1;\n  }\n}\n",
    )
    .expect("head write");
    let base = analyze_dir(base_dir.path());
    let head = analyze_dir(head_dir.path());
    let report = crate::detect_guard_and_go(
        &base,
        &head,
        &guard_sources(base_dir.path()),
        &guard_sources(head_dir.path()),
    );
    assert_eq!(report.summary.findings, 0, "{report:?}");
    assert_eq!(report.summary.suppressed, 1);
}

#[test]
fn guard_and_go_ignores_a_deprecation_shim() {
    let base_dir = tempfile::tempdir().expect("base");
    let head_dir = tempfile::tempdir().expect("head");
    for directory in [&base_dir, &head_dir] {
        std::fs::create_dir_all(directory.path().join("src")).expect("mkdir");
        std::fs::create_dir_all(directory.path().join("app")).expect("mkdir");
        std::fs::write(
            directory.path().join("app/page.tsx"),
            "import { caller } from \"../src/a\";\nexport default function Page() { return caller(); }\n",
        )
        .expect("page write");
    }
    std::fs::write(
        base_dir.path().join("src/a.ts"),
        "export function oldPath() {\n  return 1;\n}\nexport function caller() {\n  return oldPath();\n}\n",
    )
    .expect("base write");
    std::fs::write(
        head_dir.path().join("src/a.ts"),
        "/** @deprecated use newPath */\nexport function oldPath() {\n  if (false) {\n    return 1;\n  }\n}\n",
    )
    .expect("head write");
    let base = analyze_dir(base_dir.path());
    let head = analyze_dir(head_dir.path());
    let report = crate::detect_guard_and_go(
        &base,
        &head,
        &guard_sources(base_dir.path()),
        &guard_sources(head_dir.path()),
    );
    assert_eq!(report.summary.findings, 0, "{report:?}");
    assert_eq!(report.summary.suppressed, 1);
}

#[test]
fn guard_and_go_does_not_panic_when_the_base_file_is_shorter() {
    let base_dir = tempfile::tempdir().expect("base");
    let head_dir = tempfile::tempdir().expect("head");
    for directory in [&base_dir, &head_dir] {
        std::fs::create_dir_all(directory.path().join("src")).expect("mkdir");
        std::fs::create_dir_all(directory.path().join("app")).expect("mkdir");
        std::fs::write(
            directory.path().join("app/page.tsx"),
            "import { caller } from \"../src/a\";\nexport default function Page() { return caller(); }\n",
        )
        .expect("page write");
    }
    std::fs::write(
        base_dir.path().join("src/a.ts"),
        "export function caller() { return 1; }\n",
    )
    .expect("base write");
    std::fs::write(
        head_dir.path().join("src/a.ts"),
        "export function oldPath() {\n  if (false) {\n    return 1;\n  }\n}\n",
    )
    .expect("head write");
    let base = analyze_dir(base_dir.path());
    let head = analyze_dir(head_dir.path());
    let report = crate::detect_guard_and_go(
        &base,
        &head,
        &guard_sources(base_dir.path()),
        &guard_sources(head_dir.path()),
    );
    assert_eq!(report.summary.findings, 0, "{report:?}");
}

#[test]
fn guard_and_go_honors_the_suppression_comment() {
    let base_dir = tempfile::tempdir().expect("base");
    let head_dir = tempfile::tempdir().expect("head");
    for directory in [&base_dir, &head_dir] {
        std::fs::create_dir_all(directory.path().join("src")).expect("mkdir");
        std::fs::create_dir_all(directory.path().join("app")).expect("mkdir");
        std::fs::write(
            directory.path().join("app/page.tsx"),
            "import { caller } from \"../src/a\";\nexport default function Page() { return caller(); }\n",
        )
        .expect("page write");
    }
    std::fs::write(
        base_dir.path().join("src/a.ts"),
        "export function oldPath() {\n  return 1;\n}\nexport function caller() {\n  return oldPath();\n}\n",
    )
    .expect("base write");
    std::fs::write(
        head_dir.path().join("src/a.ts"),
        "// shrike-ignore guard-and-go -- compatibility shim\nexport function oldPath() {\n  if (false) {\n    return 1;\n  }\n}\n",
    )
    .expect("head write");
    let base = analyze_dir(base_dir.path());
    let head = analyze_dir(head_dir.path());
    let report = crate::detect_guard_and_go(
        &base,
        &head,
        &guard_sources(base_dir.path()),
        &guard_sources(head_dir.path()),
    );
    assert_eq!(report.summary.findings, 0, "{report:?}");
    assert_eq!(report.summary.suppressed, 1);
}
