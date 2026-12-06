use crate::{
    CloneInput, DuplicationOptions, DuplicationReport, Normalization, TokenKind, detect, lex,
    normalize,
};

fn input(path: &str, source: &str) -> CloneInput {
    CloneInput::new(path, source, false, "ok", 100)
}

fn options() -> DuplicationOptions {
    DuplicationOptions {
        min_tokens: 10,
        min_lines: 2,
        ..DuplicationOptions::default()
    }
}

fn body(name: &str) -> String {
    format!(
        "export function {name}(value: number) {{\n  const doubled = value * 2;\n  const adjusted = doubled + 1;\n  const result = adjusted / 3;\n  return result + doubled;\n}}\n"
    )
}

#[test]
fn lexer_handles_comments_strings_and_regex() {
    let tokens = lex(
        "// comment\nconst pattern = /a\\/b/g; /* block */ const text = `x${1 + 2}y`; const n = 0x1f;",
    );
    assert!(tokens.iter().any(|token| token.kind == TokenKind::Regex));
    assert!(tokens.iter().any(|token| token.kind == TokenKind::Template));
    assert!(tokens.iter().any(|token| token.kind == TokenKind::Number));
    assert!(tokens.iter().all(|token| token.span.end > token.span.start));
}

#[test]
fn mild_normalization_replaces_identifiers_and_literals() {
    let tokens = lex("const value = compute(42, \"x\");");
    let normalized = normalize(&tokens, Normalization::Mild);
    assert!(normalized.contains(&"$ID".to_string()));
    assert!(normalized.contains(&"$NUM".to_string()));
    assert!(normalized.contains(&"$STR".to_string()));
    assert!(normalized.contains(&"const".to_string()));
}

#[test]
fn finds_an_exact_copy() {
    let report = detect(
        &[
            input("src/a.ts", &body("first")),
            input("src/b.ts", &body("first")),
        ],
        &options(),
        "blake3:00",
    );
    assert_eq!(report.clone_groups.len(), 1);
    let group = &report.clone_groups[0];
    assert_eq!(group.instances.len(), 2);
    assert_eq!(group.instances[0].file, "src/a.ts");
    assert_eq!(group.instances[1].file, "src/b.ts");
    assert!(group.id.starts_with("dup:"));
    assert!(group.family.starts_with("fam:"));
}

#[test]
fn mild_mode_finds_a_renamed_copy() {
    let left = body("first");
    let right = body("second");
    let report = detect(
        &[input("src/a.ts", &left), input("src/b.ts", &right)],
        &options(),
        "blake3:00",
    );
    assert_eq!(report.clone_groups.len(), 1);
    assert_eq!(report.clone_groups[0].instances.len(), 2);
}

#[test]
fn strict_mode_does_not_merge_renamed_copies() {
    let left = body("first");
    let right = "export function second(input: number) {\n  const twice = input * 2;\n  const shifted = twice + 1;\n  const quotient = shifted / 3;\n  return quotient + twice;\n}\n";
    let report = detect(
        &[input("src/a.ts", &left), input("src/b.ts", right)],
        &DuplicationOptions {
            mode: Normalization::Strict,
            ..options()
        },
        "blake3:00",
    );
    assert!(report.clone_groups.is_empty());
}

#[test]
fn near_mode_merges_one_changed_line() {
    let left = body("first");
    let right = body("first").replace(
        "const adjusted = doubled + 1;",
        "const adjusted = doubled + 2;",
    );
    let report = detect(
        &[input("src/a.ts", &left), input("src/b.ts", &right)],
        &DuplicationOptions {
            near: true,
            ..options()
        },
        "blake3:00",
    );
    assert_eq!(report.clone_groups.len(), 1);
    assert_eq!(report.clone_groups[0].instances.len(), 2);
}

#[test]
fn short_functions_are_not_reported() {
    let report = detect(
        &[
            input("src/a.ts", "export const a = 1;\n"),
            input("src/b.ts", "export const a = 1;\n"),
        ],
        &options(),
        "blake3:00",
    );
    assert!(report.clone_groups.is_empty());
}

#[test]
fn generated_and_unparsed_files_are_excluded() {
    let report = detect(
        &[
            CloneInput::new("src/a.ts", body("first"), true, "ok", 100),
            CloneInput::new("src/b.ts", body("first"), false, "error", 100),
            input("src/c.ts", &body("first")),
        ],
        &options(),
        "blake3:00",
    );
    assert!(report.clone_groups.is_empty());
    assert!(
        report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "generated_file")
    );
    assert!(
        report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "unparsed_file")
    );
}

#[test]
fn output_is_deterministic() {
    let inputs = [
        input("src/a.ts", &body("first")),
        input("src/b.ts", &body("second")),
        input("src/c.ts", &body("third")),
    ];
    let first = serde_json::to_vec(&detect(&inputs, &options(), "blake3:00")).unwrap();
    let second = serde_json::to_vec(&detect(&inputs, &options(), "blake3:00")).unwrap();
    assert_eq!(first, second);
}

#[test]
fn families_join_groups_that_share_files() {
    let shared = "export function shared(value: number) {\n  const a = value + 1;\n  const b = a * 2;\n  const c = b - 3;\n  return c;\n}\n";
    let extra = "export function extra(value: number) {\n  const a = value + 10;\n  if (a > 5) {\n    return a * 2;\n  }\n  const c = a - 3;\n  return c;\n}\n";
    let report = detect(
        &[
            input("src/a.ts", &format!("{shared}{extra}")),
            input("src/b.ts", &format!("{shared}const markerB = 1;\n{extra}")),
            input("src/c.ts", shared),
        ],
        &options(),
        "blake3:00",
    );
    assert!(report.clone_groups.len() >= 2);
    let families: std::collections::BTreeSet<&str> = report
        .clone_groups
        .iter()
        .map(|group| group.family.as_str())
        .collect();
    assert_eq!(families.len(), 1);
}

/// Deterministic generator for the duplication property harness.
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

const CLONE_SNIPPETS: [&str; 4] = [
    "export function name(value: number) {\n  const doubled = value * 2;\n  const adjusted = doubled + 1;\n  return adjusted + doubled;\n}\n",
    "export function name(items: string[]) {\n  const first = items[0];\n  const second = items[1];\n  if (first === second) { return first; }\n  return second;\n}\n",
    "export function name(input: string) {\n  const pieces = input.split(',');\n  const total = pieces.length;\n  return total;\n}\n",
    "export function name(flag: boolean) {\n  const result = flag ? 1 : 2;\n  for (let index = 0; index < result; index++) {\n    console.log(index);\n  }\n  return result;\n}\n",
];

fn generated_corpus(round: usize, rng: &mut Rng) -> Vec<CloneInput> {
    let files = 2 + rng.below(3);
    let shared_names = rng.below(2) == 1;
    let mut inputs = Vec::with_capacity(files);
    for file in 0..files {
        let mut source = String::new();
        let snippets = 1 + rng.below(4);
        for piece in 0..snippets {
            let snippet = rng.below(CLONE_SNIPPETS.len());
            let name = if shared_names {
                format!("f{snippet}")
            } else {
                format!("f{round}_{file}_{piece}_{snippet}")
            };
            source.push_str(&CLONE_SNIPPETS[snippet].replacen("name", &name, 1));
        }
        let lines = u32::try_from(source.lines().count()).expect("line count");
        inputs.push(CloneInput::new(
            format!("src/f{file}.ts"),
            source,
            false,
            "ok",
            lines,
        ));
    }
    inputs
}

fn assert_duplication_invariants(
    report: &DuplicationReport,
    options: &DuplicationOptions,
    inputs: &[CloneInput],
) {
    let input_paths: std::collections::BTreeSet<&str> =
        inputs.iter().map(|input| input.path.as_str()).collect();
    assert_eq!(report.summary.files as usize, inputs.len());
    assert_eq!(
        u64::from(report.summary.lines),
        inputs
            .iter()
            .map(|input| u64::from(input.lines))
            .sum::<u64>()
    );
    assert_eq!(report.summary.groups as usize, report.clone_groups.len());
    assert!(report.clone_groups.len() <= options.max_groups);
    assert_eq!(report.options.mode, options.mode.as_str());
    assert_eq!(report.options.near, options.near);
    assert_eq!(report.options.min_lines, options.min_lines);
    assert_eq!(report.options.min_tokens, options.min_tokens);
    assert_eq!(report.options.max_groups, options.max_groups);

    let mut instance_count = 0u64;
    let mut duplicated_lines = 0u64;
    let mut ids = std::collections::BTreeSet::new();
    for group in &report.clone_groups {
        assert!(ids.insert(group.id.as_str()), "duplicate group id");
        assert!(
            group.id.starts_with("dup:"),
            "group id is not a fingerprint"
        );
        assert!(
            group.family.starts_with("fam:"),
            "group family is not assigned"
        );
        assert!(
            group.tokens >= options.min_tokens,
            "group {} has {} tokens below minTokens {}",
            group.id,
            group.tokens,
            options.min_tokens
        );
        assert!(
            group.lines >= options.min_lines,
            "group {} has {} lines below minLines {}",
            group.id,
            group.lines,
            options.min_lines
        );
        assert!(
            group.instances.len() <= options.max_instances,
            "group {} exceeds maxInstances",
            group.id
        );
        for pair in group.instances.windows(2) {
            assert!(
                pair[0] < pair[1],
                "group {} instances are not strictly sorted",
                group.id
            );
        }
        for instance in &group.instances {
            assert!(input_paths.contains(instance.file.as_str()));
            assert!(instance.start_line >= 1);
            assert!(instance.start_line <= instance.end_line);
            assert!(instance.start <= instance.end);
        }
        instance_count += u64::try_from(group.instances.len()).expect("instance count");
        duplicated_lines += u64::from(group.lines)
            * u64::try_from(group.instances.len().saturating_sub(1)).expect("instance count");
    }
    assert_eq!(u64::from(report.summary.instances), instance_count);
    assert_eq!(u64::from(report.summary.duplicated_lines), duplicated_lines);
    let basis_points = if report.summary.lines == 0 {
        0
    } else {
        duplicated_lines * 10_000 / u64::from(report.summary.lines)
    };
    assert_eq!(
        u64::from(report.summary.duplicated_basis_points),
        basis_points
    );
    assert!(report.summary.duplicated_basis_points <= 10_000);

    for pair in report.clone_groups.windows(2) {
        let (left, right) = (&pair[0], &pair[1]);
        let ordered = left.lines > right.lines
            || (left.lines == right.lines && left.instances.len() > right.instances.len())
            || (left.lines == right.lines
                && left.instances.len() == right.instances.len()
                && left.id < right.id);
        assert!(ordered, "clone groups are not canonically ordered");
    }
}

/// C1: a duplication report is a canonical projection of its emitted groups.
///
/// Generated corpora vary the number of files, which snippets each file
/// repeats, normalization mode, near matching, both thresholds, and both caps.
/// Every emitted report must satisfy the threshold and cap invariants, sort its
/// groups and instances canonically, and have a summary that is exactly the
/// arithmetic projection of the groups it emitted.
#[test]
fn duplication_reports_are_canonical_projections() {
    let mut rng = Rng(0x5eed_c10e_2026);
    let mut groups_seen = 0usize;
    let mut multi_instance_groups = 0usize;
    let mut rounds_with_groups = 0usize;

    for round in 0..64 {
        let inputs = generated_corpus(round, &mut rng);
        let options = DuplicationOptions {
            mode: [
                Normalization::Strict,
                Normalization::Mild,
                Normalization::Weak,
            ][round % 3],
            near: rng.below(2) == 1,
            min_lines: 1 + u32::try_from(rng.below(3)).expect("min lines"),
            min_tokens: 3 + rng.below(18),
            max_groups: 1 + rng.below(6),
            max_instances: 2 + rng.below(4),
        };
        let report = detect(&inputs, &options, "blake3:00");
        assert_duplication_invariants(&report, &options, &inputs);

        if !report.clone_groups.is_empty() {
            rounds_with_groups += 1;
        }
        for group in &report.clone_groups {
            groups_seen += 1;
            if group.instances.len() >= 2 {
                multi_instance_groups += 1;
            }
        }
    }

    assert!(
        rounds_with_groups >= 32,
        "generator produced too few clone corpora: {rounds_with_groups}"
    );
    assert!(
        groups_seen >= 64,
        "generator produced too few clone groups: {groups_seen}"
    );
    assert!(
        multi_instance_groups >= 64,
        "generator produced too few multi-instance groups: {multi_instance_groups}"
    );
}
