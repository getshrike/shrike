use crate::{FlagInput, FlagsOptions, analyze, annotate_dead_guards};

fn input(path: &str, source: &str) -> FlagInput {
    FlagInput::new(path, source, false, "ok", path.contains(".test."))
}

fn report(inputs: &[FlagInput]) -> crate::FlagsReport {
    analyze(inputs, &FlagsOptions::default(), "blake3:00")
}

#[test]
fn env_flag_with_one_read_is_retirable() {
    let report = report(&[input(
        "src/a.ts",
        "const enabled = process.env.NEW_CHECKOUT;\nexport const value = enabled;\n",
    )]);
    let flag = &report.flags[0];
    assert_eq!(flag.name, "NEW_CHECKOUT");
    assert_eq!(flag.provider, "env");
    assert_eq!(flag.read_sites.len(), 1);
    assert!(flag.retirement.contains(&"single-read-site".to_string()));
}

#[test]
fn sdk_flag_with_two_reads_is_not_single_site() {
    let report = report(&[input(
        "src/a.ts",
        "const a = boolVariation(\"BETA\", user);\nconst b = boolVariation(\"BETA\", other);\n",
    )]);
    let flag = &report.flags[0];
    assert_eq!(flag.provider, "launchdarkly");
    assert_eq!(flag.read_sites.len(), 2);
    assert!(!flag.retirement.contains(&"single-read-site".to_string()));
}

#[test]
fn constant_false_flag_is_literal_constant() {
    let report = report(&[input(
        "src/a.ts",
        "const NEW_CHECKOUT = false;\nconst value = NEW_CHECKOUT;\n",
    )]);
    let flag = &report.flags[0];
    assert_eq!(flag.state, "off");
    assert!(flag.retirement.contains(&"literal-constant".to_string()));
}

#[test]
fn defined_never_read_is_reported_when_not_exported() {
    let report = report(&[input("src/a.ts", "const UNUSED_FLAG = true;\n")]);
    let flag = &report.flags[0];
    assert_eq!(flag.name, "UNUSED_FLAG");
    assert!(flag.retirement.contains(&"defined-never-read".to_string()));
}

#[test]
fn exported_defined_flag_is_not_retirable() {
    let report = report(&[input("src/a.ts", "export const PUBLIC_FLAG = true;\n")]);
    assert!(report.flags.is_empty());
}

#[test]
fn identical_branches_are_retirable() {
    let source = "const FEATURE = true;\nif (FEATURE) {\n  doWork();\n} else {\n  doWork();\n}\n";
    let report = report(&[input("src/a.ts", source)]);
    let flag = &report.flags[0];
    assert!(flag.retirement.contains(&"identical-branches".to_string()));
    assert!(
        flag.branches
            .iter()
            .all(|branch| branch.removal_span.is_none()),
        "collapsing identical branches is a rewrite, not a deletion"
    );
}

#[test]
fn empty_branch_is_retirable() {
    let source = "const FEATURE = true;\nif (FEATURE) {\n} else {\n  doWork();\n}\n";
    let report = report(&[input("src/a.ts", source)]);
    let flag = &report.flags[0];
    assert!(flag.retirement.contains(&"empty-branch".to_string()));
}

#[test]
fn dead_code_inside_a_guard_is_retirable() {
    let source = "const FEATURE = true;\nif (FEATURE) {\n  live();\n} else {\n  dead();\n}\n";
    let mut report = report(&[input("src/a.ts", source)]);
    let span = report.flags[0].branches[0].span;
    annotate_dead_guards(&mut report, &[("src/a.ts".to_string(), span)]);
    assert!(
        report.flags[0]
            .retirement
            .contains(&"guards-dead-code".to_string())
    );
}

#[test]
fn dead_code_outside_a_guard_does_not_add_a_reason() {
    let source = "const FEATURE = true;\nif (FEATURE) {\n  live();\n} else {\n  dead();\n}\n";
    let mut report = report(&[input("src/a.ts", source)]);
    annotate_dead_guards(
        &mut report,
        &[(
            "src/a.ts".to_string(),
            shrike_core::Span {
                start: 10_000,
                end: 10_010,
                line: 1,
                column: 1,
                end_line: 1,
            },
        )],
    );
    assert!(
        !report.flags[0]
            .retirement
            .contains(&"guards-dead-code".to_string())
    );
}

#[test]
fn a_dead_function_containing_the_guard_does_not_mark_the_flag() {
    let source = "const FEATURE = true;\nif (FEATURE) {\n  live();\n} else {\n  dead();\n}\n";
    let mut report = report(&[input("src/a.ts", source)]);
    annotate_dead_guards(
        &mut report,
        &[(
            "src/a.ts".to_string(),
            shrike_core::Span {
                start: 0,
                end: 10_000,
                line: 1,
                column: 1,
                end_line: 1,
            },
        )],
    );
    assert!(
        !report.flags[0]
            .retirement
            .contains(&"guards-dead-code".to_string()),
        "the flag is inside the dead function; it does not guard it"
    );
}

#[test]
fn dynamic_access_blocks_retirement() {
    let report = report(&[input(
        "src/a.ts",
        "const key = 'FLAG';\nconst value = process.env[key];\nconst other = process.env.OTHER;\n",
    )]);
    assert!(report.flags.iter().all(|flag| flag.retirement.is_empty()));
    assert!(
        report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.code == "dynamic_flag_access")
    );
}

#[test]
fn test_only_flag_is_retirable_as_test_only() {
    let report = report(&[input(
        "src/a.test.ts",
        "const value = process.env.TEST_FLAG;\n",
    )]);
    let flag = &report.flags[0];
    assert!(flag.retirement.contains(&"test-only".to_string()));
}

#[test]
fn literal_false_guard_with_no_else_is_removable() {
    let source = "const FEATURE = false;\nif (FEATURE) {\n  dead();\n}\n";
    let report = report(&[input("src/a.ts", source)]);
    let flag = &report.flags[0];
    assert_eq!(flag.state, "off");
    assert_eq!(flag.branches.len(), 1);
    let branch = &flag.branches[0];
    assert_eq!(branch.dead, "then");
    let span = branch.removal_span.expect("live path is empty");
    assert_eq!(
        &source[span.start as usize..span.end as usize],
        "if (FEATURE) {\n  dead();\n}"
    );
}

#[test]
fn literal_true_guard_with_empty_live_branch_is_removable() {
    let source = "const FEATURE = true;\nif (FEATURE) {\n} else {\n  dead();\n}\n";
    let report = report(&[input("src/a.ts", source)]);
    let branch = &report.flags[0].branches[0];
    assert_eq!(branch.dead, "else");
    assert!(branch.removal_span.is_some());
}

#[test]
fn negated_true_guard_is_removable() {
    let source = "const FEATURE = true;\nif (!FEATURE) {\n  dead();\n}\n";
    let report = report(&[input("src/a.ts", source)]);
    let branch = &report.flags[0].branches[0];
    assert_eq!(branch.dead, "then");
    assert!(branch.removal_span.is_some());
}

#[test]
fn non_empty_live_branch_stays_advisory() {
    let source = "const FEATURE = false;\nif (FEATURE) {\n  dead();\n} else {\n  live();\n}\n";
    let report = report(&[input("src/a.ts", source)]);
    let branch = &report.flags[0].branches[0];
    assert_eq!(branch.dead, "then");
    assert!(branch.removal_span.is_none());
}

#[test]
fn another_reference_blocks_branch_removal() {
    let source = "const FEATURE = false;\nif (FEATURE) {\n  dead();\n}\nconsole.log(FEATURE);\n";
    let report = report(&[input("src/a.ts", source)]);
    assert!(report.flags[0].branches.is_empty());
}

#[test]
fn exported_literal_has_no_branch_candidate() {
    let source = "export const FEATURE = false;\nif (FEATURE) {\n  dead();\n}\n";
    let report = report(&[input("src/a.ts", source)]);
    assert!(report.flags.is_empty());
}

#[test]
fn output_is_deterministic() {
    let inputs = [
        input("src/b.ts", "const b = process.env.B;\n"),
        input("src/a.ts", "const a = process.env.A;\n"),
    ];
    let first = serde_json::to_vec(&report(&inputs)).unwrap();
    let second = serde_json::to_vec(&report(&inputs)).unwrap();
    assert_eq!(first, second);
}

#[test]
fn comments_and_strings_do_not_create_flag_reads() {
    let report = report(&[input(
        "src/a.ts",
        "// process.env.COMMENT_FLAG\nconst note = \"process.env.STRING_FLAG\";\n",
    )]);
    assert!(
        report
            .flags
            .iter()
            .all(|flag| flag.name != "COMMENT_FLAG" && flag.name != "STRING_FLAG")
    );
}

#[test]
fn shadowed_parameter_does_not_remove_an_outer_guard() {
    let source = "const FEATURE = true;\nexport function run(FEATURE: boolean) {\n  if (FEATURE) {\n    dead();\n  }\n}\n";
    let report = report(&[input("src/a.ts", source)]);
    assert!(
        report.flags.iter().all(|flag| flag.branches.is_empty()),
        "a parameter named like a literal flag is a different symbol"
    );
}

#[test]
fn only_executable_positions_can_create_a_flag_read() {
    let inert = [
        (
            "line-comment",
            "// process.env.LINE_FLAG\nexport const value = 1;\n",
        ),
        (
            "block-comment",
            "/* process.env.BLOCK_FLAG */\nexport const value = 1;\n",
        ),
        (
            "string-literal",
            "export const note = \"process.env.STRING_FLAG\";\n",
        ),
        (
            "template-without-interpolation",
            "export const note = `process.env.TEMPLATE_FLAG`;\n",
        ),
        (
            "regex-literal",
            "export const pattern = /process\\.env\\.REGEX_FLAG/;\n",
        ),
        (
            "jsx-text",
            "export const A = () => <div>process.env.JSX_FLAG</div>;\n",
        ),
        (
            "type-literal",
            "export type Note = \"process.env.TYPE_FLAG\";\n",
        ),
        (
            "object-key",
            "export const handlers = { PROCESS_ENV_KEY_FLAG: 1 };\n",
        ),
    ];
    for (name, source) in inert {
        let report = analyze(
            &[FlagInput::new("src/a.tsx", source, false, "ok", false)],
            &FlagsOptions::default(),
            "blake3:00",
        );
        assert!(
            report.flags.is_empty(),
            "{name}: inert text became a flag read"
        );
        assert!(
            report.diagnostics.is_empty(),
            "{name}: inert text produced a diagnostic"
        );
    }

    let live = [
        (
            "member-expression",
            "export const enabled = process.env.LIVE_FLAG;\n",
            "LIVE_FLAG",
        ),
        (
            "destructured",
            "const { LIVE_FLAG } = process.env;\nexport const enabled = LIVE_FLAG;\n",
            "LIVE_FLAG",
        ),
        (
            "import-meta",
            "export const enabled = import.meta.env.LIVE_FLAG;\n",
            "LIVE_FLAG",
        ),
        (
            "template-interpolation",
            "export const note = `${process.env.LIVE_FLAG}`;\n",
            "LIVE_FLAG",
        ),
    ];
    for (name, source, expected) in live {
        let report = analyze(
            &[FlagInput::new("src/a.tsx", source, false, "ok", false)],
            &FlagsOptions::default(),
            "blake3:00",
        );
        assert!(
            report.flags.iter().any(|flag| flag.name == expected),
            "{name}: executable read was missed"
        );
    }
}

#[test]
fn every_object_destructuring_shape_reads_only_its_static_keys() {
    let cases = [
        (
            "plain",
            "const { NEW_CHECKOUT } = process.env;\nexport const value = NEW_CHECKOUT;\n",
            vec!["NEW_CHECKOUT"],
        ),
        (
            "alias",
            "const { NEW_CHECKOUT: enabled } = process.env;\nexport const value = enabled;\n",
            vec!["NEW_CHECKOUT"],
        ),
        (
            "string-key",
            "const { \"NEW-CHECKOUT\": enabled } = process.env;\nexport const value = enabled;\n",
            vec!["NEW-CHECKOUT"],
        ),
        (
            "default-value",
            "const { NEW_CHECKOUT = false } = process.env;\nexport const value = NEW_CHECKOUT;\n",
            vec!["NEW_CHECKOUT"],
        ),
        (
            "flag-object",
            "const { BETA } = flags;\nexport const value = BETA;\n",
            vec!["BETA"],
        ),
        (
            "nested-value",
            "const { BETA: { enabled } } = flags;\nexport const value = enabled;\n",
            vec!["BETA"],
        ),
    ];
    for (name, source, expected) in cases {
        let report = analyze(
            &[FlagInput::new("src/a.ts", source, false, "ok", false)],
            &FlagsOptions::default(),
            "blake3:00",
        );
        let names: Vec<&str> = report.flags.iter().map(|flag| flag.name.as_str()).collect();
        assert_eq!(names, expected, "{name}: exact read set");
        assert!(
            report.flags.iter().all(|flag| !flag.read_sites.is_empty()),
            "{name}: every read is attributed to a site"
        );
        assert!(
            report.diagnostics.is_empty(),
            "{name}: static keys are not dynamic access"
        );
    }
}

#[test]
fn a_dynamic_or_rest_destructuring_key_blocks_retirement() {
    let cases = [
        (
            "computed-key",
            "const key = \"NEW_CHECKOUT\";\nconst { [key]: value } = process.env;\nexport const out = value;\n",
        ),
        (
            "rest",
            "const { KNOWN, ...rest } = process.env;\nexport const out = rest;\n",
        ),
    ];
    for (name, source) in cases {
        let report = analyze(
            &[FlagInput::new("src/a.ts", source, false, "ok", false)],
            &FlagsOptions::default(),
            "blake3:00",
        );
        assert!(
            report
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.code == "dynamic_flag_access"),
            "{name}: dynamic container access is reported"
        );
        assert!(
            report.flags.iter().all(|flag| flag.retirement.is_empty()),
            "{name}: no retirement evidence for a partially enumerated container"
        );
    }
}

#[test]
fn internally_read_constant_is_not_defined_never_read() {
    let source = "const BAYER = [1, 2, 3];\nexport function palette(index: number) { return BAYER[index]; }\n";
    let report = report(&[input("src/a.ts", source)]);
    assert!(
        report
            .flags
            .iter()
            .all(|flag| !flag.retirement.contains(&"defined-never-read".to_string())),
        "{:?}",
        report.flags
    );
}

#[test]
fn constant_read_by_sibling_initializer_is_not_defined_never_read() {
    let source = "const BASE = true;\nconst COPY = BASE;\nexport { COPY };\n";
    let report = report(&[input("src/a.ts", source)]);
    assert!(
        report
            .flags
            .iter()
            .all(|flag| !flag.retirement.contains(&"defined-never-read".to_string())),
        "{:?}",
        report.flags
    );
}

#[test]
fn same_named_declaration_read_in_one_file_does_not_report_other_file() {
    let inputs = [
        input(
            "src/a.ts",
            "const FEATURE = false;\nexport const value = FEATURE;\n",
        ),
        input("src/b.ts", "const FEATURE = false;\n"),
    ];
    let report = report(&inputs);
    assert!(
        report
            .flags
            .iter()
            .all(|flag| !flag.retirement.contains(&"defined-never-read".to_string())),
        "{:?}",
        report.flags
    );
}
