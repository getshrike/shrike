//! Normalized engine configuration.
//!
//! The TypeScript host evaluates `shrike.config.ts` and sends this shape to the
//! engine. Defaults are documented in `schemas/config.schema.json` and are
//! applied here as well so the engine is usable directly.

use serde::{Deserialize, Serialize};

use crate::hash::hash_json;

/// Whether test, storybook, and fixture files are entries.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryPolicy {
    /// Tests, fixtures, and local tooling are entries. Safe for scans and hooks.
    #[default]
    Local,
    /// Production reachability. Test-only entries are excluded and their
    /// dependencies may become candidates.
    Production,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BatchPolicy {
    pub max_symbols: u32,
    pub max_files: u32,
    pub max_live_graph_percent: f64,
    pub allow_oversized: bool,
}

impl Default for BatchPolicy {
    fn default() -> Self {
        Self {
            max_symbols: 250,
            max_files: 100,
            max_live_graph_percent: 5.0,
            allow_oversized: false,
        }
    }
}

/// How a `"use client"` directive affects entry seeding.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClientBoundaryPolicy {
    /// The directive marks a boundary, but liveness comes from the module
    /// graph like any other file. Unused client boundaries are reported.
    #[default]
    Graph,
    /// Every export in a client boundary file is an entry. Maximum caution for
    /// frameworks that discover boundaries outside the import graph; hides
    /// genuinely unused client-boundary exports.
    Protect,
}

/// How a module-level `"use server"` directive affects entry seeding.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ServerActionPolicy {
    /// Server actions are ordinary exports. An action that no project module
    /// imports or references is reported, matching knip and fallow. Build
    /// evidence can still mark a referenced action live.
    #[default]
    Graph,
    /// Every export in a `"use server"` module is an entry, because Next.js
    /// registers actions independently of imports. Hides actions that have no
    /// project reference but remain POST-able if their id leaks.
    Protect,
}

/// The modules a runtime specifier can load, stated by the project.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DynamicTarget {
    /// Repository-relative glob of the files that contain the dynamic access.
    pub file: String,
    /// Repository-relative globs of every module it can load.
    pub targets: Vec<String>,
}

/// React component-prop diagnostic policy. Defaults preserve the historical
/// rule: no extension props and no defaulted-prop advisory.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ComponentPropsPolicy {
    /// Exact names, wildcard patterns such as `aria-*`, or qualified
    /// `Component:prop` patterns exempt from `absent_component_prop`.
    pub extension_props: Vec<String>,
    /// Report never-supplied defaulted optional props as an advisory warning.
    pub defaulted_advisory: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EngineConfig {
    /// Repository-relative globs to analyze.
    pub include: Vec<String>,
    /// Repository-relative globs to skip. Ignore wins over include.
    pub ignore: Vec<String>,
    /// Path to `tsconfig.json`, relative to the repository root.
    pub tsconfig: Option<String>,
    /// Entry policy for tests and local tooling.
    pub entry_policy: EntryPolicy,
    /// Include test, storybook, and fixture entries.
    pub test_entries: bool,
    /// Treat generated files as deletion candidates. Default false: generated
    /// files are parsed for edges but never proposed for deletion.
    pub include_generated: bool,
    /// Client/server boundary entry policy.
    pub client_boundary_policy: ClientBoundaryPolicy,
    /// Server-action entry policy.
    pub server_action_policy: ServerActionPolicy,
    /// Extra globs whose exports are public API and never deletion candidates.
    pub public_api: Vec<String>,
    /// Extra globs treated as generated.
    pub generated: Vec<String>,
    /// Batch caps and blast-radius policy.
    pub batch_policy: BatchPolicy,
    /// Framework adapters to enable. Unknown names are ignored with a warning.
    pub entry_adapters: Vec<String>,
    /// Component-prop extension policy and defaulted-prop advisory.
    pub component_props: ComponentPropsPolicy,
    /// Bounds for `import(name)` and `require(name)` whose targets the source
    /// does not show. Omitted from the hash when empty, so configurations
    /// without it keep their identity.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub dynamic_targets: Vec<DynamicTarget>,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            include: vec![
                "**/*.ts".into(),
                "**/*.d.mts".into(),
                "**/*.d.cts".into(),
                "**/*.tsx".into(),
                "**/*.mts".into(),
                "**/*.cts".into(),
                "**/*.js".into(),
                "**/*.jsx".into(),
                "**/*.mjs".into(),
                "**/*.cjs".into(),
                "**/*.mdx".into(),
                "**/*.svelte".into(),
                "**/*.vue".into(),
                "**/*.astro".into(),
                // Vite and static hosts load module scripts from the document.
                // The parser records those script sources as imports.
                "**/index.html".into(),
            ],
            ignore: vec![
                "node_modules/**".into(),
                ".git/**".into(),
                ".next/**".into(),
                ".shrike/**".into(),
                "dist/**".into(),
                "build/**".into(),
                "out/**".into(),
                ".turbo/**".into(),
                ".vercel/**".into(),
                "*.min.js".into(),
                "*.generated.*".into(),
            ],
            tsconfig: Some("tsconfig.json".into()),
            entry_policy: EntryPolicy::Local,
            test_entries: true,
            include_generated: false,
            client_boundary_policy: ClientBoundaryPolicy::Graph,
            server_action_policy: ServerActionPolicy::Graph,
            public_api: Vec::new(),
            generated: Vec::new(),
            batch_policy: BatchPolicy::default(),
            entry_adapters: vec![
                "next-app".into(),
                "next-pages".into(),
                "react".into(),
                "packages".into(),
                "tests".into(),
                "configs".into(),
            ],
            component_props: ComponentPropsPolicy::default(),
            dynamic_targets: Vec::new(),
        }
    }
}

impl EngineConfig {
    /// Validate the configuration and return a human-readable problem.
    pub fn validate(&self) -> Result<(), String> {
        if self.include.is_empty() {
            return Err("include must contain at least one glob".into());
        }
        if self.batch_policy.max_symbols == 0 {
            return Err("batchPolicy.maxSymbols must be greater than zero".into());
        }
        if self.batch_policy.max_files == 0 {
            return Err("batchPolicy.maxFiles must be greater than zero".into());
        }
        if !(0.0..=100.0).contains(&self.batch_policy.max_live_graph_percent) {
            return Err("batchPolicy.maxLiveGraphPercent must be between 0 and 100".into());
        }
        if self.tsconfig.as_deref().is_some_and(str::is_empty) {
            return Err("tsconfig must be a path or null".into());
        }
        for entry in &self.dynamic_targets {
            if entry.file.is_empty() || entry.targets.iter().any(String::is_empty) {
                return Err("dynamicTargets entries need a file and non-empty targets".into());
            }
        }
        for pattern in &self.component_props.extension_props {
            if pattern.is_empty() || pattern.chars().any(char::is_whitespace) {
                return Err(format!(
                    "componentProps.extensionProps entry {pattern:?} must be non-empty without whitespace"
                ));
            }
            if pattern.matches('*').count() > 1 {
                return Err(format!(
                    "componentProps.extensionProps entry {pattern:?} may contain at most one wildcard"
                ));
            }
        }
        Ok(())
    }

    /// Content hash of the normalized configuration.
    #[must_use]
    pub fn config_hash(&self) -> String {
        hash_json(self)
    }
}

/// Return the parent directory of a `/`-separated path, or an empty string
/// when the path has no parent. Purely lexical; never touches the filesystem.
#[must_use]
pub fn parent_dir(path: &str) -> String {
    path.rsplit_once('/')
        .map_or_else(String::new, |(dir, _)| dir.to_string())
}

/// Normalize a repository-relative path to `/` separators, remove `.` segments
/// and resolve `..` lexically. The function never touches the filesystem.
#[must_use]
pub fn normalize_relative(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for segment in normalized.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|last| *last != "..") {
                    parts.pop();
                } else {
                    parts.push("..");
                }
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_stable() {
        let config = EngineConfig::default();
        assert_eq!(config.batch_policy.max_symbols, 250);
        assert_eq!(config.batch_policy.max_files, 100);
        assert!(config.test_entries);
        assert!(!config.include_generated);
        assert_eq!(config.client_boundary_policy, ClientBoundaryPolicy::Graph);
        assert_eq!(config.server_action_policy, ServerActionPolicy::Graph);
        assert!(config.validate().is_ok());
    }

    #[test]
    fn validates_component_prop_extension_patterns() {
        let mut config = EngineConfig::default();
        config.component_props.extension_props =
            vec!["className".into(), "aria-*".into(), "Card:data-*".into()];
        assert!(config.validate().is_ok());

        for invalid in ["", "aria *", "aria-**", "Card:*foo*"] {
            let mut config = EngineConfig::default();
            config.component_props.extension_props = vec![invalid.into()];
            assert!(
                config.validate().is_err(),
                "pattern {invalid:?} should be rejected"
            );
        }
    }

    #[test]
    fn config_hash_changes_with_component_prop_policy() {
        let base = EngineConfig::default();
        let mut extension = base.clone();
        extension.component_props.extension_props = vec!["className".into()];
        assert_ne!(base.config_hash(), extension.config_hash());
        let mut advisory = base.clone();
        advisory.component_props.defaulted_advisory = true;
        assert_ne!(base.config_hash(), advisory.config_hash());
        assert_ne!(extension.config_hash(), advisory.config_hash());
    }

    #[test]
    fn config_hash_changes_with_policy() {
        let a = EngineConfig::default();
        let mut b = a.clone();
        b.batch_policy.max_symbols = 10;
        assert_ne!(a.config_hash(), b.config_hash());
        assert_eq!(a.config_hash(), a.clone().config_hash());
    }

    #[test]
    fn normalizes_paths() {
        assert_eq!(normalize_relative("./src//a/../b.ts"), "src/b.ts");
        assert_eq!(normalize_relative("src\\lib\\x.ts"), "src/lib/x.ts");
        assert_eq!(normalize_relative("../outside.ts"), "../outside.ts");
    }

    #[test]
    fn every_generated_path_normalizes_to_a_canonical_relative_path() {
        let segments = ["", ".", "..", "a", "b", "café"];
        let mut checked = 0;
        for length in 1..=4 {
            let mut indexes = vec![0usize; length];
            loop {
                let words: Vec<&str> = indexes.iter().map(|index| segments[*index]).collect();
                for separator in ["/", "\\"] {
                    for prefix in ["", "./", "../"] {
                        let input = format!("{prefix}{}", words.join(separator));
                        checked += 1;
                        let once = normalize_relative(&input);
                        assert_eq!(once, normalize_relative(&once), "not idempotent: {input:?}");
                        assert!(
                            !once.contains('\\'),
                            "separator survived: {input:?} -> {once:?}"
                        );
                        let parts: Vec<&str> = if once.is_empty() {
                            Vec::new()
                        } else {
                            once.split('/').collect()
                        };
                        assert!(
                            parts.iter().all(|part| !part.is_empty() && *part != "."),
                            "non-canonical segment: {input:?} -> {once:?}"
                        );
                        let mut normal = false;
                        for part in &parts {
                            if *part == ".." {
                                assert!(
                                    !normal,
                                    "parent segment after a name: {input:?} -> {once:?}"
                                );
                            } else {
                                normal = true;
                            }
                        }
                        let parents = parts.iter().filter(|part| **part == "..").count();
                        let input_parents = input
                            .split(['/', '\\'])
                            .filter(|part| *part == "..")
                            .count();
                        assert!(
                            parents <= input_parents,
                            "normalization invented a parent: {input:?} -> {once:?}"
                        );
                        if !once.is_empty() {
                            assert_eq!(
                                parent_dir(&format!("{once}/leaf")),
                                once,
                                "parent is not the prefix: {input:?}"
                            );
                        }
                    }
                }
                let mut position = length;
                loop {
                    if position == 0 {
                        break;
                    }
                    position -= 1;
                    indexes[position] += 1;
                    if indexes[position] < segments.len() {
                        break;
                    }
                    indexes[position] = 0;
                    if position == 0 {
                        break;
                    }
                }
                if indexes.iter().all(|index| *index == 0) {
                    break;
                }
            }
        }
        assert!(checked > 2_000, "only {checked} paths generated");
    }
}
