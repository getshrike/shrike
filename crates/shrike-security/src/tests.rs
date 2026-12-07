use crate::{SecurityInput, analyze};

fn input(path: &str, source: &str) -> SecurityInput {
    SecurityInput::new(path, source, false, "ok")
}

fn report(source: &str) -> crate::SecurityReport {
    analyze(&[input("src/a.ts", source)], "blake3:00")
}

#[test]
fn reports_a_source_to_sink_candidate() {
    let report = report(
        "export function handler(req, res) {\n  const cmd = req.query.cmd;\n  exec(cmd);\n}\n",
    );
    assert_eq!(report.summary.candidates, 1);
    assert_eq!(report.candidates[0].source, "req.query");
    assert_eq!(report.candidates[0].sink, "exec");
    assert!(!report.candidates[0].sanitized);
}

#[test]
fn sanitizer_is_recorded() {
    let report = report(
        "export function handler(req) {\n  const id = parseInt(req.query.id, 10);\n  exec(id);\n}\n",
    );
    assert_eq!(report.summary.candidates, 1);
    assert!(report.candidates[0].sanitized);
    assert_eq!(report.candidates[0].confidence, "unknown");
}

#[test]
fn dynamic_sink_is_a_blind_spot() {
    let report = report("export function run(value) {\n  eval(value);\n}\n");
    assert_eq!(report.summary.candidates, 0);
    assert_eq!(report.summary.blind_spots, 1);
    assert_eq!(report.blind_spots[0].kind, "dynamic-sink");
}

#[test]
fn string_literals_are_not_blind_spots() {
    let report = report("export function run() {\n  exec(\"echo ok\");\n}\n");
    assert_eq!(report.summary.blind_spots, 0);
}

#[test]
fn output_is_deterministic() {
    let source = "export function handler(req) { exec(req.body.cmd); }\n";
    let first = serde_json::to_vec(&report(source)).unwrap();
    let second = serde_json::to_vec(&report(source)).unwrap();
    assert_eq!(first, second);
}

#[test]
fn comments_and_strings_do_not_trigger_findings() {
    let report = report(
        "// exec(req.query.cmd) would be unsafe\nexport function run() {\n  const note = \"exec(req.query.cmd)\";\n  return note;\n}\n",
    );
    assert_eq!(report.summary.candidates, 0);
    assert_eq!(report.summary.blind_spots, 0);
}

#[test]
fn unrelated_validated_name_does_not_sanitize_a_sink() {
    let report = report(
        "export function handler(req) {\n  const validated = false;\n  const cmd = req.query.cmd;\n  exec(cmd);\n}\n",
    );
    assert_eq!(report.summary.candidates, 1);
    assert!(!report.candidates[0].sanitized);
    assert_eq!(report.candidates[0].confidence, "probable");
}

#[test]
fn only_executable_positions_can_seed_a_candidate() {
    let inert = [
        (
            "line-comment",
            "// exec(req.query.cmd)\nexport const value = 1;\n",
        ),
        (
            "block-comment",
            "/* exec(req.query.cmd) */\nexport const value = 1;\n",
        ),
        (
            "string-literal",
            "export const note = \"exec(req.query.cmd)\";\n",
        ),
        (
            "template-without-interpolation",
            "export const note = `exec(req.query.cmd)`;\n",
        ),
        (
            "regex-literal",
            "export const pattern = /exec\\(req\\.query\\.cmd\\)/;\n",
        ),
        (
            "jsx-text",
            "export const A = () => <div>exec(req.query.cmd)</div>;\n",
        ),
        (
            "type-literal",
            "export type Note = \"exec(req.query.cmd)\";\n",
        ),
        ("object-key", "export const handlers = { exec: 1 };\n"),
    ];
    for (name, source) in inert {
        let report = analyze(
            &[SecurityInput::new("src/a.tsx", source, false, "ok")],
            "blake3:00",
        );
        assert_eq!(
            report.summary.candidates, 0,
            "{name}: inert text became a candidate"
        );
        assert_eq!(
            report.summary.blind_spots, 0,
            "{name}: inert text became a blind spot"
        );
    }

    let live = [
        (
            "function-body",
            "export function handler(req) { exec(req.query.cmd); }\n",
        ),
        (
            "arrow-body",
            "export const handler = (req) => exec(req.query.cmd);\n",
        ),
        (
            "template-interpolation",
            "export function handler(req) { const note = `${exec(req.query.cmd)}`; return note; }\n",
        ),
        (
            "jsx-attribute-expression",
            "export const A = (req) => <button onClick={() => exec(req.query.cmd)} />;\n",
        ),
        (
            "inner-html",
            "export function render(el, req) { el.innerHTML = req.query.cmd; }\n",
        ),
    ];
    for (name, source) in live {
        let report = analyze(
            &[SecurityInput::new("src/a.tsx", source, false, "ok")],
            "blake3:00",
        );
        assert!(
            report.summary.candidates >= 1,
            "{name}: executable source-to-sink flow was missed"
        );
    }
}

const SECURITY_SINKS: [&str; 10] = [
    "exec",
    "eval",
    "spawn",
    "fetch",
    "fs.readFile",
    "db.query",
    "document.write",
    "new Function",
    "innerHTML",
    "dangerouslySetInnerHTML",
];

const SECURITY_SOURCES: [(&str, &str); 4] = [
    ("req.query.cmd", "req.query"),
    ("process.env.CMD", "process.env"),
    ("window.location.search", "window.location"),
    ("document.cookie", "document.cookie"),
];

fn expected_sink(kind: &str) -> &str {
    match kind {
        "fs.readFile" => "fs-path",
        "db.query" => "sql",
        "new Function" => "new-function",
        "document.write" => "document.write",
        other => other,
    }
}

/// Render one executable sink use. Every sink receives exactly one argument
/// expression so the taint form is the only variable between cases.
fn sink_statement(kind: &str, argument: &str) -> String {
    match kind {
        "exec" => format!("exec({argument});"),
        "eval" => format!("eval({argument});"),
        "spawn" => format!("spawn({argument});"),
        "fetch" => format!("fetch({argument});"),
        "fs.readFile" => format!("fs.readFile({argument});"),
        "db.query" => format!("db.query({argument});"),
        "document.write" => format!("document.write({argument});"),
        "new Function" => format!("new Function({argument});"),
        "innerHTML" => format!("el.innerHTML = {argument};"),
        "dangerouslySetInnerHTML" => {
            format!("const node = <div dangerouslySetInnerHTML={{{{ __html: {argument} }}}} />;")
        }
        other => panic!("unknown sink {other}"),
    }
}

fn assert_security_invariants(report: &crate::SecurityReport, source: &str) {
    assert_eq!(report.summary.candidates as usize, report.candidates.len());
    assert_eq!(
        report.summary.blind_spots as usize,
        report.blind_spots.len()
    );
    assert_eq!(
        report.summary.sanitized as usize,
        report.candidates.iter().filter(|c| c.sanitized).count()
    );
    assert!(report.summary.sanitized <= report.summary.candidates);

    for candidate in &report.candidates {
        assert!(
            SECURITY_SINKS
                .iter()
                .any(|kind| expected_sink(kind) == candidate.sink)
        );
        assert_eq!(candidate.file, "src/case.tsx");
        assert!(!candidate.source.is_empty());
        assert!(candidate.span.start <= candidate.span.end);
        assert!(candidate.span.end as usize <= source.len());
        assert_eq!(candidate.sanitized, candidate.confidence == "unknown");
        assert!(candidate.confidence == "unknown" || candidate.confidence == "probable");
    }
    for pair in report.candidates.windows(2) {
        let (left, right) = (&pair[0], &pair[1]);
        assert!(
            (&left.file, left.span.start, &left.sink, &left.source)
                <= (&right.file, right.span.start, &right.sink, &right.source),
            "security candidates are not canonically ordered"
        );
    }

    for blind in &report.blind_spots {
        assert_eq!(blind.kind, "dynamic-sink");
        assert_eq!(blind.file, "src/case.tsx");
        assert!(!blind.reason.is_empty());
        assert!(blind.span.start <= blind.span.end);
        assert!(blind.span.end as usize <= source.len());
    }
    for pair in report.blind_spots.windows(2) {
        let (left, right) = (&pair[0], &pair[1]);
        assert!(
            (&left.file, left.span.start, &left.kind)
                <= (&right.file, right.span.start, &right.kind),
            "security blind spots are not canonically ordered"
        );
    }

    let no_findings = report
        .diagnostics
        .iter()
        .filter(|diagnostic| diagnostic.code == "security_no_findings")
        .count();
    if report.candidates.is_empty() && report.blind_spots.is_empty() {
        assert_eq!(no_findings, 1, "empty report lacks its diagnostic");
    } else {
        assert_eq!(no_findings, 0, "non-empty report claims no findings");
    }
}

/// X1: candidate records are summary-consistent, canonically ordered, and
/// couple sink, taint, confidence, and span. A sanitized flow stays a reported
/// candidate marked sanitized instead of being dropped or promoted to probable.
///
/// The matrix crosses ten sink kinds with four source paths and five taint
/// forms (direct, bound, sanitized, static, dynamic). Every cell has an
/// independently generated expected outcome: one candidate with a known sink
/// and source, one sanitized candidate, no finding, or one blind spot.
#[test]
fn candidates_are_summary_consistent_and_sanitizers_are_preserved() {
    let mut candidate_cases = 0usize;
    let mut sanitized_cases = 0usize;
    let mut blind_spot_cases = 0usize;
    let mut inert_cases = 0usize;

    for sink in SECURITY_SINKS {
        for (source_path, source_label) in SECURITY_SOURCES {
            for form in ["direct", "bound", "sanitized", "static", "dynamic"] {
                let (source, expected_candidates, expected_blind_spots, sanitized) = match form {
                    "direct" => (
                        format!(
                            "export function handler(req, el) {{ {} }}\n",
                            sink_statement(sink, source_path)
                        ),
                        1,
                        0,
                        false,
                    ),
                    "bound" => (
                        format!(
                            "export function handler(req, el) {{ const payload = {source_path}; {} }}\n",
                            sink_statement(sink, "payload")
                        ),
                        1,
                        0,
                        false,
                    ),
                    "sanitized" => (
                        format!(
                            "export function handler(req, el) {{ const payload = sanitize({source_path}); {} }}\n",
                            sink_statement(sink, "payload")
                        ),
                        1,
                        0,
                        true,
                    ),
                    "static" => (
                        format!(
                            "export function handler(req, el) {{ {} }}\n",
                            sink_statement(sink, "\"safe\"")
                        ),
                        0,
                        0,
                        false,
                    ),
                    "dynamic" => (
                        format!(
                            "export function handler(value, req, el) {{ {} }}\n",
                            sink_statement(sink, "value")
                        ),
                        0,
                        1,
                        false,
                    ),
                    other => panic!("unknown form {other}"),
                };
                let report = analyze(
                    &[SecurityInput::new("src/case.tsx", &source, false, "ok")],
                    "blake3:00",
                );
                assert_security_invariants(&report, &source);
                assert_eq!(
                    report.candidates.len(),
                    expected_candidates,
                    "{sink} / {source_label} / {form}: candidate count"
                );
                assert_eq!(
                    report.blind_spots.len(),
                    expected_blind_spots,
                    "{sink} / {source_label} / {form}: blind spot count"
                );
                if expected_candidates == 1 {
                    let candidate = &report.candidates[0];
                    assert_eq!(candidate.sink, expected_sink(sink));
                    assert_eq!(candidate.source, source_label);
                    assert_eq!(candidate.sanitized, sanitized);
                    assert_eq!(
                        candidate.confidence,
                        if sanitized { "unknown" } else { "probable" }
                    );
                    if sanitized {
                        sanitized_cases += 1;
                    } else {
                        candidate_cases += 1;
                    }
                } else if expected_blind_spots == 1 {
                    blind_spot_cases += 1;
                } else {
                    inert_cases += 1;
                }
            }
        }
    }

    assert_eq!(candidate_cases, 80);
    assert_eq!(sanitized_cases, 40);
    assert_eq!(blind_spot_cases, 40);
    assert_eq!(inert_cases, 40);
}
