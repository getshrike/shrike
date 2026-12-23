use std::collections::BTreeSet;
use std::fs;
use std::sync::Arc;

use shrike_core::{EngineConfig, SourceTree};

use super::*;

#[test]
fn resolves_relative_and_alias() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("src/lib")).unwrap();
    fs::write(
        temp.path().join("tsconfig.json"),
        r#"{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}"#,
    )
    .unwrap();
    let files = vec!["src/lib/a.ts".to_string(), "src/lib/index.ts".to_string()];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let resolved = resolver.resolve("src/app/page.ts", "../lib/a");
    assert_eq!(resolved.target.as_deref(), Some("src/lib/a.ts"));
    let alias = resolver.resolve("src/app/page.ts", "@/lib/a");
    assert_eq!(alias.target.as_deref(), Some("src/lib/a.ts"));
    let barrel = resolver.resolve("src/app/page.ts", "@/lib");
    assert_eq!(barrel.target.as_deref(), Some("src/lib/index.ts"));
    assert!(resolver.resolve("src/app/page.ts", "react").external);
}

#[test]
fn metro_expands_platform_variants_for_neutral_imports() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("src/components")).unwrap();
    fs::create_dir_all(temp.path().join("src/screens")).unwrap();
    fs::write(
        temp.path().join("package.json"),
        r#"{"name":"metro-app","dependencies":{"react-native":"^0.81.0"}}"#,
    )
    .unwrap();
    let files = vec![
        "src/App.tsx".to_string(),
        "src/components/Button.tsx".to_string(),
        "src/components/Button.ios.tsx".to_string(),
        "src/components/Button.android.tsx".to_string(),
        "src/components/Icon.ios.tsx".to_string(),
        "src/components/Icon.android.tsx".to_string(),
        "src/components/Card/index.ios.tsx".to_string(),
        "src/components/Card/index.android.tsx".to_string(),
        "src/screens/Home.native.tsx".to_string(),
    ];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());

    let base = resolver.resolve("src/App.tsx", "./components/Button");
    assert_eq!(base.target.as_deref(), Some("src/components/Button.tsx"));
    assert_eq!(
        base.alternatives,
        vec![
            "src/components/Button.ios.tsx".to_string(),
            "src/components/Button.android.tsx".to_string(),
        ]
    );

    let variants_only = resolver.resolve("src/App.tsx", "./components/Icon");
    assert_eq!(
        variants_only.target.as_deref(),
        Some("src/components/Icon.ios.tsx")
    );
    assert_eq!(
        variants_only.alternatives,
        vec!["src/components/Icon.android.tsx".to_string()]
    );

    let index_variants = resolver.resolve("src/App.tsx", "./components/Card");
    assert_eq!(
        index_variants.target.as_deref(),
        Some("src/components/Card/index.ios.tsx")
    );
    assert_eq!(
        index_variants.alternatives,
        vec!["src/components/Card/index.android.tsx".to_string()]
    );

    let native = resolver.resolve("src/App.tsx", "./screens/Home");
    assert_eq!(
        native.target.as_deref(),
        Some("src/screens/Home.native.tsx")
    );
    assert!(native.alternatives.is_empty());

    let explicit = resolver.resolve("src/App.tsx", "./components/Button.ios");
    assert_eq!(
        explicit.target.as_deref(),
        Some("src/components/Button.ios.tsx")
    );
    assert!(explicit.alternatives.is_empty());
}

#[test]
fn platform_variants_require_a_metro_package() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("src/components")).unwrap();
    fs::write(
        temp.path().join("package.json"),
        r#"{"name":"plain-app","dependencies":{"react":"^19.0.0"}}"#,
    )
    .unwrap();
    let files = vec![
        "src/App.tsx".to_string(),
        "src/components/Button.tsx".to_string(),
        "src/components/Button.ios.tsx".to_string(),
        "src/components/Icon.ios.tsx".to_string(),
    ];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let base = resolver.resolve("src/App.tsx", "./components/Button");
    assert_eq!(base.target.as_deref(), Some("src/components/Button.tsx"));
    assert!(base.alternatives.is_empty());
    let icon = resolver.resolve("src/App.tsx", "./components/Icon");
    assert_eq!(icon.target, None);
    assert!(icon.alternatives.is_empty());
}

#[test]
fn resolves_root_package_self_reference() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("src")).unwrap();
    fs::write(
        temp.path().join("package.json"),
        r#"{"name":"@corpus/pkg","exports":{".":"./src/index.ts"}}"#,
    )
    .unwrap();
    fs::write(temp.path().join("src/index.ts"), "export const api = 1;").unwrap();
    let files = vec!["src/index.ts".to_string()];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    assert_eq!(resolver.packages().len(), 1);
    assert_eq!(
        resolver
            .package_for("src/index.ts")
            .map(|p| p.name.as_str()),
        Some("@corpus/pkg")
    );
    let resolved = resolver.resolve("app/page.ts", "@corpus/pkg");
    assert_eq!(resolved.target.as_deref(), Some("src/index.ts"));
}

/// Snapshot every file under `root` as a commit tree.
fn source_tree(root: &std::path::Path) -> SourceTree {
    fn visit(
        root: &std::path::Path,
        directory: &std::path::Path,
        entries: &mut Vec<(String, Vec<u8>)>,
    ) {
        let Ok(children) = fs::read_dir(directory) else {
            return;
        };
        for child in children.flatten() {
            let path = child.path();
            if path.is_dir() {
                visit(root, &path, entries);
                continue;
            }
            let Ok(relative) = path.strip_prefix(root) else {
                continue;
            };
            if let Ok(bytes) = fs::read(&path) {
                entries.push((relative.to_string_lossy().replace('\\', "/"), bytes));
            }
        }
    }
    let mut entries = Vec::new();
    visit(root, root, &mut entries);
    SourceTree::new(entries)
}

fn workspace_fixture(root: &std::path::Path) -> Vec<String> {
    fs::create_dir_all(root.join("packages/ui/src")).unwrap();
    fs::create_dir_all(root.join("apps/web/src")).unwrap();
    fs::write(
        root.join("package.json"),
        r#"{"name":"root","workspaces":["packages/*","apps/*"]}"#,
    )
    .unwrap();
    fs::write(
        root.join("tsconfig.json"),
        r#"{"compilerOptions":{"baseUrl":".","paths":{"@/*":["apps/web/src/*"]}}}"#,
    )
    .unwrap();
    fs::write(
        root.join("packages/ui/package.json"),
        r#"{"name":"@fixture/ui","exports":{".":"./src/index.ts"}}"#,
    )
    .unwrap();
    fs::write(
        root.join("packages/ui/src/index.ts"),
        "export const ui = 1;\n",
    )
    .unwrap();
    fs::write(
        root.join("apps/web/package.json"),
        r#"{"name":"web","dependencies":{"@fixture/ui":"workspace:*"}}"#,
    )
    .unwrap();
    fs::write(
        root.join("apps/web/src/page.ts"),
        "export const page = 1;\n",
    )
    .unwrap();
    vec![
        "apps/web/src/page.ts".to_string(),
        "packages/ui/src/index.ts".to_string(),
    ]
}

#[test]
fn tree_resolver_matches_worktree_resolution() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let files = workspace_fixture(root);
    let config = EngineConfig::default();
    let tree = std::sync::Arc::new(source_tree(root));
    let worktree = Resolver::new(root, &files, &config);
    let historical = Resolver::new_in_tree(root, &files, &config, tree);
    assert_eq!(historical.resolver_hash, worktree.resolver_hash);

    for (importer, specifier) in [
        ("apps/web/src/page.ts", "@/page"),
        ("apps/web/src/page.ts", "./page"),
        ("apps/web/src/page.ts", "@fixture/ui"),
        ("packages/ui/src/index.ts", "root"),
        ("apps/web/src/page.ts", "react"),
    ] {
        let expected = worktree.resolve(importer, specifier);
        let actual = historical.resolve(importer, specifier);
        assert_eq!(actual, expected, "{importer} -> {specifier}");
    }
}

#[test]
fn tree_resolver_ignores_later_worktree_changes() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let files = workspace_fixture(root);
    let config = EngineConfig::default();
    let tree = std::sync::Arc::new(source_tree(root));
    let historical = Resolver::new_in_tree(root, &files, &config, tree);

    // The base configuration and source change after the tree was captured.
    fs::write(
        root.join("tsconfig.json"),
        r#"{"compilerOptions":{"baseUrl":".","paths":{"@/*":["packages/ui/src/*"]}}}"#,
    )
    .unwrap();
    fs::write(
        root.join("packages/ui/package.json"),
        r#"{"name":"@fixture/ui-v2","exports":{".":"./src/index.ts"}}"#,
    )
    .unwrap();
    fs::write(
        root.join("apps/web/src/page.ts"),
        "export const page = 2;\n",
    )
    .unwrap();

    assert_eq!(
        historical
            .resolve("apps/web/src/page.ts", "@/page")
            .target
            .as_deref(),
        Some("apps/web/src/page.ts"),
        "the historical tsconfig must win"
    );
    assert_eq!(
        historical
            .resolve("apps/web/src/page.ts", "@fixture/ui")
            .target
            .as_deref(),
        Some("packages/ui/src/index.ts"),
        "the historical manifest must win"
    );
    assert_eq!(
        historical.source_text("apps/web/src/page.ts"),
        Some("export const page = 1;\n".to_string()),
        "source text comes from the tree"
    );
    assert!(historical.has_file("packages/ui/src/index.ts"));
}

#[test]
fn maps_conditional_build_exports_to_source_entry() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("source")).unwrap();
    fs::write(
        temp.path().join("package.json"),
        r#"{"name":"@corpus/is","exports":{"types":"./distribution/index.d.ts","default":"./distribution/index.js"}}"#,
    )
    .unwrap();
    fs::write(temp.path().join("source/index.ts"), "export const api = 1;").unwrap();
    let files = vec!["source/index.ts".to_string()];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let package = resolver.package_for("source/index.ts").unwrap();
    assert_eq!(package.entry.as_deref(), Some("source/index.ts"));
    let resolved = resolver.resolve("test/test.ts", "@corpus/is");
    assert_eq!(resolved.target.as_deref(), Some("source/index.ts"));
    assert!(!resolved.external);
}

#[test]
fn maps_subpath_build_exports_to_source() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("src")).unwrap();
    fs::write(
        temp.path().join("package.json"),
        r#"{"name":"@corpus/store","exports":{".":{"import":"./esm/index.mjs"},"./react":{"import":"./esm/react.mjs"}}}"#,
    )
    .unwrap();
    fs::write(temp.path().join("src/index.ts"), "export const api = 1;").unwrap();
    fs::write(temp.path().join("src/react.ts"), "export const react = 1;").unwrap();
    let files = vec!["src/index.ts".to_string(), "src/react.ts".to_string()];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let root = resolver.resolve("examples/demo/src/App.tsx", "@corpus/store");
    assert_eq!(root.target.as_deref(), Some("src/index.ts"));
    let subpath = resolver.resolve("examples/demo/src/App.tsx", "@corpus/store/react");
    assert_eq!(subpath.target.as_deref(), Some("src/react.ts"));
    let package = resolver.package_for("src/index.ts").unwrap();
    assert!(package.public_sources.contains("src/index.ts"));
    assert!(package.public_sources.contains("src/react.ts"));
}

#[test]
fn maps_conditional_export_flavors_to_public_sources() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("src")).unwrap();
    fs::write(
        temp.path().join("package.json"),
        r#"{"name":"@corpus/forms","exports":{".":{"types":"./dist/index.d.ts","react-server":"./dist/react-server.esm.mjs","import":"./dist/index.esm.mjs","require":"./dist/index.cjs.js"}}}"#,
    )
    .unwrap();
    fs::write(temp.path().join("src/index.ts"), "export const api = 1;").unwrap();
    fs::write(
        temp.path().join("src/index.react-server.ts"),
        "export const serverApi = 1;",
    )
    .unwrap();
    let files = vec![
        "src/index.ts".to_string(),
        "src/index.react-server.ts".to_string(),
    ];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let package = resolver.package_for("src/index.ts").unwrap();
    assert_eq!(package.entry.as_deref(), Some("src/index.ts"));
    assert!(package.public_sources.contains("src/index.ts"));
    assert!(package.public_sources.contains("src/index.react-server.ts"));
}

#[test]
fn wildcard_exports_map_to_source_files() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("src/middleware")).unwrap();
    fs::create_dir_all(temp.path().join("tests")).unwrap();
    fs::write(
        temp.path().join("package.json"),
        r#"{"name":"@corpus/store","exports":{".":{"import":"./esm/index.mjs"},"./*":{"import":"./esm/*.mjs"}}}"#,
    )
    .unwrap();
    fs::write(temp.path().join("src/index.ts"), "export const api = 1;").unwrap();
    fs::write(
        temp.path().join("src/middleware/immer.ts"),
        "export const immer = 1;",
    )
    .unwrap();
    fs::write(
        temp.path().join("tests/example.test.ts"),
        "export const notPublic = 1;",
    )
    .unwrap();
    let files = vec![
        "src/index.ts".to_string(),
        "src/middleware/immer.ts".to_string(),
        "tests/example.test.ts".to_string(),
    ];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let package = resolver.package_for("src/index.ts").unwrap();
    assert!(package.public_sources.contains("src/index.ts"));
    assert!(package.public_sources.contains("src/middleware/immer.ts"));
    assert!(!package.public_sources.contains("tests/example.test.ts"));
}

#[test]
fn package_scripts_and_bin_mark_script_files() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("db/seeds")).unwrap();
    fs::create_dir_all(temp.path().join("scripts")).unwrap();
    fs::create_dir_all(temp.path().join("src")).unwrap();
    fs::write(
        temp.path().join("package.json"),
        r#"{
            "name": "app",
            "scripts": {
                "seed": "TZ=UTC npx tsx db/seeds/seed.ts",
                "check": "node --conditions=react-server scripts/check.mjs",
                "test": "vitest run tests/unit"
            },
            "bin": { "tool": "./cli.js" }
        }"#,
    )
    .unwrap();
    for path in [
        "db/seeds/seed.ts",
        "scripts/check.mjs",
        "cli.js",
        "src/index.ts",
    ] {
        fs::write(temp.path().join(path), "export const value = 1;").unwrap();
    }
    let files = vec![
        "db/seeds/seed.ts".to_string(),
        "scripts/check.mjs".to_string(),
        "cli.js".to_string(),
        "src/index.ts".to_string(),
    ];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let package = resolver.package_for("src/index.ts").unwrap();
    assert!(package.script_files.contains("db/seeds/seed.ts"));
    assert!(package.script_files.contains("scripts/check.mjs"));
    assert!(package.script_files.contains("cli.js"));
    assert!(!package.script_files.contains("src/index.ts"));
}

#[test]
fn a_script_pointed_at_the_current_directory_is_not_a_glob() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("db")).unwrap();
    fs::create_dir_all(temp.path().join("src")).unwrap();
    fs::write(
        temp.path().join("package.json"),
        r#"{
            "name": "site",
            "private": true,
            "scripts": {
                "lint": "eslint .",
                "seed": "tsx db/seed.ts"
            }
        }"#,
    )
    .unwrap();
    for path in ["db/seed.ts", "src/index.ts", "src/other.ts"] {
        fs::write(temp.path().join(path), "export const value = 1;").unwrap();
    }
    let files = vec![
        "db/seed.ts".to_string(),
        "src/index.ts".to_string(),
        "src/other.ts".to_string(),
    ];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let package = resolver.package_for("src/index.ts").unwrap();
    assert_eq!(
        package.script_files,
        BTreeSet::from(["db/seed.ts".to_string()]),
        "`eslint .` marked unrelated package files as executed scripts"
    );
}

/// The `eslint .` fix must hold for every spelling that normalizes back to the
/// package directory, in the root package and in a nested workspace package.
/// Before the guard, the empty relative path expanded to a `/` prefix at the
/// root, and a nested package path expanded to every file under that package.
#[test]
fn directory_shaped_script_tokens_never_expand_to_package_files() {
    for directory in ["", "packages/web"] {
        for spelling in [".", "./", "./.", "src/..", ".//."] {
            let prefix = |path: &str| {
                if directory.is_empty() {
                    path.to_string()
                } else {
                    format!("{directory}/{path}")
                }
            };
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            fs::create_dir_all(root.join(prefix("src"))).unwrap();
            fs::create_dir_all(root.join(prefix("db"))).unwrap();
            let manifest = format!(
                r#"{{"name":"web","scripts":{{"lint":"eslint {spelling}","seed":"tsx db/seed.ts"}}}}"#
            );
            if directory.is_empty() {
                fs::write(root.join("package.json"), manifest).unwrap();
            } else {
                fs::write(
                    root.join("package.json"),
                    r#"{"name":"repo","private":true,"workspaces":["packages/*"]}"#,
                )
                .unwrap();
                fs::write(root.join(prefix("package.json")), manifest).unwrap();
            }
            fs::write(
                root.join(prefix("src/index.ts")),
                "export const value = 1;\n",
            )
            .unwrap();
            fs::write(
                root.join(prefix("src/other.ts")),
                "export const other = 1;\n",
            )
            .unwrap();
            fs::write(root.join(prefix("db/seed.ts")), "export const seed = 1;\n").unwrap();
            let mut files = vec![
                prefix("src/index.ts"),
                prefix("src/other.ts"),
                prefix("db/seed.ts"),
            ];
            if directory.is_empty() {
                files.push("package.json".to_string());
            } else {
                files.push("package.json".to_string());
                files.push(prefix("package.json"));
            }
            let resolver = Resolver::new(root, &files, &EngineConfig::default());
            let package = resolver
                .package_for(&prefix("src/index.ts"))
                .unwrap_or_else(|| panic!("{directory:?} package"));
            assert_eq!(
                package.script_files,
                BTreeSet::from([prefix("db/seed.ts")]),
                "{directory:?} with `eslint {spelling}`"
            );
        }
    }
}

#[test]
fn resolves_paths_from_jsonc_tsconfig() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("src/lib")).unwrap();
    fs::write(
        temp.path().join("tsconfig.json"),
        r#"{
            // JSONC comments and trailing commas are valid in tsconfig.
            "compilerOptions": {
                "baseUrl": ".",
                "paths": {"@/*": ["src/*"]},
                "note": "https://example.com // not a comment; literal ,} stays",
            },
        }"#,
    )
    .unwrap();
    fs::write(temp.path().join("src/lib/a.ts"), "export const a = 1;").unwrap();
    let files = vec!["src/lib/a.ts".to_string()];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let resolved = resolver.resolve("src/app/page.ts", "@/lib/a");
    assert_eq!(resolved.target.as_deref(), Some("src/lib/a.ts"));
}

#[test]
fn resolves_tsconfig_paths_from_an_mdx_importer() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("docs")).unwrap();
    fs::create_dir_all(temp.path().join("src/components")).unwrap();
    fs::write(
        temp.path().join("tsconfig.json"),
        r#"{"compilerOptions":{"baseUrl":".","jsx":"react-jsx","paths":{"@site/*":["./*"]}}}"#,
    )
    .unwrap();
    fs::write(
        temp.path().join("docs/intro.mdx"),
        "import Callout from \"@site/src/components/Callout\";\n\n# Introduction\n",
    )
    .unwrap();
    fs::write(
        temp.path().join("src/components/Callout.tsx"),
        "export default function Callout() { return null; }\n",
    )
    .unwrap();
    let files = vec![
        "docs/intro.mdx".to_string(),
        "src/components/Callout.tsx".to_string(),
    ];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let resolved = resolver.resolve("docs/intro.mdx", "@site/src/components/Callout");
    assert_eq!(
        resolved.target.as_deref(),
        Some("src/components/Callout.tsx"),
        "{resolved:?}"
    );
}

#[test]
fn resolves_type_script_extension_aliases() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("src")).unwrap();
    for (name, body) in [
        ("src/a.mts", "export const a = 1;\n"),
        ("src/b.cts", "export const b = 2;\n"),
        ("src/c.tsx", "export const c = 3;\n"),
        ("src/page.ts", "export const page = 4;\n"),
    ] {
        fs::write(temp.path().join(name), body).unwrap();
    }
    let files = vec![
        "src/a.mts".to_string(),
        "src/b.cts".to_string(),
        "src/c.tsx".to_string(),
        "src/page.ts".to_string(),
    ];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    for (specifier, target) in [
        ("./a.mjs", "src/a.mts"),
        ("./b.cjs", "src/b.cts"),
        ("./c.jsx", "src/c.tsx"),
    ] {
        let resolved = resolver.resolve("src/page.ts", specifier);
        assert_eq!(resolved.target.as_deref(), Some(target), "{resolved:?}");
    }
}

/// The lexical fallback (root-relative specifiers, tsconfig-alias and
/// workspace fallbacks) must apply the same extension-alias table as the
/// oxc path, for every row: `.js`, `.jsx`, `.mjs`, and `.cjs`.
#[test]
fn lexical_fallback_resolves_every_extension_alias() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("src")).unwrap();
    for (name, body) in [
        ("src/a.mts", "export const a = 1;\n"),
        ("src/b.cts", "export const b = 2;\n"),
        ("src/c.tsx", "export const c = 3;\n"),
        ("src/d.ts", "export const d = 4;\n"),
        ("src/page.ts", "export const page = 5;\n"),
    ] {
        fs::write(temp.path().join(name), body).unwrap();
    }
    let files = vec![
        "src/a.mts".to_string(),
        "src/b.cts".to_string(),
        "src/c.tsx".to_string(),
        "src/d.ts".to_string(),
        "src/page.ts".to_string(),
    ];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    for (specifier, target) in [
        ("/src/a.mjs", "src/a.mts"),
        ("/src/b.cjs", "src/b.cts"),
        ("/src/c.jsx", "src/c.tsx"),
        ("/src/d.js", "src/d.ts"),
    ] {
        let resolved = resolver.resolve("src/page.ts", specifier);
        assert_eq!(resolved.target.as_deref(), Some(target), "{resolved:?}");
    }
}

#[test]
fn resolver_hash_tracks_tsconfig_contents() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("src")).unwrap();
    fs::write(temp.path().join("src/a.ts"), "export const a = 1;\n").unwrap();
    let files = vec!["src/a.ts".to_string()];
    let tsconfig = temp.path().join("tsconfig.json");
    fs::write(
        &tsconfig,
        r#"{"compilerOptions":{"paths":{"@/*":["src/*"]}}}"#,
    )
    .unwrap();
    let first = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let repeat = Resolver::new(temp.path(), &files, &EngineConfig::default());
    assert_eq!(first.resolver_hash, repeat.resolver_hash);

    fs::write(
        &tsconfig,
        r#"{"compilerOptions":{"paths":{"@/*":["src/lib/*"]}}}"#,
    )
    .unwrap();
    let changed = Resolver::new(temp.path(), &files, &EngineConfig::default());
    assert_ne!(first.resolver_hash, changed.resolver_hash);
}

#[test]
fn resolves_windows_style_tsconfig_path_targets() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("src")).unwrap();
    fs::write(
        temp.path().join("tsconfig.json"),
        r#"{"compilerOptions":{"baseUrl":".","paths":{"@win/*":["src\\*"]}}}"#,
    )
    .unwrap();
    fs::write(temp.path().join("src/a.ts"), "export const a = 1;\n").unwrap();
    let files = vec!["src/a.ts".to_string(), "src/page.ts".to_string()];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let resolved = resolver.resolve("src/page.ts", "@win/a");
    assert_eq!(resolved.target.as_deref(), Some("src/a.ts"), "{resolved:?}");
}

#[test]
fn inherits_ancestor_tsconfig_paths_when_package_config_has_none() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("apps/web/src")).unwrap();
    fs::create_dir_all(temp.path().join("packages/shared/src")).unwrap();
    fs::write(
        temp.path().join("tsconfig.json"),
        r#"{"compilerOptions":{"baseUrl":".","paths":{"@case/*":["packages/shared/src/*"]}}}"#,
    )
    .unwrap();
    fs::write(
        temp.path().join("apps/web/tsconfig.json"),
        r#"{"compilerOptions":{"composite":true},"include":["src"]}"#,
    )
    .unwrap();
    fs::write(
        temp.path().join("packages/shared/src/aliased.ts"),
        "export const aliased = 1;\n",
    )
    .unwrap();
    fs::write(
        temp.path().join("apps/web/src/index.ts"),
        "import { aliased } from '@case/aliased';\nvoid aliased;\n",
    )
    .unwrap();
    let files = vec![
        "apps/web/src/index.ts".to_string(),
        "packages/shared/src/aliased.ts".to_string(),
    ];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let resolved = resolver.resolve("apps/web/src/index.ts", "@case/aliased");
    assert_eq!(
        resolved.target.as_deref(),
        Some("packages/shared/src/aliased.ts"),
        "{resolved:?}"
    );
}

/// A bounded model of the 433a481 fix: the alias lives in the root config,
/// the app config may inherit it, shadow it, or have no paths at all, and the
/// target may be runtime, declaration-only, or absent.
#[test]
fn ancestor_tsconfig_chains_resolve_runtime_or_unresolved() {
    struct Case {
        name: &'static str,
        app_tsconfig: &'static str,
        root_tsconfig: &'static str,
        files: &'static [(&'static str, &'static str)],
        expected: Option<&'static str>,
    }
    const ROOT_PATHS: &str =
        r#"{"compilerOptions":{"baseUrl":".","paths":{"@case/*":["packages/shared/src/*"]}}}"#;
    const APP_PATHS: &str = r#"{"compilerOptions":{"baseUrl":".","paths":{"@case/*":["src/*"]}}}"#;
    const APP_EXTENDS: &str = r#"{"extends":"../../tsconfig.json","compilerOptions":{"composite":true},"include":["src"]}"#;
    const APP_EXTENDS_PATHS: &str = r#"{"extends":"../../tsconfig.json","compilerOptions":{"baseUrl":".","paths":{"@case/*":["src/*"]}}}"#;
    const APP_PLAIN: &str = r#"{"compilerOptions":{"composite":true},"include":["src"]}"#;
    const RUNTIME: &str = "export const aliased = 1;\n";
    const DECLARATION: &str = "export const aliased: number;\n";

    let cases = [
        Case {
            name: "root paths reach a nested package",
            app_tsconfig: APP_PLAIN,
            root_tsconfig: ROOT_PATHS,
            files: &[("packages/shared/src/aliased.ts", RUNTIME)],
            expected: Some("packages/shared/src/aliased.ts"),
        },
        Case {
            name: "an extends chain inherits root paths",
            app_tsconfig: APP_EXTENDS,
            root_tsconfig: ROOT_PATHS,
            files: &[("packages/shared/src/aliased.ts", RUNTIME)],
            expected: Some("packages/shared/src/aliased.ts"),
        },
        Case {
            name: "nearest paths win over the ancestor",
            app_tsconfig: APP_PATHS,
            root_tsconfig: ROOT_PATHS,
            files: &[
                ("apps/web/src/aliased.ts", RUNTIME),
                ("packages/shared/src/aliased.ts", RUNTIME),
            ],
            expected: Some("apps/web/src/aliased.ts"),
        },
        Case {
            name: "an extends override wins over the ancestor",
            app_tsconfig: APP_EXTENDS_PATHS,
            root_tsconfig: ROOT_PATHS,
            files: &[
                ("apps/web/src/aliased.ts", RUNTIME),
                ("packages/shared/src/aliased.ts", RUNTIME),
            ],
            expected: Some("apps/web/src/aliased.ts"),
        },
        Case {
            name: "a missing nearest target falls back to the ancestor",
            app_tsconfig: r#"{"compilerOptions":{"baseUrl":".","paths":{"@case/*":["missing/*"]}}}"#,
            root_tsconfig: ROOT_PATHS,
            files: &[("packages/shared/src/aliased.ts", RUNTIME)],
            expected: Some("packages/shared/src/aliased.ts"),
        },
        Case {
            name: "a nearest declaration is not replaced by an ancestor runtime",
            app_tsconfig: APP_PATHS,
            root_tsconfig: ROOT_PATHS,
            files: &[
                ("apps/web/src/aliased.d.ts", DECLARATION),
                ("packages/shared/src/aliased.ts", RUNTIME),
            ],
            expected: Some("apps/web/src/aliased.d.ts"),
        },
        Case {
            name: "a runtime sibling beats a declaration",
            app_tsconfig: APP_PATHS,
            root_tsconfig: ROOT_PATHS,
            files: &[
                ("apps/web/src/aliased.d.ts", DECLARATION),
                ("apps/web/src/aliased.ts", RUNTIME),
                ("packages/shared/src/aliased.ts", RUNTIME),
            ],
            expected: Some("apps/web/src/aliased.ts"),
        },
        Case {
            name: "a declaration-only ancestor target still resolves",
            app_tsconfig: APP_PLAIN,
            root_tsconfig: ROOT_PATHS,
            files: &[("packages/shared/src/aliased.d.ts", DECLARATION)],
            expected: Some("packages/shared/src/aliased.d.ts"),
        },
        Case {
            name: "no mapping anywhere is unresolved",
            app_tsconfig: APP_PLAIN,
            root_tsconfig: r#"{"compilerOptions":{"composite":true},"include":["src"]}"#,
            files: &[("packages/shared/src/aliased.ts", RUNTIME)],
            expected: None,
        },
    ];

    for case in cases {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        fs::create_dir_all(root.join("apps/web/src")).unwrap();
        fs::write(
            root.join("package.json"),
            r#"{"name":"repo","workspaces":["apps/*","packages/*"]}"#,
        )
        .unwrap();
        fs::write(root.join("tsconfig.json"), case.root_tsconfig).unwrap();
        fs::write(root.join("apps/web/package.json"), r#"{"name":"web"}"#).unwrap();
        fs::write(root.join("apps/web/tsconfig.json"), case.app_tsconfig).unwrap();
        fs::write(
            root.join("apps/web/src/index.ts"),
            "import { aliased } from \"@case/aliased\";\nvoid aliased;\n",
        )
        .unwrap();
        let mut files = vec![
            "package.json".to_string(),
            "tsconfig.json".to_string(),
            "apps/web/package.json".to_string(),
            "apps/web/tsconfig.json".to_string(),
            "apps/web/src/index.ts".to_string(),
        ];
        for (path, content) in case.files {
            let full = root.join(path);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            fs::write(full, content).unwrap();
            files.push((*path).to_string());
        }
        let resolver = Resolver::new(root, &files, &EngineConfig::default());
        let resolved = resolver.resolve("apps/web/src/index.ts", "@case/aliased");
        assert_eq!(
            resolved.target.as_deref(),
            case.expected,
            "{}: {resolved:?}",
            case.name
        );
    }
}

#[test]
fn js_module_wins_over_sibling_declaration_file() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("src")).unwrap();
    fs::write(
        temp.path().join("src/suspense.js"),
        "export const Suspense = 1;\n",
    )
    .unwrap();
    fs::write(
        temp.path().join("src/suspense.d.ts"),
        "export const Suspense: any;\n",
    )
    .unwrap();
    fs::write(
        temp.path().join("src/index.js"),
        "export { Suspense } from './suspense';\n",
    )
    .unwrap();
    let files = vec![
        "src/index.js".to_string(),
        "src/suspense.js".to_string(),
        "src/suspense.d.ts".to_string(),
    ];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let resolved = resolver.resolve("src/index.js", "./suspense");
    assert_eq!(
        resolved.target.as_deref(),
        Some("src/suspense.js"),
        "{resolved:?}"
    );
}

#[test]
fn direct_conditional_export_target_matches_before_stripping_build_flavor() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("compat")).unwrap();
    fs::write(
        temp.path().join("compat/package.json"),
        r#"{
          "name": "preact-compat",
          "exports": {
            "./server": {
              "browser": "./server.browser.js",
              "require": "./server.js"
            }
          }
        }"#,
    )
    .unwrap();
    fs::write(
        temp.path().join("compat/server.browser.js"),
        "export function renderToString() {}\n",
    )
    .unwrap();
    fs::write(
        temp.path().join("compat/server.js"),
        "export function renderToString() {}\n",
    )
    .unwrap();
    let files = vec![
        "compat/server.browser.js".to_string(),
        "compat/server.js".to_string(),
    ];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let pkg = resolver.package_for("compat/server.browser.js").unwrap();
    assert!(
        pkg.public_sources.contains("compat/server.browser.js"),
        "{:?}",
        pkg.public_sources
    );
}

#[test]
fn runtime_export_condition_beats_declaration_condition_in_subpath_exports() {
    let temp = tempfile::tempdir().unwrap();
    fs::create_dir_all(temp.path().join("debug/src")).unwrap();
    fs::create_dir_all(temp.path().join("debug/test")).unwrap();
    fs::write(
        temp.path().join("package.json"),
        r#"{
          "name": "preact",
          "exports": {
            "./debug": {
              "types": "./debug/src/index.d.ts",
              "import": "./debug/dist/debug.mjs",
              "require": "./debug/dist/debug.js"
            }
          }
        }"#,
    )
    .unwrap();
    fs::write(
        temp.path().join("debug/src/index.js"),
        "export function initDebug() {}\n",
    )
    .unwrap();
    fs::write(
        temp.path().join("debug/src/index.d.ts"),
        "export function initDebug(): void;\n",
    )
    .unwrap();
    fs::write(
        temp.path().join("debug/test/debug.test.js"),
        "import { initDebug } from 'preact/debug';\ninitDebug();\n",
    )
    .unwrap();
    let files = vec![
        "debug/src/index.js".to_string(),
        "debug/src/index.d.ts".to_string(),
        "debug/test/debug.test.js".to_string(),
    ];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let resolved = resolver.resolve("debug/test/debug.test.js", "preact/debug");
    assert_eq!(
        resolved.target.as_deref(),
        Some("debug/src/index.js"),
        "{resolved:?}"
    );
    let pkg = resolver.package_for("debug/src/index.js").unwrap();
    assert!(
        pkg.public_sources.contains("debug/src/index.js"),
        "{:?}",
        pkg.public_sources
    );
}

#[test]
fn resolves_tsconfig_paths_from_a_coverage_package_in_worktree_and_tree() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::create_dir_all(root.join("packages/coverage/src/lib")).unwrap();
    fs::create_dir_all(root.join("packages/coverage/coverage")).unwrap();
    fs::write(
        root.join("packages/coverage/package.json"),
        r#"{"name":"@probe/coverage","exports":{".":"./src/lib/b.ts"}}"#,
    )
    .unwrap();
    fs::write(
        root.join("packages/coverage/tsconfig.json"),
        r#"{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["src/lib/*"]}}}"#,
    )
    .unwrap();
    fs::write(
        root.join("packages/coverage/src/lib/b.ts"),
        "export const b = 1;\n",
    )
    .unwrap();
    // A generated report under the package is still output, not source: its
    // tsconfig must not enter the resolver hash or alias map.
    fs::write(
        root.join("packages/coverage/coverage/tsconfig.json"),
        r#"{"compilerOptions":{"paths":{"@lib/*":["missing/*"]}}}"#,
    )
    .unwrap();

    let files = vec!["packages/coverage/src/lib/b.ts".to_string()];
    let config = EngineConfig::default();
    let tree = std::sync::Arc::new(source_tree(root));
    for resolver in [
        Resolver::new(root, &files, &config),
        Resolver::new_in_tree(root, &files, &config, tree),
    ] {
        let resolved = resolver.resolve("packages/coverage/src/a.ts", "@lib/b");
        assert_eq!(
            resolved.target.as_deref(),
            Some("packages/coverage/src/lib/b.ts"),
            "{resolved:?}"
        );
    }
}

#[test]
fn an_existing_generated_target_is_external_not_unresolved() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::create_dir_all(root.join("packages/cli/bin")).unwrap();
    fs::create_dir_all(root.join("packages/cli/dist")).unwrap();
    fs::write(
        root.join("packages/cli/bin/shrike.mjs"),
        "await import(\"../dist/main.js\");\n",
    )
    .unwrap();
    fs::write(
        root.join("packages/cli/dist/main.js"),
        "export const main = 1;\n",
    )
    .unwrap();
    fs::write(root.join("packages/cli/dist/theme.css"), "body {}\n").unwrap();

    let files = vec!["packages/cli/bin/shrike.mjs".to_string()];
    let config = EngineConfig::default();
    let tree = std::sync::Arc::new(source_tree(root));
    for resolver in [
        Resolver::new(root, &files, &config),
        Resolver::new_in_tree(root, &files, &config, tree),
    ] {
        let resolved = resolver.resolve("packages/cli/bin/shrike.mjs", "../dist/main.js");
        assert!(resolved.external, "{resolved:?}");
        assert!(resolved.target.is_none(), "{resolved:?}");
        assert_eq!(resolved.reason, "excluded-file");

        // A stylesheet in excluded output stays an asset import: the graph
        // reports it as not analyzed instead of silently making it external.
        let asset = resolver.resolve("packages/cli/bin/shrike.mjs", "../dist/theme.css");
        assert!(!asset.external, "{asset:?}");
        assert!(asset.target.is_none(), "{asset:?}");
    }
}

#[test]
fn a_workspace_package_target_in_generated_output_is_external() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::create_dir_all(root.join("packages/generated/dist")).unwrap();
    fs::create_dir_all(root.join("apps/web/src")).unwrap();
    fs::write(
        root.join("package.json"),
        r#"{"name":"repo","workspaces":["packages/*","apps/*"]}"#,
    )
    .unwrap();
    fs::write(
        root.join("packages/generated/package.json"),
        r#"{"name":"@fixture/generated","exports":{".":"./dist/index.js"}}"#,
    )
    .unwrap();
    fs::write(
        root.join("packages/generated/dist/index.js"),
        "export const api = 1;\n",
    )
    .unwrap();
    fs::write(
        root.join("apps/web/package.json"),
        r#"{"name":"web","dependencies":{"@fixture/generated":"workspace:*"}}"#,
    )
    .unwrap();
    fs::write(
        root.join("apps/web/src/page.ts"),
        "export const page = 1;\n",
    )
    .unwrap();
    let files = vec![
        "package.json".to_string(),
        "packages/generated/package.json".to_string(),
        "apps/web/package.json".to_string(),
        "apps/web/src/page.ts".to_string(),
    ];
    let resolver = Resolver::new(root, &files, &EngineConfig::default());
    let resolved = resolver.resolve("apps/web/src/page.ts", "@fixture/generated");
    assert!(resolved.external, "{resolved:?}");
    assert!(resolved.target.is_none(), "{resolved:?}");
    assert_eq!(resolved.reason, "excluded-file");
}

/// Finite model of source-shaped import targets: relative and root-relative
/// forms, exact and extensionless, each analyzed, present but excluded from
/// analysis, or missing. An existing source target that analysis did not see is
/// external; a missing target stays unresolved; a stylesheet target stays an
/// asset import and is never external.
#[test]
fn existing_unanalyzed_source_targets_are_external_in_every_import_form() {
    const FORMS: &[(&str, &str)] = &[
        ("../src/main.js", "packages/cli/src/main.ts"),
        ("../src/main", "packages/cli/src/main.ts"),
        ("../../../src/main.ts", "src/main.ts"),
        ("/packages/cli/src/main.ts", "packages/cli/src/main.ts"),
        ("/src/main.ts", "src/main.ts"),
    ];
    for (specifier, target) in FORMS {
        for state in ["analyzed", "excluded", "missing"] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            fs::create_dir_all(root.join("packages/cli/bin")).unwrap();
            fs::write(
                root.join("package.json"),
                r#"{"name":"repo","private":true}"#,
            )
            .unwrap();
            fs::write(
                root.join("packages/cli/package.json"),
                r#"{"name":"cli","private":true}"#,
            )
            .unwrap();
            fs::write(
                root.join("packages/cli/bin/shrike.mjs"),
                format!("import {target} from \"{specifier}\";\nexport const run = {target};\n"),
            )
            .unwrap();
            let mut files = vec![
                "package.json".to_string(),
                "packages/cli/package.json".to_string(),
                "packages/cli/bin/shrike.mjs".to_string(),
            ];
            if state != "missing" {
                fs::create_dir_all(root.join(target).parent().unwrap()).unwrap();
                fs::write(root.join(target), "export const main = 1;\n").unwrap();
            }
            if state == "analyzed" {
                files.push((*target).to_string());
            }
            let resolver = Resolver::new(root, &files, &EngineConfig::default());
            let resolved = resolver.resolve("packages/cli/bin/shrike.mjs", specifier);
            match state {
                "analyzed" => {
                    assert_eq!(
                        resolved.target.as_deref(),
                        Some(*target),
                        "{specifier}: {resolved:?}"
                    );
                    assert!(!resolved.external, "{specifier}: {resolved:?}");
                }
                "excluded" => {
                    assert!(resolved.external, "{specifier}: {resolved:?}");
                    assert!(resolved.target.is_none(), "{specifier}: {resolved:?}");
                    assert_eq!(
                        resolved.reason, "excluded-file",
                        "{specifier}: {resolved:?}"
                    );
                }
                _ => {
                    assert!(!resolved.external, "{specifier}: {resolved:?}");
                    assert!(resolved.target.is_none(), "{specifier}: {resolved:?}");
                }
            }
        }
    }

    for present in [true, false] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        fs::create_dir_all(root.join("packages/cli/bin")).unwrap();
        fs::write(
            root.join("package.json"),
            r#"{"name":"repo","private":true}"#,
        )
        .unwrap();
        fs::write(
            root.join("packages/cli/package.json"),
            r#"{"name":"cli","private":true}"#,
        )
        .unwrap();
        fs::write(
            root.join("packages/cli/bin/shrike.mjs"),
            "import \"../src/theme.css\";\n",
        )
        .unwrap();
        if present {
            fs::create_dir_all(root.join("packages/cli/src")).unwrap();
            fs::write(root.join("packages/cli/src/theme.css"), "body {}\n").unwrap();
        }
        let files = vec![
            "package.json".to_string(),
            "packages/cli/package.json".to_string(),
            "packages/cli/bin/shrike.mjs".to_string(),
        ];
        let resolver = Resolver::new(root, &files, &EngineConfig::default());
        let resolved = resolver.resolve("packages/cli/bin/shrike.mjs", "../src/theme.css");
        assert!(!resolved.external, "asset present={present}: {resolved:?}");
        assert!(
            resolved.target.is_none(),
            "asset present={present}: {resolved:?}"
        );
    }
}

/// A finite model of package export maps: each shape is exercised with an
/// analyzed source file, a target that exists on disk but is excluded, and a
/// missing target, for both the root and a subpath export.
#[test]
fn workspace_export_targets_resolve_to_source_or_external() {
    struct Shape {
        exports: &'static str,
        root_target: &'static str,
        feature_target: &'static str,
    }
    const SHAPES: &[Shape] = &[
        Shape {
            exports: r#"{".":"./dist/index.js","./feature":"./dist/feature.js"}"#,
            root_target: "dist/index.js",
            feature_target: "dist/feature.js",
        },
        Shape {
            exports: r#"{".":{"import":"./dist/index.mjs","require":"./dist/index.cjs.js"},"./feature":{"import":"./dist/feature.mjs"}}"#,
            root_target: "dist/index.mjs",
            feature_target: "dist/feature.mjs",
        },
        Shape {
            exports: r#"{".":{"import":{"types":"./dist/index.d.ts","default":"./dist/index.mjs"}},"./feature":{"default":"./dist/feature.js"}}"#,
            root_target: "dist/index.mjs",
            feature_target: "dist/feature.js",
        },
        Shape {
            exports: r#"{".":"./src/index.ts","./feature":"./src/feature.ts"}"#,
            root_target: "src/index.ts",
            feature_target: "src/feature.ts",
        },
        Shape {
            exports: r#"{".":"./src/index.js","./feature":"./src/feature.js"}"#,
            root_target: "src/index.js",
            feature_target: "src/feature.js",
        },
    ];

    for shape in SHAPES {
        let cases = [
            ("@fixture/pkg", shape.root_target, "src/index.ts"),
            (
                "@fixture/pkg/feature",
                shape.feature_target,
                "src/feature.ts",
            ),
        ];
        for (specifier, target, source) in cases {
            for state in ["analyzed", "excluded", "missing"] {
                let temp = tempfile::tempdir().unwrap();
                let root = temp.path();
                fs::create_dir_all(root.join("apps/web/src")).unwrap();
                fs::create_dir_all(root.join("packages/pkg")).unwrap();
                fs::write(
                    root.join("package.json"),
                    r#"{"name":"repo","workspaces":["packages/*","apps/*"]}"#,
                )
                .unwrap();
                fs::write(
                    root.join("packages/pkg/package.json"),
                    format!(r#"{{"name":"@fixture/pkg","exports":{}}}"#, shape.exports),
                )
                .unwrap();
                fs::write(root.join("apps/web/package.json"), r#"{"name":"web"}"#).unwrap();
                fs::write(
                    root.join("apps/web/src/page.ts"),
                    "export const page = 1;\n",
                )
                .unwrap();
                let mut files = vec![
                    "package.json".to_string(),
                    "packages/pkg/package.json".to_string(),
                    "apps/web/package.json".to_string(),
                    "apps/web/src/page.ts".to_string(),
                ];
                let source = format!("packages/pkg/{source}");
                let target = format!("packages/pkg/{target}");
                match state {
                    "analyzed" => {
                        fs::create_dir_all(root.join(&source).parent().unwrap()).unwrap();
                        fs::write(root.join(&source), "export const api = 1;\n").unwrap();
                        files.push(source.clone());
                    }
                    "excluded" => {
                        fs::create_dir_all(root.join(&target).parent().unwrap()).unwrap();
                        fs::write(root.join(&target), "export const api = 1;\n").unwrap();
                    }
                    _ => {}
                }
                let resolver = Resolver::new(root, &files, &EngineConfig::default());
                let resolved = resolver.resolve("apps/web/src/page.ts", specifier);
                match state {
                    "analyzed" => assert_eq!(
                        resolved.target.as_deref(),
                        Some(source.as_str()),
                        "{} {specifier}",
                        shape.exports
                    ),
                    "excluded" => {
                        assert!(resolved.external, "{} {specifier}", shape.exports);
                        assert!(resolved.target.is_none(), "{resolved:?}");
                    }
                    _ => {
                        assert!(!resolved.external, "{} {specifier}", shape.exports);
                        assert!(resolved.target.is_none(), "{resolved:?}");
                    }
                }
            }
        }
    }
}

/// Finite model of root-relative HTML script resolution: two package depths,
/// an exact and an extensionless specifier, and the four package/repository
/// target placements. A nested document tries its own package first and falls
/// back to the repository root only when the package candidate is absent; a
/// root document skips the package step.
#[test]
fn nested_html_root_relative_targets_prefer_the_owning_package() {
    const DEPTHS: &[(&str, &[&str])] = &[
        ("packages/site", &["packages"]),
        ("apps/web/site", &["apps", "apps/web"]),
    ];
    const SPECIFIERS: &[&str] = &["/src/main.ts", "/src/main"];
    const STATES: &[(&str, bool, bool)] = &[
        ("both", true, true),
        ("package-only", true, false),
        ("repository-only", false, true),
        ("missing", false, false),
    ];
    for (directory, ancestors) in DEPTHS {
        for specifier in SPECIFIERS {
            for (state, package_target, repository_target) in STATES {
                let temp = tempfile::tempdir().unwrap();
                let root = temp.path();
                fs::write(
                    root.join("package.json"),
                    r#"{"name":"repo","private":true}"#,
                )
                .unwrap();
                for ancestor in *ancestors {
                    fs::create_dir_all(root.join(ancestor)).unwrap();
                }
                fs::create_dir_all(root.join(directory).join("src")).unwrap();
                fs::write(
                    root.join(directory).join("package.json"),
                    r#"{"name":"site","devDependencies":{"vite":"^6.0.0"}}"#,
                )
                .unwrap();
                let document = format!("{directory}/index.html");
                fs::write(
                    root.join(&document),
                    "<script type=\"module\" src=\"/src/main.ts\"></script>\n",
                )
                .unwrap();
                let mut files = vec![
                    "package.json".to_string(),
                    format!("{directory}/package.json"),
                    document.clone(),
                ];
                if *package_target {
                    fs::write(
                        root.join(directory).join("src/main.ts"),
                        "export const siteBoot = 1;\n",
                    )
                    .unwrap();
                    files.push(format!("{directory}/src/main.ts"));
                }
                if *repository_target {
                    fs::create_dir_all(root.join("src")).unwrap();
                    fs::write(root.join("src/main.ts"), "export const repoTool = 1;\n").unwrap();
                    files.push("src/main.ts".to_string());
                }
                let resolver = Resolver::new(root, &files, &EngineConfig::default());
                let resolved = resolver.resolve(&document, specifier);
                if *package_target {
                    assert_eq!(
                        resolved.target.as_deref(),
                        Some(format!("{directory}/src/main.ts").as_str()),
                        "{directory} {specifier} {state}: {resolved:?}"
                    );
                    assert!(!resolved.external, "{resolved:?}");
                } else if *repository_target {
                    assert_eq!(
                        resolved.target.as_deref(),
                        Some("src/main.ts"),
                        "{directory} {specifier} {state}: {resolved:?}"
                    );
                    assert!(!resolved.external, "{resolved:?}");
                } else {
                    assert!(resolved.target.is_none(), "{resolved:?}");
                    assert!(!resolved.external, "{resolved:?}");
                }
            }
        }
    }

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::write(
        root.join("package.json"),
        r#"{"name":"repo","private":true}"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(
        root.join("index.html"),
        "<script type=\"module\" src=\"/src/main.ts\"></script>\n",
    )
    .unwrap();
    fs::write(root.join("src/main.ts"), "export const repoTool = 1;\n").unwrap();
    let files = vec![
        "package.json".to_string(),
        "index.html".to_string(),
        "src/main.ts".to_string(),
    ];
    let resolver = Resolver::new(root, &files, &EngineConfig::default());
    for specifier in SPECIFIERS {
        let resolved = resolver.resolve("index.html", specifier);
        assert_eq!(
            resolved.target.as_deref(),
            Some("src/main.ts"),
            "root document {specifier}: {resolved:?}"
        );
    }
}

#[test]
fn a_nested_html_document_resolves_root_relative_scripts_in_its_package() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::create_dir_all(root.join("packages/site/src")).unwrap();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(
        root.join("package.json"),
        r#"{"name":"repo","private":true}"#,
    )
    .unwrap();
    fs::write(
        root.join("packages/site/package.json"),
        r#"{"name":"site","devDependencies":{"vite":"^6.0.0"}}"#,
    )
    .unwrap();
    fs::write(
        root.join("packages/site/index.html"),
        "<script type=\"module\" src=\"/src/main.ts\"></script>\n",
    )
    .unwrap();
    fs::write(
        root.join("packages/site/src/main.ts"),
        "export const siteBoot = 1;\n",
    )
    .unwrap();
    fs::write(root.join("src/main.ts"), "export const repoTool = 1;\n").unwrap();

    let files = vec![
        "package.json".to_string(),
        "packages/site/package.json".to_string(),
        "packages/site/index.html".to_string(),
        "packages/site/src/main.ts".to_string(),
        "src/main.ts".to_string(),
    ];
    let resolver = Resolver::new(root, &files, &EngineConfig::default());

    let nested = resolver.resolve("packages/site/index.html", "/src/main.ts");
    assert_eq!(
        nested.target.as_deref(),
        Some("packages/site/src/main.ts"),
        "{nested:?}"
    );

    // A document that is itself at the repository root still uses the
    // repository root, so the fallback keeps the existing behavior.
    let root_document = resolver.resolve("index.html", "/src/main.ts");
    assert_eq!(root_document.target.as_deref(), Some("src/main.ts"));
}

/// A shared config package and a published base are the two usual `extends`
/// targets in a monorepo. Neither may take the project's own `paths` with it
/// when dependencies are not installed or the source is a commit tree.
#[test]
fn a_missing_tsconfig_base_keeps_the_local_paths() {
    let own = r#""compilerOptions":{"paths":{"@/*":["./src/*"]}}"#;
    let cases: [(&str, String, bool); 6] = [
        (
            "published base",
            format!(r#"{{"extends":"@tsconfig/node20/tsconfig.json",{own}}}"#),
            true,
        ),
        (
            "generated base",
            format!(r#"{{"extends":"./.generated/tsconfig.json",{own}}}"#),
            true,
        ),
        (
            "missing reference",
            format!(r#"{{"references":[{{"path":"./.generated"}}],{own}}}"#),
            true,
        ),
        (
            "mixed list",
            format!(r#"{{"extends":["@acme/tsconfig/base.json","gone"],{own}}}"#),
            true,
        ),
        (
            "workspace base",
            format!(r#"{{"extends":"@acme/tsconfig/base.json",{own}}}"#),
            false,
        ),
        ("no base", format!("{{{own}}}"), false),
    ];
    for (name, tsconfig, reported) in cases {
        let sources = [
            (
                "package.json",
                r#"{"name":"root","workspaces":["packages/*","apps/*"]}"#.to_string(),
            ),
            (
                "packages/tsconfig/package.json",
                r#"{"name":"@acme/tsconfig"}"#.to_string(),
            ),
            (
                "packages/tsconfig/base.json",
                r#"{"compilerOptions":{"strict":true}}"#.to_string(),
            ),
            ("apps/web/package.json", r#"{"name":"web"}"#.to_string()),
            ("apps/web/tsconfig.json", tsconfig),
            ("apps/web/src/a.ts", "export const a = 1;\n".to_string()),
            (
                "apps/web/src/main.ts",
                "import { a } from \"@/a\";\na;\n".to_string(),
            ),
        ];
        let files = vec![
            "apps/web/src/a.ts".to_string(),
            "apps/web/src/main.ts".to_string(),
        ];
        let temp = tempfile::tempdir().unwrap();
        for (path, text) in &sources {
            let full = temp.path().join(path);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            fs::write(full, text).unwrap();
        }
        let tree =
            Arc::new(SourceTree::new(sources.iter().map(|(path, text)| {
                ((*path).to_string(), text.clone().into_bytes())
            })));
        let config = EngineConfig::default();
        for (view, resolver) in [
            ("worktree", Resolver::new(temp.path(), &files, &config)),
            (
                "commit",
                Resolver::new_in_tree(temp.path(), &files, &config, tree),
            ),
        ] {
            let resolved = resolver.resolve("apps/web/src/main.ts", "@/a");
            assert_eq!(
                resolved.target.as_deref(),
                Some("apps/web/src/a.ts"),
                "{name} in a {view}"
            );
            assert_eq!(
                !resolver.missing_configs().is_empty(),
                reported,
                "{name} in a {view}: {:?}",
                resolver.missing_configs()
            );
        }
    }
}

/// `paths` declared in a shared workspace config are relative to that config
/// and reach the packages that extend it without an installed link.
#[test]
fn a_workspace_config_package_provides_paths_without_an_install() {
    let sources = [
        (
            "package.json",
            r#"{"name":"root","workspaces":["packages/*"]}"#,
        ),
        ("packages/config/package.json", r#"{"name":"@acme/config"}"#),
        (
            "packages/config/base.json",
            r#"{"compilerOptions":{"paths":{"@ui/*":["../ui/src/*"]}}}"#,
        ),
        ("packages/ui/package.json", r#"{"name":"@acme/ui"}"#),
        ("packages/ui/src/button.ts", "export const button = 1;\n"),
        ("packages/web/package.json", r#"{"name":"@acme/web"}"#),
        (
            "packages/web/tsconfig.json",
            r#"{"extends":"@acme/config/base.json"}"#,
        ),
        (
            "packages/web/main.ts",
            "import { button } from \"@ui/button\";\nbutton;\n",
        ),
    ];
    let temp = tempfile::tempdir().unwrap();
    for (path, text) in &sources {
        let full = temp.path().join(path);
        fs::create_dir_all(full.parent().unwrap()).unwrap();
        fs::write(full, text).unwrap();
    }
    let files = vec![
        "packages/ui/src/button.ts".to_string(),
        "packages/web/main.ts".to_string(),
    ];
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    assert_eq!(
        resolver
            .resolve("packages/web/main.ts", "@ui/button")
            .target
            .as_deref(),
        Some("packages/ui/src/button.ts")
    );
    assert!(resolver.missing_configs().is_empty());
}

#[test]
fn packages_without_a_unique_name_keep_their_entry() {
    let temp = tempfile::tempdir().unwrap();
    for (path, text) in [
        ("package.json", r#"{"private":true,"main":"server.js"}"#),
        ("server.js", ""),
        ("src/package.json", r#"{"type":"module"}"#),
        ("src/a.js", ""),
        ("apps/one/package.json", r#"{"name":"app","main":"one.js"}"#),
        ("apps/one/one.js", ""),
        ("apps/two/package.json", r#"{"name":"app","main":"two.js"}"#),
        ("apps/two/two.js", ""),
        (
            "apps/three/package.json",
            r#"{"scripts":{"start":"node three.js"}}"#,
        ),
        ("apps/three/three.js", ""),
    ] {
        let full = temp.path().join(path);
        fs::create_dir_all(full.parent().unwrap()).unwrap();
        fs::write(full, text).unwrap();
    }
    let files: Vec<String> = [
        "apps/one/one.js",
        "apps/three/three.js",
        "apps/two/two.js",
        "server.js",
        "src/a.js",
    ]
    .map(ToString::to_string)
    .to_vec();
    let resolver = Resolver::new(temp.path(), &files, &EngineConfig::default());
    let owner = |file: &str| {
        let package = resolver.package_for(file).expect("an owning package");
        (package.name.as_str(), package.entry.as_deref())
    };
    assert_eq!(owner("server.js"), ("./", Some("server.js")));
    assert_eq!(
        owner("src/a.js"),
        ("./", Some("server.js")),
        "a format marker does not own files"
    );
    assert_eq!(owner("apps/one/one.js"), ("app", Some("apps/one/one.js")));
    assert_eq!(owner("apps/two/two.js"), ("app", Some("apps/two/two.js")));
    assert_eq!(owner("apps/three/three.js").0, "./apps/three");
    assert_eq!(
        resolver.resolve("server.js", "app").target.as_deref(),
        Some("apps/one/one.js"),
        "the first declaration of a name answers its imports"
    );
}
