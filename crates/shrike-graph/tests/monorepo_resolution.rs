//! Monorepo resolution through the full discovery -> resolver -> graph stack.

use std::fs;
use std::path::Path;

use shrike_core::EngineConfig;
use shrike_graph::{GraphSnapshot, analyze_paths, discover_files};
use tempfile::tempdir;

fn write(root: &Path, path: &str, content: &str) {
    let full = root.join(path);
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).expect("create parents");
    }
    fs::write(full, content).expect("write fixture");
}

fn module<'a>(snapshot: &'a GraphSnapshot, path: &str) -> &'a shrike_graph::ModuleRecord {
    snapshot
        .modules
        .iter()
        .find(|module| module.path == path)
        .unwrap_or_else(|| panic!("missing module {path}"))
}

#[test]
fn resolves_monorepo_tsconfigs_exports_and_imports() {
    let temp = tempdir().expect("tempdir");
    let root = temp.path();

    write(
        root,
        "package.json",
        r##"{
            "name": "@acme/app",
            "private": true,
            "workspaces": ["packages/*"],
            "imports": {
                "#config": "./config/env.ts",
                "#utils/*": "./scripts/utils/*.ts"
            }
        }"##,
    );
    write(
        root,
        "tsconfig.base.json",
        r#"{"compilerOptions":{"baseUrl":".","paths":{"@shared/*":["packages/shared/src/*"]}}}"#,
    );
    write(
        root,
        "tsconfig.json",
        r#"{
            "extends": "./tsconfig.base.json",
            "compilerOptions": {
                "baseUrl": ".",
                "paths": {"@/*": ["src/*"]}
            },
            "include": ["src", "packages"]
        }"#,
    );

    write(
        root,
        "src/app.ts",
        "import { shared } from \"@acme/shared\";\n\
         import { config } from \"#config\";\n\
         import { env } from \"#utils/env\";\n\
         import { util } from \"@/util\";\n\
         export const app = shared + config + env + util;\n",
    );
    write(root, "src/util.ts", "export const util = 1;\n");
    write(root, "config/env.ts", "export const config = 2;\n");
    write(root, "scripts/utils/env.ts", "export const env = 3;\n");

    write(
        root,
        "packages/shared/package.json",
        r#"{
            "name": "@acme/shared",
            "exports": {".": {"types": "./dist/index.d.ts", "default": "./src/index.ts"}}
        }"#,
    );
    write(
        root,
        "packages/shared/tsconfig.json",
        r#"{"extends":"../../tsconfig.base.json","include":["src"]}"#,
    );
    write(
        root,
        "packages/shared/src/index.ts",
        "import { math } from \"@shared/math\";\n\
         import { helper } from \"./helper.js\";\n\
         import { legacy } from \"./legacy.mjs\";\n\
         export const shared = math + helper + legacy;\n",
    );
    write(
        root,
        "packages/shared/src/math.ts",
        "export const math = 4;\n",
    );
    write(
        root,
        "packages/shared/src/helper.ts",
        "export const helper = 5;\n",
    );
    write(
        root,
        "packages/shared/src/legacy.mts",
        "export const legacy = 6;\n",
    );

    write(
        root,
        "packages/ui/package.json",
        r#"{
            "name": "@acme/ui",
            "exports": {
                ".": {
                    "import": {
                        "types": "./dist/index.d.ts",
                        "default": "./src/index.ts"
                    }
                },
                "./*": {
                    "import": {
                        "types": "./dist/*.d.ts",
                        "default": "./src/*.ts"
                    }
                }
            }
        }"#,
    );
    write(
        root,
        "packages/ui/tsconfig.json",
        r#"{"files":[],"references":[{"path":"./tsconfig.app.json"}]}"#,
    );
    write(
        root,
        "packages/ui/tsconfig.app.json",
        r#"{
            // Per-package alias, independent of the repository root.
            "extends": "../../tsconfig.base.json",
            "compilerOptions": {
                "baseUrl": ".",
                "paths": {"@ui/*": ["src/*"]},
                "note": "literal ,} and // stay inside the string",
            },
            "include": ["src"],
        }"#,
    );
    write(
        root,
        "packages/ui/src/index.ts",
        "import { button } from \"@ui/button\";\n\
         import { docs } from \"@acme/ui/docs\";\n\
         export const ui = button + docs;\n",
    );
    write(
        root,
        "packages/ui/src/button.ts",
        "export const button = 7;\n",
    );
    write(root, "packages/ui/src/docs.ts", "export const docs = 8;\n");

    let config = EngineConfig::default();
    let files = discover_files(root, &config);
    assert!(
        files.contains(&"packages/shared/src/legacy.mts".to_string()),
        "{files:?}"
    );
    let snapshot = analyze_paths(root, &config, &files);

    let app = module(&snapshot, "src/app.ts");
    for target in [
        "packages/shared/src/index.ts",
        "config/env.ts",
        "scripts/utils/env.ts",
        "src/util.ts",
    ] {
        assert!(
            app.resolved.iter().any(|resolved| resolved == target),
            "src/app.ts did not resolve {target}: {app:?}"
        );
    }
    assert!(app.unresolved.is_empty(), "src/app.ts: {app:?}");
    assert!(app.external.is_empty(), "src/app.ts: {app:?}");

    let shared = module(&snapshot, "packages/shared/src/index.ts");
    for target in [
        "packages/shared/src/math.ts",
        "packages/shared/src/helper.ts",
        "packages/shared/src/legacy.mts",
    ] {
        assert!(
            shared.resolved.iter().any(|resolved| resolved == target),
            "package source did not resolve {target}: {shared:?}"
        );
    }
    assert!(shared.unresolved.is_empty(), "{shared:?}");

    let ui = module(&snapshot, "packages/ui/src/index.ts");
    for target in ["packages/ui/src/button.ts", "packages/ui/src/docs.ts"] {
        assert!(
            ui.resolved.iter().any(|resolved| resolved == target),
            "per-package alias or wildcard export did not resolve {target}: {ui:?}"
        );
    }
    assert!(ui.unresolved.is_empty(), "{ui:?}");

    assert!(
        snapshot
            .diagnostics
            .iter()
            .all(|diagnostic| diagnostic.code != "unresolved_import"),
        "{:?}",
        snapshot.diagnostics
    );
    let ui_file = snapshot
        .files
        .iter()
        .find(|file| file.path == "packages/ui/src/index.ts")
        .expect("ui file");
    assert_eq!(ui_file.package.as_deref(), Some("@acme/ui"));
}

#[test]
fn package_alias_does_not_leak_to_the_repository_root() {
    let temp = tempdir().expect("tempdir");
    let root = temp.path();

    write(
        root,
        "package.json",
        r#"{"name":"@acme/app","private":true,"workspaces":["packages/*"]}"#,
    );
    write(
        root,
        "tsconfig.json",
        r#"{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}},"include":["src","packages"]}"#,
    );
    write(
        root,
        "src/app.ts",
        "import { button } from \"@ui/button\";\nexport const app = button;\n",
    );
    write(root, "packages/ui/package.json", r#"{"name":"@acme/ui"}"#);
    write(
        root,
        "packages/ui/tsconfig.json",
        r#"{"compilerOptions":{"baseUrl":".","paths":{"@ui/*":["src/*"]}},"include":["src"]}"#,
    );
    write(
        root,
        "packages/ui/src/index.ts",
        "import { button } from \"@ui/button\";\nexport const ui = button;\n",
    );
    write(
        root,
        "packages/ui/src/button.ts",
        "export const button = 1;\n",
    );

    let config = EngineConfig::default();
    let files = discover_files(root, &config);
    let snapshot = analyze_paths(root, &config, &files);

    let app = module(&snapshot, "src/app.ts");
    assert!(
        app.external
            .iter()
            .any(|specifier| specifier == "@ui/button"),
        "root alias must not inherit a package alias: {app:?}"
    );
    let ui = module(&snapshot, "packages/ui/src/index.ts");
    assert!(
        ui.resolved
            .iter()
            .any(|resolved| resolved == "packages/ui/src/button.ts"),
        "{ui:?}"
    );
}

/// The resolver's second walk and the discovery-collected config paths must
/// produce the same resolver hash. The fast path is only safe while they do.
#[test]
fn discovery_config_paths_match_the_resolver_walk() {
    let temp = tempdir().expect("tempdir");
    let root = temp.path();
    write(
        root,
        "package.json",
        r#"{"name":"app","workspaces":["packages/*"]}"#,
    );
    write(
        root,
        "tsconfig.base.json",
        r#"{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}"#,
    );
    write(
        root,
        "tsconfig.json",
        r#"{"extends":"./tsconfig.base.json","include":["src","packages"]}"#,
    );
    write(root, "src/a.ts", "export const a = 1;\n");
    write(root, "packages/ui/package.json", r#"{"name":"@acme/ui"}"#);
    write(
        root,
        "packages/ui/tsconfig.json",
        r##"{"compilerOptions":{"baseUrl":".","paths":{"#ui/*":["src/*"]}}}"##,
    );
    write(
        root,
        "packages/ui/src/button.ts",
        "export const button = 1;\n",
    );

    let config = EngineConfig::default();
    let discovery = shrike_graph::discover(root, &config);
    let walked = shrike_resolve::Resolver::new(root, &discovery.files, &config);
    let fast = shrike_resolve::Resolver::new_discovered(
        root,
        &discovery.files,
        &config,
        &discovery.tsconfigs,
        &discovery.manifests,
    );
    assert_eq!(fast.resolver_hash, walked.resolver_hash);
    assert_eq!(fast.packages_list, walked.packages_list);
}
