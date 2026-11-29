use crate::{CloneInput, DuplicationOptions, Normalization, TokenKind, detect, lex, normalize};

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
