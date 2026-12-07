use crate::{
    FileChurn, HealthCoverage, HealthInput, HealthOptions, HealthReport, analyze, cyclomatic_of,
};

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

/// Deterministic generator for the health property harness.
struct Rng(u64);

impl Rng {
    fn below(&mut self, limit: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        ((self.0 >> 33) as usize) % limit
    }
}

/// Each fragment adds exactly one decision and therefore one cyclomatic point.
const DECISIONS: [&str; 9] = [
    "  if (a > 0) { a = a - 1; }\n",
    "  for (let i = 0; i < a; i++) { a = a - 1; }\n",
    "  while (a > 0) { a = a - 1; }\n",
    "  do { a = a - 1; } while (a > 0);\n",
    "  const flag = a > 0 && a < 10;\n",
    "  const other = a > 0 || a < 10;\n",
    "  const pick = a > 0 ? 1 : 2;\n",
    "  try { a = a - 1; } catch { a = 0; }\n",
    "  const fallback = a ?? 0;\n",
];

struct GeneratedFunction {
    path: String,
    name: String,
    decisions: usize,
    covered_basis_points: Option<u32>,
}

fn generated_program(rng: &mut Rng, round: usize) -> (Vec<HealthInput>, Vec<GeneratedFunction>) {
    let files = 1 + rng.below(3);
    let mut inputs = Vec::with_capacity(files);
    let mut functions = Vec::new();
    for file in 0..files {
        let path = format!("src/f{round}_{file}.ts");
        let count = 1 + rng.below(4);
        let mut source = String::new();
        for index in 0..count {
            let name = format!("f{round}_{file}_{index}");
            let decisions = rng.below(4);
            source.push_str(&format!("export function {name}(a: number) {{\n"));
            for _ in 0..decisions {
                source.push_str(DECISIONS[rng.below(DECISIONS.len())]);
            }
            source.push_str("  return a;\n}\n");
            let covered = match rng.below(5) {
                0 => None,
                1 => Some(0),
                2 => Some(2_500),
                3 => Some(5_000),
                4 => Some(10_000),
                _ => Some(10_000),
            };
            functions.push(GeneratedFunction {
                path: path.clone(),
                name,
                decisions,
                covered_basis_points: covered,
            });
        }
        let lines = u32::try_from(source.lines().count()).expect("line count");
        inputs.push(HealthInput::new(path, source, false, "ok", lines));
    }
    (inputs, functions)
}

fn expected_crap(complexity: u64, covered: u32) -> u64 {
    let uncovered = 10_000 - u64::from(covered.min(10_000));
    complexity * complexity * uncovered * uncovered / 10_000 + complexity * 10_000
}

fn assert_health_invariants(
    report: &HealthReport,
    options: &HealthOptions,
    inputs: &[HealthInput],
    generated: &[GeneratedFunction],
) {
    assert_eq!(report.summary.functions as usize, generated.len());
    assert_eq!(report.functions.len(), generated.len());

    let mut function_index = std::collections::BTreeMap::new();
    for function in &report.functions {
        function_index.insert(function.symbol.as_str(), function);
        assert!(function.start_line <= function.end_line);
        assert_eq!(
            function.lines,
            function.end_line.saturating_sub(function.start_line) + 1
        );
        assert_eq!(function.params, 1);
    }

    for expected in generated {
        let symbol = format!("{}#{}", expected.path, expected.name);
        let function = function_index
            .get(symbol.as_str())
            .unwrap_or_else(|| panic!("missing function {symbol}"));
        let complexity = 1 + u64::try_from(expected.decisions).expect("decision count");
        assert_eq!(u64::from(function.cyclomatic), complexity, "{symbol}");
        let crap = expected
            .covered_basis_points
            .map(|covered| expected_crap(complexity, covered));
        assert_eq!(function.crap_basis_points, crap, "{symbol}");
    }

    for pair in report.functions.windows(2) {
        let (left, right) = (&pair[0], &pair[1]);
        let ordered = left.cyclomatic > right.cyclomatic
            || (left.cyclomatic == right.cyclomatic
                && (left.symbol < right.symbol
                    || (left.symbol == right.symbol && left.start_line < right.start_line)));
        assert!(ordered, "health functions are not canonically ordered");
    }

    let high_complexity = report
        .functions
        .iter()
        .filter(|function| function.cyclomatic > options.complexity_threshold)
        .count();
    assert_eq!(report.summary.high_complexity as usize, high_complexity);
    let high_crap = report
        .functions
        .iter()
        .filter(|function| {
            function
                .crap_basis_points
                .is_some_and(|value| value > u64::from(options.crap_threshold) * 100)
        })
        .count();
    assert_eq!(report.summary.high_crap as usize, high_crap);

    let mut by_file: std::collections::BTreeMap<&str, Vec<&crate::FunctionHealth>> =
        std::collections::BTreeMap::new();
    for function in &report.functions {
        by_file
            .entry(function.file.as_str())
            .or_default()
            .push(function);
    }
    assert_eq!(report.summary.files as usize, by_file.len());
    assert_eq!(report.files.len(), by_file.len());
    let input_lines: std::collections::BTreeMap<&str, u32> = inputs
        .iter()
        .map(|input| (input.path.as_str(), input.lines))
        .collect();
    for (path, functions) in &by_file {
        let file = report
            .files
            .iter()
            .find(|file| file.path == *path)
            .unwrap_or_else(|| panic!("missing file {path}"));
        assert_eq!(file.functions as usize, functions.len());
        assert_eq!(file.lines, input_lines[path]);
        assert_eq!(
            file.max_cyclomatic,
            functions.iter().map(|f| f.cyclomatic).max().unwrap_or(0)
        );
        assert_eq!(
            file.max_cognitive,
            functions.iter().map(|f| f.cognitive).max().unwrap_or(0)
        );
    }
    assert_eq!(
        report.summary.functions as usize,
        by_file.values().map(Vec::len).sum::<usize>()
    );

    if options.hotspots {
        let churn: std::collections::BTreeMap<&str, u32> = options
            .churn
            .iter()
            .map(|entry| (entry.file.as_str(), entry.commits))
            .collect();
        let mut expected: Vec<(u64, &str, u32, u32)> = by_file
            .iter()
            .filter_map(|(path, functions)| {
                let path = *path;
                let commits = churn.get(path)?;
                let max = functions.iter().map(|f| f.cyclomatic).max().unwrap_or(0);
                Some((u64::from(max) * u64::from(*commits), path, max, *commits))
            })
            .collect();
        expected.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(right.1)));
        assert_eq!(report.hotspots.len(), expected.len());
        for (hotspot, (score, path, cyclomatic, commits)) in report.hotspots.iter().zip(expected) {
            assert_eq!(hotspot.file, path);
            assert_eq!(hotspot.symbol, path);
            assert_eq!(hotspot.score, score);
            assert_eq!(hotspot.cyclomatic, cyclomatic);
            assert_eq!(hotspot.churn, commits);
        }
    } else {
        assert!(report.hotspots.is_empty());
    }
}

/// H10: health totals, file aggregates, CRAP, and hotspot scores are exact
/// projections of the emitted functions.
///
/// Generated programs vary function count, decision kind and count, coverage
/// presence and basis points, both thresholds, and churn. The expected
/// complexity comes from the generator (one per fragment), and CRAP is
/// independently recomputed from the documented formula rather than from the
/// report.
#[test]
fn health_reports_are_exact_projections() {
    let mut rng = Rng(0x0004_ea17_2026);
    let mut complexity_rounds = 0;
    let mut crap_rounds = 0;
    let mut functions_seen = 0usize;

    for round in 0..48 {
        let (inputs, generated) = generated_program(&mut rng, round);
        let mut coverage = Vec::new();
        let mut churn = Vec::new();
        for function in &generated {
            if let Some(covered) = function.covered_basis_points {
                coverage.push(HealthCoverage {
                    symbol: format!("{}#{}", function.path, function.name),
                    covered_basis_points: covered,
                });
            }
        }
        for input in &inputs {
            if rng.below(2) == 1 {
                churn.push(FileChurn {
                    file: input.path.clone(),
                    commits: 1 + u32::try_from(rng.below(6)).expect("commits"),
                });
            }
        }
        let options = HealthOptions {
            complexity_threshold: 1 + u32::try_from(rng.below(8)).expect("threshold"),
            crap_threshold: u32::try_from(rng.below(101)).expect("threshold"),
            hotspots: rng.below(2) == 1,
            coverage,
            churn,
        };
        let report = analyze(&inputs, &options, "blake3:00");
        assert_health_invariants(&report, &options, &inputs, &generated);

        functions_seen += generated.len();
        if report.summary.high_complexity > 0 {
            complexity_rounds += 1;
        }
        if report.summary.high_crap > 0 {
            crap_rounds += 1;
        }
    }

    assert!(
        functions_seen >= 96,
        "too few generated functions: {functions_seen}"
    );
    assert!(
        complexity_rounds >= 8,
        "no round exercised the complexity threshold"
    );
    assert!(crap_rounds >= 8, "no round exercised the CRAP threshold");
}
