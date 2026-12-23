use std::collections::{BTreeMap, BTreeSet};
use std::hash::{Hash, Hasher};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use oxc_resolver::{
    FileMetadata, FileSystem, ResolveContext, ResolveOptions, ResolverGeneric, TsConfig,
    TsconfigDiscovery, TsconfigOptions, TsconfigReferences,
};
use shrike_core::{EngineConfig, FxHasher, SourceTree, fast_map, hash_json, normalize_relative};

use crate::config::{discover_tsconfigs, load_workspaces};
use crate::path::{clean_path, normalize_path, parent_dir, split_package};
use crate::tsconfig::{ConfigDependency, drop_missing};
use crate::types::{
    BorrowedPair, CACHE_SHARDS, OwnedPair, PackageInfo, PairKey, ResolutionCache,
    ResolvedSpecifier, Resolver,
};

/// Module extensions in probe order. TypeScript sources win over JavaScript,
/// and runtime JavaScript wins over ambient `.d.ts` declaration files so a
/// JS module sitting beside a `.d.ts` file stays reachable.
const EXTENSIONS: &[&str] = &[
    ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".d.ts", ".d.mts", ".d.cts",
    ".json",
];

/// Source-shaped extensions. An existing build artifact with one of these
/// extensions is excluded source, not an unresolved import. Styles, images,
/// and JSON stay asset imports so the graph can report them as such.
const SOURCE_EXTENSIONS: &[&str] = &[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

fn is_source_module(path: &str) -> bool {
    SOURCE_EXTENSIONS
        .iter()
        .any(|extension| path.ends_with(extension))
}

/// An HTML document's root-relative URL starts at the site root that serves
/// it, not at the repository root.
fn is_html_document(path: &str) -> bool {
    path.ends_with(".html") || path.ends_with(".htm")
}

/// TypeScript ESM style: `./x.js` may refer to `./x.ts`. Real `.js` modules
/// still win over declaration-only `.d.ts` files.
const EXTENSION_ALIAS: &[(&str, &[&str])] = &[
    (".js", &[".ts", ".tsx", ".js", ".d.ts"]),
    (".jsx", &[".tsx", ".jsx", ".d.ts"]),
    (".mjs", &[".mts", ".mjs", ".d.mts"]),
    (".cjs", &[".cts", ".cjs", ".d.cts"]),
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

/// `oxc_resolver` filesystem backed by a commit tree.
///
/// Paths under the repository root are served exclusively from the tree, so a
/// file that did not exist at that commit cannot resolve. Paths outside the
/// root, and every path when no tree is set, use the operating system. The
/// tree never contains `node_modules`: a commit checkout made by
/// `git worktree add` does not have it either, and bare package specifiers are
/// classified as external without consulting the installed dependency tree.
///
/// Workspace packages are the exception. The repository declares them, so
/// `node_modules/<workspace package>` is served from the package's own
/// directory whether or not an install created the link. A shared
/// `@acme/tsconfig` package then resolves the same way in a commit tree, in a
/// checkout without dependencies, and in an installed checkout.
#[derive(Debug, Clone)]
pub(crate) struct OverlayFs {
    root: PathBuf,
    tree: Option<Arc<SourceTree>>,
    /// Workspace package name to repository-relative directory.
    packages: Arc<BTreeMap<String, String>>,
    /// Every config file read through the resolver, for the cache read set.
    config_reads: Arc<Mutex<BTreeSet<PathBuf>>>,
}

/// Where a path under the root `node_modules` leads.
enum WorkspaceLink {
    /// A file or directory inside a workspace package.
    Package(PathBuf),
    /// `node_modules` itself or a scope directory that holds such a package.
    Directory,
}

impl OverlayFs {
    pub(crate) fn new(root: PathBuf, tree: Option<Arc<SourceTree>>) -> Self {
        Self {
            root,
            tree,
            packages: Arc::default(),
            config_reads: Arc::default(),
        }
    }

    pub(crate) fn with_packages(mut self, packages: &BTreeMap<String, PackageInfo>) -> Self {
        self.packages = Arc::new(
            packages
                .values()
                .filter(|package| !package.directory.is_empty())
                .map(|package| (package.name.clone(), package.directory.clone()))
                .collect(),
        );
        self
    }

    fn workspace_link(&self, path: &Path) -> Option<WorkspaceLink> {
        if self.packages.is_empty() {
            return None;
        }
        let rest = path
            .strip_prefix(&self.root)
            .ok()?
            .strip_prefix("node_modules")
            .ok()?;
        let rest = normalize_path(rest);
        if rest.is_empty() {
            return Some(WorkspaceLink::Directory);
        }
        let Some((name, subpath)) = split_package(&rest) else {
            // A bare `@scope` directory.
            let prefix = format!("{rest}/");
            return self
                .packages
                .keys()
                .any(|name| name.starts_with(&prefix))
                .then_some(WorkspaceLink::Directory);
        };
        let directory = self.packages.get(&name)?;
        let mut target = self.root.join(directory);
        if let Some(subpath) = subpath {
            target.push(subpath);
        }
        Some(WorkspaceLink::Package(target))
    }

    /// Whether `path` is the link itself and not a file inside the package.
    fn is_package_link(&self, path: &Path) -> bool {
        path.strip_prefix(self.root.join("node_modules"))
            .is_ok_and(|rest| self.packages.contains_key(&normalize_path(rest)))
    }

    /// Paths whose appearance would change a missing dependency's outcome.
    fn dependency_probes(&self, config: &Path, dependency: &ConfigDependency) -> Vec<PathBuf> {
        let directory = config.parent().unwrap_or(&self.root);
        let specifier = dependency.specifier();
        if specifier.starts_with('.') || matches!(dependency, ConfigDependency::Reference(_)) {
            let target = clean_path(&directory.join(specifier));
            let mut with_extension = target.as_os_str().to_os_string();
            with_extension.push(".json");
            return vec![
                target.join("tsconfig.json"),
                PathBuf::from(with_extension),
                target,
            ];
        }
        let Some((package, _)) = split_package(specifier) else {
            return Vec::new();
        };
        directory
            .ancestors()
            .take_while(|ancestor| ancestor.starts_with(&self.root))
            .map(|ancestor| ancestor.join("node_modules").join(&package))
            .collect()
    }

    /// The config text without dependencies that do not exist in this view.
    fn readable_tsconfig(&self, path: &Path, text: String) -> String {
        match self.missing_tsconfig_dependencies(path, &text) {
            (std::borrow::Cow::Owned(text), _) => text,
            (std::borrow::Cow::Borrowed(_), _) => text,
        }
    }

    fn missing_tsconfig_dependencies<'a>(
        &self,
        path: &Path,
        text: &'a str,
    ) -> (std::borrow::Cow<'a, str>, Vec<ConfigDependency>) {
        let directory = path.parent().unwrap_or(&self.root);
        drop_missing(text, |dependency| {
            let specifier = dependency.specifier();
            let relative = match dependency {
                ConfigDependency::Reference(_) => true,
                ConfigDependency::Extends(_) => specifier.starts_with('.'),
            };
            if relative {
                return self.config_exists(&directory.join(specifier));
            }
            // Absolute paths and `#imports` keep the resolver's own handling.
            if specifier.starts_with(['/', '#']) || Path::new(specifier).is_absolute() {
                return true;
            }
            let Some((package, _)) = split_package(specifier) else {
                return true;
            };
            directory.ancestors().any(|ancestor| {
                self.metadata(&ancestor.join("node_modules").join(&package))
                    .is_ok()
            })
        })
    }

    fn config_exists(&self, path: &Path) -> bool {
        if let Ok(metadata) = self.metadata(path) {
            return metadata.is_file() || self.metadata(&path.join("tsconfig.json")).is_ok();
        }
        let mut with_extension = path.as_os_str().to_os_string();
        with_extension.push(".json");
        self.metadata(Path::new(&with_extension)).is_ok()
    }

    /// The tree and relative path for any path inside the root while a tree
    /// is active. Paths that do not exist at the commit are still intercepted,
    /// so filesystem reads cannot fall through to untracked working-tree
    /// files.
    fn tree_path(&self, path: &Path) -> Option<(&SourceTree, String)> {
        let tree = self.tree.as_deref()?;
        let path = clean_path(path);
        let relative = path.strip_prefix(&self.root).ok()?;
        let relative = relative.to_string_lossy().replace('\\', "/");
        Some((tree, normalize_relative(&relative)))
    }
}

fn not_found(path: &Path) -> io::Error {
    io::Error::new(io::ErrorKind::NotFound, path.display().to_string())
}

impl FileSystem for OverlayFs {
    fn new() -> Self {
        Self {
            root: PathBuf::new(),
            tree: None,
            packages: Arc::default(),
            config_reads: Arc::default(),
        }
    }

    fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
        if let Some(WorkspaceLink::Package(target)) = self.workspace_link(path) {
            return self.read(&target);
        }
        if let Some((tree, relative)) = self.tree_path(path) {
            return tree
                .read(&relative)
                .map(<[u8]>::to_vec)
                .ok_or_else(|| not_found(path));
        }
        std::fs::read(path)
    }

    /// `oxc_resolver` reads only tsconfig files through this method.
    fn read_to_string(&self, path: &Path) -> io::Result<String> {
        if let Some(WorkspaceLink::Package(target)) = self.workspace_link(path) {
            return self.read_to_string(&target);
        }
        let text = if let Some((tree, relative)) = self.tree_path(path) {
            tree.read_text(&relative)
                .map(str::to_string)
                .ok_or_else(|| not_found(path))?
        } else {
            std::fs::read_to_string(path)?
        };
        if let Ok(mut reads) = self.config_reads.lock() {
            reads.insert(clean_path(path));
        }
        Ok(self.readable_tsconfig(path, text))
    }

    fn metadata(&self, path: &Path) -> io::Result<FileMetadata> {
        match self.workspace_link(path) {
            Some(WorkspaceLink::Directory) => return Ok(FileMetadata::new(false, true, false)),
            Some(WorkspaceLink::Package(target)) => return self.metadata(&target),
            None => {}
        }
        if let Some((tree, relative)) = self.tree_path(path) {
            let is_file = tree.is_file(&relative);
            let is_dir = tree.is_dir(&relative);
            if is_file || is_dir {
                return Ok(FileMetadata::new(is_file, is_dir, false));
            }
            return Err(not_found(path));
        }
        std::fs::metadata(path).map(FileMetadata::from)
    }

    /// A workspace package is a link, as an install makes it, so the resolver
    /// anchors a config's `paths` at the package's real directory.
    fn symlink_metadata(&self, path: &Path) -> io::Result<FileMetadata> {
        let metadata = self.metadata(path)?;
        Ok(if self.is_package_link(path) {
            FileMetadata::new(false, false, true)
        } else {
            metadata
        })
    }

    fn read_link(&self, path: &Path) -> Result<PathBuf, oxc_resolver::ResolveError> {
        if self.is_package_link(path)
            && let Some(WorkspaceLink::Package(target)) = self.workspace_link(path)
        {
            return Ok(target);
        }
        if self.workspace_link(path).is_some() || self.tree_path(path).is_some() {
            return Err(oxc_resolver::ResolveError::from(not_found(path)));
        }
        std::fs::read_link(path).map_err(oxc_resolver::ResolveError::from)
    }

    fn canonicalize(&self, path: &Path) -> io::Result<PathBuf> {
        match self.workspace_link(path) {
            Some(WorkspaceLink::Directory) => return Ok(path.to_path_buf()),
            Some(WorkspaceLink::Package(target)) => return self.canonicalize(&target),
            None => {}
        }
        if let Some((tree, relative)) = self.tree_path(path) {
            if tree.is_file(&relative) || tree.is_dir(&relative) {
                return Ok(self.root.join(relative));
            }
            return Err(not_found(path));
        }
        std::fs::canonicalize(path)
    }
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
    /// Resolver over the current working tree.
    #[must_use]
    pub fn new(root: &Path, files: &[String], config: &EngineConfig) -> Self {
        Self::build(root, files, config, None, None)
    }

    /// Resolver over the current working tree using the configuration paths
    /// already collected by repository discovery.
    #[must_use]
    pub fn new_discovered(
        root: &Path,
        files: &[String],
        config: &EngineConfig,
        tsconfigs: &[String],
        manifests: &[String],
    ) -> Self {
        Self::build(root, files, config, None, Some((tsconfigs, manifests)))
    }

    /// Resolver over a commit tree. Configuration, manifests, and every
    /// resolved file come from the tree instead of the working directory.
    #[must_use]
    pub fn new_in_tree(
        root: &Path,
        files: &[String],
        config: &EngineConfig,
        tree: Arc<SourceTree>,
    ) -> Self {
        Self::build(root, files, config, Some(tree), None)
    }

    /// Resolver over a commit tree using the paths already collected by tree
    /// discovery.
    #[must_use]
    pub fn new_in_tree_discovered(
        root: &Path,
        files: &[String],
        config: &EngineConfig,
        tree: Arc<SourceTree>,
        tsconfigs: &[String],
        manifests: &[String],
    ) -> Self {
        Self::build(
            root,
            files,
            config,
            Some(tree),
            Some((tsconfigs, manifests)),
        )
    }

    fn build(
        root: &Path,
        files: &[String],
        config: &EngineConfig,
        tree: Option<Arc<SourceTree>>,
        discovered: Option<(&[String], &[String])>,
    ) -> Self {
        // Canonicalize once so oxc_resolver's symlink-resolved paths line up
        // with the repository-relative analysis set. Fall back to the given
        // path for virtual roots (unit tests, in-memory callers).
        let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let mut sorted = files.to_vec();
        sorted.sort();
        sorted.dedup();
        let files_set: BTreeSet<String> = sorted.into_iter().collect();

        let packages_list = load_workspaces(
            &root,
            &files_set,
            config,
            tree.as_deref(),
            discovered.map(|(_, manifests)| manifests),
        );
        // An import can only name a declared package, and the shallowest
        // declaration of a name wins: a self-reference must reach the real
        // package, not an example that copied its manifest.
        let mut packages: BTreeMap<String, PackageInfo> = BTreeMap::new();
        for package in &packages_list {
            if !package.is_unnamed() {
                packages
                    .entry(package.name.clone())
                    .or_insert_with(|| package.clone());
            }
        }
        let root_text = root.to_string_lossy().to_string();
        let raw_tsconfigs = discover_tsconfigs(
            &root,
            tree.as_deref(),
            discovered.map(|(tsconfigs, _)| tsconfigs),
        );
        let tsconfigs: Vec<serde_json::Value> = raw_tsconfigs
            .iter()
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
        let overlay = OverlayFs::new(root.clone(), tree.clone()).with_packages(&packages);
        let config_reads = Arc::clone(&overlay.config_reads);
        let mut missing_configs = Vec::new();
        let mut probes = BTreeSet::new();
        for (path, text) in &raw_tsconfigs {
            let config = root.join(path);
            let (_, missing) = overlay.missing_tsconfig_dependencies(&config, text);
            for dependency in &missing {
                probes.extend(overlay.dependency_probes(&config, dependency));
            }
            missing_configs.extend(
                missing
                    .iter()
                    .map(|dependency| (path.clone(), dependency.specifier().to_string())),
            );
        }
        let oxc = ResolverGeneric::new_with_file_system(overlay, resolve_options(&root, config));
        let configured_tsconfig = config
            .tsconfig
            .as_deref()
            .map(normalize_relative)
            .unwrap_or_default();
        let mut path_tsconfigs: Vec<(String, Arc<TsConfig>)> = raw_tsconfigs
            .iter()
            .filter_map(|(path, _)| {
                let name = path.rsplit('/').next().unwrap_or(path);
                let eligible = name == "tsconfig.json"
                    || name == "jsconfig.json"
                    || path == "tsconfig.base.json"
                    || (!configured_tsconfig.is_empty() && path == &configured_tsconfig);
                if !eligible {
                    return None;
                }
                let resolved = oxc.resolve_tsconfig(root.join(path)).ok()?;
                resolved
                    .compiler_options
                    .paths
                    .as_ref()
                    .filter(|paths| !paths.is_empty())?;
                Some((parent_dir(path), resolved))
            })
            .collect();
        path_tsconfigs.sort_by(|left, right| {
            right
                .0
                .len()
                .cmp(&left.0.len())
                .then_with(|| left.0.cmp(&right.0))
        });
        // Bases that are not named like a tsconfig, or live in
        // `node_modules`, are not in `raw_tsconfigs`. Hash what the resolver
        // actually read. A path outside the root is host-specific, so only its
        // file name takes part.
        let known: BTreeSet<&str> = raw_tsconfigs
            .iter()
            .map(|(path, _)| path.as_str())
            .collect();
        let mut external_configs = Vec::new();
        for path in config_reads
            .lock()
            .map(|reads| reads.clone())
            .unwrap_or_default()
        {
            let name = match path.strip_prefix(&root) {
                Ok(relative) => normalize_path(relative),
                Err(_) => path
                    .file_name()
                    .map(|name| name.to_string_lossy().to_string())
                    .unwrap_or_default(),
            };
            if known.contains(name.as_str()) {
                continue;
            }
            let text = match (&tree, path.starts_with(&root)) {
                (Some(tree), true) => tree.read_text(&name).map(ToString::to_string),
                _ => std::fs::read_to_string(&path).ok(),
            };
            external_configs.push((name, shrike_core::content_hash(&text.unwrap_or_default())));
            probes.insert(path);
        }
        let hash_input = serde_json::json!({
            "tsconfig": config.tsconfig,
            "extensions": EXTENSIONS,
            "extensionAlias": EXTENSION_ALIAS,
            "conditions": CONDITIONS,
            "tsconfigs": tsconfigs,
            "packages": packages_list,
            // An installed base can change the effective options.
            "missingConfigs": missing_configs,
            "externalConfigs": external_configs,
        });
        let mut packages_by_dir = fast_map();
        for (idx, pkg) in packages_list.iter().enumerate() {
            packages_by_dir.insert(pkg.directory.clone(), idx);
        }
        Self {
            root,
            files: files_set,
            packages,
            packages_by_dir,
            resolver_hash: hash_json(&hash_input),
            packages_list,
            tree,
            oxc,
            path_tsconfigs,
            missing_configs,
            config_probes: probes
                .into_iter()
                .map(|path| path.to_string_lossy().replace('\\', "/"))
                .collect(),
            cache: ResolutionCache::new(),
        }
    }

    /// `(tsconfig, specifier)` for every `extends` target or project reference
    /// that does not exist in the analyzed view. Options from those configs do
    /// not take part in resolution.
    #[must_use]
    pub fn missing_configs(&self) -> &[(String, String)] {
        &self.missing_configs
    }

    /// Absolute paths, beyond the discovered configs and manifests, whose
    /// content or existence decided `resolver_hash`. A cached hash is valid
    /// only while these are unchanged.
    #[must_use]
    pub fn config_probes(&self) -> &[String] {
        &self.config_probes
    }

    /// Read a repository-relative file from the commit tree or working tree.
    #[must_use]
    pub fn source_text(&self, relative: &str) -> Option<String> {
        debug_assert!(
            self.files.contains(relative) || crate::inputs::is_auxiliary_input(relative),
            "{relative} is read during analysis but is not a cache input"
        );
        if let Some(tree) = &self.tree {
            return tree.read_text(relative).map(ToString::to_string);
        }
        std::fs::read_to_string(self.root.join(relative)).ok()
    }

    /// Whether a repository-relative file exists in the analyzed view.
    #[must_use]
    pub fn has_file(&self, relative: &str) -> bool {
        if let Some(tree) = &self.tree {
            return tree.is_file(relative);
        }
        self.root.join(relative).is_file()
    }

    /// Files directly inside a repository-relative directory, sorted. Commit
    /// views read the tree; working trees list the directory. This reaches
    /// metadata that discovery does not parse as a module, such as the GitHub
    /// Actions workflows that name script entries.
    #[must_use]
    pub fn directory_files(&self, directory: &str) -> Vec<String> {
        let directory = directory.trim_end_matches('/');
        if let Some(tree) = &self.tree {
            let prefix = format!("{directory}/");
            return tree
                .paths()
                .filter(|path| {
                    path.strip_prefix(&prefix)
                        .is_some_and(|rest| !rest.contains('/'))
                })
                .map(ToString::to_string)
                .collect();
        }
        let Ok(entries) = std::fs::read_dir(self.root.join(directory)) else {
            return Vec::new();
        };
        let mut files: Vec<String> = entries
            .filter_map(Result::ok)
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
            .map(|entry| format!("{directory}/{}", entry.file_name().to_string_lossy()))
            .collect();
        files.sort();
        files
    }

    /// The analyzed commit tree, when this resolver is not reading the
    /// working directory.
    #[must_use]
    pub fn tree(&self) -> Option<&SourceTree> {
        self.tree.as_deref()
    }

    #[must_use]
    pub fn package_for(&self, file: &str) -> Option<&PackageInfo> {
        if self.packages_list.is_empty() {
            return None;
        }
        if self.packages_list.len() == 1 {
            let pkg = &self.packages_list[0];
            return dir_contains(&pkg.directory, file).then_some(pkg);
        }
        if let Some(&idx) = self.packages_by_dir.get(file) {
            return Some(&self.packages_list[idx]);
        }
        let mut dir = file;
        while let Some((parent, _)) = dir.rsplit_once('/') {
            if let Some(&idx) = self.packages_by_dir.get(parent) {
                return Some(&self.packages_list[idx]);
            }
            dir = parent;
        }
        self.packages_by_dir
            .get("")
            .map(|&idx| &self.packages_list[idx])
    }

    #[must_use]
    pub fn packages(&self) -> &[PackageInfo] {
        &self.packages_list
    }

    /// Resolve one specifier from an importer, returning an immutable shared
    /// entry from the resolution cache.
    #[must_use]
    pub fn resolve_shared(&self, importer: &str, specifier: &str) -> Arc<ResolvedSpecifier> {
        let mut hasher = FxHasher::default();
        importer.hash(&mut hasher);
        specifier.hash(&mut hasher);
        let shard = (hasher.finish() as usize) & (CACHE_SHARDS - 1);
        let borrowed = BorrowedPair(importer, specifier);
        if let Ok(guard) = self.cache.shards[shard].lock()
            && let Some(cached) = guard.get(&borrowed as &dyn PairKey)
        {
            return Arc::clone(cached);
        }
        let resolved = Arc::new(self.resolve_uncached(importer, specifier));
        if let Ok(mut guard) = self.cache.shards[shard].lock() {
            let entry = guard
                .entry(OwnedPair(importer.to_string(), specifier.to_string()))
                .or_insert_with(|| Arc::clone(&resolved));
            return Arc::clone(entry);
        }
        resolved
    }

    /// Resolve one specifier from an importer. `target` is `None` for external
    /// packages and unresolved local specifiers; `external` distinguishes them.
    #[must_use]
    pub fn resolve(&self, importer: &str, specifier: &str) -> ResolvedSpecifier {
        (*self.resolve_shared(importer, specifier)).clone()
    }

    fn resolve_uncached(&self, importer: &str, specifier: &str) -> ResolvedSpecifier {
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
        // An import into generated output names a real file that analysis
        // intentionally excludes. It is not an unresolved import.
        if self.excluded_target(&candidate).is_some() {
            return self.excluded(importer, specifier);
        }
        self.unresolved(importer, specifier, "relative path not found")
    }

    /// `/x` is repository-root relative in Shrike's analysis semantics, not an
    /// operating-system absolute path. For an HTML document the browser starts
    /// at the site root, so a document in a nested package first resolves
    /// against that package and then falls back to the repository root.
    fn resolve_root_relative(&self, importer: &str, specifier: &str) -> ResolvedSpecifier {
        if is_html_document(importer)
            && let Some(package) = self.package_for(importer)
            && !package.directory.is_empty()
        {
            let candidate = normalize_relative(&format!(
                "{}/{}",
                package.directory,
                specifier.trim_start_matches('/')
            ));
            if let Some(resolved) =
                self.resolve_lexical(importer, specifier, &candidate, "relative", false)
            {
                return resolved;
            }
            if self.excluded_target(&candidate).is_some() {
                return self.excluded(importer, specifier);
            }
        }
        let candidate = normalize_relative(specifier);
        if let Some(resolved) =
            self.resolve_lexical(importer, specifier, &candidate, "relative", false)
        {
            return resolved;
        }
        if self.excluded_target(&candidate).is_some() {
            return self.excluded(importer, specifier);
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
            let candidates = [
                format!("src/{subpath}"),
                format!("source/{subpath}"),
                format!("{subpath}/src/index"),
                format!("{subpath}/source/index"),
                format!("{subpath}/index"),
            ];
            for candidate in candidates {
                let base = if package.directory.is_empty() {
                    normalize_relative(&candidate)
                } else {
                    normalize_relative(&format!("{}/{candidate}", package.directory))
                };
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
        // A published export may point at build output that exists in the
        // repository but is excluded from analysis. The file is real, so the
        // import is external rather than unresolved.
        if self.excluded_target(&candidate).is_some() {
            return self.excluded(importer, specifier);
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

    /// Fallback for tsconfig `paths` targets across the nearest owning config
    /// and ancestor workspace configs (and normalizing Windows separators).
    fn resolve_tsconfig_alias(
        &self,
        importer: &str,
        specifier: &str,
        reason: &str,
    ) -> Option<ResolvedSpecifier> {
        if specifier.starts_with('.') || specifier.starts_with('/') {
            return None;
        }
        if let Some(tsconfig) = self.tsconfig_for(importer)
            && let Some(resolved) =
                self.resolve_paths_in_tsconfig(importer, specifier, reason, &tsconfig)
        {
            return Some(resolved);
        }
        for (directory, tsconfig) in &self.path_tsconfigs {
            if !dir_contains(directory, importer) {
                continue;
            }
            if let Some(resolved) =
                self.resolve_paths_in_tsconfig(importer, specifier, reason, tsconfig)
            {
                return Some(resolved);
            }
        }
        None
    }

    fn resolve_paths_in_tsconfig(
        &self,
        importer: &str,
        specifier: &str,
        reason: &str,
        tsconfig: &TsConfig,
    ) -> Option<ResolvedSpecifier> {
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
            let relative = if directory.is_empty() {
                "tsconfig.json".to_string()
            } else {
                format!("{directory}/tsconfig.json")
            };
            if self.has_file(&relative) {
                return self.oxc.resolve_tsconfig(self.root.join(relative)).ok();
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
        self.probe_with(candidate, |path| self.files.contains(path))
    }

    /// Probe a candidate path with an acceptance predicate. `probe` accepts
    /// analyzed files; `excluded_target` accepts files that exist in the
    /// repository view but were pruned from analysis.
    fn probe_with(&self, candidate: &str, accept: impl Fn(&str) -> bool) -> Option<String> {
        let candidate = normalize_relative(candidate);
        let candidate = candidate.trim_end_matches('/');
        if accept(candidate) {
            return Some(candidate.to_string());
        }
        for extension in ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json"] {
            let path = format!("{candidate}.{extension}");
            if accept(&path) {
                return Some(path);
            }
        }
        for declaration in ["d.ts", "d.mts", "d.cts"] {
            let path = format!("{candidate}.{declaration}");
            if accept(&path) {
                return Some(path);
            }
        }
        // TypeScript ESM style: `./x.js` refers to `./x.ts`. The lexical
        // fallback applies the same extension-alias table as the oxc path
        // for every row (`.js`, `.jsx`, `.mjs`, `.cjs`); the exact
        // candidate already ran above, so the self-extension entries are
        // harmless rechecks.
        for (suffix, extensions) in EXTENSION_ALIAS {
            if let Some(stem) = candidate.strip_suffix(suffix) {
                for extension in *extensions {
                    let path = format!("{stem}{extension}");
                    if accept(&path) {
                        return Some(path);
                    }
                }
            }
        }
        for extension in ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json"] {
            let path = format!("{candidate}/index.{extension}");
            if accept(&path) {
                return Some(path);
            }
        }
        for declaration in ["d.ts", "d.mts", "d.cts"] {
            let path = format!("{candidate}/index.{declaration}");
            if accept(&path) {
                return Some(path);
            }
        }
        None
    }

    /// An existing file that was excluded from the analysis set. Relative
    /// imports into generated output name real files; they are not unresolved.
    fn excluded_target(&self, candidate: &str) -> Option<String> {
        self.probe_with(candidate, |path| {
            is_source_module(path) && self.has_file(path)
        })
    }

    fn excluded(&self, importer: &str, specifier: &str) -> ResolvedSpecifier {
        ResolvedSpecifier {
            importer: importer.to_string(),
            specifier: specifier.to_string(),
            target: None,
            alternatives: Vec::new(),
            external: true,
            reason: "excluded-file".to_string(),
        }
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
        if let Some(tsconfig) = self.tsconfig_for(importer)
            && let Some(resolved) = self.glob_from_tsconfig(pattern, &tsconfig)
        {
            return Some(resolved);
        }
        for (directory, tsconfig) in &self.path_tsconfigs {
            if !dir_contains(directory, importer) {
                continue;
            }
            if let Some(resolved) = self.glob_from_tsconfig(pattern, tsconfig) {
                return Some(resolved);
            }
        }
        for prefix in ["@/", "~/"] {
            if let Some(rest) = pattern.strip_prefix(prefix) {
                return Some(normalize_relative(&format!("src/{rest}")));
            }
        }
        None
    }

    fn glob_from_tsconfig(&self, pattern: &str, tsconfig: &TsConfig) -> Option<String> {
        for candidate in tsconfig.resolve_path_alias_or_base_url(pattern) {
            let Ok(relative) = candidate.strip_prefix(&self.root) else {
                continue;
            };
            let normalized = normalize_path(relative);
            if !normalized.is_empty() {
                return Some(normalized);
            }
        }
        None
    }

    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }
}

fn dir_contains(directory: &str, path: &str) -> bool {
    directory.is_empty()
        || path == directory
        || (path.starts_with(directory) && path.as_bytes().get(directory.len()) == Some(&b'/'))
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

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use shrike_core::SourceTree;

    use super::*;

    #[test]
    fn overlay_hides_untracked_files_under_the_root() {
        let temp = tempfile::tempdir().expect("tempdir");
        let root = temp.path().to_path_buf();
        std::fs::write(root.join("tracked.ts"), "tracked").expect("tracked");
        std::fs::write(root.join("untracked.ts"), "untracked").expect("untracked");
        let tree = Arc::new(SourceTree::new([(
            "tracked.ts".to_string(),
            b"tracked".to_vec(),
        )]));
        let overlay = OverlayFs::new(root.clone(), Some(tree));

        assert_eq!(
            overlay
                .read_to_string(&root.join("tracked.ts"))
                .expect("tracked file"),
            "tracked"
        );
        let error = overlay
            .read_to_string(&root.join("untracked.ts"))
            .expect_err("untracked file must not be readable");
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
        assert!(overlay.metadata(&root.join("untracked.ts")).is_err());
        assert!(overlay.canonicalize(&root.join("untracked.ts")).is_err());
    }
}
