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
