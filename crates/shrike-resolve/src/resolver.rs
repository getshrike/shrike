use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Arc;

use oxc_resolver::{
    ResolveContext, ResolveOptions, TsConfig, TsconfigDiscovery, TsconfigOptions,
    TsconfigReferences,
};
use shrike_core::{EngineConfig, hash_json, normalize_relative};

use crate::config::{discover_tsconfigs, load_workspaces};
use crate::path::{normalize_path, parent_dir, split_package};
use crate::types::{PackageInfo, ResolvedSpecifier, Resolver};

/// Module extensions in probe order. TypeScript sources win over the
/// JavaScript files they compile to, matching `tsc` and bundler defaults.
const EXTENSIONS: &[&str] = &[
    ".ts", ".tsx", ".mts", ".cts", ".d.ts", ".d.mts", ".d.cts", ".js", ".jsx", ".mjs", ".cjs",
    ".json",
];

/// TypeScript ESM style: `./x.js` may refer to `./x.ts`. The original
/// extension stays last so an actual `.js` file still resolves.
const EXTENSION_ALIAS: &[(&str, &[&str])] = &[
    (".js", &[".ts", ".tsx", ".d.ts", ".js"]),
    (".jsx", &[".tsx", ".d.ts", ".jsx"]),
    (".mjs", &[".mts", ".d.mts", ".mjs"]),
    (".cjs", &[".cts", ".d.cts", ".cjs"]),
];

/// Export conditions Shrike selects. Implementation conditions come first;
/// `types` is deliberately absent so a package is mapped to the source that
/// runs, not to its declaration file.
const CONDITIONS: &[&str] = &["import", "require", "node", "default"];

/// Metro platform suffixes, in resolution order. A neutral import first tries
/// the platform-specific module, then `.native`, then the base module.
const METRO_PLATFORMS: &[&str] = &[
    "ios", "android", "windows", "web", "native", "macos", "default",
];

/// Insert a platform suffix before the source extension:
/// `Button.tsx` -> `Button.ios.tsx`, `Icon` -> `Icon.ios`.
fn platform_candidate(candidate: &str, platform: &str) -> String {
    let Some((stem, extension)) = candidate.rsplit_once('.') else {
        return format!("{candidate}.{platform}");
    };
    if stem.ends_with(".d")
        || !matches!(
            extension,
            "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "json"
        )
    {
        return candidate.to_string();
    }
    format!("{stem}.{platform}.{extension}")
}

/// Whether the specifier already names a platform variant. Metro resolves an
/// explicit `./Button.ios` exactly; only neutral specifiers fan out.
fn names_platform_variant(specifier: &str) -> bool {
    let file = specifier.rsplit('/').next().unwrap_or(specifier);
    let stem = file.rsplit_once('.').map_or(file, |(stem, extension)| {
        if matches!(
            extension,
            "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "json"
        ) {
            stem
        } else {
            file
        }
    });
    METRO_PLATFORMS
        .iter()
        .any(|platform| stem.ends_with(&format!(".{platform}")))
}

/// Remove a platform suffix from a resolved target so all variants of the same
/// base module share one lookup: `Button.ios.tsx` -> `Button.tsx`.
fn platform_base(target: &str) -> String {
    let Some((stem, extension)) = target.rsplit_once('.') else {
        return target.to_string();
    };
    for platform in METRO_PLATFORMS {
        if let Some(base) = stem.strip_suffix(&format!(".{platform}")) {
            return format!("{base}.{extension}");
        }
    }
    target.to_string()
}

fn resolve_options(root: &Path, config: &EngineConfig) -> ResolveOptions {
    // `tsconfig.json` is the conventional root config and the host default.
    // Auto discovery finds it for root files and lets nested workspace
    // packages pick up their own nearest config, so treat the conventional
    // name as Auto. Any other explicit path is pinned manually.
    let manual = config
        .tsconfig
        .as_deref()
        .filter(|path| !path.is_empty())
        .filter(|path| *path != "tsconfig.json" && *path != "./tsconfig.json");
    let tsconfig = match manual {
        Some(path) => TsconfigDiscovery::Manual(TsconfigOptions {
            config_file: root.join(path),
            references: TsconfigReferences::Auto,
        }),
        None => TsconfigDiscovery::Auto,
    };
    ResolveOptions {
        cwd: Some(root.to_path_buf()),
        tsconfig: Some(tsconfig),
        extensions: EXTENSIONS.iter().map(ToString::to_string).collect(),
        extension_alias: EXTENSION_ALIAS
            .iter()
            .map(|(extension, aliases)| {
                (
                    (*extension).to_string(),
                    aliases.iter().map(ToString::to_string).collect(),
                )
            })
            .collect(),
        condition_names: CONDITIONS.iter().map(ToString::to_string).collect(),
        exports_fields: vec![vec!["exports".to_string()]],
        imports_fields: vec![vec!["imports".to_string()]],
        main_fields: vec!["module".to_string(), "main".to_string()],
        // Follow symlinks so pnpm workspace links resolve to repository source
        // instead of a `node_modules` path.
        symlinks: true,
        node_path: false,
        ..ResolveOptions::default()
    }
}

impl Resolver {
    #[must_use]
    pub fn new(root: &Path, files: &[String], config: &EngineConfig) -> Self {
        // Canonicalize once so oxc_resolver's symlink-resolved paths line up
        // with the repository-relative analysis set. Fall back to the given
        // path for virtual roots (unit tests, in-memory callers).
        let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let mut sorted = files.to_vec();
        sorted.sort();
        sorted.dedup();
        let files_set: BTreeSet<String> = sorted.into_iter().collect();

        let packages = load_workspaces(&root, &files_set, config);
        let packages_list: Vec<PackageInfo> = packages.values().cloned().collect();
        let root_text = root.to_string_lossy().to_string();
        let tsconfigs: Vec<serde_json::Value> = discover_tsconfigs(&root)
            .into_iter()
            .map(|(path, text)| {
                // Hash contents without host-specific absolute roots or line
                // endings so two checkouts of the same repository share a
                // resolver hash.
                let text = text.replace("\r\n", "\n").replace('\r', "\n");
                let text = text.trim_start_matches('\u{feff}');
                serde_json::json!({
                    "path": path,
                    "content": text.replace(&root_text, "${root}"),
                })
            })
            .collect();
        let hash_input = serde_json::json!({
            "tsconfig": config.tsconfig,
            "extensions": EXTENSIONS,
            "extensionAlias": EXTENSION_ALIAS,
            "conditions": CONDITIONS,
            "tsconfigs": tsconfigs,
            "packages": packages_list,
        });
        let oxc = oxc_resolver::Resolver::new(resolve_options(&root, config));
        Self {
            root,
            files: files_set,
            packages,
            resolver_hash: hash_json(&hash_input),
            packages_list,
            oxc,
        }
    }

    #[must_use]
    pub fn package_for(&self, file: &str) -> Option<&PackageInfo> {
        self.packages
            .values()
            .filter(|package| {
                package.directory.is_empty()
                    || file == package.directory
                    || file.starts_with(&format!("{}/", package.directory))
            })
            .max_by_key(|package| package.directory.len())
    }

    #[must_use]
    pub fn packages(&self) -> &[PackageInfo] {
        &self.packages_list
    }

    /// Resolve one specifier from an importer. `target` is `None` for external
    /// packages and unresolved local specifiers; `external` distinguishes them.
    #[must_use]
    pub fn resolve(&self, importer: &str, specifier: &str) -> ResolvedSpecifier {
        if specifier.is_empty() {
            return self.unresolved(importer, specifier, "empty specifier");
        }
        if specifier.starts_with('/') {
            return self.resolve_root_relative(importer, specifier);
        }
        if specifier.starts_with('.') {
            return self.resolve_relative(importer, specifier);
        }
        if specifier.starts_with("@/") || specifier.starts_with("~/") {
            if let Some(resolved) = self.resolve_with_oxc(importer, specifier, "tsconfig-paths") {
                return resolved;
            }
            // Framework aliases: `@/x` and `~/x` map to `src/x` by convention
            // when no tsconfig maps them.
            let rest = &specifier[2..];
            let candidate = normalize_relative(&format!("src/{rest}"));
            if let Some(resolved) =
                self.resolve_lexical(importer, specifier, &candidate, "framework-alias", false)
            {
                return resolved;
            }
            return self.unresolved(importer, specifier, "alias not found");
        }
        if let Some((name, subpath)) = split_package(specifier)
            && let Some(package) = self.packages.get(&name)
        {
            return self.resolve_workspace_package(
                importer,
                specifier,
                subpath.as_deref(),
                package,
            );
        }
        // `#imports` and tsconfig path aliases can both map a bare specifier
        // to local source. Everything else is an external package.
        if let Some(resolved) = self.resolve_with_oxc(importer, specifier, "tsconfig-paths") {
            return resolved;
        }
        ResolvedSpecifier {
            importer: importer.to_string(),
            specifier: specifier.to_string(),
            target: None,
            alternatives: Vec::new(),
            external: true,
            reason: "external-package".to_string(),
        }
    }

    fn resolve_relative(&self, importer: &str, specifier: &str) -> ResolvedSpecifier {
        if let Some(resolved) = self.resolve_with_oxc(importer, specifier, "relative") {
            return resolved;
        }
        let candidate = normalize_relative(&format!("{}/{}", parent_dir(importer), specifier));
        if let Some(resolved) =
            self.resolve_lexical(importer, specifier, &candidate, "relative", false)
        {
            return resolved;
        }
        self.unresolved(importer, specifier, "relative path not found")
    }

    /// `/x` is repository-root relative in Shrike's analysis semantics, not an
    /// operating-system absolute path.
    fn resolve_root_relative(&self, importer: &str, specifier: &str) -> ResolvedSpecifier {
        let candidate = normalize_relative(specifier);
        if let Some(resolved) =
            self.resolve_lexical(importer, specifier, &candidate, "relative", false)
        {
            return resolved;
        }
        self.unresolved(importer, specifier, "relative path not found")
    }

    fn resolve_workspace_package(
        &self,
        importer: &str,
        specifier: &str,
        subpath: Option<&str>,
        package: &PackageInfo,
    ) -> ResolvedSpecifier {
        // oxc_resolver handles wildcard and nested conditional `exports`,
        // `imports`, and symlinked workspace sources.
        if let Some(resolved) = self.resolve_with_oxc(importer, specifier, "workspace-package") {
            return resolved;
        }
        let candidate = if let Some(subpath) = subpath {
            let exported = package
                .exports
                .get(&format!("./{subpath}"))
                .cloned()
                .unwrap_or_else(|| format!("{}/{}", package.directory, subpath));
            normalize_relative(&exported)
        } else if let Some(exported) = package.exports.get(".") {
            normalize_relative(exported)
        } else {
            package
                .entry
                .clone()
                .unwrap_or_else(|| normalize_relative(&format!("{}/index", package.directory)))
        };
        if let Some(resolved) = self.resolve_lexical(
            importer,
            specifier,
            &candidate,
            "workspace-package",
            package.metro,
        ) {
            return resolved;
        }
        // `exports` usually points at published build output, which is absent
        // from the analysis set. Map the specifier back to the conventional
        // source path instead of reporting a false unresolved edge.
        if let Some(subpath) = subpath {
            for directory in ["src", "source"] {
                let base =
                    normalize_relative(&format!("{}/{directory}/{subpath}", package.directory));
                if let Some(resolved) = self.resolve_lexical(
                    importer,
                    specifier,
                    &base,
                    "workspace-package-source",
                    package.metro,
                ) {
                    return resolved;
                }
            }
        } else if let Some(entry) = &package.entry
            && let Some(resolved) = self.resolve_lexical(
                importer,
                specifier,
                entry,
                "workspace-package-source",
                package.metro,
            )
        {
            return resolved;
        }
        self.unresolved(importer, specifier, "workspace package entry not found")
    }

    /// Ask oxc_resolver for a target and keep it only when it is a file in the
    /// analysis set. Package output, `node_modules`, and files outside
    /// `include` never become graph targets.
    fn resolve_with_oxc(
        &self,
        importer: &str,
        specifier: &str,
        reason: &str,
    ) -> Option<ResolvedSpecifier> {
        let resolution = if is_program_importer(importer) {
            self.oxc.resolve_file(self.root.join(importer), specifier)
        } else {
            // TypeScript's auto-discovery refuses importers it does not
            // compile (`.mdx`, `.vue`, `.svelte`, `.astro`, ...). Their
            // imports still follow the nearest tsconfig, so apply it
            // explicitly instead of dropping the alias map.
            let tsconfig = self.fallback_tsconfig(importer);
            let directory = self.root.join(parent_dir(importer));
            let mut context = ResolveContext::default();
            self.oxc
                .resolve_with_context(&directory, specifier, tsconfig.as_deref(), &mut context)
        };
        let resolution = match resolution {
            Ok(resolution) => resolution,
            Err(_) => return self.resolve_tsconfig_alias(importer, specifier, reason),
        };
        let target = self.analysis_path(resolution.path())?;
        Some(self.resolved(importer, specifier, target, reason, false))
    }

    /// Fallback for tsconfig `paths` targets written with Windows separators.
    /// `oxc_resolver` keeps the backslash as a literal character on Unix, so a
    /// config that works on Windows would otherwise fail there. Normalizing
    /// the already-resolved absolute targets keeps both platforms identical.
    fn resolve_tsconfig_alias(
        &self,
        importer: &str,
        specifier: &str,
        reason: &str,
    ) -> Option<ResolvedSpecifier> {
        if specifier.starts_with('.') || specifier.starts_with('/') {
            return None;
        }
        let tsconfig = self.tsconfig_for(importer)?;
        let paths = tsconfig.compiler_options.paths.as_ref()?;
        let mut best: Option<(usize, &str, &Vec<std::path::PathBuf>)> = None;
        for (pattern, targets) in paths {
            let wildcard = if pattern == specifier {
                ""
            } else {
                match match_tsconfig_pattern(pattern, specifier) {
                    Some(wildcard) => wildcard,
                    None => continue,
                }
            };
            let prefix_len = pattern
                .split_once('*')
                .map_or(pattern.len(), |(prefix, _)| prefix.len());
            if best
                .as_ref()
                .is_none_or(|(best_len, _, _)| prefix_len > *best_len)
            {
                best = Some((prefix_len, wildcard, targets));
            }
        }
        let (_, wildcard, targets) = best?;
        for target in targets {
            let expanded = target.to_string_lossy().replace('\\', "/");
            let expanded = expanded.replacen('*', wildcard, 1);
            let absolute = Path::new(&expanded);
            let Ok(relative) = absolute.strip_prefix(&self.root) else {
                continue;
            };
            let normalized = normalize_path(relative);
            if let Some(target) = self.probe(&normalized) {
                return Some(self.resolved(importer, specifier, target, reason, false));
            }
        }
        None
    }

    /// The tsconfig that governs imports from a file. TypeScript claims only
    /// files it compiles; other importers use the nearest config explicitly.
    fn tsconfig_for(&self, importer: &str) -> Option<Arc<TsConfig>> {
        if is_program_importer(importer) {
            self.oxc
                .find_tsconfig(self.root.join(importer))
                .ok()
                .flatten()
        } else {
            self.fallback_tsconfig(importer)
        }
    }

    /// Nearest `tsconfig.json` for an importer TypeScript does not compile.
    fn fallback_tsconfig(&self, importer: &str) -> Option<Arc<TsConfig>> {
        let mut directory = parent_dir(importer);
        loop {
            let candidate = if directory.is_empty() {
                self.root.join("tsconfig.json")
            } else {
                self.root.join(&directory).join("tsconfig.json")
            };
            if candidate.is_file() {
                return self.oxc.resolve_tsconfig(candidate).ok();
            }
            if directory.is_empty() {
                return None;
            }
            directory = parent_dir(&directory);
        }
    }

    fn analysis_path(&self, path: &Path) -> Option<String> {
        let relative = path.strip_prefix(&self.root).ok()?;
        let normalized = normalize_path(relative);
        if normalized.is_empty() || is_inside_node_modules(&normalized) {
            return None;
        }
        self.files.contains(&normalized).then_some(normalized)
    }

    fn resolve_lexical(
        &self,
        importer: &str,
        specifier: &str,
        candidate: &str,
        reason: &str,
        target_metro: bool,
    ) -> Option<ResolvedSpecifier> {
        if let Some(target) = self.probe(candidate) {
            return Some(self.resolved(importer, specifier, target, reason, target_metro));
        }
        if !target_metro && !self.uses_metro(importer) {
            return None;
        }
        for platform in METRO_PLATFORMS {
            let platform_file = platform_candidate(candidate, platform);
            if let Some(target) = self.probe(&platform_file) {
                return Some(self.resolved(importer, specifier, target, reason, target_metro));
            }
            // Metro also tries a directory index per platform, so an
            // extensionless import can load `Card/index.ios.tsx` when no base
            // `Card/index.tsx` exists.
            let platform_index = format!("{candidate}/index.{platform}");
            if let Some(target) = self.probe(&platform_index) {
                return Some(self.resolved(importer, specifier, target, reason, target_metro));
            }
        }
        None
    }

    fn uses_metro(&self, path: &str) -> bool {
        self.package_for(path).is_some_and(|package| package.metro)
    }

    fn resolved(
        &self,
        importer: &str,
        specifier: &str,
        target: String,
        reason: &str,
        target_metro: bool,
    ) -> ResolvedSpecifier {
        let metro = target_metro || self.uses_metro(importer) || self.uses_metro(&target);
        let alternatives = if !metro || names_platform_variant(specifier) {
            Vec::new()
        } else {
            self.platform_variants(&target)
        };
        ResolvedSpecifier {
            importer: importer.to_string(),
            specifier: specifier.to_string(),
            target: Some(target),
            alternatives,
            external: false,
            reason: reason.to_string(),
        }
    }

    fn platform_variants(&self, target: &str) -> Vec<String> {
        let base = platform_base(target);
        let mut variants = Vec::new();
        for platform in METRO_PLATFORMS {
            let candidate = platform_candidate(&base, platform);
            let Some(path) = self.probe(&candidate) else {
                continue;
            };
            if path != target && !variants.contains(&path) {
                variants.push(path);
            }
        }
        variants
    }

    fn unresolved(&self, importer: &str, specifier: &str, reason: &str) -> ResolvedSpecifier {
        ResolvedSpecifier {
            importer: importer.to_string(),
            specifier: specifier.to_string(),
            target: None,
            alternatives: Vec::new(),
            external: false,
            reason: reason.to_string(),
        }
    }

    fn probe(&self, candidate: &str) -> Option<String> {
        let candidate = normalize_relative(candidate);
        let candidate = candidate.trim_end_matches('/');
        if self.files.contains(candidate) {
            return Some(candidate.to_string());
        }
        for extension in ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json"] {
            let path = format!("{candidate}.{extension}");
            if self.files.contains(&path) {
                return Some(path);
            }
            let declaration = match extension {
                "ts" => Some(format!("{candidate}.d.ts")),
                "mts" => Some(format!("{candidate}.d.mts")),
                "cts" => Some(format!("{candidate}.d.cts")),
                _ => None,
            };
            if let Some(declaration) = declaration
                && self.files.contains(&declaration)
            {
                return Some(declaration);
            }
        }
        // TypeScript ESM style: `./x.js` refers to `./x.ts`.
        if let Some(stem) = candidate.strip_suffix(".js") {
            for extension in ["ts", "tsx", "d.ts"] {
                let path = format!("{stem}.{extension}");
                if self.files.contains(&path) {
                    return Some(path);
                }
            }
        }
        if let Some(stem) = candidate.strip_suffix(".mjs") {
            for extension in ["mts", "ts"] {
                let path = format!("{stem}.{extension}");
                if self.files.contains(&path) {
                    return Some(path);
                }
            }
        }
        for extension in ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json"] {
            let path = format!("{candidate}/index.{extension}");
            if self.files.contains(&path) {
                return Some(path);
            }
            let declaration = match extension {
                "ts" => Some(format!("{candidate}/index.d.ts")),
                "mts" => Some(format!("{candidate}/index.d.mts")),
                "cts" => Some(format!("{candidate}/index.d.cts")),
                _ => None,
            };
            if let Some(declaration) = declaration
                && self.files.contains(&declaration)
            {
                return Some(declaration);
            }
        }
        None
    }

    /// Expand a bundler glob pattern (`import.meta.glob`, `require.context`)
    /// to a repository-relative glob. Relative patterns move with the importer;
    /// `/x` is relative to the repository root; tsconfig aliases map through
    /// the owning config, and the common `@/`/`~/` source aliases map to their
    /// source directories.
    ///
    /// Returns `None` for a pattern that depends on an alias or resolver
    /// feature this resolver does not know, so callers can fail closed instead
    /// of guessing the match set.
    #[must_use]
    pub fn glob_pattern(&self, importer: &str, pattern: &str) -> Option<String> {
        if pattern.starts_with("./")
            || pattern.starts_with("../")
            || pattern == "."
            || pattern == ".."
        {
            return Some(normalize_relative(&format!(
                "{}/{}",
                parent_dir(importer),
                pattern
            )));
        }
        if let Some(rest) = pattern.strip_prefix('/') {
            return Some(normalize_relative(rest));
        }
        // A leading `**` is relative to the glob call's common base. The graph
        // anchors it separately, so keep it repository-relative here.
        if pattern.starts_with("**") {
            return Some(normalize_relative(pattern));
        }
        let tsconfig = self.tsconfig_for(importer);
        if let Some(tsconfig) = tsconfig {
            for candidate in tsconfig.resolve_path_alias_or_base_url(pattern) {
                let Ok(relative) = candidate.strip_prefix(&self.root) else {
                    continue;
                };
                let normalized = normalize_path(relative);
                if !normalized.is_empty() {
                    return Some(normalized);
                }
            }
        }
        for prefix in ["@/", "~/"] {
            if let Some(rest) = pattern.strip_prefix(prefix) {
                return Some(normalize_relative(&format!("src/{rest}")));
            }
        }
        None
    }

    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }
}

fn is_inside_node_modules(path: &str) -> bool {
    path == "node_modules" || path.starts_with("node_modules/") || path.contains("/node_modules/")
}

/// Match a tsconfig `paths` pattern against a specifier, returning the text
/// covered by the single supported wildcard.
fn match_tsconfig_pattern<'a>(pattern: &str, specifier: &'a str) -> Option<&'a str> {
    let (prefix, suffix) = pattern.split_once('*')?;
    if prefix.len() + suffix.len() > specifier.len() {
        return None;
    }
    specifier.strip_prefix(prefix)?.strip_suffix(suffix)
}

/// Files TypeScript includes in a program by extension. Other importers
/// (`.mdx`, `.vue`, `.svelte`, `.astro`, `.html`, ...) use the nearest
/// tsconfig's alias map but are not claimed by auto-discovery.
fn is_program_importer(path: &str) -> bool {
    let Some((_, extension)) = path.rsplit_once('.') else {
        return false;
    };
    matches!(
        extension,
        "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs"
    )
}
