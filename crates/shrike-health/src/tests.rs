use crate::{FileChurn, HealthCoverage, HealthInput, HealthOptions, analyze, cyclomatic_of};

fn health(source: &str) -> crate::HealthReport {
    analyze(
        &[HealthInput::new("src/a.ts", source, false, "ok", 50)],
        &HealthOptions::default(),
        "blake3:00",
    )
}

#[test]
fn straight_line_function_is_one() {
    let values = cyclomatic_of("export function f() { return 1; }");
    assert_eq!(values, vec![1]);
}

#[test]
fn counts_each_decision() {
    let source = r#"
export function f(a: number, b: number) {
  if (a && b) {
    return 1;
  } else if (a || b) {
    return 2;
  }
  for (let i = 0; i < 10; i++) {
    if (i % 2 === 0) continue;
  }
  while (a) { a--; }
  switch (a) {
    case 1: return 1;
    case 2: return 2;
    default: return 0;
  }
  try { return a; } catch { return 0; }
}
"#;
    // 1 + if + && + else-if + || + for + if + while + 2 cases + catch = 11
    assert_eq!(cyclomatic_of(source), vec![11]);
}

#[test]
fn jsx_branch_counts_as_a_decision() {
    let source =
        "export function App({ ok }: { ok: boolean }) { return <div>{ok ? <A /> : <B />}</div>; }";
    assert_eq!(cyclomatic_of(source), vec![2]);
}

#[test]
fn nested_functions_are_measured_separately() {
    let source = r#"
export function outer() {
  const inner = (a: number) => a > 0 ? 1 : 0;
  return inner(1);
}
"#;
    let mut values = cyclomatic_of(source);
    values.sort_unstable();
    assert_eq!(values, vec![1, 2]);
}

#[test]
fn reports_sorted_functions_and_file_totals() {
    let report = health(
        "export function simple() { return 1; }\nexport function complex(a: number) { if (a) { return 1; } return 0; }\n",
    );
    assert_eq!(report.summary.functions, 2);
    assert_eq!(report.summary.files, 1);
    assert_eq!(report.functions[0].cyclomatic, 2);
    assert_eq!(report.functions[1].cyclomatic, 1);
    assert_eq!(report.files[0].functions, 2);
    assert_eq!(report.files[0].max_cyclomatic, 2);
}

#[test]
fn generated_and_unparsed_files_are_skipped() {
    let report = analyze(
        &[
            HealthInput::new("src/a.ts", "export function f() {}", true, "ok", 1),
            HealthInput::new("src/b.ts", "export function g() {}", false, "error", 1),
        ],
        &HealthOptions::default(),
        "blake3:00",
    );
    assert!(report.functions.is_empty());
}

#[test]
fn crap_uses_coverage_when_present() {
    let options = HealthOptions {
        coverage: vec![HealthCoverage {
            symbol: "src/a.ts#f".to_string(),
            covered_basis_points: 5_000,
        }],
        ..HealthOptions::default()
    };
    let report = analyze(
        &[HealthInput::new(
            "src/a.ts",
            "export function f(a: number) { if (a) return 1; return 0; }",
            false,
            "ok",
            1,
        )],
        &options,
        "blake3:00",
    );
    assert_eq!(report.functions[0].cyclomatic, 2);
    assert_eq!(report.functions[0].crap_basis_points, Some(30_000));
}

#[test]
fn crap_is_unknown_without_coverage() {
    let report = health("export function f(a: number) { if (a) return 1; return 0; }");
    assert_eq!(report.functions[0].crap_basis_points, None);
    assert_eq!(report.summary.high_crap, 0);
}

#[test]
fn hotspots_score_complexity_by_churn() {
    let options = HealthOptions {
        hotspots: true,
        churn: vec![FileChurn {
            file: "src/a.ts".to_string(),
            commits: 5,
        }],
        ..HealthOptions::default()
    };
    let report = analyze(
        &[HealthInput::new(
            "src/a.ts",
            "export function f(a: number) { if (a) return 1; return 0; }",
            false,
            "ok",
            3,
        )],
        &options,
        "blake3:00",
    );
    assert_eq!(report.hotspots.len(), 1);
    assert_eq!(report.hotspots[0].file, "src/a.ts");
    assert_eq!(report.hotspots[0].cyclomatic, 2);
    assert_eq!(report.hotspots[0].churn, 5);
    assert_eq!(report.hotspots[0].score, 10);
}

#[test]
fn output_is_deterministic() {
    let source = "export function a(x: number) { if (x) return 1; return 0; }";
    let first = serde_json::to_vec(&health(source)).unwrap();
    let second = serde_json::to_vec(&health(source)).unwrap();
    assert_eq!(first, second);
}
