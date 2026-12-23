use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use shrike_core::{
    EngineConfig, FastMap, SourceTree, fast_map_with_capacity, is_output_directory,
    normalize_relative,
};

use crate::path::{normalize_path, parent_dir};
use crate::types::PackageInfo;

/// Read every `tsconfig*.json` under the repository root for the resolver
/// hash. The contents are included so a cache key changes when a config's
/// `paths`, `baseUrl`, or `extends` chain changes.
///
/// Tree mode reads the commit's paths and contents, so historical analysis
/// sees the historical configuration rather than the working tree.
pub(crate) fn discover_tsconfigs(
    root: &Path,
    tree: Option<&SourceTree>,
    discovered: Option<&[String]>,
) -> Vec<(String, String)> {
    fn is_config_name(name: &str) -> bool {
        name == "tsconfig.json"
            || name == "jsconfig.json"
            || (name.starts_with("tsconfig.") && name.ends_with(".json"))
    }
    fn in_output_directory(root: &Path, tree: Option<&SourceTree>, path: &str) -> bool {
        let mut directory = String::new();
        for segment in path.split('/') {
            if !directory.is_empty() {
                directory.push('/');
            }
            directory.push_str(segment);
            if is_output_directory(segment, has_manifest(root, tree, &directory)) {
                return true;
            }
        }
        false
    }
    fn has_manifest(root: &Path, tree: Option<&SourceTree>, directory: &str) -> bool {
        let manifest = if directory.is_empty() {
            "package.json".to_string()
        } else {
            format!("{directory}/package.json")
        };
        match tree {
            Some(tree) => tree.is_file(&manifest),
            None => root.join(manifest).is_file(),
        }
    }
    if let Some(paths) = discovered {
        let mut configs = BTreeMap::new();
        for path in paths {
            if path.matches('/').count() > 8 || in_output_directory(root, tree, path) {
                continue;
            }
            let name = path.rsplit('/').next().unwrap_or(path);
            if !is_config_name(name) {
                continue;
            }
            let text = match tree {
                Some(tree) => tree.read_text(path).map(ToString::to_string),
                None => std::fs::read_to_string(root.join(path)).ok(),
            };
            if let Some(text) = text {
                configs.insert(path.clone(), text);
            }
        }
        return configs.into_iter().collect();
    }
    if let Some(tree) = tree {
        let mut configs = BTreeMap::new();
        for path in tree.paths() {
            if path.matches('/').count() > 8 || in_output_directory(root, Some(tree), path) {
                continue;
            }
            let name = path.rsplit('/').next().unwrap_or(path);
            if !is_config_name(name) {
                continue;
            }
            if let Some(text) = tree.read_text(path) {
                configs.insert(path.to_string(), text.to_string());
            }
        }
        return configs.into_iter().collect();
    }
    fn walk(root: &Path, directory: &Path, depth: usize, output: &mut BTreeMap<String, String>) {
        if depth > 8 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(directory) else {
            return;
        };
        let mut children = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if path.is_dir() {
                if is_output_directory(&name, path.join("package.json").is_file()) {
                    continue;
                }
                children.push(path);
                continue;
            }
            if !is_config_name(&name) {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&path) else {
                continue;
            };
            if let Ok(relative) = path.strip_prefix(root) {
                output.insert(normalize_path(relative), text);
            }
        }
        for child in children {
            walk(root, &child, depth + 1, output);
        }
    }

    let mut configs = BTreeMap::new();
    walk(root, root, 0, &mut configs);
    configs.into_iter().collect()
}

fn path_depth(path: &str) -> usize {
    path.matches('/').count()
}

fn workspace_globs(text: &str) -> Vec<String> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return Vec::new();
    };
    match value.get("workspaces") {
        Some(serde_json::Value::Array(items)) => items
            .iter()
            .filter_map(serde_json::Value::as_str)
            .map(ToString::to_string)
            .collect(),
        Some(serde_json::Value::Object(map)) => map
            .get("packages")
            .and_then(serde_json::Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .map(ToString::to_string)
                    .collect()
            })
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn pnpm_globs(text: &str) -> Vec<String> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            let rest = line.strip_prefix("- ")?;
            let base = rest
                .trim_matches('\'')
                .trim_matches('"')
                .trim_end_matches("/*")
                .trim_end_matches("/**");
            (!base.contains('*') && !base.starts_with('#')).then(|| base.to_string())
        })
        .collect()
}

/// Prefix of the recorded name of a package whose manifest has no `name`.
pub(crate) const UNNAMED_PREFIX: &str = "./";

/// Workspace member directories directly below `base` in a commit tree.
fn tree_children<'a>(tree: &'a SourceTree, base: &str) -> impl Iterator<Item = &'a str> {
    tree.directories()
        .filter(move |directory| !directory.is_empty() && parent_dir(directory) == base)
}

/// The name a package is recorded under. A manifest does not need a `name`: a
/// private app or a repository root often has none, yet it still owns its
/// files, its entry, and its framework gates. Such a package is named after its
/// directory, a form no import specifier can produce.
///
/// `{"type": "module"}` marker files and nested `main` redirects only describe
/// module format, so they are not packages and must not hide the manifest above
/// them.
fn package_name(value: &serde_json::Value, directory: &str) -> Option<String> {
    if let Some(name) = value.get("name").and_then(serde_json::Value::as_str) {
        return Some(name.to_string());
    }
    let owns_files = directory.is_empty()
        || [
            "dependencies",
            "devDependencies",
            "peerDependencies",
            "scripts",
            "workspaces",
            "exports",
            "bin",
        ]
        .iter()
        .any(|key| value.get(key).is_some());
    owns_files.then(|| format!("{UNNAMED_PREFIX}{directory}"))
}

/// Every package of the repository, sorted by name and then directory.
///
/// Two manifests may declare one name, for example an example app that copies
/// the root manifest. Both own files, so both are returned; only the first
/// answers an import of that name.
pub(crate) fn load_workspaces(
    root: &Path,
    files: &BTreeSet<String>,
    config: &EngineConfig,
    tree: Option<&SourceTree>,
    manifests: Option<&[String]>,
) -> Vec<PackageInfo> {
    let mut packages = Vec::new();
    let mut directories = BTreeSet::new();
    for file in files {
        if file.ends_with("/package.json") || file == "package.json" {
            let dir = parent_dir(file);
            if !dir.is_empty() {
                directories.insert(dir.to_string());
            }
        }
    }
    if let Some(manifests) = manifests {
        // Repository discovery already walked every manifest. Build the same
        // workspace set from those paths instead of traversing the tree again.
        let mut all_dirs = BTreeSet::new();
        for path in manifests {
            if path == "package.json" {
                all_dirs.insert(String::new());
            } else if let Some(directory) = path.strip_suffix("/package.json")
                && !directory.is_empty()
            {
                all_dirs.insert(directory.to_string());
            }
        }
        for directory in &all_dirs {
            if directory.is_empty() || path_depth(directory) <= 4 {
                directories.insert(directory.clone());
            }
        }
        let read = |path: &str| -> Option<String> {
            match tree {
                Some(tree) => tree.read_text(path).map(ToString::to_string),
                None => std::fs::read_to_string(root.join(path)).ok(),
            }
        };
        let mut add_children = |base: &str| {
            for directory in &all_dirs {
                if !directory.is_empty() && parent_dir(directory) == base {
                    directories.insert(directory.clone());
                }
            }
        };
        if let Some(text) = read("package.json") {
            for glob in workspace_globs(&text) {
                let base = glob.trim_end_matches("/*").trim_end_matches("/**");
                if base.contains('*') {
                    continue;
                }
                add_children(base);
            }
        }
        if let Some(text) = read("pnpm-workspace.yaml") {
            for base in pnpm_globs(&text) {
                add_children(&base);
            }
        }
    } else if let Some(tree) = tree {
        // Tracked manifests are the authoritative package set. The shallow
        // depth limit mirrors the working-tree walk below.
        for path in tree.paths() {
            if path == "package.json" {
                directories.insert(String::new());
            } else if let Some(directory) = path.strip_suffix("/package.json")
                && path_depth(directory) <= 4
            {
                directories.insert(directory.to_string());
            }
        }
        if let Some(text) = tree.read_text("package.json") {
            for glob in workspace_globs(text) {
                let base = glob.trim_end_matches("/*").trim_end_matches("/**");
                if base.contains('*') {
                    continue;
                }
                directories.extend(tree_children(tree, base).map(ToString::to_string));
            }
        }
        if let Some(text) = tree.read_text("pnpm-workspace.yaml") {
            for base in pnpm_globs(text) {
                directories.extend(tree_children(tree, &base).map(ToString::to_string));
            }
        }
    } else {
        // Discover workspace packages by walking shallow directories.
        // Analysis sets contain source files, not package.json, so this
        // cannot rely on the file list alone.
        fn discover_package_dirs(
            root: &Path,
            directory: &Path,
            depth: usize,
            output: &mut BTreeSet<String>,
        ) {
            if depth > 4 {
                return;
            }
            let Ok(entries) = std::fs::read_dir(directory) else {
                return;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_dir() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                if is_output_directory(&name, path.join("package.json").is_file()) {
                    continue;
                }
                if path.join("package.json").is_file()
                    && let Ok(relative) = path.strip_prefix(root)
                {
                    let normalized = normalize_path(relative);
                    if !normalized.is_empty() {
                        output.insert(normalized);
                    }
                }
                discover_package_dirs(root, &path, depth + 1, output);
            }
        }
        discover_package_dirs(root, root, 0, &mut directories);
        // The repository root is itself a package when it has a package.json.
        // This matters for self-references such as importing your own package
        // name from an example or app directory inside the same repository.
        if root.join("package.json").is_file() {
            directories.insert(String::new());
        }
        // Also discover package.json files from the workspace globs, even when
        // the host did not include them in the analysis set.
        if let Ok(text) = std::fs::read_to_string(root.join("package.json")) {
            for glob in workspace_globs(&text) {
                let base = glob.trim_end_matches("/*").trim_end_matches("/**");
                if base.contains('*') {
                    continue;
                }
                if let Ok(entries) = std::fs::read_dir(root.join(base)) {
                    for entry in entries.flatten() {
                        if entry.path().is_dir() {
                            let relative = normalize_relative(&format!(
                                "{base}/{}",
                                entry.file_name().to_string_lossy()
                            ));
                            directories.insert(relative);
                        }
                    }
                }
            }
        }
        // pnpm workspace members.
        if let Ok(text) = std::fs::read_to_string(root.join("pnpm-workspace.yaml")) {
            for base in pnpm_globs(&text) {
                if let Ok(entries) = std::fs::read_dir(root.join(&base)) {
                    for entry in entries.flatten() {
                        if entry.path().is_dir() {
                            let relative = normalize_relative(&format!(
                                "{base}/{}",
                                entry.file_name().to_string_lossy()
                            ));
                            directories.insert(relative);
                        }
                    }
                }
            }
        }
    }

    struct RawPackage {
        name: String,
        directory: String,
        value: serde_json::Value,
        conditional_root: Option<String>,
        exports: BTreeMap<String, String>,
        export_target_paths: Vec<String>,
    }

    let mut raw_packages = Vec::new();
    let mut needs_stem_index = false;
    for directory in directories {
        let manifest = if directory.is_empty() {
            "package.json".to_string()
        } else {
            format!("{directory}/package.json")
        };
        let text = if let Some(tree) = tree {
            tree.read_text(&manifest).map(ToString::to_string)
        } else {
            std::fs::read_to_string(root.join(&manifest)).ok()
        };
        let Some(text) = text else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        let Some(name) = package_name(&value, &directory) else {
            continue;
        };
        let mut exports = BTreeMap::new();
        let mut export_target_paths = Vec::new();
        let mut conditional_root = None;
        if let Some(map) = value.get("exports").and_then(serde_json::Value::as_object) {
            if !map.keys().any(|key| key.starts_with('.')) {
                let root = serde_json::Value::Object(map.clone());
                conditional_root = export_target(&root);
                export_target_paths.extend(export_targets(&root));
            }
            for (key, target) in map {
                let targets = export_targets(target);
                if let Some(target) = export_target(target) {
                    exports.insert(key.clone(), join_package_path(&directory, &target));
                }
                if key == "." || key.starts_with("./") {
                    export_target_paths.extend(targets);
                }
            }
        }
        if !export_target_paths.is_empty() {
            needs_stem_index = true;
        }
        raw_packages.push(RawPackage {
            name,
            directory,
            value,
            conditional_root,
            exports,
            export_target_paths,
        });
    }

    let stem_index = needs_stem_index.then(|| FileStemIndex::new(files));

    for RawPackage {
        name,
        directory,
        value,
        conditional_root,
        exports,
        export_target_paths,
    } in raw_packages
    {
        let declared_entry = exports
            .get(".")
            .cloned()
            .or_else(|| conditional_root.map(|target| join_package_path(&directory, &target)))
            .or_else(|| {
                value
                    .get("module")
                    .and_then(serde_json::Value::as_str)
                    .map(|value| join_package_path(&directory, value))
            })
            .or_else(|| {
                value
                    .get("main")
                    .and_then(serde_json::Value::as_str)
                    .map(|value| join_package_path(&directory, value))
            });
        // Published packages point at build output (`distribution/index.js`,
        // `esm/index.mjs`), which is not part of the analysis set. Map that
        // back to the source entry so its exports stay public API instead of
        // looking dead.
        let entry = match declared_entry {
            Some(declared) if files.contains(&declared) => Some(declared),
            Some(declared) => source_entry(&directory, files).or(Some(declared)),
            None => source_entry(&directory, files),
        };
        let public_api_pattern = if directory.is_empty() {
            "**".to_string()
        } else {
            format!("{directory}/**")
        };
        let public_api = config
            .public_api
            .iter()
            .any(|glob| shrike_core::glob_match(glob, &public_api_pattern));
        let mut public_sources = BTreeSet::new();
        if let Some(entry) = &entry {
            public_sources.insert(entry.clone());
        }
        if let Some(ref index) = stem_index {
            for target in &export_target_paths {
                let target = join_package_path(&directory, target);
                public_sources.extend(export_source_files(&directory, &target, files, index));
            }
        }
        let script_files = package_script_files(&directory, &value, files);
        let metro = package_uses_metro(&value);
        packages.push(PackageInfo {
            name,
            directory,
            entry,
            exports,
            public_api,
            public_sources,
            script_files,
            metro,
        });
    }
    packages
        .sort_by(|left, right| (&left.name, &left.directory).cmp(&(&right.name, &right.directory)));
    packages
}

/// Metro resolves platform-suffixed modules. React Native projects get it
/// through the framework or a dedicated config package, and Metro itself can
/// be installed directly.
fn package_uses_metro(value: &serde_json::Value) -> bool {
    [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
    ]
    .iter()
    .filter_map(|section| value.get(section).and_then(|deps| deps.as_object()))
    .any(|dependencies| {
        ["metro", "@react-native/metro-config", "react-native"]
            .iter()
            .any(|name| dependencies.contains_key(*name))
    })
}

pub(crate) fn join_package_path(directory: &str, target: &str) -> String {
    if directory.is_empty() {
        normalize_relative(target)
    } else {
        normalize_relative(&format!("{directory}/{target}"))
    }
}

/// Find the source entry for a package whose declared entry is build output.
///
/// Candidates are intentionally conventional rather than exhaustive: they
/// cover the common `source/`, `src/`, and flat layouts. A package with an
/// unusual layout keeps its declared entry and is not guessed.
fn source_entry(directory: &str, files: &BTreeSet<String>) -> Option<String> {
    const CANDIDATES: &[&str] = &[
        "source/index.ts",
        "source/index.tsx",
        "source/index.js",
        "source/index.mjs",
        "source/index.jsx",
        "src/index.ts",
        "src/index.tsx",
        "src/index.js",
        "src/index.mjs",
        "src/index.jsx",
        "index.ts",
        "index.tsx",
        "index.js",
        "index.mjs",
        "index.jsx",
    ];
    CANDIDATES
        .iter()
        .map(|candidate| join_package_path(directory, candidate))
        .find(|candidate| files.contains(candidate))
}

struct FileStemIndex<'a> {
    by_stem: FastMap<&'a str, Vec<&'a str>>,
    sorted_with_stem: Vec<(&'a str, &'a str)>,
}

impl<'a> FileStemIndex<'a> {
    fn new(files: &'a BTreeSet<String>) -> Self {
        let mut by_stem: FastMap<&'a str, Vec<&'a str>> = fast_map_with_capacity(files.len());
        let mut sorted_with_stem = Vec::with_capacity(files.len());
        for file in files {
            if let Some(stem) = code_stem(file) {
                by_stem.entry(stem).or_default().push(file.as_str());
                sorted_with_stem.push((file.as_str(), stem));
            }
        }
        Self {
            by_stem,
            sorted_with_stem,
        }
    }

    fn in_directory(&self, directory: &str) -> &[(&'a str, &'a str)] {
        if directory.is_empty() {
            return &self.sorted_with_stem;
        }
        let prefix = format!("{directory}/");
        let start = self
            .sorted_with_stem
            .partition_point(|(file, _)| *file < prefix.as_str());
        let end = start
            + self.sorted_with_stem[start..].partition_point(|(file, _)| file.starts_with(&prefix));
        &self.sorted_with_stem[start..end]
    }
}

/// Map one declared `exports` target (usually build output) to the source
/// files that implement it. Wildcard targets (`./*`) match every analyzed
/// source file at the corresponding location.
fn export_source_files(
    directory: &str,
    target: &str,
    files: &BTreeSet<String>,
    stem_index: &FileStemIndex<'_>,
) -> BTreeSet<String> {
    if !target.contains('*') && !shrike_core::is_declaration_file(target) && files.contains(target)
    {
        return BTreeSet::from([target.to_string()]);
    }
    const BUILD_PREFIXES: &[&str] = &[
        "esm/",
        "mjs/",
        "cjs/",
        "dist/",
        "distribution/",
        "lib/",
        "build/",
        "out/",
    ];
    let relative = if directory.is_empty() {
        target.to_string()
    } else {
        target
            .strip_prefix(&format!("{directory}/"))
            .unwrap_or(target)
            .to_string()
    };
    let mut stripped = relative.as_str();
    loop {
        let next = BUILD_PREFIXES
            .iter()
            .find_map(|prefix| stripped.strip_prefix(prefix));
        match next {
            Some(rest) => stripped = rest,
            None => break,
        }
    }
    let Some(stem) = code_stem(stripped) else {
        return BTreeSet::new();
    };
    let stem = strip_build_flavor(stem);
    let wildcard = stem.contains('*');
    // A bare `*` describes every published root module. Its source equivalents
    // live under `src/` or `source/`, so do not let it match tests/examples at
    // the repository root.
    let roots: &[&str] = if wildcard && stem.starts_with('*') {
        &["src", "source"]
    } else {
        &["", "src", "source"]
    };
    let mut patterns = Vec::new();
    for root in roots {
        let prefix = if root.is_empty() {
            String::new()
        } else {
            format!("{root}/")
        };
        patterns.push(format!("{prefix}{stem}"));
        // Conditional entries often use a flavor name for a file whose source
        // is `index.<flavor>` (`dist/react-server.esm.mjs` is built from
        // `src/index.react-server.ts`).
        if !wildcard && stem != "index" && !stem.starts_with("index.") {
            patterns.push(format!("{prefix}index.{stem}"));
        }
    }
    let mut sources = BTreeSet::new();
    for pattern in patterns {
        let pattern = join_package_path(directory, &pattern);
        if !pattern.contains('*') {
            if let Some(matches) = stem_index.by_stem.get(pattern.as_str()) {
                for &file in matches {
                    sources.insert(file.to_string());
                }
            }
            continue;
        }
        let parts: Vec<&str> = pattern.split('*').collect();
        for &(file, file_stem) in stem_index.in_directory(directory) {
            if wildcard_parts_match(&parts, file_stem) {
                sources.insert(file.to_string());
            }
        }
    }
    sources
}

/// Remove bundler flavor suffixes that describe a build variant rather than
/// the source module name (`index.esm`, `index.cjs`, `index.min`, ...).
fn strip_build_flavor(mut stem: &str) -> &str {
    const FLAVORS: &[&str] = &[
        ".esm",
        ".esnext",
        ".cjs",
        ".umd",
        ".min",
        ".production",
        ".development",
        ".modern",
        ".legacy",
        ".browser",
        ".node",
        ".module",
        ".main",
    ];
    while let Some(next) = FLAVORS.iter().find_map(|flavor| stem.strip_suffix(flavor)) {
        stem = next;
    }
    stem
}

fn code_stem(path: &str) -> Option<&str> {
    for extension in [
        ".d.ts", ".d.mts", ".d.cts", ".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".jsx", ".js",
    ] {
        if let Some(stem) = path.strip_suffix(extension) {
            return Some(stem);
        }
    }
    None
}

/// Match a path against a pattern where `*` matches any substring, including
/// `/`. Package export patterns use this broader meaning; the repository glob
/// matcher deliberately does not.
fn wildcard_parts_match(parts: &[&str], candidate: &str) -> bool {
    if parts.len() == 1 {
        return parts[0] == candidate;
    }
    let Some(mut rest) = candidate.strip_prefix(parts[0]) else {
        return false;
    };
    for part in &parts[1..parts.len() - 1] {
        let Some(index) = rest.find(part) else {
            return false;
        };
        rest = &rest[index + part.len()..];
    }
    rest.ends_with(parts[parts.len() - 1])
}

/// Files invoked by package scripts, and files exposed through `bin`.
/// A script or CLI entry runs without being imported, so the module graph
/// cannot reach it. Missing this class would propose deleting working tools.
fn package_script_files(
    directory: &str,
    package_json: &serde_json::Value,
    files: &BTreeSet<String>,
) -> BTreeSet<String> {
    const SHELL_WORDS: &[&str] = &[
        "node",
        "npx",
        "npm",
        "pnpm",
        "yarn",
        "bun",
        "bunx",
        "tsx",
        "ts-node",
        "ts-node-esm",
        "cross-env",
        "env",
        "sh",
        "bash",
        "zsh",
        "run",
        "run-s",
        "run-p",
        "exec",
        "turbo",
        "vitest",
        "jest",
        "playwright",
        "eslint",
        "prettier",
        "next",
        "drizzle-kit",
        "tsc",
        "rimraf",
        "del",
        "shx",
        "cd",
        "echo",
        "xargs",
        "export",
    ];
    let mut output = BTreeSet::new();
    let mut commands = Vec::new();
    if let Some(scripts) = package_json
        .get("scripts")
        .and_then(serde_json::Value::as_object)
    {
        for command in scripts.values().filter_map(serde_json::Value::as_str) {
            commands.push(command.to_string());
        }
    }
    match package_json.get("bin") {
        Some(serde_json::Value::String(target)) => commands.push(target.clone()),
        Some(serde_json::Value::Object(map)) => {
            for target in map.values().filter_map(serde_json::Value::as_str) {
                commands.push(target.to_string());
            }
        }
        _ => {}
    }
    for command in commands {
        for raw in shell_tokens(&command) {
            let token = raw.trim_matches(|character: char| {
                character.is_whitespace()
                    || matches!(
                        character,
                        '\'' | '"' | '(' | ')' | ';' | '|' | '&' | '[' | ']'
                    )
            });
            if token.is_empty()
                || token.starts_with('-')
                || token.starts_with('/')
                || token.starts_with('$')
                || token.contains('*')
                || token.contains('=')
                || SHELL_WORDS.contains(&token)
            {
                continue;
            }
            let relative = if directory.is_empty() {
                normalize_relative(token)
            } else {
                normalize_relative(&format!("{directory}/{token}"))
            };
            // `.` and paths that normalize back to the package directory name
            // the directory itself, not a file. Expanding it would mark every
            // file in the package as a script entry just because a linter was
            // pointed at the current directory (`eslint .`).
            if relative.is_empty() || relative == directory {
                continue;
            }
            if files.contains(&relative) {
                output.insert(relative);
                continue;
            }
            let mut matched = false;
            for extension in [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] {
                let candidate = format!("{relative}{extension}");
                if files.contains(&candidate) {
                    output.insert(candidate);
                    matched = true;
                }
            }
            if !matched && !relative.contains('.') {
                let prefix = format!("{relative}/");
                for file in files.iter().filter(|file| file.starts_with(&prefix)) {
                    output.insert(file.clone());
                }
            }
        }
    }
    output
}

fn shell_tokens(command: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for character in command.chars() {
        if escaped {
            current.push(character);
            escaped = false;
            continue;
        }
        match character {
            '\\' if quote != Some('\'') => escaped = true,
            '\'' | '"' => {
                if quote == Some(character) {
                    quote = None;
                } else if quote.is_none() {
                    quote = Some(character);
                } else {
                    current.push(character);
                }
            }
            ' ' | '\t' | '\n' if quote.is_none() => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            '&' | '|' | ';' if quote.is_none() => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            other => current.push(other),
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

pub(crate) fn export_target(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::String(target) => Some(target.clone()),
        serde_json::Value::Object(map) => map
            .get("import")
            .or_else(|| map.get("default"))
            .or_else(|| map.get("require"))
            .or_else(|| map.get("browser"))
            .or_else(|| map.get("node"))
            .or_else(|| {
                map.iter()
                    .find(|(key, _)| *key != "types" && !key.starts_with("types@"))
                    .map(|(_, value)| value)
            })
            .and_then(export_target),
        serde_json::Value::Array(items) => items.iter().find_map(export_target),
        _ => None,
    }
}

/// Every file target named by an export condition, including condition
/// branches that do not apply to a normal import (`types`, `react-server`,
/// `worker`, ...). Public source detection uses these to keep all published
/// entrypoints alive.
fn export_targets(value: &serde_json::Value) -> Vec<String> {
    match value {
        serde_json::Value::String(target) => vec![target.clone()],
        serde_json::Value::Object(map) => map.values().flat_map(export_targets).collect(),
        serde_json::Value::Array(items) => items.iter().flat_map(export_targets).collect(),
        _ => Vec::new(),
    }
}
