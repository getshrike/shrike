use std::sync::Arc;

use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use rayon::prelude::*;
use shrike_core::{
    Diagnostic, FastMap, FastSet, Span, fast_map, fast_map_with_capacity, fast_set,
    module_symbol_key, normalize_relative,
};
use shrike_syntax::{DynamicKind, DynamicRecord, DynamicSpecifier, FileSummary, ParseStatus};

use super::Builder;
use crate::builder::support::{edge, parent_dir};
use crate::types::{EdgeRecord, ModuleRecord, SymbolRecord, UnknownRecord};

/// Per-file output of import resolution. Files are processed in parallel and
/// appended in file order, so the resulting snapshot matches the sequential
/// pass exactly.
struct FileImports {
    edges: Vec<EdgeRecord>,
    diagnostics: Vec<Diagnostic>,
    unknowns: Vec<UnknownRecord>,
    module: ModuleRecord,
    imports: FastMap<String, (String, String)>,
    namespaces: FastMap<String, Vec<String>>,
}

/// Dynamic edges keep the module live; workers use their own edge kind so a
/// witness path and delta trigger explain why a file that is not imported is
/// still reachable.
fn dynamic_edge_kind(record: &DynamicRecord) -> &'static str {
    if record.kind == DynamicKind::Worker {
        "worker"
    } else {
        "dynamic"
    }
}

/// Worker and worklet loads take a URL, not a bundler module specifier. An
/// absolute or scheme URL points at a runtime asset (for example
/// `navigator.serviceWorker.register("/sw.js")`); it cannot expose another
/// analyzed module, so it must not widen the repository.
fn is_runtime_worker_url(specifier: &str) -> bool {
    specifier.starts_with('/') || is_scheme_specifier(specifier)
}

/// True when a static import executes nothing at runtime: `import type ...`,
/// or a named import whose every binding is marked `type`
/// (`import { type A } from ...`). A side-effect or empty-binding import still
/// loads the module and stays actionable when it cannot resolve.
fn import_is_type_only(import: &shrike_syntax::ImportRecord) -> bool {
    import.type_only
        || (!import.bindings.is_empty() && import.bindings.iter().all(|binding| binding.type_only))
}

fn is_scheme_specifier(specifier: &str) -> bool {
    specifier.starts_with("http://")
        || specifier.starts_with("https://")
        || specifier.starts_with("data:")
        || specifier.starts_with("blob:")
        || specifier.starts_with("node:")
        || specifier.starts_with("virtual:")
}

/// Imports the TypeScript graph does not analyze: bundler assets, framework
/// component formats with their own compilers, and generated output that only
/// exists after a build. These are informational, never actionable.
fn is_non_source_specifier(specifier: &str) -> bool {
    const EXTENSIONS: &[&str] = &[
        ".css", ".scss", ".sass", ".less", ".styl", ".svg", ".png", ".jpg", ".jpeg", ".gif",
        ".webp", ".avif", ".ico", ".bmp", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp4",
        ".webm", ".mp3", ".wav", ".pdf", ".wasm", ".json", ".yaml", ".yml", ".toml", ".graphql",
        ".gql", ".html", ".htm", ".txt",
    ];
    // Bundler suffixes (`?url`, `?raw`, `#fragment`) do not change the file.
    let path = specifier.split(['?', '#']).next().unwrap_or(specifier);
    const GENERATED: &[&str] = &[
        ".next/",
        ".nuxt/",
        ".svelte-kit/",
        ".astro/",
        ".output/",
        ".vercel/",
    ];
    if GENERATED.iter().any(|directory| path.contains(directory)) {
        return true;
    }
    EXTENSIONS.iter().any(|extension| path.ends_with(extension))
}

impl<'a> Builder<'a> {
    pub(super) fn resolve_imports(&mut self) {
        let summaries = Arc::clone(&self.summaries);
        // Resolution only reads exports, imports and the resolver, so files
        // can be processed in parallel. Results are collected in file order
        // and appended in that order, keeping the snapshot identical to the
        // sequential implementation.
        let mut symbols_by_file: FastMap<&str, Vec<&SymbolRecord>> = fast_map();
        for summary in summaries
            .iter()
            .filter(|summary| !summary.dynamic.is_empty())
        {
            symbols_by_file.insert(&summary.path, Vec::new());
        }
        if !symbols_by_file.is_empty() {
            for symbol in &self.symbols {
                if let Some(symbols) = symbols_by_file.get_mut(symbol.file.as_str()) {
                    symbols.push(symbol);
                }
            }
        }
        let files: Vec<FileImports> = summaries
            .par_iter()
            .filter(|summary| summary.parse_status == ParseStatus::Ok)
            .map(|summary| {
                let symbols = symbols_by_file
                    .get(summary.path.as_str())
                    .map_or(&[][..], Vec::as_slice);
                self.collect_file_imports(summary, symbols)
            })
            .collect();
        let mut imports = fast_map_with_capacity(files.len());
        let mut namespaces = fast_map();
        for file in files {
            self.edges.extend(file.edges);
            self.diagnostics.extend(file.diagnostics);
            self.unknowns.extend(file.unknowns);
            if !file.imports.is_empty() {
                imports.insert(file.module.path.clone(), file.imports);
            }
            if !file.namespaces.is_empty() {
                namespaces.insert(file.module.path.clone(), file.namespaces);
            }
            self.modules.push(file.module);
        }
        self.imports = imports;
        self.namespaces = namespaces;
    }

    /// `file_symbols` are the symbols of this file. They are needed only for a
    /// file with dynamic records and are empty otherwise.
    fn collect_file_imports(
        &self,
        summary: &FileSummary,
        file_symbols: &[&SymbolRecord],
    ) -> FileImports {
        let mut edges = Vec::new();
        let mut diagnostics = Vec::new();
        let mut unknowns = Vec::new();
        let mut module_imports = fast_map();
        let mut module_namespaces = fast_map();
        let mut specifiers = Vec::new();
        let mut resolved = Vec::new();
        let mut unresolved = Vec::new();
        let mut external = Vec::new();
        for import in &summary.imports {
            specifiers.push(import.source.clone());
            let resolution = self.resolver.resolve_shared(&summary.path, &import.source);
            // Assets have no parsed symbols. Keep package evidence, but do not
            // create an edge to a module node that cannot exist in the graph.
            // Framework components are source: their script or frontmatter is
            // parsed, and a template-only component still has a module node.
            if is_non_source_specifier(&import.source) {
                if resolution.external {
                    external.push(import.source.clone());
                } else if resolution.target.is_none() {
                    diagnostics.push(
                        Diagnostic::info(
                            shrike_core::DiagnosticCategory::AssetImport,
                            false,
                            "asset_import",
                            format!("`{}` is not analyzed as source", import.source),
                        )
                        .in_file(&summary.path)
                        .at(import.span),
                    );
                }
                continue;
            }
            let targets: Vec<&String> = resolution.targets().collect();
            if let Some(primary) = targets.first() {
                // A platform-specific specifier can resolve to several files
                // at once (`.ios.tsx`, `.android.tsx`, `.native.tsx`) and the
                // importer cannot say which one a runtime will load. Keep each
                // variant's export live from the module; a single target is
                // credited only by the symbols that actually reference the
                // binding. A framework component's template and a Markdown
                // body are opaque, so any imported binding can be rendered
                // there and is credited the same conservative way.
                let ambiguous = targets.len() > 1
                    || summary.module_kind == "mdx"
                    || shrike_core::is_component_file(&summary.path);
                for target in &targets {
                    resolved.push((*target).clone());
                    let target_module = module_symbol_key(target);
                    edges.push(edge(
                        &module_symbol_key(&summary.path),
                        &target_module,
                        "import",
                        "certain",
                        &summary.path,
                        import.span,
                    ));
                    for binding in &import.bindings {
                        match binding.kind {
                            shrike_syntax::BindingKind::Namespace => {
                                let locals = module_namespaces
                                    .entry(binding.local.clone())
                                    .or_insert_with(Vec::new);
                                if !locals.iter().any(|local| local == *target) {
                                    locals.push((*target).clone());
                                }
                            }
                            _ => {
                                let target_symbol = self.resolve_export(target, &binding.imported);
                                if let Some(target_symbol) = target_symbol {
                                    if *target == *primary {
                                        module_imports.insert(
                                            binding.local.clone(),
                                            ((*target).clone(), binding.imported.clone()),
                                        );
                                    }
                                    if ambiguous {
                                        edges.push(edge(
                                            &module_symbol_key(&summary.path),
                                            &target_symbol,
                                            "import",
                                            if binding.type_only { "type" } else { "certain" },
                                            &summary.path,
                                            binding.span,
                                        ));
                                    }
                                }
                            }
                        }
                    }
                }
            } else if !resolution.external {
                unresolved.push(import.source.clone());
                // Type-only imports are erased before execution, so a missing
                // target is a TypeScript error, not an unresolved runtime
                // edge. Keep the specifier as unresolved evidence without an
                // actionable warning; a value import stays a real diagnostic.
                // `import { type A }` erases exactly like `import type { A }`.
                if !import_is_type_only(import) {
                    diagnostics.push(
                        Diagnostic::warning(
                            shrike_core::DiagnosticCategory::UnresolvedImport,
                            true,
                            "unresolved_import",
                            format!("cannot resolve `{}`", import.source),
                        )
                        .in_file(&summary.path)
                        .at(import.span),
                    );
                }
            } else {
                external.push(import.source.clone());
            }
        }
        let mut type_refs = summary.type_refs.clone();
        {
            let mut record_reexport_source = |source: &str, span: Span, type_only: bool| {
                if type_only {
                    if !type_refs.iter().any(|existing| existing == source) {
                        type_refs.push(source.to_string());
                    }
                    return;
                }
                if !specifiers.iter().any(|existing| existing == source) {
                    specifiers.push(source.to_string());
                }
                let resolution = self.resolver.resolve_shared(&summary.path, source);
                if is_non_source_specifier(source) {
                    if resolution.external {
                        if !external.iter().any(|existing| existing == source) {
                            external.push(source.to_string());
                        }
                    } else if resolution.target.is_none() {
                        diagnostics.push(
                            Diagnostic::info(
                                shrike_core::DiagnosticCategory::AssetImport,
                                false,
                                "asset_import",
                                format!("`{source}` is not analyzed as source"),
                            )
                            .in_file(&summary.path)
                            .at(span),
                        );
                    }
                    return;
                }
                let targets: Vec<String> = resolution.targets().cloned().collect();
                if !targets.is_empty() {
                    for target in &targets {
                        if !resolved.iter().any(|existing| existing == target) {
                            resolved.push(target.clone());
                            edges.push(edge(
                                &module_symbol_key(&summary.path),
                                &module_symbol_key(target),
                                "re-export",
                                "certain",
                                &summary.path,
                                span,
                            ));
                        }
                    }
                } else if resolution.external {
                    if !external.iter().any(|existing| existing == source) {
                        external.push(source.to_string());
                    }
                } else {
                    if !unresolved.iter().any(|existing| existing == source) {
                        unresolved.push(source.to_string());
                    }
                    diagnostics.push(
                        Diagnostic::warning(
                            shrike_core::DiagnosticCategory::UnresolvedImport,
                            true,
                            "unresolved_import",
                            format!("cannot resolve `{source}`"),
                        )
                        .in_file(&summary.path)
                        .at(span),
                    );
                }
            };
            for re_export in &summary.re_exports {
                record_reexport_source(&re_export.source, re_export.span, re_export.type_only);
            }
            for export_all in &summary.export_alls {
                record_reexport_source(&export_all.source, export_all.span, export_all.type_only);
            }
        }

        // Attribute dynamic edges to the declaration that contains the
        // `import()` call, not the module symbol: reachability expands from
        // live symbols, and a file's `__module__` symbol is live only for
        // entry modules — sourcing from it made every dynamically imported
        // export look dead even when a live loader function used it.
        // A record without a position belongs to the module: byte 0 is not
        // evidence that the first declaration contains it. A `require`, worker,
        // glob, or computed import in a variable initializer runs when the
        // module is evaluated, so it does not depend on whether that variable
        // is read.
        let enclosing_key = |dynamic: &DynamicRecord| -> String {
            let span = &dynamic.span;
            if span.line == 0 {
                return module_symbol_key(&summary.path);
            }
            let literal_import = dynamic.kind == DynamicKind::Import
                && matches!(dynamic.specifier, DynamicSpecifier::Literal(_));
            file_symbols
                .iter()
                .filter(|symbol| {
                    !symbol.key.ends_with("#__module__")
                        && symbol.span.start <= span.start
                        && span.end <= symbol.span.end
                })
                .min_by_key(|symbol| symbol.span.end.saturating_sub(symbol.span.start))
                .filter(|symbol| literal_import || symbol.kind != "variable")
                .map_or_else(
                    || module_symbol_key(&summary.path),
                    |symbol| symbol.key.clone(),
                )
        };
        for dynamic in &summary.dynamic {
            let source_key = enclosing_key(dynamic);
            match &dynamic.specifier {
                DynamicSpecifier::Literal(specifier) => {
                    specifiers.push(specifier.clone());
                    if dynamic.kind == DynamicKind::Worker && is_runtime_worker_url(specifier) {
                        // A runtime URL is not a package import. A
                        // root-relative URL can still name an analyzed
                        // served file (`register("/sw.js")` loads
                        // `public/sw.js`); an exact served-file match is a
                        // worker edge, and every other URL keeps the
                        // historical no-edge behavior without widening.
                        if let Some(target) = self.served_asset_target(&summary.path, specifier) {
                            edges.push(edge(
                                &source_key,
                                &module_symbol_key(&target),
                                dynamic_edge_kind(dynamic),
                                "certain",
                                &summary.path,
                                dynamic.span,
                            ));
                            self.link_dynamic_exports(
                                &summary.path,
                                &source_key,
                                &target,
                                dynamic,
                                &mut edges,
                            );
                        }
                        continue;
                    }
                    let resolution = self.resolver.resolve_shared(&summary.path, specifier);
                    if is_non_source_specifier(specifier) {
                        if resolution.external {
                            external.push(specifier.clone());
                        }
                        continue;
                    }
                    let targets: Vec<String> = resolution.targets().cloned().collect();
                    if !targets.is_empty() {
                        for target in &targets {
                            edges.push(edge(
                                &source_key,
                                &module_symbol_key(target),
                                dynamic_edge_kind(dynamic),
                                "certain",
                                &summary.path,
                                dynamic.span,
                            ));
                            self.link_dynamic_exports(
                                &summary.path,
                                &source_key,
                                target,
                                dynamic,
                                &mut edges,
                            );
                        }
                    } else if !resolution.external {
                        diagnostics.push(
                            Diagnostic::warning(
                                shrike_core::DiagnosticCategory::UnresolvedImport,
                                true,
                                "unresolved_dynamic_import",
                                format!("cannot resolve dynamic import `{specifier}`"),
                            )
                            .in_file(&summary.path)
                            .at(dynamic.span),
                        );
                    } else {
                        external.push(specifier.clone());
                    }
                }
                DynamicSpecifier::TemplatePrefix(prefix) => {
                    if is_scheme_specifier(prefix) {
                        continue;
                    }
                    let base =
                        normalize_relative(&format!("{}/{}", parent_dir(&summary.path), prefix));
                    let mut matched = 0;
                    for file in &self.files {
                        if file.path.starts_with(&base) {
                            matched += 1;
                            edges.push(edge(
                                &source_key,
                                &module_symbol_key(&file.path),
                                dynamic_edge_kind(dynamic),
                                "probable",
                                &summary.path,
                                dynamic.span,
                            ));
                            // A destructured template import names its
                            // exports precisely, like the literal form;
                            // link them in every matched module (the Glob
                            // branch does the same). An unknown shape
                            // widens to every export inside the helper.
                            self.link_dynamic_exports(
                                &summary.path,
                                &source_key,
                                &file.path,
                                dynamic,
                                &mut edges,
                            );
                        }
                    }
                    if matched == 0 {
                        let package = self.package_of.get(&summary.path).cloned();
                        unknowns.push(UnknownRecord {
                            reason: format!("dynamic prefix `{prefix}` matched no files"),
                            scope: if package.is_some() {
                                "package".to_string()
                            } else {
                                "file".to_string()
                            },
                            package,
                            file: summary.path.clone(),
                            span: dynamic.span,
                        });
                    }
                }
                DynamicSpecifier::Glob { patterns, excludes } => {
                    let mut includes = Vec::new();
                    for pattern in patterns {
                        if let Some(resolved) = self.resolver.glob_pattern(&summary.path, pattern) {
                            includes.push(resolved);
                        } else {
                            diagnostics.push(
                                Diagnostic::warning(
                                    shrike_core::DiagnosticCategory::Other,
                                    true,
                                    "unresolved_glob",
                                    format!("cannot resolve glob pattern `{pattern}`"),
                                )
                                .in_file(&summary.path)
                                .at(dynamic.span),
                            );
                            let package = self.package_of.get(&summary.path).cloned();
                            unknowns.push(UnknownRecord {
                                reason: format!("glob pattern `{pattern}` cannot be bounded"),
                                scope: if package.is_some() {
                                    "package".to_string()
                                } else {
                                    "file".to_string()
                                },
                                package,
                                file: summary.path.clone(),
                                span: dynamic.span,
                            });
                        }
                    }
                    if includes.is_empty() {
                        continue;
                    }
                    // Vite anchors a `**` exclude at the common base of
                    // the positive patterns, not at the importing file.
                    let base = common_glob_base(&includes);
                    let mut resolved_excludes = Vec::new();
                    for exclude in excludes {
                        if exclude.starts_with("**") {
                            if let Some(base) = &base {
                                resolved_excludes.push(if base.is_empty() {
                                    exclude.clone()
                                } else {
                                    format!("{base}/{exclude}")
                                });
                            }
                        } else if let Some(resolved) =
                            self.resolver.glob_pattern(&summary.path, exclude)
                        {
                            resolved_excludes.push(resolved);
                        }
                        // An exclude this resolver cannot place removes no
                        // file, which can only keep symbols live.
                    }
                    match compile_globs(&includes, &resolved_excludes) {
                        Ok(matcher) => {
                            let matched_files: Vec<String> = self
                                .files
                                .iter()
                                .filter(|file| matcher.matches(&file.path))
                                .map(|file| file.path.clone())
                                .collect();
                            let matched = matched_files.len();
                            for file in matched_files {
                                edges.push(edge(
                                    &source_key,
                                    &module_symbol_key(&file),
                                    "dynamic",
                                    "probable",
                                    &summary.path,
                                    dynamic.span,
                                ));
                                self.link_dynamic_exports(
                                    &summary.path,
                                    &source_key,
                                    &file,
                                    dynamic,
                                    &mut edges,
                                );
                            }
                            if matched == 0 {
                                diagnostics.push(
                                    Diagnostic::warning(
                                        shrike_core::DiagnosticCategory::Other,
                                        true,
                                        "glob_matched_no_files",
                                        format!(
                                            "glob patterns [{}] matched no analyzed files",
                                            includes.join(", ")
                                        ),
                                    )
                                    .in_file(&summary.path)
                                    .at(dynamic.span),
                                );
                            }
                        }
                        Err(error) => {
                            diagnostics.push(
                                Diagnostic::warning(
                                    shrike_core::DiagnosticCategory::Other,
                                    true,
                                    "invalid_glob",
                                    format!("dynamic glob cannot be compiled: {error}"),
                                )
                                .in_file(&summary.path)
                                .at(dynamic.span),
                            );
                            let package = self.package_of.get(&summary.path).cloned();
                            unknowns.push(UnknownRecord {
                                reason: "dynamic glob cannot be compiled".to_string(),
                                scope: if package.is_some() {
                                    "package".to_string()
                                } else {
                                    "file".to_string()
                                },
                                package,
                                file: summary.path.clone(),
                                span: dynamic.span,
                            });
                        }
                    }
                }
                DynamicSpecifier::Unknown
                    if self.link_declared_targets(
                        summary,
                        &source_key,
                        dynamic,
                        &mut edges,
                        &mut diagnostics,
                    ) => {}
                DynamicSpecifier::Unknown => {
                    let package = self.package_of.get(&summary.path).cloned();
                    unknowns.push(UnknownRecord {
                        reason: "dynamic specifier cannot be bounded".to_string(),
                        scope: if package.is_some() {
                            "package".to_string()
                        } else {
                            "repo".to_string()
                        },
                        package,
                        file: summary.path.clone(),
                        span: dynamic.span,
                    });
                }
            }
        }
        for unknown in &summary.unknown {
            let package = self.package_of.get(&summary.path).cloned();
            let scope = match unknown.scope {
                shrike_syntax::UnknownScope::Repo => {
                    if package.is_some() {
                        "package".to_string()
                    } else if unknown.reason == shrike_core::GLOBAL_ACCESS_REASON {
                        "file".to_string()
                    } else {
                        "repo".to_string()
                    }
                }
                shrike_syntax::UnknownScope::Package(_) => "package".to_string(),
                shrike_syntax::UnknownScope::Module(_) => "module".to_string(),
                shrike_syntax::UnknownScope::File => "file".to_string(),
            };
            unknowns.push(UnknownRecord {
                reason: unknown.reason.clone(),
                scope,
                package,
                file: summary.path.clone(),
                span: unknown.span,
            });
        }
        // Type-position imports (`import("./types").Config`, JSDoc
        // `@type {import("./types").Config}`) use an export without a
        // runtime import. Link the file's module symbol to that export so
        // the type remains live while the file itself is reachable.
        for type_import in &summary.type_imports {
            let resolution = self
                .resolver
                .resolve_shared(&summary.path, &type_import.source);
            let Some(target_file) = resolution.target.as_deref() else {
                continue;
            };
            let Some(imported) = &type_import.imported else {
                continue;
            };
            if let Some(target) = self.resolve_export(target_file, imported) {
                edges.push(edge(
                    &module_symbol_key(&summary.path),
                    &target,
                    "type",
                    "certain",
                    &summary.path,
                    Span::default(),
                ));
            } else {
                unknowns.push(UnknownRecord {
                    reason: format!("unknown type import member `{imported}`"),
                    scope: "module".to_string(),
                    package: self.package_of.get(&summary.path).cloned(),
                    file: target_file.to_string(),
                    span: Span::default(),
                });
            }
        }
        FileImports {
            edges,
            diagnostics,
            unknowns,
            module: ModuleRecord {
                path: summary.path.clone(),
                file: summary.path.clone(),
                specifiers,
                resolved,
                unresolved,
                external,
                type_refs,
            },
            imports: module_imports,
            namespaces: module_namespaces,
        }
    }

    /// Link an unbounded specifier to the modules `dynamicTargets` declares for
    /// it. Returns false when the project declares nothing usable for the file,
    /// so the access keeps widening its package.
    fn link_declared_targets(
        &self,
        summary: &FileSummary,
        source_key: &str,
        dynamic: &DynamicRecord,
        edges: &mut Vec<EdgeRecord>,
        diagnostics: &mut Vec<Diagnostic>,
    ) -> bool {
        let mut declared = false;
        for entry in &self.config.dynamic_targets {
            let invalid = |message: String| {
                Diagnostic::warning(
                    shrike_core::DiagnosticCategory::Other,
                    true,
                    "invalid_dynamic_target",
                    message,
                )
                .in_file(&summary.path)
                .at(dynamic.span)
            };
            let (files, targets) = match (
                compile_globs(std::slice::from_ref(&entry.file), &[]),
                compile_globs(&entry.targets, &[]),
            ) {
                (Ok(files), Ok(targets)) => (files, targets),
                (Err(error), _) | (_, Err(error)) => {
                    diagnostics.push(invalid(format!("dynamicTargets glob is invalid: {error}")));
                    return false;
                }
            };
            if !files.matches(&summary.path) {
                continue;
            }
            let mut matched = false;
            for file in self.files.iter().filter(|file| targets.matches(&file.path)) {
                matched = true;
                edges.push(edge(
                    source_key,
                    &module_symbol_key(&file.path),
                    dynamic_edge_kind(dynamic),
                    "probable",
                    &summary.path,
                    dynamic.span,
                ));
                self.link_dynamic_exports(&summary.path, source_key, &file.path, dynamic, edges);
            }
            if !matched && !entry.targets.is_empty() {
                diagnostics.push(invalid(format!(
                    "dynamicTargets for `{}` match no analyzed file; the access stays unbounded",
                    entry.file
                )));
                return false;
            }
            declared = true;
        }
        declared
    }

    /// Link a literal dynamic import to the exports it actually consumes.
    ///
    /// A destructured import names exports precisely. Any other shape, an
    /// empty name list, or a name that does not resolve widens to every
    /// export: fail closed rather than report an export that an unknown
    /// namespace use could still reach.
    fn link_dynamic_exports(
        &self,
        source: &str,
        source_key: &str,
        target: &str,
        dynamic: &DynamicRecord,
        edges: &mut Vec<EdgeRecord>,
    ) {
        // An empty name list is precise: the namespace is discarded or never
        // read, so no export is consumed. A non-empty list must resolve
        // completely; one unknown name widens rather than risk dropping a
        // real consumer.
        let precise = match dynamic.imported.as_ref() {
            Some(names) if names.is_empty() => Some(Vec::new()),
            Some(names) => {
                let mut keys = Vec::new();
                let mut complete = true;
                for name in names {
                    match self.resolve_export(target, name) {
                        Some(key) => keys.push(key),
                        None => {
                            complete = false;
                            break;
                        }
                    }
                }
                if complete {
                    keys.sort();
                    keys.dedup();
                    Some(keys)
                } else {
                    None
                }
            }
            None => None,
        };
        if let Some(keys) = precise {
            for key in keys {
                edges.push(edge(
                    source_key,
                    &key,
                    "dynamic",
                    "probable",
                    source,
                    dynamic.span,
                ));
            }
            return;
        }
        if let Some(exports) = self.exports.get(target) {
            for key in exports.values() {
                edges.push(edge(
                    source_key,
                    key,
                    "dynamic",
                    "probable",
                    source,
                    dynamic.span,
                ));
            }
        }
    }

    /// Map a root-relative runtime URL to the analyzed file that serves it.
    ///
    /// Served roots are `public/` directories: the importer's own package
    /// root is an ancestor of the importing file, so each ancestor's
    /// `public/<path>` is tried from the file's directory up to the
    /// repository root, then the path itself at the root. Only an exact
    /// analyzed-file hit resolves; schemes, protocol-relative URLs, parent
    /// traversals, and glob or template characters never match.
    fn served_asset_target(&self, importer: &str, url: &str) -> Option<String> {
        if is_scheme_specifier(url) || url.starts_with("//") {
            return None;
        }
        let relative = url.strip_prefix('/')?;
        let relative = relative.split(['?', '#']).next().unwrap_or(relative);
        if relative.is_empty()
            || relative
                .chars()
                .any(|ch| matches!(ch, '*' | '[' | ']' | '{' | '}' | '$' | '\\'))
            || relative.split('/').any(|segment| segment == "..")
        {
            return None;
        }
        let mut directory = parent_dir(importer);
        loop {
            let candidate = if directory.is_empty() {
                let public = format!("public/{relative}");
                if self.files.iter().any(|file| file.path == public) {
                    return Some(public);
                }
                if self.files.iter().any(|file| file.path == relative) {
                    return Some(relative.to_string());
                }
                return None;
            } else {
                format!("{directory}/public/{relative}")
            };
            if self.files.iter().any(|file| file.path == candidate) {
                return Some(candidate);
            }
            match directory.rsplit_once('/') {
                Some((parent, _)) => directory = parent.to_string(),
                None => directory = String::new(),
            }
        }
    }

    pub(super) fn resolve_export(&self, file: &str, name: &str) -> Option<String> {
        if let Some(map) = self.exports.get(file)
            && let Some(key) = map.get(name)
        {
            return Some(key.clone());
        }
        self.resolve_export_recursive(file, name, &mut fast_set())
    }

    fn resolve_export_recursive<'b>(
        &'b self,
        file: &'b str,
        name: &'b str,
        seen: &mut FastSet<(&'b str, &'b str)>,
    ) -> Option<String> {
        if let Some(map) = self.exports.get(file)
            && let Some(key) = map.get(name)
        {
            return Some(key.clone());
        }
        if !seen.insert((file, name)) {
            return None;
        }
        // Explicit re-exports and aliases are resolved by their edge targets.
        if let Some(summary) = self
            .summary_index
            .get(file)
            .map(|index| &self.summaries[*index])
        {
            for re_export in &summary.re_exports {
                if re_export.exported == name {
                    let resolution = self.resolver.resolve_shared(file, &re_export.source);
                    if let Some(target_file) = resolution.target.as_deref()
                        && let Some((stored_file, _)) =
                            self.summary_index.get_key_value(target_file)
                    {
                        return self.resolve_export_recursive(
                            stored_file.as_str(),
                            &re_export.imported,
                            seen,
                        );
                    }
                    return None;
                }
            }
            if let Some(alls) = self.export_alls.get(file) {
                for source in alls {
                    let resolution = self.resolver.resolve_shared(file, source);
                    if let Some(target_file) = resolution.target.as_deref()
                        && let Some((stored_file, _)) =
                            self.summary_index.get_key_value(target_file)
                        && let Some(key) =
                            self.resolve_export_recursive(stored_file.as_str(), name, seen)
                    {
                        return Some(key);
                    }
                }
            }
        }
        None
    }

    /// Whether `name` resolves through an import rather than a local
    /// declaration. Delta attribution keeps import edges distinct from plain
    /// references even when the edge starts at the referencing symbol.
    pub(super) fn is_imported_binding(&self, file: &str, name: &str) -> bool {
        !self
            .locals
            .get(file)
            .is_some_and(|map| map.contains_key(name))
            && self
                .imports
                .get(file)
                .is_some_and(|map| map.contains_key(name))
    }

    pub(super) fn local_or_imported(&self, file: &str, name: &str) -> Option<String> {
        if let Some(key) = self.locals.get(file).and_then(|map| map.get(name)) {
            return Some(key.clone());
        }
        if let Some((target_file, imported)) = self.imports.get(file).and_then(|map| map.get(name))
        {
            return self.resolve_export(target_file, imported);
        }
        None
    }
}

struct CompiledGlobs {
    includes: GlobSet,
    excludes: GlobSet,
}

impl CompiledGlobs {
    fn matches(&self, path: &str) -> bool {
        self.includes.is_match(path) && !self.excludes.is_match(path)
    }
}

fn compile_globs(
    includes: &[String],
    excludes: &[String],
) -> Result<CompiledGlobs, globset::Error> {
    Ok(CompiledGlobs {
        includes: compile_glob_set(includes)?,
        excludes: compile_glob_set(excludes)?,
    })
}

fn compile_glob_set(patterns: &[String]) -> Result<GlobSet, globset::Error> {
    let mut builder = GlobSetBuilder::new();
    for pattern in patterns {
        builder.add(GlobBuilder::new(pattern).literal_separator(true).build()?);
    }
    builder.build()
}

/// Static directory shared by every positive glob. Vite uses it as the base
/// for leading-`**` negative patterns. `Some("")` means the repository root.
fn common_glob_base(patterns: &[String]) -> Option<String> {
    let first = static_glob_base(patterns.first()?);
    let mut common: Vec<&str> = first.split('/').filter(|s| !s.is_empty()).collect();
    for pattern in &patterns[1..] {
        let base = static_glob_base(pattern);
        let segments: Vec<&str> = base.split('/').filter(|s| !s.is_empty()).collect();
        let shared = common
            .iter()
            .zip(segments.iter())
            .take_while(|(left, right)| left == right)
            .count();
        common.truncate(shared);
    }
    Some(common.join("/"))
}

fn static_glob_base(pattern: &str) -> String {
    let cutoff = pattern.find(['*', '?', '[', '{']).unwrap_or(pattern.len());
    let prefix = &pattern[..cutoff];
    if cutoff < pattern.len() && prefix.ends_with('/') {
        prefix.trim_end_matches('/').to_string()
    } else {
        prefix
            .rsplit_once('/')
            .map_or_else(String::new, |(directory, _)| directory.to_string())
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use shrike_core::{DiagnosticCategory, EngineConfig, Severity};

    use super::is_non_source_specifier;
    use tempfile::tempdir;

    use crate::discovery::analyze_paths;
    use crate::types::GraphSnapshot;

    fn snapshot(files: &[(&str, &str)]) -> GraphSnapshot {
        snapshot_with_config(files, &EngineConfig::default())
    }

    fn snapshot_with_config(files: &[(&str, &str)], config: &EngineConfig) -> GraphSnapshot {
        let directory = tempdir().expect("tempdir");
        for (path, content) in files {
            let full = directory.path().join(path);
            if let Some(parent) = full.parent() {
                fs::create_dir_all(parent).expect("create parents");
            }
            fs::write(full, content).expect("write fixture");
        }
        let paths: Vec<String> = files.iter().map(|(path, _)| (*path).to_string()).collect();
        analyze_paths(directory.path(), config, &paths)
    }

    fn is_live(snapshot: &GraphSnapshot, key: &str) -> bool {
        assert!(snapshot.symbol(key).is_some(), "missing symbol {key}");
        snapshot.is_live(key)
    }

    fn is_candidate(snapshot: &GraphSnapshot, key: &str) -> bool {
        assert!(snapshot.symbol(key).is_some(), "missing symbol {key}");
        snapshot.is_candidate(key)
    }

    #[test]
    fn non_source_specifiers_are_assets_by_extension_or_generated_path() {
        assert!(is_non_source_specifier("./styles.css?url"));
        assert!(is_non_source_specifier("../.next/static/chunk.js"));
        assert!(is_non_source_specifier("./asset.svg#fragment"));
        assert!(!is_non_source_specifier("./module.ts"));
    }

    /// A pure-initializer local referenced only by a module-level `void`
    /// statement is a candidate even though its (live) module reaches it;
    /// a binding whose initializer calls a function stays live.
    #[test]
    fn pure_module_only_local_is_candidate_but_side_effectful_is_not() {
        let snapshot = snapshot(&[
            (
                "app/page.tsx",
                "import { used } from '../src/mod';\n\
                 export default function Page() { return used(); }\n",
            ),
            (
                "src/mod.ts",
                "export function used() { return 1; }\n\
                 const note = 'mention'; void note;\n\
                 const eff = makeThing(); void eff;\n\
                 const cached = 'v1';\n\
                 globalThis.addEventListener('install', () => { void cached; });\n\
                 function makeThing() { return 2; }\n",
            ),
        ]);
        assert!(
            is_candidate(&snapshot, "src/mod.ts#note"),
            "a pure local used only at module level is a candidate: {:?}",
            snapshot.candidates
        );
        assert!(
            !is_candidate(&snapshot, "src/mod.ts#eff"),
            "a side-effectful initializer binding stays live: {:?}",
            snapshot.candidates
        );
        assert!(
            !is_candidate(&snapshot, "src/mod.ts#cached"),
            "a pure binding captured by a callback stays live: {:?}",
            snapshot.candidates
        );
        assert!(
            !snapshot.live.iter().any(|key| key == "src/mod.ts#note"),
            "the pure local leaves the live set: {:?}",
            snapshot.live
        );
    }

    /// A service worker registered by URL string (`register("/sw.js")`)
    /// loads `public/sw.js` at runtime: it has no import edge, but the
    /// literal URL is an exact reference to the served file. A sibling
    /// public file nobody names stays unused (two-sided).
    #[test]
    fn service_worker_registered_by_url_keeps_the_public_file_live() {
        let snapshot = snapshot(&[
            (
                "package.json",
                r#"{"name":"sw-app","private":true,"dependencies":{"next":"^16.0.0"}}"#,
            ),
            (
                "app/page.tsx",
                "export default function Page() {\n\
                 \x20 if (\"serviceWorker\" in navigator) {\n\
                 \x20   void navigator.serviceWorker.register(\"/sw.js\");\n\
                 \x20 }\n\
                 \x20 return null;\n\
                 }\n",
            ),
            (
                "public/sw.js",
                "self.addEventListener(\"fetch\", () => {});\n",
            ),
            (
                "public/orphan.js",
                "self.addEventListener(\"fetch\", () => {});\n",
            ),
        ]);
        assert!(
            !snapshot.unused_files.contains(&"public/sw.js".to_string()),
            "a worker registered by URL is live: {:?}",
            snapshot.unused_files
        );
        assert!(
            snapshot
                .unused_files
                .contains(&"public/orphan.js".to_string()),
            "an unreferenced public file stays unused: {:?}",
            snapshot.unused_files
        );
        assert!(
            snapshot
                .edges
                .iter()
                .any(|edge| edge.source == "app/page.tsx#default"
                    && edge.target == "public/sw.js#__module__"
                    && edge.kind == "worker"),
            "the registration is a worker edge: {:?}",
            snapshot.edges
        );
    }

    /// `includeGenerated` is the documented opt-in to treat generated
    /// symbols as deletion candidates. Off (the default) a generated
    /// export is never a candidate; on, an unused generated export is a
    /// candidate and a used one stays live.
    #[test]
    fn include_generated_treats_generated_symbols_as_candidates() {
        let directory = tempdir().expect("tempdir");
        for (path, content) in [
            ("package.json", r#"{"name":"gen-app","private":true}"#),
            (
                "src/gen.ts",
                "// @generated do not edit\nexport const deadGen = 1;\nexport const usedGen = 2;\n",
            ),
            (
                "src/index.ts",
                "import { usedGen } from \"./gen\";\nexport const entry = usedGen;\n",
            ),
        ] {
            let full = directory.path().join(path);
            if let Some(parent) = full.parent() {
                fs::create_dir_all(parent).expect("create parents");
            }
            fs::write(full, content).expect("write fixture");
        }
        let paths: Vec<String> = ["package.json", "src/gen.ts", "src/index.ts"]
            .iter()
            .map(|path| path.to_string())
            .collect();

        let default_snapshot = analyze_paths(directory.path(), &EngineConfig::default(), &paths);
        assert!(
            !default_snapshot
                .candidates
                .contains(&"src/gen.ts#deadGen".to_string()),
            "generated symbols are excluded by default: {:?}",
            default_snapshot.candidates
        );

        let included = EngineConfig {
            include_generated: true,
            ..EngineConfig::default()
        };
        let included_snapshot = analyze_paths(directory.path(), &included, &paths);
        assert!(
            included_snapshot.is_live("src/gen.ts#usedGen"),
            "a used generated export stays live: {:?}",
            included_snapshot.candidates
        );
        assert!(
            included_snapshot
                .candidates
                .contains(&"src/gen.ts#deadGen".to_string()),
            "includeGenerated makes the unused generated export a candidate: {:?}",
            included_snapshot.candidates
        );
    }

    #[test]
    fn producers_declare_diagnostic_categories() {
        let snapshot = snapshot(&[(
            "src/a.ts",
            "import './styles.css';\nimport './.next/static/chunk.js';\nimport './missing';\nexport const a = 1;\n",
        )]);
        let asset: Vec<_> = snapshot
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.code == "asset_import")
            .collect();
        assert_eq!(asset.len(), 2, "{:?}", snapshot.diagnostics);
        for diagnostic in asset {
            assert_eq!(diagnostic.category, DiagnosticCategory::AssetImport);
            assert!(!diagnostic.actionable);
            assert_eq!(diagnostic.severity, Severity::Info);
        }
        let unresolved = snapshot
            .diagnostics
            .iter()
            .find(|diagnostic| diagnostic.code == "unresolved_import")
            .expect("unresolved import diagnostic");
        assert_eq!(unresolved.category, DiagnosticCategory::UnresolvedImport);
        assert!(unresolved.actionable);
    }

    #[test]
    fn an_unresolved_type_only_import_is_not_an_actionable_warning() {
        let snapshot = snapshot(&[(
            "src/a.ts",
            "import type { Route } from \"./+types/a\";\n\
             import { missing } from \"./missing\";\n\
             export const a = missing;\n",
        )]);
        let unresolved: Vec<_> = snapshot
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.code == "unresolved_import")
            .collect();
        assert_eq!(unresolved.len(), 1, "{:?}", snapshot.diagnostics);
        assert!(unresolved[0].message.contains("./missing"));
        let module = snapshot
            .modules
            .iter()
            .find(|module| module.path == "src/a.ts")
            .expect("module");
        assert!(module.specifiers.contains(&"./+types/a".to_string()));
        assert!(module.unresolved.contains(&"./+types/a".to_string()));
    }

    /// Finite model of static import type erasure: every declaration shape is
    /// exercised against a missing target. A declaration that executes nothing
    /// (`import type`, or only inline `type` bindings) keeps unresolved
    /// evidence but produces no actionable warning; any value binding, an empty
    /// import list, and a side-effect import stay actionable.
    #[test]
    fn every_static_import_binding_shape_erases_only_its_type_bindings() {
        struct Shape {
            body: &'static str,
            type_only: bool,
        }
        const SHAPES: &[Shape] = &[
            Shape {
                body: "import type { A } from \"./missing-0\";\n",
                type_only: true,
            },
            Shape {
                body: "import { type A } from \"./missing-1\";\n",
                type_only: true,
            },
            Shape {
                body: "import { type A, type B } from \"./missing-2\";\n",
                type_only: true,
            },
            Shape {
                body: "import type Default from \"./missing-3\";\n",
                type_only: true,
            },
            Shape {
                body: "import type * as NS from \"./missing-4\";\n",
                type_only: true,
            },
            Shape {
                body: "import { type A as B } from \"./missing-5\";\n",
                type_only: true,
            },
            Shape {
                body: "import { A } from \"./missing-6\";\n",
                type_only: false,
            },
            Shape {
                body: "import Default from \"./missing-7\";\n",
                type_only: false,
            },
            Shape {
                body: "import * as NS from \"./missing-8\";\n",
                type_only: false,
            },
            Shape {
                body: "import { type A, B } from \"./missing-9\";\n",
                type_only: false,
            },
            Shape {
                body: "import \"./missing-10\";\n",
                type_only: false,
            },
            Shape {
                body: "import {} from \"./missing-11\";\n",
                type_only: false,
            },
        ];
        let files: Vec<(String, String)> = SHAPES
            .iter()
            .enumerate()
            .map(|(index, shape)| (format!("src/case-{index}.ts"), shape.body.to_string()))
            .collect();
        let borrowed: Vec<(&str, &str)> = files
            .iter()
            .map(|(path, body)| (path.as_str(), body.as_str()))
            .collect();
        let snapshot = snapshot(&borrowed);
        for (index, shape) in SHAPES.iter().enumerate() {
            let file = format!("src/case-{index}.ts");
            let specifier = format!("./missing-{index}");
            let diagnostics: Vec<_> = snapshot
                .diagnostics
                .iter()
                .filter(|diagnostic| {
                    diagnostic.code == "unresolved_import"
                        && diagnostic.file.as_deref() == Some(file.as_str())
                })
                .collect();
            let expected = usize::from(!shape.type_only);
            assert_eq!(
                diagnostics.len(),
                expected,
                "{file} {:?}: {:?}",
                shape.body,
                snapshot.diagnostics
            );
            if expected == 1 {
                assert!(
                    diagnostics[0].actionable && diagnostics[0].message.contains(&specifier),
                    "{file}: {:?}",
                    diagnostics[0]
                );
            }
            let module = snapshot
                .modules
                .iter()
                .find(|module| module.path == file)
                .unwrap_or_else(|| panic!("missing module {file}"));
            assert!(
                module.unresolved.contains(&specifier),
                "{file} should keep unresolved evidence: {:?}",
                module.unresolved
            );
        }
    }

    #[test]
    fn metro_platform_variants_are_reachable() {
        let snapshot = snapshot(&[
            (
                "package.json",
                r#"{"name":"metro-app","main":"index.js","dependencies":{"react-native":"^0.81.0"}}"#,
            ),
            (
                "index.js",
                "import { App } from \"./src/App\";\nexport default App;\n",
            ),
            (
                "src/App.tsx",
                "import { Reexported } from \"./barrel\";\n\
                 import { Icon } from \"./components/Icon\";\n\
                 import { HomeScreen } from \"./screens/Home\";\n\
                 export function App() {\n\
                   return <main><Reexported /><Icon /><HomeScreen /></main>;\n\
                 }\n",
            ),
            (
                "src/barrel.ts",
                "export { Button as Reexported } from \"./components/Button\";\n",
            ),
            (
                "src/components/Button.tsx",
                "export function Button() { return <button />; }\nexport function unusedButtonHelper() { return 1; }\n",
            ),
            (
                "src/components/Button.ios.tsx",
                "export function Button() { return <button />; }\nexport function unusedIosButtonHelper() { return 2; }\n",
            ),
            (
                "src/components/Button.android.tsx",
                "export function Button() { return <button />; }\nexport function unusedAndroidButtonHelper() { return 3; }\n",
            ),
            (
                "src/components/Icon.ios.tsx",
                "export function Icon() { return <span />; }\nexport function unusedIosIconHelper() { return 4; }\n",
            ),
            (
                "src/components/Icon.android.tsx",
                "export function Icon() { return <span />; }\nexport function unusedAndroidIconHelper() { return 5; }\n",
            ),
            (
                "src/screens/Home.native.tsx",
                "export function HomeScreen() { return <section />; }\nexport function unusedNativeHomeHelper() { return 6; }\n",
            ),
            (
                "src/orphan.ios.tsx",
                "export function Orphan() { return <div />; }\n",
            ),
            ("src/dead.ts", "export function DeadThing() { return 7; }\n"),
        ]);
        for key in [
            "src/components/Button.tsx#Button",
            "src/components/Button.ios.tsx#Button",
            "src/components/Button.android.tsx#Button",
            "src/components/Icon.ios.tsx#Icon",
            "src/components/Icon.android.tsx#Icon",
            "src/screens/Home.native.tsx#HomeScreen",
        ] {
            assert!(
                is_live(&snapshot, key),
                "{key} is loaded by a neutral Metro import: {:?}",
                snapshot.live
            );
        }
        for key in [
            "src/components/Button.tsx#unusedButtonHelper",
            "src/components/Button.ios.tsx#unusedIosButtonHelper",
            "src/components/Button.android.tsx#unusedAndroidButtonHelper",
            "src/components/Icon.ios.tsx#unusedIosIconHelper",
            "src/components/Icon.android.tsx#unusedAndroidIconHelper",
            "src/screens/Home.native.tsx#unusedNativeHomeHelper",
            "src/orphan.ios.tsx#Orphan",
            "src/dead.ts#DeadThing",
        ] {
            assert!(
                is_candidate(&snapshot, key),
                "{key} is unused and must remain a candidate: {:?}",
                snapshot.candidates
            );
        }
    }

    #[test]
    fn platform_variants_require_a_metro_package() {
        let snapshot = snapshot(&[
            (
                "package.json",
                r#"{"name":"plain-app","main":"index.js","dependencies":{"react":"^19.0.0"}}"#,
            ),
            (
                "index.js",
                "import { App } from \"./src/App\";\nexport default App;\n",
            ),
            (
                "src/App.tsx",
                "import { Button } from \"./components/Button\";\n\
                 import { Icon } from \"./components/Icon\";\n\
                 export function App() { return <main><Button /><Icon /></main>; }\n",
            ),
            (
                "src/components/Button.tsx",
                "export function Button() { return <button />; }\n",
            ),
            (
                "src/components/Button.ios.tsx",
                "export function Button() { return <button />; }\n",
            ),
            (
                "src/components/Icon.ios.tsx",
                "export function Icon() { return <span />; }\n",
            ),
        ]);
        assert!(is_live(&snapshot, "src/components/Button.tsx#Button"));
        for key in [
            "src/components/Button.ios.tsx#Button",
            "src/components/Icon.ios.tsx#Icon",
        ] {
            assert!(
                is_candidate(&snapshot, key),
                "without Metro, {key} is not reachable through a neutral import: {:?}",
                snapshot.candidates
            );
        }
    }

    #[test]
    fn unreferenced_named_import_is_not_live_with_its_module() {
        let snapshot = snapshot(&[
            (
                "app/page.tsx",
                "import { start } from '../src/app';\nexport default function Page() { return start(); }\n",
            ),
            (
                "src/app.ts",
                "import { unused, used } from './helpers';\n\
                 export function start() { return used(); }\n\
                 export function dead() { return unused(); }\n",
            ),
            (
                "src/helpers.ts",
                "export function used() { return 1; }\nexport function unused() { return 2; }\n",
            ),
        ]);
        assert!(
            is_live(&snapshot, "src/helpers.ts#used"),
            "a referenced import stays live: {:?}",
            snapshot.candidates
        );
        assert!(
            is_candidate(&snapshot, "src/helpers.ts#unused"),
            "an import referenced only by a dead declaration is dead: {:?}",
            snapshot.candidates
        );
        assert!(
            is_candidate(&snapshot, "src/app.ts#dead"),
            "the dead consumer is still a candidate: {:?}",
            snapshot.candidates
        );
    }

    #[test]
    fn imported_binding_use_keeps_the_delta_import_kind() {
        let snapshot = snapshot(&[
            (
                "app/page.tsx",
                "import { start } from '../src/app';\nexport default function Page() { return start(); }\n",
            ),
            (
                "src/app.ts",
                "import { used } from './helpers';\n\
                 export function start() { return used() + local(); }\n\
                 function local() { return 1; }\n",
            ),
            ("src/helpers.ts", "export function used() { return 1; }\n"),
        ]);
        let kind = |source: &str, target: &str| {
            snapshot
                .edges
                .iter()
                .find(|edge| edge.source == source && edge.target == target)
                .map(|edge| edge.kind.as_str())
        };
        assert_eq!(
            kind("src/app.ts#start", "src/helpers.ts#used"),
            Some("import"),
            "a use of an imported binding is attributed as an import: {:?}",
            snapshot.edges
        );
        assert_eq!(
            kind("src/app.ts#start", "src/app.ts#local"),
            Some("reference"),
            "a local call remains a reference: {:?}",
            snapshot.edges
        );
    }

    #[test]
    fn unreferenced_default_import_is_not_live_with_its_module() {
        let snapshot = snapshot(&[
            (
                "app/page.tsx",
                "import { start } from '../src/app';\nexport default function Page() { return start(); }\n",
            ),
            (
                "src/app.ts",
                "import live from './live';\nimport dead from './dead';\n\
                 export function start() { return live(); }\n",
            ),
            (
                "src/live.ts",
                "export default function live() { return 1; }\n",
            ),
            (
                "src/dead.ts",
                "export default function dead() { return 2; }\n",
            ),
        ]);
        assert!(
            is_live(&snapshot, "src/live.ts#default"),
            "a referenced default import stays live: {:?}",
            snapshot.candidates
        );
        assert!(
            is_candidate(&snapshot, "src/dead.ts#default"),
            "an unreferenced default import is dead: {:?}",
            snapshot.candidates
        );
    }

    #[test]
    fn enum_member_read_from_a_dead_type_alias_keeps_the_enum_live() {
        let snapshot = snapshot(&[
            (
                "app/page.tsx",
                "import { value } from '../src/use';\nexport default function Page() { return value; }\n",
            ),
            (
                "src/use.ts",
                "import { OnlyType } from './status';\n\
                 export type Usage = OnlyType.X;\n\
                 export const value = 1;\n",
            ),
            ("src/status.ts", "export enum OnlyType { X, Y }\n"),
        ]);
        assert!(
            is_live(&snapshot, "src/status.ts#OnlyType"),
            "a type-qualified member read keeps the enum live: {:?}",
            snapshot.candidates
        );
        assert!(
            is_candidate(&snapshot, "src/use.ts#Usage"),
            "the reading type alias stays dead: {:?}",
            snapshot.candidates
        );
    }

    /// A type-only import is checked by the type checker for the whole
    /// importing file, including declarations reachability never visits.
    /// When the referencing declaration is dead but its module is live,
    /// the barrel alias (and its target) must stay live: deleting the
    /// alias breaks the file's typecheck. The unused sibling type and the
    /// dead referencing declaration stay candidates (two-sided).
    #[test]
    fn type_only_import_from_a_dead_declaration_keeps_the_alias_live() {
        let snapshot = snapshot(&[
            (
                "app/page.tsx",
                "import { used } from '../src/shared';\n\
                 export default function Page() { return used; }\n",
            ),
            (
                "src/shared.tsx",
                "import type { Payload } from './barrel';\n\
                 export const used = 1;\n\
                 export function DeadCard(p: Payload) { return p.label; }\n",
            ),
            (
                "src/barrel.ts",
                "export type { Payload } from './types';\n\
                 export type { Ghost } from './types';\n",
            ),
            (
                "src/types.ts",
                "export interface Payload { label: string }\n\
                 export interface Ghost { label: string }\n",
            ),
        ]);
        assert!(
            is_live(&snapshot, "src/barrel.ts#Payload"),
            "the barrel alias is witnessed by the live module: {:?}",
            snapshot.candidates
        );
        assert!(
            is_live(&snapshot, "src/types.ts#Payload"),
            "the alias target stays live: {:?}",
            snapshot.candidates
        );
        assert!(
            is_candidate(&snapshot, "src/shared.tsx#DeadCard"),
            "the dead referencing declaration stays a candidate: {:?}",
            snapshot.candidates
        );
        assert!(
            is_candidate(&snapshot, "src/barrel.ts#Ghost"),
            "an unreferenced type alias stays a candidate: {:?}",
            snapshot.candidates
        );
        assert!(
            is_candidate(&snapshot, "src/types.ts#Ghost"),
            "an unreferenced type target stays a candidate: {:?}",
            snapshot.candidates
        );
    }

    /// A destructured template-prefix dynamic import names its exports
    /// precisely, like the literal form: the named export stays live in
    /// every prefix-matched module, and an un-named sibling stays a
    /// candidate (two-sided).
    #[test]
    fn template_prefix_destructured_import_keeps_the_named_export_live() {
        let snapshot = snapshot(&[
            (
                "app/page.tsx",
                "import { load } from '../src/loader';\n\
                 export default function Page() { return load('a'); }\n",
            ),
            (
                "src/loader.ts",
                "export async function load(name: string) {\n\
                 \x20 const { used } = await import(`./mod-${name}`);\n\
                 \x20 return used;\n\
                 }\n",
            ),
            (
                "src/mod-a.ts",
                "export const used = 1;\nexport const dead = 2;\n",
            ),
        ]);
        assert!(
            is_live(&snapshot, "src/mod-a.ts#used"),
            "the destructured export is witnessed: {:?}",
            snapshot.candidates
        );
        assert!(
            is_candidate(&snapshot, "src/mod-a.ts#dead"),
            "an un-named export of a matched module stays a candidate: {:?}",
            snapshot.candidates
        );
    }

    /// A literal dynamic import inside a live function credits the members
    /// it accesses: the edges are sourced from the enclosing declaration, so
    /// reachability from an entry through the loader witnesses them.
    #[test]
    fn literal_dynamic_import_from_live_loader_credits_named_member() {
        let snapshot = snapshot(&[
            (
                "app/page.tsx",
                "import { load } from '../src/loader';\n\
                 export default function Page() { return load(); }\n",
            ),
            (
                "src/loader.ts",
                "export async function load() {\n\
                 \x20 const m = await import('./lazy.js');\n\
                 \x20 return m.used();\n\
                 }\n",
            ),
            (
                "src/lazy.ts",
                "export function used() { return 1; }\nexport function dead() { return 2; }\n",
            ),
        ]);
        assert!(
            is_live(&snapshot, "src/lazy.ts#used"),
            "the dynamically accessed export is witnessed: {:?}",
            snapshot.candidates
        );
        assert!(
            is_candidate(&snapshot, "src/lazy.ts#dead"),
            "an export the precise import never names stays a candidate: {:?}",
            snapshot.candidates
        );
    }

    /// The same import inside a dead loader credits nothing (two-sided): a
    /// dynamic edge only witnesses when its enclosing declaration is live.
    #[test]
    fn literal_dynamic_import_from_dead_loader_credits_nothing() {
        let snapshot = snapshot(&[
            (
                "app/page.tsx",
                "export default function Page() { return null; }\n",
            ),
            (
                "src/loader.ts",
                "export async function load() {\n\
                 \x20 const m = await import('./lazy.js');\n\
                 \x20 return m.used();\n\
                 }\n",
            ),
            ("src/lazy.ts", "export function used() { return 1; }\n"),
        ]);
        assert!(
            is_candidate(&snapshot, "src/lazy.ts#used"),
            "a member reached only from a dead loader stays a candidate: {:?}",
            snapshot.candidates
        );
        assert!(
            is_candidate(&snapshot, "src/loader.ts#load"),
            "the dead loader itself stays a candidate: {:?}",
            snapshot.candidates
        );
    }

    /// Every non-literal loading shape used to carry an empty span, so its edges
    /// left from the declaration at byte 0. A dead first declaration then made
    /// every loaded module look dead.
    #[test]
    fn dynamic_edges_do_not_depend_on_an_unrelated_first_declaration() {
        for (shape, statement) in [
            (
                "template",
                "export const load = (n: string) => import(`./lib/${n}.ts`);",
            ),
            (
                "glob",
                "export const load = import.meta.glob(\"./lib/*.ts\");",
            ),
            ("require", "export const load = require(\"./lib/a\").a;"),
            (
                "worker",
                "export const load = new Worker(new URL(\"./lib/a.ts\", import.meta.url));",
            ),
        ] {
            for first in [
                "",
                "// comment\n",
                "function unused() { return 1; }\n",
                "const unused = () => 1;\n",
            ] {
                let main = format!("{first}{statement}\n");
                let snapshot = snapshot(&[
                    ("package.json", r#"{"name":"shapes","private":true}"#),
                    (
                        "src/main.test.ts",
                        "import { load } from \"./main\";\nload;\n",
                    ),
                    ("src/main.ts", main.as_str()),
                    ("src/lib/a.ts", "export const a = 1;\n"),
                    ("src/orphan.ts", "export const orphan = 1;\n"),
                ]);
                assert!(
                    is_live(&snapshot, "src/lib/a.ts#a"),
                    "{shape} after {first:?}: {:?}",
                    snapshot.candidates
                );
                assert!(
                    is_candidate(&snapshot, "src/orphan.ts#orphan"),
                    "{shape} after {first:?}: the file nobody loads stays reportable"
                );
            }
        }
    }

    #[test]
    fn dynamic_records_carry_the_position_of_their_call() {
        let source = "export const first = 1;\n\nexport function load(name: string) {\n  return import(`./lib/${name}.ts`);\n}\n";
        let snapshot = snapshot(&[
            (
                "src/main.test.ts",
                "import { load } from \"./main\";\nload(\"a\");\n",
            ),
            ("src/main.ts", source),
            ("src/lib/a.ts", "export const a = 1;\n"),
        ]);
        let edge = snapshot
            .edges
            .iter()
            .find(|edge| {
                edge.source == "src/main.ts#load" && edge.target.starts_with("src/lib/a.ts")
            })
            .expect("the edge leaves from the enclosing function");
        assert_eq!(edge.span.line, 4, "{edge:?}");
    }

    #[test]
    fn import_meta_glob_keeps_matching_exports_live() {
        let snapshot = snapshot(&[
            (
                "app/page.tsx",
                "const pages = import.meta.glob(['./pages/*.tsx', '!./pages/skip.tsx']);\n\
                 export default function Page() { return null; }\n\
                 void pages;\n",
            ),
            (
                "app/pages/dashboard.tsx",
                "export function Dashboard() { return null; }\nexport const dashboardHelper = 1;\n",
            ),
            (
                "app/pages/settings.tsx",
                "export function Settings() { return null; }\n",
            ),
            (
                "app/pages/skip.tsx",
                "export function Skipped() { return null; }\n",
            ),
            (
                "components/dead.tsx",
                "export function DeadComponent() { return null; }\n",
            ),
        ]);
        assert!(is_live(&snapshot, "app/pages/dashboard.tsx#Dashboard"));
        assert!(is_live(
            &snapshot,
            "app/pages/dashboard.tsx#dashboardHelper"
        ));
        assert!(is_live(&snapshot, "app/pages/settings.tsx#Settings"));
        assert!(is_candidate(&snapshot, "app/pages/skip.tsx#Skipped"));
        assert!(is_candidate(&snapshot, "components/dead.tsx#DeadComponent"));
    }

    #[test]
    fn require_context_respects_the_recursion_flag() {
        let snapshot = snapshot(&[
            (
                "app/page.tsx",
                "const icons = require.context('../icons', false, /\\.tsx$/);\n\
                 export default function Page() { return null; }\n\
                 void icons;\n",
            ),
            (
                "icons/star.tsx",
                "export function StarIcon() { return null; }\n",
            ),
            (
                "icons/nested/arrow.tsx",
                "export function ArrowIcon() { return null; }\n",
            ),
        ]);
        assert!(is_live(&snapshot, "icons/star.tsx#StarIcon"));
        assert!(is_candidate(&snapshot, "icons/nested/arrow.tsx#ArrowIcon"));
    }

    #[test]
    fn glob_excludes_anchor_at_the_common_base() {
        let snapshot = snapshot(&[
            (
                "app/page.tsx",
                "const pages = import.meta.glob(['./pages/a/*.tsx', './pages/b/*.tsx', '!**/skip.tsx']);\n\
                 export default function Page() { return null; }\n\
                 void pages;\n",
            ),
            (
                "app/pages/a/live.tsx",
                "export function ALive() { return null; }\n",
            ),
            (
                "app/pages/a/skip.tsx",
                "export function ASkip() { return null; }\n",
            ),
            (
                "app/pages/b/live.tsx",
                "export function BLive() { return null; }\n",
            ),
            (
                "app/pages/b/skip.tsx",
                "export function BSkip() { return null; }\n",
            ),
        ]);
        assert!(is_live(&snapshot, "app/pages/a/live.tsx#ALive"));
        assert!(is_live(&snapshot, "app/pages/b/live.tsx#BLive"));
        assert!(is_candidate(&snapshot, "app/pages/a/skip.tsx#ASkip"));
        assert!(is_candidate(&snapshot, "app/pages/b/skip.tsx#BSkip"));
    }

    #[test]
    fn glob_patterns_resolve_aliases_and_braces() {
        let snapshot = snapshot(&[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}"#,
            ),
            (
                "app/page.tsx",
                "const pages = import.meta.glob('@/pages/*.{ts,tsx}');\n\
                 export default function Page() { return null; }\n\
                 void pages;\n",
            ),
            (
                "src/pages/dashboard.ts",
                "export function Dashboard() { return null; }\n",
            ),
            (
                "src/pages/settings.tsx",
                "export function Settings() { return null; }\n",
            ),
        ]);
        assert!(is_live(&snapshot, "src/pages/dashboard.ts#Dashboard"));
        assert!(is_live(&snapshot, "src/pages/settings.tsx#Settings"));
    }

    #[test]
    fn dynamic_glob_patterns_fail_closed() {
        let snapshot = snapshot(&[
            (
                "app/page.tsx",
                "const pages = import.meta.glob(pattern);\n\
                 export default function Page() { return null; }\n\
                 void pages;\n",
            ),
            (
                "app/pages/dashboard.tsx",
                "export function Dashboard() { return null; }\n",
            ),
        ]);
        assert!(
            snapshot
                .unknowns
                .iter()
                .any(|unknown| unknown.scope == "repo"),
            "{:?}",
            snapshot.unknowns
        );
        assert!(!is_candidate(
            &snapshot,
            "app/pages/dashboard.tsx#Dashboard"
        ));
    }

    /// A project can state what a runtime specifier loads. Without that, the
    /// access hides candidates and says how many.
    #[test]
    fn declared_dynamic_targets_bound_an_unknown_specifier() {
        let files = [
            ("package.json", r#"{"name":"plugins","main":"src/main.ts"}"#),
            (
                "src/main.ts",
                "export const load = (name: string) => import(name);\n",
            ),
            ("src/plugins/a.ts", "export const a = 1;\n"),
            (
                "src/dead.ts",
                "export const dead = 1;\nexport const gone = 2;\n",
            ),
        ];
        let analyze = |targets: Option<Vec<&str>>| {
            let config = EngineConfig {
                dynamic_targets: targets
                    .map(|targets| shrike_core::DynamicTarget {
                        file: "src/*.ts".to_string(),
                        targets: targets.into_iter().map(ToString::to_string).collect(),
                    })
                    .into_iter()
                    .collect(),
                ..EngineConfig::default()
            };
            snapshot_with_config(&files, &config)
        };
        let message = |snapshot: &GraphSnapshot| {
            snapshot
                .diagnostics
                .iter()
                .find(|diagnostic| diagnostic.code == "unbounded_access_hides_candidates")
                .map(|diagnostic| diagnostic.message.clone())
        };

        let unbounded = analyze(None);
        assert!(is_live(&unbounded, "src/dead.ts#dead"));
        let hidden = message(&unbounded).expect("the hidden count");
        assert!(
            hidden.contains("3 symbol(s) in package `plugins`"),
            "{hidden}"
        );

        let bounded = analyze(Some(vec!["src/plugins/*.ts"]));
        assert!(is_live(&bounded, "src/plugins/a.ts#a"));
        assert!(is_candidate(&bounded, "src/dead.ts#dead"));
        assert!(bounded.unknowns.is_empty(), "{:?}", bounded.unknowns);
        assert_eq!(message(&bounded), None);

        let nothing = analyze(Some(Vec::new()));
        assert!(is_candidate(&nothing, "src/plugins/a.ts#a"));

        let mistaken = analyze(Some(vec!["src/plugin/*.ts"]));
        assert!(
            is_live(&mistaken, "src/dead.ts#dead"),
            "a declaration that matches nothing must not remove the protection"
        );
    }

    /// `import { used } from "./barrel"` through `export *` keeps one name. Any
    /// use that can observe the whole barrel keeps them all.
    #[test]
    fn an_export_star_barrel_keeps_only_what_its_importers_can_reach() {
        for (case, main, narrow) in [
            ("named", "import { used } from \"./barrel\";\nused;\n", true),
            (
                "re-exported by name",
                "export { used } from \"./barrel\";\n",
                true,
            ),
            (
                "namespace value",
                "import * as all from \"./barrel\";\nconsole.log(all);\n",
                false,
            ),
            (
                "computed",
                "import * as all from \"./barrel\";\nall[process.argv[2]];\n",
                false,
            ),
            (
                "dynamic",
                "import(\"./barrel\").then((all) => console.log(all));\n",
                false,
            ),
            (
                "require",
                "const all = require(\"./barrel\");\nconsole.log(all);\n",
                false,
            ),
            ("entry barrel", "export * from \"./barrel\";\n", false),
            ("aliased", "export * as all from \"./barrel\";\n", false),
            (
                "unknown name",
                "import { missing } from \"./barrel\";\nmissing;\n",
                false,
            ),
        ] {
            let snapshot = snapshot(&[
                ("package.json", r#"{"name":"star","main":"src/main.ts"}"#),
                ("src/main.ts", main),
                ("src/barrel.ts", "export * from \"./inner\";\n"),
                ("src/inner.ts", "export * from \"./impl\";\n"),
                (
                    "src/impl.ts",
                    "export const used = 1;\nexport const other = 2;\n",
                ),
            ]);
            assert!(
                is_live(&snapshot, "src/impl.ts#used"),
                "{case}: {:?}",
                snapshot.candidates
            );
            assert_eq!(
                is_candidate(&snapshot, "src/impl.ts#other"),
                narrow,
                "{case}: {:?}",
                snapshot.candidates
            );
        }
    }

    /// `window[name]` reads the global object. A classic script's top-level
    /// function is on it; an ES module's own declaration never is.
    #[test]
    fn a_global_object_access_keeps_scripts_but_not_modules() {
        let snapshot = snapshot(&[
            (
                "package.json",
                r#"{"name":"globals","main":"src/index.ts"}"#,
            ),
            (
                "src/index.ts",
                "export function read(name: string) { return (window as any, window[name]); }\n",
            ),
            ("src/module.ts", "export const unused = 1;\n"),
            ("src/legacy.js", "function onLegacyClick() { return 1; }\n"),
        ]);
        assert!(
            is_candidate(&snapshot, "src/module.ts#unused"),
            "{:?}",
            snapshot.candidates
        );
        assert!(is_live(&snapshot, "src/legacy.js#onLegacyClick"));
    }

    #[test]
    fn dynamic_unknown_widens_only_its_own_package() {
        let snapshot = snapshot(&[
            (
                "package.json",
                r#"{"name":"root","private":true,"workspaces":["packages/*"]}"#,
            ),
            ("packages/a/package.json", r#"{"name":"@acme/a"}"#),
            ("packages/b/package.json", r#"{"name":"@acme/b"}"#),
            (
                "packages/a/src/index.ts",
                "const name = 'value';\n\
                 export function load(): Promise<unknown> { return import(name); }\n",
            ),
            (
                "packages/b/src/dead.ts",
                "export function dead() { return 1; }\n",
            ),
        ]);
        let unknown = snapshot
            .unknowns
            .iter()
            .find(|unknown| unknown.reason == "dynamic specifier cannot be bounded")
            .expect("dynamic unknown");
        assert_eq!(unknown.scope, "package", "{:?}", snapshot.unknowns);
        assert_eq!(unknown.package.as_deref(), Some("@acme/a"));
        assert!(!is_live(&snapshot, "packages/b/src/dead.ts#dead"));
        assert!(is_candidate(&snapshot, "packages/b/src/dead.ts#dead"));
    }

    #[test]
    fn re_exports_provide_module_evidence_and_type_refs() {
        let snapshot = snapshot(&[
            (
                "package.json",
                r#"{"name":"reexport-app","private":true,"dependencies":{"runtime-pkg":"1.0.0","star-pkg":"1.0.0"}}"#,
            ),
            (
                "src/index.ts",
                "export { value } from \"runtime-pkg\";\nexport * from \"star-pkg\";\nexport type { Shape } from \"type-pkg\";\n",
            ),
        ]);
        let module = snapshot
            .modules
            .iter()
            .find(|module| module.path == "src/index.ts")
            .expect("module");
        assert!(
            module.specifiers.contains(&"runtime-pkg".to_string()),
            "{:?}",
            module.specifiers
        );
        assert!(
            module.specifiers.contains(&"star-pkg".to_string()),
            "{:?}",
            module.specifiers
        );
        assert!(
            module.external.contains(&"runtime-pkg".to_string()),
            "{:?}",
            module.external
        );
        assert!(
            module.external.contains(&"star-pkg".to_string()),
            "{:?}",
            module.external
        );
        assert!(
            !module.specifiers.contains(&"type-pkg".to_string()),
            "{:?}",
            module.specifiers
        );
        assert!(
            !module.external.contains(&"type-pkg".to_string()),
            "{:?}",
            module.external
        );
        assert!(
            module.type_refs.contains(&"type-pkg".to_string()),
            "{:?}",
            module.type_refs
        );
    }
}
