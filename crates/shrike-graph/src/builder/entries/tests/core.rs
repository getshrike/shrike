//! Tests for core entry detection.

use super::*;

#[test]
fn documented_tool_scripts_are_not_entries_without_a_reference() {
    let snapshot = snapshot(&[
        (
            "scripts/generate-report.ts",
            "/**\n * Report generator.\n *\n * Usage: npx tsx scripts/generate-report.ts\n */\nfunction main() {\n  console.log('report');\n}\nmain();\n",
        ),
        (
            "scripts/tool.mjs",
            "#!/usr/bin/env node\nconsole.log('tool');\n",
        ),
        (
            "src/library.ts",
            "/** Usage: this is documentation, not an entry. */\nexport const value = 1;\n",
        ),
    ]);
    let entries = entry_symbols(&snapshot);
    assert!(
        !entries.contains(&"scripts/generate-report.ts#__module__"),
        "a documented header is not a reference: {entries:?}"
    );
    assert!(
        !entries.contains(&"scripts/tool.mjs#__module__"),
        "a shebang is not a reference: {entries:?}"
    );
    assert!(
        snapshot
            .unused_files
            .contains(&"scripts/generate-report.ts".to_string()),
        "an unreferenced tool is an unused file: {:?}",
        snapshot.unused_files
    );
    assert!(
        snapshot
            .unused_files
            .contains(&"scripts/tool.mjs".to_string()),
        "an unreferenced shebang tool is an unused file: {:?}",
        snapshot.unused_files
    );
    assert!(
        !entries.contains(&"src/library.ts#__module__"),
        "{entries:?}"
    );
}

#[test]
fn a_lint_target_directory_is_not_a_script_entry() {
    let snapshot = snapshot(&[
        (
            "package.json",
            r#"{"name":"site","private":true,"scripts":{"lint":"eslint ."}}"#,
        ),
        ("src/lib.ts", "export function helper() { return 1; }\n"),
        ("src/components/Widget.astro", "---\n---\n<p>hello</p>\n"),
    ]);
    let entries = entry_symbols(&snapshot);
    for key in [
        "src/lib.ts#__module__",
        "src/components/Widget.astro#__module__",
    ] {
        assert!(
            !entries.contains(&key),
            "`eslint .` made {key} a script entry: {entries:?}"
        );
    }
}

/// Finite model of script entry detection: package scripts, workflow `run:`
/// scalars, and runtime child-process literals mark a file as an entry, and the
/// reference resolves importer-relative before repository-root. Comments,
/// template interpolation, import/export specifiers (including TypeScript
/// `import =` and ambient modules), dynamic imports, bare `require` sources,
/// type positions, a non-`run` workflow key, and a literal in a module that
/// never imports `child_process` do not mark anything.
#[test]
fn workflow_runs_and_child_process_calls_are_script_entries() {
    let snapshot = snapshot(&[
        (
            "package.json",
            r#"{"name":"ci-scripts","private":true,"scripts":{"check":"node scripts/pkg.mjs","tools":"tsx tools/runner.mjs","types":"tsx scripts/types.ts"}}"#,
        ),
        (
            ".github/workflows/ci.yml",
            "name: node scripts/not-a-run-target.mjs\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node scripts/single.mjs --strict\n      - run: |\n          node scripts/block.mjs\n",
        ),
        (
            "scripts/pkg.mjs",
            "import { spawnSync } from \"node:child_process\";\n// spawnSync(process.execPath, [\"scripts/commented.mjs\"]);\nconst name = \"dynamic\";\nconst steps = [[\"child\", [\"scripts/child.mjs\"]], [`scripts/${name}.mjs`]];\nfor (const [, args] of steps) {\n  spawnSync(process.execPath, args);\n}\n",
        ),
        (
            "scripts/child.mjs",
            "import { spawnSync } from \"node:child_process\";\nimport { helper } from \"./helper.mjs\";\nimport(\"./import-only.mjs\");\nrequire(\"./require-only.mjs\");\nspawnSync(process.execPath, [\"scripts/transitive.mjs\"]);\nhelper();\n",
        ),
        (
            "scripts/transitive.mjs",
            "import { spawnSync } from \"node:child_process\";\nspawnSync(process.execPath, [\"scripts/deep.mjs\"]);\n",
        ),
        ("scripts/deep.mjs", "export const deep = 1;\n"),
        (
            "scripts/helper.mjs",
            "export function helper() { return 1; }\nexport function untaken() { return 2; }\n",
        ),
        (
            "scripts/types.ts",
            "import { spawnSync } from \"node:child_process\";\nimport legacy = require(\"./import-equals.mjs\");\ndeclare module \"scripts/ambient-module.mjs\" { export const value: string; }\ninterface Shape { \"scripts/interface-key.mjs\": string; }\ntype ObjectShape = { \"scripts/object-key.mjs\": string };\ntype Target = \"scripts/type-only.mjs\";\nconst target: Target = \"scripts/typed-runtime.mjs\";\nspawnSync(process.execPath, [target]);\n",
        ),
        (
            "scripts/typed-runtime.mjs",
            "export const typedRuntime = 1;\n",
        ),
        ("scripts/type-only.mjs", "export const typeOnly = 1;\n"),
        (
            "scripts/interface-key.mjs",
            "export const interfaceKey = 1;\n",
        ),
        ("scripts/object-key.mjs", "export const objectKey = 1;\n"),
        (
            "scripts/import-equals.mjs",
            "export const importEquals = 1;\n",
        ),
        (
            "scripts/ambient-module.mjs",
            "export const ambientModule = 1;\n",
        ),
        ("scripts/import-only.mjs", "export const importOnly = 1;\n"),
        (
            "scripts/require-only.mjs",
            "export const requireOnly = 1;\n",
        ),
        ("scripts/single.mjs", "export const single = 1;\n"),
        ("scripts/block.mjs", "export const block = 1;\n"),
        ("scripts/root-only.mjs", "export const rootOnly = 1;\n"),
        ("scripts/orphan.mjs", "export const orphaned = 1;\n"),
        ("shared.mjs", "export const rootShadowed = 1;\n"),
        (
            "src/strings.mjs",
            "export const lookalike = \"scripts/lookalike.mjs\";\n",
        ),
        (
            "scripts/lookalike.mjs",
            "export const lookalikeTarget = 1;\n",
        ),
        (
            "tools/runner.mjs",
            "import { spawnSync } from \"node:child_process\";\nfor (const target of [\"./shared.mjs\", \"scripts/local.mjs\", \"scripts/root-only.mjs\", \"tools/own.mjs\", \"https://example.com/scripts/remote.mjs\"]) {\n  spawnSync(process.execPath, [target]);\n}\n",
        ),
        ("tools/shared.mjs", "export const localShared = 1;\n"),
        ("tools/scripts/local.mjs", "export const local = 1;\n"),
        ("tools/own.mjs", "export const own = 1;\n"),
    ]);
    let entries = entry_symbols(&snapshot);
    let mut module_entries: Vec<&str> = entries
        .iter()
        .copied()
        .filter(|key| key.ends_with("#__module__"))
        .collect();
    module_entries.sort_unstable();
    let mut expected = [
        "scripts/pkg.mjs#__module__",
        "scripts/single.mjs#__module__",
        "scripts/block.mjs#__module__",
        "scripts/child.mjs#__module__",
        "scripts/transitive.mjs#__module__",
        "scripts/deep.mjs#__module__",
        "scripts/types.ts#__module__",
        "scripts/typed-runtime.mjs#__module__",
        "tools/runner.mjs#__module__",
        "tools/shared.mjs#__module__",
        "scripts/root-only.mjs#__module__",
        "tools/scripts/local.mjs#__module__",
        "tools/own.mjs#__module__",
    ];
    expected.sort_unstable();
    // Module specifiers and type positions are loads or declarations, not
    // child-process arguments, so only runtime literals mark a script entry.
    assert_eq!(module_entries, expected, "{entries:?}");
    for key in [
        "scripts/commented.mjs#__module__",
        "scripts/dynamic.mjs#__module__",
        "scripts/not-a-run-target.mjs#__module__",
        "scripts/lookalike.mjs#__module__",
        "scripts/orphan.mjs#__module__",
        "scripts/helper.mjs#__module__",
        "scripts/ambient-module.mjs#__module__",
        "scripts/import-equals.mjs#__module__",
        "scripts/import-only.mjs#__module__",
        "scripts/interface-key.mjs#__module__",
        "scripts/object-key.mjs#__module__",
        "scripts/require-only.mjs#__module__",
        "scripts/type-only.mjs#__module__",
        "shared.mjs#__module__",
    ] {
        assert!(
            !entries.contains(&key),
            "unexpected entry {key}: {entries:?}"
        );
    }
    assert!(
        snapshot.is_live("scripts/helper.mjs#helper"),
        "an imported helper stays live: {:?}",
        snapshot.candidates
    );
    assert!(
        snapshot.is_candidate("scripts/helper.mjs#untaken"),
        "an entry protects its module symbol, not an unused export: {:?}",
        snapshot.candidates
    );
    assert!(
        snapshot.is_candidate("scripts/orphan.mjs#orphaned"),
        "an unreferenced script's symbols stay reportable: {:?}",
        snapshot.candidates
    );
}

#[test]
fn github_action_bundle_maps_to_its_source_entry() {
    let snapshot = snapshot(&[
        ("package.json", r#"{"name":"action","private":true}"#),
        (
            "action.yml",
            "name: Test\nruns:\n  using: node24\n  main: dist/main.cjs\n",
        ),
        (
            "src/main.ts",
            "import { helper } from './helper';\nhelper();\n",
        ),
        (
            "src/helper.ts",
            "export function helper() { return 1; }\nexport function unusedHelper() { return 2; }\n",
        ),
    ]);
    let entries = entry_symbols(&snapshot);
    assert!(
        entries.contains(&"src/main.ts#__module__"),
        "action.yml runs the bundled source: {entries:?}"
    );
    assert!(
        snapshot.is_live("src/helper.ts#helper"),
        "the action entry imports the helper: {:?}",
        snapshot.candidates
    );
    assert!(
        snapshot.is_candidate("src/helper.ts#unusedHelper"),
        "unused helpers are still reportable: {:?}",
        snapshot.candidates
    );
}

#[test]
fn github_action_direct_source_entry_is_live() {
    let snapshot = snapshot(&[
        ("package.json", r#"{"name":"action","private":true}"#),
        (
            "action.yml",
            "name: Test\nruns:\n  using: node20\n  main: src/main.ts\n",
        ),
        (
            "src/main.ts",
            "import { helper } from './helper';\nhelper();\n",
        ),
        ("src/helper.ts", "export function helper() { return 1; }\n"),
    ]);
    assert!(
        snapshot.is_live("src/main.ts#__module__"),
        "action.yml names the source module directly: {:?}",
        entry_symbols(&snapshot)
    );
    assert!(
        snapshot.is_live("src/helper.ts#helper"),
        "the action entry imports the helper: {:?}",
        snapshot.candidates
    );
}

/// Finite model of GitHub Action bundle mapping: `runs.main`/`pre`/`post` for
/// a `node*` action resolve to the exact analyzed file, or strip one output
/// prefix (`dist`, `build`, `out`, `bundle`, `lib`, `esm`, `cjs`), drop the
/// extension, and try `src/`, `source/`, then the package root across every
/// module extension. Docker and composite actions, a missing source, no
/// `runs`, and no `using` produce no entry. YAML order and quoting do not
/// matter.
#[test]
fn action_bundle_shapes_map_to_exactly_their_source_entries() {
    struct Case {
        directory: &'static str,
        manifest: &'static str,
        body: &'static str,
        sources: &'static [&'static str],
        expected: &'static [&'static str],
    }
    let cases = [
        Case {
            directory: "dist",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: node24\n  main: dist/main.cjs\n",
            sources: &["src/main.ts"],
            expected: &["src/main.ts"],
        },
        Case {
            directory: "build",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: node20\n  main: build/tool.js\n",
            sources: &["source/tool.ts"],
            expected: &["source/tool.ts"],
        },
        Case {
            directory: "pre",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: node16\n  pre: out/pre.mjs\n",
            sources: &["src/pre.ts"],
            expected: &["src/pre.ts"],
        },
        Case {
            directory: "post",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: node24\n  post: bundle/post.js\n",
            sources: &["src/post.ts"],
            expected: &["src/post.ts"],
        },
        Case {
            directory: "lib",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: node24\n  main: lib/lib.js\n",
            sources: &["src/lib.ts"],
            expected: &["src/lib.ts"],
        },
        Case {
            directory: "esm",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: node24\n  main: esm/esm.js\n",
            sources: &["src/esm.ts"],
            expected: &["src/esm.ts"],
        },
        Case {
            directory: "cjs",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: node24\n  main: cjs/cjs.js\n",
            sources: &["src/cjs.ts"],
            expected: &["src/cjs.ts"],
        },
        Case {
            directory: "exact",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: node24\n  main: dist/direct.ts\n",
            sources: &["dist/direct.ts"],
            expected: &["dist/direct.ts"],
        },
        Case {
            directory: "direct",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: node24\n  main: src/main.ts\n",
            sources: &["src/main.ts"],
            expected: &["src/main.ts"],
        },
        Case {
            directory: "dot",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: node24\n  main: ./src/dot.ts\n",
            sources: &["src/dot.ts"],
            expected: &["src/dot.ts"],
        },
        Case {
            directory: "fallback",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: node24\n  main: dist/fallback.cjs\n",
            sources: &["fallback.ts"],
            expected: &["fallback.ts"],
        },
        Case {
            directory: "multi",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: node24\n  main: dist/a.cjs\n  pre: dist/b.cjs\n  post: dist/c.cjs\n",
            sources: &["src/a.ts", "src/b.ts", "src/c.ts"],
            expected: &["src/a.ts", "src/b.ts", "src/c.ts"],
        },
        Case {
            directory: "docker",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: docker\n  image: Dockerfile\n  main: dist/docker.cjs\n",
            sources: &["src/docker.ts"],
            expected: &[],
        },
        Case {
            directory: "composite",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: composite\n  main: dist/composite.cjs\n",
            sources: &["src/composite.ts"],
            expected: &[],
        },
        Case {
            directory: "quoted",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: \"node24\"\n  main: \"dist/quoted.cjs\"\n",
            sources: &["src/quoted.ts"],
            expected: &["src/quoted.ts"],
        },
        Case {
            directory: "commented",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: node24\n  main: dist/commented.cjs # bundle\n",
            sources: &["src/commented.ts"],
            expected: &["src/commented.ts"],
        },
        Case {
            directory: "yaml",
            manifest: "action.yaml",
            body: "name: t\nruns:\n  using: node24\n  main: dist/yaml.cjs\n",
            sources: &["src/yaml.ts"],
            expected: &["src/yaml.ts"],
        },
        Case {
            directory: "missing",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: node24\n  main: dist/missing.cjs\n",
            sources: &[],
            expected: &[],
        },
        Case {
            directory: "no-runs",
            manifest: "action.yml",
            body: "name: t\n",
            sources: &["src/idle.ts"],
            expected: &[],
        },
        Case {
            directory: "no-using",
            manifest: "action.yml",
            body: "name: t\nruns:\n  main: dist/no-using.cjs\n",
            sources: &["src/no-using.ts"],
            expected: &[],
        },
        Case {
            directory: "extensionless",
            manifest: "action.yml",
            body: "name: t\nruns:\n  using: node24\n  main: dist/bin\n",
            sources: &["src/bin.ts"],
            expected: &["src/bin.ts"],
        },
        Case {
            directory: "reordered",
            manifest: "action.yml",
            body: "name: t\nruns:\n  main: dist/order.cjs\n  using: node24\n",
            sources: &["src/order.ts"],
            expected: &["src/order.ts"],
        },
    ];
    let mut files: Vec<(String, String)> = vec![(
        "package.json".to_string(),
        r#"{"name":"actions","private":true,"workspaces":["cases/*"]}"#.to_string(),
    )];
    let mut expected: Vec<String> = Vec::new();
    for case in &cases {
        files.push((
            format!("cases/{}/package.json", case.directory),
            format!(r#"{{"name":"case-{}","private":true}}"#, case.directory),
        ));
        files.push((
            format!("cases/{}/{}", case.directory, case.manifest),
            case.body.to_string(),
        ));
        for source in case.sources {
            files.push((
                format!("cases/{}/{source}", case.directory),
                "export const value = 1;\n".to_string(),
            ));
        }
        for source in case.expected {
            expected.push(format!("cases/{}/{source}#__module__", case.directory));
        }
    }
    let files: Vec<(&str, &str)> = files
        .iter()
        .map(|(path, source)| (path.as_str(), source.as_str()))
        .collect();
    let snapshot = snapshot(&files);
    let mut found: Vec<String> = entry_symbols(&snapshot)
        .into_iter()
        .filter(|key| key.ends_with("#__module__"))
        .map(str::to_string)
        .collect();
    found.sort();
    expected.sort();
    assert_eq!(expected.len(), 19);
    assert_eq!(found, expected, "{:?}", entry_symbols(&snapshot));
}

#[test]
fn client_server_leaks_follow_the_use_client_cone() {
    let next_snapshot = snapshot(&[
        (
            "package.json",
            r#"{"name":"app","dependencies":{"next":"^16.0.0","react":"^19.0.0"}}"#,
        ),
        // Direct server-only import in a client module.
        (
            "app/direct/page.tsx",
            "\"use client\";\n\nimport { headers } from \"next/headers\";\nexport default function Direct() { return null; }\n",
        ),
        // Transitive static import and a re-export chain.
        (
            "lib/transitive.ts",
            "import fs from \"node:fs\";\nexport function read() { return fs.readFileSync(\"x\", \"utf8\"); }\n",
        ),
        (
            "app/transitive/page.tsx",
            "\"use client\";\n\nimport { read } from \"../../lib/transitive\";\nexport default function Page() { return <main>{read()}</main>; }\n",
        ),
        ("lib/chain.ts", "export { read } from \"./transitive\";\n"),
        (
            "app/reexport/page.tsx",
            "\"use client\";\n\nimport { read } from \"../../lib/chain\";\nexport default function Page() { return <main>{read()}</main>; }\n",
        ),
        // A client module that re-exports server-only code directly.
        (
            "app/star/page.tsx",
            "\"use client\";\n\nexport { read } from \"../../lib/transitive\";\n",
        ),
        // An all-action Server Action module is the sanctioned boundary.
        (
            "lib/action.ts",
            "\"use server\";\nimport fs from \"node:fs\";\nexport async function action() { return fs.readFileSync(\"x\", \"utf8\"); }\n",
        ),
        (
            "app/action/page.tsx",
            "\"use client\";\n\nimport { action } from \"../../lib/action\";\nexport default function Page() { return <button onClick={() => action()}>run</button>; }\n",
        ),
        // A non-action export keeps the server module in the client cone.
        (
            "lib/action-mixed.ts",
            "\"use server\";\nimport fs from \"node:fs\";\nexport async function action() { return fs.readFileSync(\"x\", \"utf8\"); }\nexport const value = 1;\n",
        ),
        (
            "app/action-mixed/page.tsx",
            "\"use client\";\n\nimport { action, value } from \"../../lib/action-mixed\";\nexport default function Page() { return <button onClick={() => action()}>{value}</button>; }\n",
        ),
        // An async arrow export is action-shaped too.
        (
            "lib/action-arrow.ts",
            "\"use server\";\nimport fs from \"node:fs\";\nexport const action = async () => fs.readFileSync(\"x\", \"utf8\");\n",
        ),
        (
            "app/action-arrow/page.tsx",
            "\"use client\";\n\nimport { action } from \"../../lib/action-arrow\";\nexport default function Page() { return <button onClick={() => action()}>run</button>; }\n",
        ),
        // One non-action export keeps an otherwise all-arrow module in the
        // client cone.
        (
            "lib/action-arrow-mixed.ts",
            "\"use server\";\nimport fs from \"node:fs\";\nexport const action = async () => fs.readFileSync(\"x\", \"utf8\");\nexport const value = 1;\n",
        ),
        (
            "app/action-arrow-mixed/page.tsx",
            "\"use client\";\n\nimport { action, value } from \"../../lib/action-arrow-mixed\";\nexport default function Page() { return <button onClick={() => action()}>{value}</button>; }\n",
        ),
        // Type-only edges are erased and cannot leak.
        (
            "lib/type-server.ts",
            "import fs from \"node:fs\";\nexport type ServerType = string;\nexport function read() { return fs.readFileSync(\"x\", \"utf8\"); }\n",
        ),
        (
            "app/type-only/page.tsx",
            "\"use client\";\n\nimport type { ServerType } from \"../../lib/type-server\";\nexport default function Page() { const value: ServerType = \"ok\"; return <main>{value}</main>; }\n",
        ),
        (
            "app/type-reexport/page.tsx",
            "\"use client\";\n\nexport type { ServerType } from \"../../lib/type-server\";\n",
        ),
        // The sanctioned next/dynamic client-only escape hatch.
        (
            "app/dynamic-ssr/page.tsx",
            "\"use client\";\n\nimport dynamic from \"next/dynamic\";\nconst Chart = dynamic(() => import(\"../../lib/transitive\"), { ssr: false });\nexport default function Page() { return <Chart />; }\n",
        ),
        // Without ssr:false the dynamic import is an ordinary client edge.
        (
            "app/dynamic-no-ssr/page.tsx",
            "\"use client\";\n\nimport dynamic from \"next/dynamic\";\nconst Chart = dynamic(() => import(\"../../lib/transitive\"));\nexport default function Page() { return <Chart />; }\n",
        ),
        // A static edge of the same specifier is not an escape hatch.
        (
            "app/dynamic-static/page.tsx",
            "\"use client\";\n\nimport { read } from \"../../lib/transitive\";\nimport dynamic from \"next/dynamic\";\nconst Chart = dynamic(() => import(\"../../lib/transitive\"), { ssr: false });\nexport default function Page() { return <main>{read()}<Chart /></main>; }\n",
        ),
        // A server component is not a client root.
        (
            "app/server-component/page.tsx",
            "import { read } from \"../../lib/transitive\";\nexport default function Page() { return <main>{read()}</main>; }\n",
        ),
        // A namespace next/headers import is conservative; a side-effect
        // import and a default import are not server APIs.
        (
            "app/headers-namespace/page.tsx",
            "\"use client\";\n\nimport * as headers from \"next/headers\";\nexport default function Page() { return <main>{headers.headers().get(\"host\")}</main>; }\n",
        ),
        (
            "app/headers-side-effect/page.tsx",
            "\"use client\";\n\nimport \"next/headers\";\nexport default function Page() { return null; }\n",
        ),
        (
            "app/server-only/page.tsx",
            "\"use client\";\n\nimport \"server-only\";\nexport default function Page() { return null; }\n",
        ),
    ]);
    let mut leaks: Vec<(String, u32)> = next_snapshot
        .diagnostics
        .iter()
        .filter(|diagnostic| diagnostic.code == "client_server_leak")
        .map(|diagnostic| {
            (
                diagnostic.file.clone().unwrap_or_default(),
                diagnostic.span.map_or(0, |span| span.line),
            )
        })
        .collect();
    leaks.sort();
    assert_eq!(
        leaks,
        vec![
            ("app/action-arrow-mixed/page.tsx".to_string(), 3),
            ("app/action-mixed/page.tsx".to_string(), 3),
            ("app/direct/page.tsx".to_string(), 3),
            ("app/dynamic-no-ssr/page.tsx".to_string(), 4),
            ("app/dynamic-static/page.tsx".to_string(), 3),
            ("app/headers-namespace/page.tsx".to_string(), 3),
            ("app/reexport/page.tsx".to_string(), 3),
            ("app/server-only/page.tsx".to_string(), 3),
            ("app/star/page.tsx".to_string(), 3),
            ("app/transitive/page.tsx".to_string(), 3),
        ],
        "{:?}",
        next_snapshot.diagnostics
    );
    let transitive = next_snapshot
        .diagnostics
        .iter()
        .find(|diagnostic| {
            diagnostic.code == "client_server_leak"
                && diagnostic.file.as_deref() == Some("app/transitive/page.tsx")
        })
        .expect("transitive leak");
    assert_eq!(transitive.severity, shrike_core::Severity::Warning);
    assert!(
        !transitive.message.contains("lib/chain")
            && transitive.message.contains("lib/transitive.ts")
            && transitive.message.contains("node:fs"),
        "the warning names the sink and path: {}",
        transitive.message
    );
    let dynamic = next_snapshot
        .diagnostics
        .iter()
        .find(|diagnostic| {
            diagnostic.code == "client_server_leak"
                && diagnostic.file.as_deref() == Some("app/dynamic-no-ssr/page.tsx")
        })
        .expect("dynamic leak");
    assert_eq!(dynamic.span.map(|span| span.line), Some(4));

    // Without an RSC bundler the directives carry no special meaning.
    let react_only = snapshot(&[
        (
            "package.json",
            r#"{"name":"plain","private":true,"dependencies":{"react":"^19.0.0"}}"#,
        ),
        (
            "app/client.tsx",
            "\"use client\";\nimport \"server-only\";\nexport function Widget() { return null; }\n",
        ),
    ]);
    assert!(
        react_only
            .diagnostics
            .iter()
            .all(|diagnostic| diagnostic.code != "client_server_leak"),
        "no RSC bundler evidence: {:?}",
        react_only.diagnostics
    );

    // Any framework-agnostic RSC bundler enables the rule.
    let waku = snapshot(&[
        (
            "package.json",
            r#"{"name":"app","dependencies":{"waku":"^0.21.0","react":"^19.0.0"}}"#,
        ),
        (
            "app/client.tsx",
            "\"use client\";\nimport \"server-only\";\nexport function Widget() { return null; }\n",
        ),
    ]);
    assert_eq!(
        waku.diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.code == "client_server_leak")
            .count(),
        1,
        "{:?}",
        waku.diagnostics
    );
}

#[test]
fn moving_a_next_route_between_packages_moves_its_entry() {
    let route = "export default function Page() { return null; }\n";

    let root_app = snapshot(&[
        (
            "package.json",
            r#"{"name":"root-app","dependencies":{"next":"^16.0.0","react":"^19.0.0"}}"#,
        ),
        ("app/dashboard/page.tsx", route),
    ]);
    assert!(
        entry_symbols(&root_app).contains(&"app/dashboard/page.tsx#default"),
        "a root Next app route is an entry: {:?}",
        entry_symbols(&root_app)
    );

    let nested_app = snapshot(&[
        (
            "package.json",
            r#"{"name":"repo","private":true,"workspaces":["packages/*"]}"#,
        ),
        (
            "packages/admin/package.json",
            r#"{"name":"admin","dependencies":{"next":"^16.0.0","react":"^19.0.0"}}"#,
        ),
        ("packages/admin/app/dashboard/page.tsx", route),
    ]);
    assert!(
        entry_symbols(&nested_app).contains(&"packages/admin/app/dashboard/page.tsx#default"),
        "the route is an entry in its own Next package: {:?}",
        entry_symbols(&nested_app)
    );

    let nested_plain = snapshot(&[
        (
            "package.json",
            r#"{"name":"repo","private":true,"workspaces":["packages/*"]}"#,
        ),
        (
            "packages/admin/package.json",
            r#"{"name":"admin","dependencies":{"react":"^19.0.0"}}"#,
        ),
        ("packages/admin/app/dashboard/page.tsx", route),
    ]);
    assert!(
        nested_plain.is_candidate("packages/admin/app/dashboard/page.tsx#default"),
        "without next the app-shaped directory is ordinary code: {:?}",
        nested_plain.candidates
    );
}

#[test]
fn every_next_route_takes_its_entry_status_from_its_own_package() {
    let packages = [
        "",
        "packages/one",
        "packages/one/packages/two",
        "packages/three",
    ];
    let segments = ["dashboard", "shop/[id]", "(group)/settings"];
    for flags in 0u8..16 {
        let next_flags: Vec<bool> = (0..packages.len())
            .map(|index| flags & (1 << index) != 0)
            .collect();
        let dependencies = |uses_next: bool| {
            if uses_next {
                r#""next":"^16.0.0","react":"^19.0.0""#
            } else {
                r#""react":"^19.0.0""#
            }
        };
        let mut files: Vec<(String, String)> = vec![(
            "package.json".to_string(),
            format!(
                r#"{{"name":"root","private":true,"workspaces":["packages/*","packages/*/packages/*"],"dependencies":{{{}}}}}"#,
                dependencies(next_flags[0])
            ),
        )];
        for (index, package) in packages.iter().enumerate().skip(1) {
            files.push((
                format!("{package}/package.json"),
                format!(
                    r#"{{"name":"pkg-{index}","private":true,"dependencies":{{{}}}}}"#,
                    dependencies(next_flags[index])
                ),
            ));
        }

        let mut expected = Vec::new();
        for (index, package) in packages.iter().enumerate() {
            for segment in segments {
                let route = if package.is_empty() {
                    format!("app/{segment}/page.tsx")
                } else {
                    format!("{package}/app/{segment}/page.tsx")
                };
                files.push((
                    route.clone(),
                    "export default function Page() { return null; }\n".to_string(),
                ));
                expected.push((format!("{route}#default"), next_flags[index]));
            }
        }

        let refs: Vec<(&str, &str)> = files
            .iter()
            .map(|(path, content)| (path.as_str(), content.as_str()))
            .collect();
        let snapshot = snapshot(&refs);
        let entries = entry_symbols(&snapshot);
        for (key, uses_next) in expected {
            assert_eq!(
                entries.contains(&key.as_str()),
                uses_next,
                "flags {flags:#06b}: {key} entry status"
            );
            assert_eq!(
                snapshot.is_candidate(&key),
                !uses_next,
                "flags {flags:#06b}: {key} candidate status"
            );
        }
    }
}

#[test]
fn nested_root_only_app_stems_do_not_decorate_routes() {
    let snapshot = snapshot(&[
        (
            "package.json",
            r#"{"name":"app","dependencies":{"next":"^16.0.0","react":"^19.0.0"}}"#,
        ),
        (
            "app/shop/[id]/page.tsx",
            "export default function Page() { return null; }\n",
        ),
        // Next.js ignores `robots` under a dynamic segment, a route group,
        // or a parallel slot, so it must not introduce a competing
        // `[slug]` segment or a route participant.
        (
            "app/shop/[slug]/robots.ts",
            "export default function robots() { return {}; }\n",
        ),
        (
            "app/(group)/robots.ts",
            "export default function robots() { return {}; }\n",
        ),
        (
            "app/@slot/robots.ts",
            "export default function robots() { return {}; }\n",
        ),
    ]);
    assert!(
        snapshot
            .diagnostics
            .iter()
            .all(|diagnostic| diagnostic.code != "dynamic_segment_name_conflict"),
        "{:?}",
        snapshot.diagnostics
    );
}

#[test]
fn package_script_modules_are_entries() {
    let snapshot = snapshot(&[
        (
            "package.json",
            r#"{"name":"app","scripts":{"seed":"TZ=UTC npx tsx db/seeds/seed.ts"}}"#,
        ),
        (
            "db/seeds/seed.ts",
            "function main() {\n  console.log('seed');\n}\nmain();\n",
        ),
        ("src/index.ts", "export const live = 1;\n"),
    ]);
    let entries = entry_symbols(&snapshot);
    assert!(
        entries.contains(&"db/seeds/seed.ts#__module__"),
        "{entries:?}"
    );
    assert!(
        snapshot
            .live
            .iter()
            .any(|key| key == "db/seeds/seed.ts#main"),
        "the script body must stay live: {:?}",
        snapshot.live
    );
}

#[test]
fn ambient_module_augmentations_and_declaration_files_are_entries() {
    let snapshot = snapshot(&[
        (
            "src/vanilla.ts",
            "export interface StoreMutators<S, A> {}\nexport type StateCreator<T> = T;\n",
        ),
        (
            "src/immer.ts",
            "import type { StateCreator } from './vanilla.ts';\n\
                 type Write<T, U> = Omit<T, keyof U> & U;\n\
                 declare module './vanilla.ts' {\n\
                   interface StoreMutators<S, A> { immer: Write<S, A> }\n\
                 }\n\
                 export const immer = 1;\n",
        ),
        (
            "src/types.d.ts",
            "declare interface ImportMeta { env?: { MODE: string } }\n",
        ),
    ]);
    let entries = entry_symbols(&snapshot);
    assert!(
        entries.contains(&"src/immer.ts#./vanilla.ts"),
        "{entries:?}"
    );
    assert!(
        entries.contains(&"src/types.d.ts#ImportMeta"),
        "{entries:?}"
    );
    assert!(
        snapshot.live.iter().any(|key| key == "src/immer.ts#Write"),
        "types referenced by a module augmentation must stay live: {:?}",
        snapshot.live
    );
}

#[test]
fn react_dom_render_is_a_legacy_root() {
    assert_legacy_react_app_is_live(&legacy_react_app(
        "import React from \"react\";\nimport ReactDOM from \"react-dom\";\nimport App from \"./App\";\nimport { formatting } from \"./format\";\n\nReactDOM.render(<App label={formatting()} />, document.getElementById(\"root\"));\n",
    ));
}

#[test]
fn testing_library_render_is_not_a_react_root() {
    let snapshot = legacy_react_app(
        "import { render } from \"@testing-library/react\";\nimport App from \"./App\";\n\nrender(<App label=\"test\" />);\n",
    );
    assert!(
        snapshot.is_candidate("src/App.js#default"),
        "testing-library render must not make the application tree live: {:?}",
        snapshot.candidates
    );
}
