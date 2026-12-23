use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use ignore::Match;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use ignore::{ParallelVisitor, ParallelVisitorBuilder, WalkState};
use shrike_core::is_included;
use shrike_core::{EngineConfig, SourceTree, is_output_directory};
use shrike_syntax::{FileSummary, parse_source};

use crate::build_snapshot;
use crate::config::next;
use crate::types::GraphSnapshot;

/// App Router files whose stem is significant. Next.js only treats these
/// names as routes; `app/blog/post.md` is content, not a page. Keep this in
/// sync with the app-entry stem list in `builder::entries`.
const APP_ROUTE_STEMS: &[&str] = &[
    "page",
    "layout",
    "template",
    "loading",
    "error",
    "global-error",
    "not-found",
    "global-not-found",
    "forbidden",
    "unauthorized",
    "route",
    "default",
    "sitemap",
    "robots",
    "manifest",
    "icon",
    "apple-icon",
    "opengraph-image",
    "twitter-image",
];

/// Analyze source files from disk. Used by the engine and tests.
#[must_use]
pub fn analyze_paths(root: &Path, config: &EngineConfig, paths: &[String]) -> GraphSnapshot {
    let summaries: Vec<FileSummary> = paths
        .iter()
        .filter_map(|path| {
            let full = root.join(path);
            std::fs::read_to_string(full)
                .ok()
                .map(|source| parse_source(path, &source))
        })
        .collect();
    build_snapshot(root, summaries, config)
}

/// The discovered source set plus non-source files whose contents change entry
/// classification. Cache keys must include the latter even though they are not
/// parsed as modules.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Discovery {
    pub files: Vec<String>,
    pub cache_inputs: Vec<String>,
    /// `tsconfig*.json` and `jsconfig.json` paths for the resolver hash.
    /// Collected in the same walk so the resolver does not traverse again.
    pub tsconfigs: Vec<String>,
    /// Every `package.json` path. The resolver and host dependency analysis
    /// need the workspace set without a second repository walk.
    pub manifests: Vec<String>,
}

/// Precompiled include/ignore matcher for the repository walk.
///
/// `is_included` is a small allocation-heavy glob matcher. The walk calls it
/// for every file, so compiling the configured patterns once is the difference
/// between a few thousand dynamic-programming allocations and one globset.
/// Patterns that globset cannot compile fall back to the reference matcher so
/// config errors keep their previous behavior.
struct PathFilter<'a> {
    include: Option<GlobSet>,
    ignore: GlobSet,
    include_empty: bool,
    fallback: bool,
    include_patterns: &'a [String],
    ignore_patterns: &'a [String],
}

/// Whether the reference matcher and globset agree on this pattern.
///
/// globset adds alternates (`{a,b}`), character classes (`[ab]`), and
/// backslash escapes. The reference matcher treats all of those literally, so
/// patterns using them must keep going through the reference implementation.
/// Empty path segments are collapsed because the reference matcher filters
/// them out.
fn normalize_glob(pattern: &str) -> Option<String> {
    let pattern = pattern.trim();
    let pattern = pattern.strip_prefix("./").unwrap_or(pattern);
    let pattern = pattern.strip_suffix('/').unwrap_or(pattern);
    // globset's `?` matches one byte; the reference matcher matches one
    // character. Keep non-ASCII patterns on the reference path.
    if !pattern.is_ascii()
        || pattern
            .chars()
            .any(|ch| matches!(ch, '[' | ']' | '{' | '}' | '\\'))
    {
        return None;
    }
    let segments: Vec<&str> = pattern.split('/').filter(|s| !s.is_empty()).collect();
    Some(segments.join("/"))
}

impl<'a> PathFilter<'a> {
    fn new(include: &'a [String], ignore: &'a [String]) -> Self {
        let compile = |patterns: &[String]| -> Option<GlobSet> {
            let mut builder = GlobSetBuilder::new();
            for pattern in patterns {
                let normalized = normalize_glob(pattern)?;
                builder.add(
                    GlobBuilder::new(&normalized)
                        .literal_separator(true)
                        .build()
                        .ok()?,
                );
                // The reference matcher treats a trailing `/**` as zero or
                // more segments, so `src/**` matches `src`. globset requires
                // the separator; add the zero-segment form explicitly.
                if let Some(prefix) = normalized.strip_suffix("/**")
                    && !prefix.is_empty()
                {
                    builder.add(
                        GlobBuilder::new(prefix)
                            .literal_separator(true)
                            .build()
                            .ok()?,
                    );
                }
            }
            builder.build().ok()
        };
        let include_set = compile(include);
        let ignore_set = compile(ignore);
        let fallback = include_set.is_none() || ignore_set.is_none();
        Self {
            include: include_set,
            ignore: ignore_set.unwrap_or_else(GlobSet::empty),
            include_empty: include.is_empty(),
            fallback,
            include_patterns: include,
            ignore_patterns: ignore,
        }
    }

    fn ignored(&self, path: &str) -> bool {
        if self.fallback || !path.is_ascii() {
            return self
                .ignore_patterns
                .iter()
                .any(|pattern| shrike_core::glob_match(pattern, path));
        }
        self.ignore.is_match(path)
    }

    fn included(&self, path: &str) -> bool {
        if self.fallback || !path.is_ascii() {
            return is_included(path, self.include_patterns, self.ignore_patterns);
        }
        if self.ignored(path) {
            return false;
        }
        self.include_empty
            || self
                .include
                .as_ref()
                .is_some_and(|patterns| patterns.is_match(path))
    }
}

/// Hidden directories that hold executable project configuration.
const ALLOWED_HIDDEN: &[&str] = &[
    ".well-known",
    ".storybook",
    ".rnstorybook",
    ".ladle",
    ".vitepress",
];

#[derive(Default)]
struct Candidates {
    files: Vec<String>,
    cache_inputs: Vec<String>,
    next_configs: Vec<String>,
    markdown: Vec<String>,
    tsconfigs: Vec<String>,
    manifests: Vec<String>,
}

/// Names the resolver treats as TypeScript configuration. Kept in sync with
/// `shrike_resolve::config::discover_tsconfigs`.
fn is_tsconfig_name(name: &str) -> bool {
    name == "tsconfig.json"
        || name == "jsconfig.json"
        || (name.starts_with("tsconfig.") && name.ends_with(".json"))
}

/// Classify one file that already passed the walk filters.
fn classify(relative: &str, filter: &PathFilter<'_>, candidates: &mut Candidates) {
    let name = relative.rsplit('/').next().unwrap_or(relative);
    if is_tsconfig_name(name) {
        candidates.tsconfigs.push(relative.to_string());
    }
    if name == "package.json" {
        candidates.manifests.push(relative.to_string());
    }
    // Files that decide entries without being parsed: package manifests
    // (framework gates and workspace boundaries), Cosmos, Expo, and Vercel
    // config, and GitHub action metadata. The builder reads them whether or not
    // the analysis ignores their path, so they are inputs either way.
    if shrike_resolve::is_auxiliary_input(relative) {
        candidates.cache_inputs.push(relative.to_string());
    }
    if filter.ignored(relative) {
        return;
    }
    if next::is_config_path(relative) {
        candidates.next_configs.push(relative.to_string());
    }
    if relative.ends_with(".md") || relative.ends_with(".mdx") {
        candidates.markdown.push(relative.to_string());
    }
    if filter.included(relative) {
        candidates.files.push(relative.to_string());
    }
}

/// Apply `pageExtensions` and return the stable discovery result.
fn finish(mut candidates: Candidates, read_config: impl Fn(&str) -> Option<String>) -> Discovery {
    // Next.js `pageExtensions` makes additional suffixes routable. `.md` is not
    // in the default include, so add only the files the configuration turns
    // into routes. Scoping each config to its own directory keeps a root config
    // from absorbing a nested app.
    if !candidates.next_configs.is_empty() && !candidates.markdown.is_empty() {
        let mut discovered: BTreeSet<String> = candidates.files.iter().cloned().collect();
        for config_path in &candidates.next_configs {
            let Some(source) = read_config(config_path) else {
                continue;
            };
            let extensions = next::page_extensions(&source);
            if !extensions.contains("md") && !extensions.contains("mdx") {
                continue;
            }
            let prefix = config_path
                .rsplit_once('/')
                .map_or("", |(directory, _)| directory);
            for path in &candidates.markdown {
                if is_next_markdown_route(&extensions, prefix, path) {
                    discovered.insert(path.clone());
                }
            }
        }
        candidates.files = discovered.into_iter().collect();
    }
    let mut files = candidates.files;
    let mut cache_inputs = candidates.cache_inputs;
    let mut tsconfigs = candidates.tsconfigs;
    let mut manifests = candidates.manifests;
    files.sort();
    files.dedup();
    cache_inputs.sort();
    cache_inputs.dedup();
    tsconfigs.sort();
    tsconfigs.dedup();
    manifests.sort();
    manifests.dedup();
    Discovery {
        files,
        cache_inputs,
        tsconfigs,
        manifests,
    }
}

/// Walk the configured include set. Deterministic order, ignores honoured.
///
/// `.gitignore` is authoritative for generated output. A repository may put
/// its build output in any directory (`distribution`, `esm`, `.output`, ...),
/// so the walker reads the repository's own ignore rules instead of guessing
/// every possible output name. Untracked source files that are not ignored are
/// still scanned.
#[must_use]
pub fn discover(root: &Path, config: &EngineConfig) -> Discovery {
    let mut builder = ignore::WalkBuilder::new(root);
    builder
        .hidden(false)
        .parents(false)
        .ignore(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .require_git(false)
        .follow_links(false);
    builder.filter_entry(|entry| {
        let Some(name) = entry.file_name().to_str() else {
            return true;
        };
        // Storybook and Ladle keep configuration and provider modules in a
        // hidden directory. They are executable project files, not editor or
        // tooling metadata, so the walker must descend into them.
        if name.starts_with('.') && !ALLOWED_HIDDEN.contains(&name) {
            return false;
        }
        !is_output_directory(name, entry.path().join("package.json").is_file())
    });
    let filter = PathFilter::new(&config.include, &config.ignore);
    let collected = Mutex::new(Candidates::default());

    struct DiscoveryBuilder<'a> {
        root: &'a Path,
        filter: &'a PathFilter<'a>,
        collected: &'a Mutex<Candidates>,
    }

    struct DiscoveryWorker<'a> {
        root: &'a Path,
        filter: &'a PathFilter<'a>,
        local: Candidates,
        collected: &'a Mutex<Candidates>,
    }

    impl<'s> ParallelVisitorBuilder<'s> for DiscoveryBuilder<'s> {
        fn build(&mut self) -> Box<dyn ParallelVisitor + 's> {
            Box::new(DiscoveryWorker {
                root: self.root,
                filter: self.filter,
                local: Candidates::default(),
                collected: self.collected,
            })
        }
    }

    impl Drop for DiscoveryWorker<'_> {
        fn drop(&mut self) {
            if self.local.files.is_empty()
                && self.local.cache_inputs.is_empty()
                && self.local.next_configs.is_empty()
                && self.local.markdown.is_empty()
                && self.local.tsconfigs.is_empty()
                && self.local.manifests.is_empty()
            {
                return;
            }
            if let Ok(mut guard) = self.collected.lock() {
                guard.files.append(&mut self.local.files);
                guard.cache_inputs.append(&mut self.local.cache_inputs);
                guard.next_configs.append(&mut self.local.next_configs);
                guard.markdown.append(&mut self.local.markdown);
                guard.tsconfigs.append(&mut self.local.tsconfigs);
                guard.manifests.append(&mut self.local.manifests);
            }
        }
    }

    impl ParallelVisitor for DiscoveryWorker<'_> {
        fn visit(&mut self, entry: Result<ignore::DirEntry, ignore::Error>) -> WalkState {
            let Ok(entry) = entry else {
                return WalkState::Continue;
            };
            if !entry.file_type().is_some_and(|kind| kind.is_file()) {
                return WalkState::Continue;
            }
            let Ok(relative) = entry.path().strip_prefix(self.root) else {
                return WalkState::Continue;
            };
            let lossy = relative.to_string_lossy();
            if lossy.is_empty() {
                return WalkState::Continue;
            }
            if lossy.contains('\\') {
                let normalized = lossy.replace('\\', "/");
                classify(&normalized, self.filter, &mut self.local);
            } else {
                classify(&lossy, self.filter, &mut self.local);
            }
            WalkState::Continue
        }
    }

    builder.threads(rayon::current_num_threads());
    let mut visitor_builder = DiscoveryBuilder {
        root,
        filter: &filter,
        collected: &collected,
    };
    builder.build_parallel().visit(&mut visitor_builder);
    let mut candidates = collected.into_inner().unwrap_or_default();
    // The walk does not enter `.github`, but its workflows name script entries.
    if let Ok(entries) = fs::read_dir(root.join(shrike_resolve::WORKFLOW_DIRECTORY)) {
        for entry in entries.flatten() {
            let path = format!(
                "{}/{}",
                shrike_resolve::WORKFLOW_DIRECTORY,
                entry.file_name().to_string_lossy()
            );
            if shrike_resolve::is_workflow(&path) {
                candidates.cache_inputs.push(path);
            }
        }
    }
    finish(candidates, |path| fs::read_to_string(root.join(path)).ok())
}

/// Discover the analysis set of a Git tree instead of the working tree.
///
/// Git trees contain tracked files only, so untracked output is naturally
/// absent. The walker's name filters and the commit's own `.gitignore` files
/// are still applied so a committed build directory is treated exactly like
/// the same directory in a clean checkout.
#[must_use]
pub fn discover_tree(tree: &SourceTree, config: &EngineConfig) -> Discovery {
    let filter = PathFilter::new(&config.include, &config.ignore);
    let ignores = TreeIgnores::new(tree);
    let manifests: BTreeSet<String> = tree
        .paths()
        .filter_map(|path| {
            if path == "package.json" {
                Some(String::new())
            } else {
                path.strip_suffix("/package.json").map(ToString::to_string)
            }
        })
        .collect();
    let mut candidates = Candidates::default();
    for path in tree.paths() {
        if shrike_resolve::is_workflow(path) {
            candidates.cache_inputs.push(path.to_string());
            continue;
        }
        if !walkable_tree_path(path, &ignores, &manifests) {
            continue;
        }
        classify(path, &filter, &mut candidates);
    }
    finish(candidates, |path| {
        tree.read_text(path).map(ToString::to_string)
    })
}

fn walkable_tree_path(path: &str, ignores: &TreeIgnores, manifests: &BTreeSet<String>) -> bool {
    let mut directory = String::new();
    for segment in path.split('/') {
        if segment.starts_with('.') && !ALLOWED_HIDDEN.contains(&segment) {
            return false;
        }
        if !directory.is_empty() {
            directory.push('/');
        }
        directory.push_str(segment);
        if is_output_directory(segment, manifests.contains(&directory)) {
            return false;
        }
    }
    !ignores.ignored(path)
}

/// The `.gitignore` rules committed in a tree, matched like the walker.
struct TreeIgnores {
    /// Matchers keyed by the directory that owns each `.gitignore` file.
    matchers: BTreeMap<String, Gitignore>,
}

impl TreeIgnores {
    fn new(tree: &SourceTree) -> Self {
        let mut matchers = BTreeMap::new();
        for path in tree.paths() {
            let directory = if path == ".gitignore" {
                ""
            } else if let Some(directory) = path.strip_suffix("/.gitignore") {
                directory
            } else {
                continue;
            };
            let Some(text) = tree.read_text(path) else {
                continue;
            };
            let mut builder = GitignoreBuilder::new(directory);
            for line in text.lines() {
                let _ = builder.add_line(Some(PathBuf::from(path)), line);
            }
            if let Ok(ignore) = builder.build() {
                matchers.insert(directory.to_string(), ignore);
            }
        }
        Self { matchers }
    }

    /// Deeper `.gitignore` files win, then the walk continues to the root.
    fn ignored(&self, path: &str) -> bool {
        // A real walk prunes an ignored directory before reading its children,
        // so a directory pattern like `/distribution` or `generated/` ignores
        // every file below it. Check each ancestor as a directory first.
        let mut offset = 0;
        while let Some(index) = path[offset..].find('/') {
            let end = offset + index;
            if self.verdict(&path[..end], true) == Some(true) {
                return true;
            }
            offset = end + 1;
        }
        self.verdict(path, false) == Some(true)
    }

    /// The nearest rule that matches, or `None` when no rule applies.
    fn verdict(&self, path: &str, is_dir: bool) -> Option<bool> {
        let mut directory = shrike_core::parent_dir(path).to_string();
        loop {
            if let Some(matcher) = self.matchers.get(&directory) {
                match matcher.matched(path, is_dir) {
                    Match::Ignore(_) => return Some(true),
                    Match::Whitelist(_) => return Some(false),
                    Match::None => {}
                }
            }
            if directory.is_empty() {
                return None;
            }
            directory = shrike_core::parent_dir(&directory).to_string();
        }
    }
}

/// The analysis source set without the cache-input side channel.
#[must_use]
pub fn discover_files(root: &Path, config: &EngineConfig) -> Vec<String> {
    discover(root, config).files
}

/// Whether `path` is a Next.js route under the config directory `prefix` for
/// one of the configured `pageExtensions`. The Pages Router treats every file
/// as a route; the App Router only recognizes convention stems.
fn is_next_markdown_route(extensions: &BTreeSet<String>, prefix: &str, path: &str) -> bool {
    let relative = if prefix.is_empty() {
        path
    } else {
        let Some(rest) = path.strip_prefix(prefix) else {
            return false;
        };
        let Some(rest) = rest.strip_prefix('/') else {
            return false;
        };
        rest
    };
    let extension = path.rsplit('.').next().unwrap_or("");
    if !extensions.contains(extension) {
        return false;
    }
    if relative.starts_with("pages/") || relative.starts_with("src/pages/") {
        return true;
    }
    for base in ["app/", "src/app/"] {
        if let Some(rest) = relative.strip_prefix(base) {
            let file = rest.rsplit('/').next().unwrap_or(rest);
            let stem = file.rsplit_once('.').map_or(file, |(stem, _)| stem);
            return APP_ROUTE_STEMS.contains(&stem);
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn write(root: &Path, path: &str, content: &str) {
        let full = root.join(path);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(full, content).expect("write fixture");
    }

    #[test]
    fn path_filter_matches_reference_matcher() {
        let paths = [
            "a.ts",
            "src/a.ts",
            "src/nested/deep/a.tsx",
            "src/generated/a.ts",
            "apps/web/src/a.ts",
            "node_modules/pkg/index.js",
            "src/.hidden/a.ts",
            "src/a b.ts",
            "src/ü.ts",
            "src/a//b.ts",
            "src",
            "",
        ];
        let cases: &[(&[&str], &[&str])] = &[
            (&[], &[]),
            (&["src/**"], &[]),
            (&["**/*.ts"], &[]),
            (&["*.ts"], &[]),
            (&["src/?.ts"], &[]),
            (&["src/*"], &["src/generated/**"]),
            (&[], &["node_modules/**", "**/generated/**"]),
            (&["src/**", "apps/**"], &["**/generated/**"]),
            (&["src/**"], &["src/"]),
            (&["src/**/a.ts"], &[]),
            (&["**/a.ts"], &[]),
            (&["**"], &[]),
            (&["**/src/**"], &[]),
            (&["./src/**"], &[]),
            (&["/src/**"], &[]),
            (&["src/{a,b}.ts"], &[]),
            (&["src/[ab].ts"], &[]),
            (&["src/a\\*.ts"], &[]),
        ];
        for (include, ignore) in cases {
            let include: Vec<String> = include.iter().map(|s| (*s).to_string()).collect();
            let ignore: Vec<String> = ignore.iter().map(|s| (*s).to_string()).collect();
            let filter = PathFilter::new(&include, &ignore);
            for path in paths {
                assert_eq!(
                    filter.ignored(path),
                    ignore
                        .iter()
                        .any(|pattern| shrike_core::glob_match(pattern, path)),
                    "ignored mismatch: include={include:?} ignore={ignore:?} path={path:?}"
                );
                assert_eq!(
                    filter.included(path),
                    is_included(path, &include, &ignore),
                    "included mismatch: include={include:?} ignore={ignore:?} path={path:?}"
                );
            }
        }
    }

    #[test]
    fn honors_root_gitignore_for_build_output() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(root, ".gitignore", "/distribution\n");
        write(root, "src/a.ts", "export const a = 1;\n");
        write(root, "distribution/index.js", "export const built = 2;\n");
        let files = discover_files(root, &EngineConfig::default());
        assert_eq!(files, vec!["src/a.ts"]);
    }

    #[test]
    fn discovers_modern_declaration_files() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(root, "src/types.d.mts", "export type A = string;\n");
        write(root, "src/types.d.cts", "export type B = number;\n");
        let files = discover_files(root, &EngineConfig::default());
        assert_eq!(files, vec!["src/types.d.cts", "src/types.d.mts"]);
    }

    #[test]
    fn discovers_modern_module_files() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(root, "src/a.mts", "export const a = 1;\n");
        write(root, "src/b.cts", "export const b = 2;\n");
        let files = discover_files(root, &EngineConfig::default());
        assert_eq!(files, vec!["src/a.mts", "src/b.cts"]);
    }

    #[test]
    fn honors_nested_gitignore_and_negation() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(root, ".gitignore", "*.ts\n!src/keep.ts\n");
        write(root, "src/keep.ts", "export const keep = 1;\n");
        write(root, "src/drop.ts", "export const drop = 1;\n");
        write(root, "src/.gitignore", "generated/\n");
        write(root, "src/generated/b.ts", "export const generated = 1;\n");
        let files = discover_files(root, &EngineConfig::default());
        assert_eq!(files, vec!["src/keep.ts"]);
    }

    #[test]
    fn keeps_common_output_directories_even_without_gitignore() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(root, "src/a.ts", "export const a = 1;\n");
        write(root, "dist/a.js", "export const built = 2;\n");
        let files = discover_files(root, &EngineConfig::default());
        assert_eq!(files, vec!["src/a.ts"]);
    }

    #[test]
    fn a_coverage_package_is_source_but_coverage_reports_are_not() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(
            root,
            "packages/coverage/package.json",
            r#"{"name":"@probe/coverage"}"#,
        );
        write(
            root,
            "packages/coverage/src/index.ts",
            "export const analyze = 1;\n",
        );
        write(
            root,
            "packages/web/coverage/prettify.js",
            "export const report = 1;\n",
        );
        write(root, "packages/web/src/main.ts", "export const main = 1;\n");

        let discovery = discover(root, &EngineConfig::default());
        assert_eq!(
            discovery.files,
            vec!["packages/coverage/src/index.ts", "packages/web/src/main.ts",]
        );
        assert_eq!(discovery.manifests, vec!["packages/coverage/package.json"]);

        let tree = discover_tree(&tree_from(root), &EngineConfig::default());
        assert_eq!(tree.files, discovery.files);
        assert_eq!(tree.manifests, discovery.manifests);
    }

    /// Finite model of output-directory pruning: every canonical output name,
    /// with and without a package manifest, at the repository root and nested
    /// in a workspace. Only a `coverage` directory with a manifest is source.
    /// The working-tree and Git-tree walks must agree for every shape.
    #[test]
    fn every_output_directory_name_is_pruned_except_a_coverage_package() {
        use shrike_core::OUTPUT_DIRECTORIES;

        for depth in ["", "packages/app/"] {
            for &name in OUTPUT_DIRECTORIES {
                for has_manifest in [false, true] {
                    let directory = tempdir().expect("tempdir");
                    let root = directory.path();
                    write(root, "package.json", r#"{"name":"root","private":true}"#);
                    let package = format!("{depth}{name}");
                    let source = format!("{package}/src/index.ts");
                    write(root, &source, "export const value = 1;\n");
                    if has_manifest {
                        write(
                            root,
                            &format!("{package}/package.json"),
                            r#"{"name":"nested"}"#,
                        );
                    }

                    let discovery = discover(root, &EngineConfig::default());
                    let included = name == "coverage" && has_manifest;
                    assert_eq!(
                        discovery.files.iter().any(|file| file == &source),
                        included,
                        "{package} manifest={has_manifest}: {:?}",
                        discovery.files
                    );
                    let mut manifests = vec!["package.json".to_string()];
                    if included {
                        manifests.push(format!("{package}/package.json"));
                    }
                    manifests.sort();
                    assert_eq!(
                        discovery.manifests, manifests,
                        "{package} manifest={has_manifest}"
                    );

                    let tree = discover_tree(&tree_from(root), &EngineConfig::default());
                    assert_eq!(
                        tree.files, discovery.files,
                        "{package} manifest={has_manifest}: tree walk disagrees"
                    );
                    assert_eq!(
                        tree.manifests, discovery.manifests,
                        "{package} manifest={has_manifest}: tree manifests disagree"
                    );
                }
            }
        }
    }

    #[test]
    fn next_page_extensions_discover_markdown_routes() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(
            root,
            "next.config.ts",
            "const nextConfig = { pageExtensions: ['js', 'jsx', 'ts', 'tsx', 'md', 'mdx'] };\nexport default nextConfig;\n",
        );
        write(root, "app/page.md", "# Home\n");
        write(root, "app/blog/post.md", "# Post\n");
        write(root, "app/dashboard/layout.md", "# Layout\n");
        write(root, "pages/about.md", "# About\n");
        write(root, "src/app/docs/page.md", "# Docs\n");
        write(root, "src/pages/help.md", "# Help\n");
        write(root, "docs/guide.md", "# Guide\n");
        let files = discover_files(root, &EngineConfig::default());
        assert_eq!(
            files,
            vec![
                "app/dashboard/layout.md",
                "app/page.md",
                "next.config.ts",
                "pages/about.md",
                "src/app/docs/page.md",
                "src/pages/help.md",
            ]
        );
    }

    #[test]
    fn markdown_routes_require_page_extensions() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(
            root,
            "next.config.ts",
            "const nextConfig = { reactStrictMode: true };\nexport default nextConfig;\n",
        );
        write(root, "app/page.md", "# Home\n");
        write(root, "pages/about.md", "# About\n");
        let files = discover_files(root, &EngineConfig::default());
        assert_eq!(files, vec!["next.config.ts"]);

        write(
            root,
            "next.config.ts",
            "const nextConfig = { pageExtensions: ['ts', 'tsx'] };\nexport default nextConfig;\n",
        );
        let files = discover_files(root, &EngineConfig::default());
        assert_eq!(
            files,
            vec!["next.config.ts"],
            "markdown must stay out unless its extension is configured"
        );
    }

    #[test]
    fn next_page_extensions_are_scoped_to_the_config_directory() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(
            root,
            "next.config.js",
            "module.exports = { pageExtensions: ['js', 'md'] };\n",
        );
        write(
            root,
            "apps/web/next.config.ts",
            "const nextConfig = { pageExtensions: ['ts', 'tsx', 'md'] };\nexport default nextConfig;\n",
        );
        write(root, "app/page.md", "# Root\n");
        write(root, "apps/web/app/page.md", "# Web\n");
        write(root, "apps/web/pages/about.md", "# About\n");
        write(root, "apps/admin/app/page.md", "# Admin\n");
        let files = discover_files(root, &EngineConfig::default());
        assert_eq!(
            files,
            vec![
                "app/page.md",
                "apps/web/app/page.md",
                "apps/web/next.config.ts",
                "apps/web/pages/about.md",
                "next.config.js",
            ]
        );
    }

    #[test]
    fn page_extensions_markdown_honors_config_ignore() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(
            root,
            "next.config.ts",
            "const nextConfig = { pageExtensions: ['ts', 'tsx', 'md'] };\nexport default nextConfig;\n",
        );
        write(root, "app/page.md", "# Home\n");
        write(root, "app/private/page.md", "# Private\n");
        let config = EngineConfig {
            ignore: vec!["app/private/**".into()],
            ..EngineConfig::default()
        };
        let files = discover_files(root, &config);
        assert_eq!(files, vec!["app/page.md", "next.config.ts"]);
    }

    #[test]
    fn storybook_configuration_directories_are_walked() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(
            root,
            ".storybook/main.ts",
            "export default { stories: [\"../src/**/*.stories.tsx\"] };\n",
        );
        write(
            root,
            ".storybook/preview.tsx",
            "export const decorators = [];\n",
        );
        write(
            root,
            ".rnstorybook/main.js",
            "module.exports = { stories: [] };\n",
        );
        write(
            root,
            ".github/workflows/ci.ts",
            "export const ignored = 1;\n",
        );
        let files = discover_files(root, &EngineConfig::default());
        assert_eq!(
            files,
            vec![
                ".rnstorybook/main.js",
                ".storybook/main.ts",
                ".storybook/preview.tsx",
            ],
            "Storybook directories are executable project files; other hidden directories stay excluded"
        );
    }

    #[test]
    fn ladle_configuration_directories_are_walked() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(
            root,
            ".ladle/config.mjs",
            "export default { stories: [\"src/**/*.demo.tsx\"] };\n",
        );
        write(
            root,
            ".ladle/components.tsx",
            "export const Provider = () => null;\n",
        );
        write(
            root,
            ".ladle/shell.tsx",
            "export const Shell = () => null;\n",
        );
        write(
            root,
            ".github/workflows/ci.ts",
            "export const ignored = 1;\n",
        );
        let files = discover_files(root, &EngineConfig::default());
        assert_eq!(
            files,
            vec![
                ".ladle/components.tsx",
                ".ladle/config.mjs",
                ".ladle/shell.tsx",
            ],
            "Ladle's provider and config files are executable project files; other hidden directories stay excluded"
        );
    }

    #[test]
    fn cosmos_configuration_is_a_cache_input_not_a_source_file() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(
            root,
            "cosmos.config.json",
            r#"{"fixturesDir":"__fixtures__","fixtureFileSuffix":"fixture"}"#,
        );
        write(
            root,
            "apps/web/cosmos.config.json",
            r#"{"fixturesDir":"src/examples"}"#,
        );
        write(root, "src/Button.fixture.tsx", "export default 1;\n");
        write(
            root,
            "apps/web/src/examples/Card.tsx",
            "export const Card = 1;\n",
        );
        let discovery = discover(root, &EngineConfig::default());
        assert_eq!(
            discovery.files,
            vec!["apps/web/src/examples/Card.tsx", "src/Button.fixture.tsx"],
            "Cosmos config is not parsed as a source module"
        );
        assert_eq!(
            discovery.cache_inputs,
            vec!["apps/web/cosmos.config.json", "cosmos.config.json"],
            "config content must participate in the snapshot cache key"
        );
    }

    #[test]
    fn symbols_expose_exact_variable_declarator_spans() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        let source = "export const a = 1, b = 2;\nexport const c = 3;\n";
        write(root, "src/a.ts", source);
        let snapshot = analyze_paths(root, &EngineConfig::default(), &["src/a.ts".to_string()]);
        let symbol = |name: &str| {
            snapshot
                .symbols
                .iter()
                .find(|symbol| symbol.key == format!("src/a.ts#{name}"))
                .expect("symbol")
        };
        let text = |span: shrike_core::Span| &source[span.start as usize..span.end as usize];
        assert_eq!(
            text(symbol("a").declarator_span.expect("declarator")),
            "a = 1"
        );
        assert_eq!(
            text(symbol("b").declarator_span.expect("declarator")),
            "b = 2"
        );
        assert_eq!(
            text(symbol("c").declarator_span.expect("declarator")),
            "c = 3"
        );
        assert_eq!(text(symbol("a").span), "export const a = 1, b = 2;");
        assert_eq!(symbol("a").span, symbol("b").span);
        assert_ne!(symbol("a").declarator_span, symbol("b").declarator_span);
    }

    #[test]
    fn package_manifests_are_cache_inputs_not_source_files() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(root, "package.json", r#"{"name":"root"}"#);
        write(
            root,
            "apps/web/package.json",
            r#"{"name":"web","dependencies":{"next":"^16.0.0","@next/mdx":"^16.0.0"}}"#,
        );
        write(root, "apps/web/app/page.tsx", "export default 1;\n");
        let discovery = discover(root, &EngineConfig::default());
        assert_eq!(
            discovery.files,
            vec!["apps/web/app/page.tsx"],
            "manifests are not parsed as source modules"
        );
        assert_eq!(
            discovery.cache_inputs,
            vec!["apps/web/package.json", "package.json"],
            "dependency edits must invalidate the entry-classification cache"
        );
    }

    /// Load every file under `root` into a tree, the way the engine does from
    /// Git objects. Binary files are included as non-text entries.
    fn tree_from(root: &Path) -> SourceTree {
        fn visit(root: &Path, directory: &Path, entries: &mut Vec<(String, Vec<u8>)>) {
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
                let relative = relative.to_string_lossy().replace('\\', "/");
                if let Ok(bytes) = fs::read(&path) {
                    entries.push((relative, bytes));
                }
            }
        }
        let mut entries = Vec::new();
        visit(root, root, &mut entries);
        SourceTree::new(entries)
    }

    #[test]
    fn tree_discovery_matches_the_working_tree_walk() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(
            root,
            ".gitignore",
            "/distribution\n*.generated.ts\n!src/keep.generated.ts\n",
        );
        write(root, "distribution/index.js", "export const built = 1;\n");
        write(root, "src/generated.ts", "export const drop = 1;\n");
        write(root, "src/keep.generated.ts", "export const keep = 1;\n");
        write(root, "src/.gitignore", "generated/\n");
        write(root, "src/generated/b.ts", "export const nested = 1;\n");
        write(root, "src/a.ts", "export const a = 1;\n");
        write(root, ".cache/hidden.ts", "export const hidden = 1;\n");
        write(root, ".storybook/main.ts", "export const config = 1;\n");
        write(root, "node_modules/pkg/index.ts", "export const dep = 1;\n");
        write(root, "dist/out.ts", "export const out = 1;\n");
        write(
            root,
            "next.config.ts",
            "export default { pageExtensions: ['ts', 'tsx', 'md'] };\n",
        );
        write(root, "app/page.md", "# Home\n");

        let expected = discover(root, &EngineConfig::default());
        let actual = discover_tree(&tree_from(root), &EngineConfig::default());
        assert_eq!(actual.files, expected.files);
        assert_eq!(actual.cache_inputs, expected.cache_inputs);
    }

    #[test]
    fn tree_discovery_matches_when_gitignore_is_absent() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(root, "src/a.ts", "export const a = 1;\n");
        write(root, "dist/b.ts", "export const b = 1;\n");
        write(root, ".github/workflow.ts", "export const c = 1;\n");
        let expected = discover(root, &EngineConfig::default());
        let actual = discover_tree(&tree_from(root), &EngineConfig::default());
        assert_eq!(actual.files, expected.files);
    }

    #[test]
    fn collects_tsconfigs_and_manifests_in_the_source_walk() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        write(root, "package.json", r#"{"name":"app"}"#);
        write(root, "tsconfig.json", r#"{"include":["src"]}"#);
        write(root, "src/a.ts", "export const a = 1;\n");
        write(root, "packages/web/package.json", r#"{"name":"web"}"#);
        write(
            root,
            "packages/web/tsconfig.build.json",
            r#"{"extends":"../../tsconfig.json"}"#,
        );
        write(root, "packages/web/src/b.ts", "export const b = 1;\n");
        write(root, "node_modules/pkg/package.json", r#"{"name":"pkg"}"#);
        write(
            root,
            "node_modules/pkg/tsconfig.json",
            r#"{"include":["."]}"#,
        );

        let discovery = discover(root, &EngineConfig::default());
        assert_eq!(
            discovery.tsconfigs,
            vec!["packages/web/tsconfig.build.json", "tsconfig.json"]
        );
        assert_eq!(
            discovery.manifests,
            vec!["package.json", "packages/web/package.json"]
        );
        let tree = discover_tree(&tree_from(root), &EngineConfig::default());
        assert_eq!(tree.tsconfigs, discovery.tsconfigs);
        assert_eq!(tree.manifests, discovery.manifests);
    }
}
