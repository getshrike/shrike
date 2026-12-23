use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use rayon::prelude::*;
use shrike_core::{
    EngineConfig, FastMap, FastSet, PROTOCOL_VERSION, SNAPSHOT_SCHEMA_VERSION, TIMING_ENV,
    TOOL_VERSION, fast_map, fast_map_with_capacity, fast_set, fast_set_with_capacity,
};
use shrike_resolve::Resolver;
use shrike_syntax::FileSummary;

use crate::snapshot::graph_hash;
use crate::types::GraphSnapshot;

macro_rules! timed {
    ($enabled:expr, $name:expr, $body:expr) => {{
        let __start = std::time::Instant::now();
        let __value = $body;
        if $enabled {
            eprintln!(
                "shrike build: {}={}ms",
                $name,
                __start.elapsed().as_millis()
            );
        }
        __value
    }};
}

mod analysis;
mod class_members;
mod component_props;
mod edges;
mod entries;
mod enum_members;
mod files;
mod imports;
mod namespace_members;
mod page_data;
mod star_exports;
mod support;

pub(crate) struct Builder<'a> {
    config: &'a EngineConfig,
    // Shared so per-pass snapshots are pointer copies instead of deep clones
    // of every file summary (declarations, references, enums, classes, ...).
    summaries: Arc<Vec<FileSummary>>,
    // file path -> index into `summaries`, so export resolution does not scan
    // the whole repository for every imported name.
    summary_index: FastMap<String, usize>,
    resolver: Resolver,
    symbols: Vec<crate::types::SymbolRecord>,
    symbol_index: FastMap<String, usize>,
    entries: Vec<crate::types::EntryRecord>,
    edges: Vec<crate::types::EdgeRecord>,
    modules: Vec<crate::types::ModuleRecord>,
    unknowns: Vec<crate::types::UnknownRecord>,
    diagnostics: Vec<shrike_core::Diagnostic>,
    files: Vec<crate::types::FileRecord>,
    // file -> exported name -> symbol key
    exports: FastMap<String, FastMap<String, String>>,
    // file -> local name -> symbol key
    locals: FastMap<String, FastMap<String, String>>,
    // file -> local import alias -> (target file, imported name)
    imports: FastMap<String, FastMap<String, (String, String)>>,
    // file -> namespace local alias -> target files
    namespaces: FastMap<String, FastMap<String, Vec<String>>>,
    export_alls: FastMap<String, Vec<String>>,
    package_of: FastMap<String, String>,
    // package directory -> parsed package.json. Route and framework detection
    // would otherwise re-read and re-parse the same manifest per file per pass.
    package_manifests: FastMap<String, Option<serde_json::Value>>,
    // Parsed `next.config.*` page extensions, computed once and reused by the
    // entry pass and four route-conflict passes.
    page_extensions: Option<BTreeMap<String, BTreeSet<String>>>,
    public_files: FastSet<String>,
    file_generated: FastMap<String, bool>,
    file_public: FastSet<String>,
    file_lines: FastMap<String, u32>,
    file_parse_ok: FastSet<String>,
}

/// Build a snapshot from already parsed summaries.
#[must_use]
pub fn build_snapshot(
    root: &Path,
    summaries: Vec<FileSummary>,
    config: &EngineConfig,
) -> GraphSnapshot {
    let mut summaries = summaries;
    summaries.sort_by(|a, b| a.path.cmp(&b.path));
    summaries.dedup_by(|a, b| a.path == b.path);
    let paths: Vec<String> = summaries
        .iter()
        .map(|summary| summary.path.clone())
        .collect();
    let resolver = Resolver::new(root, &paths, config);
    build_snapshot_with_resolver(summaries, config, resolver)
}

/// Build a snapshot using a resolver the caller already constructed. Callers
/// that key caches on the resolver hash use this to avoid resolving twice.
#[must_use]
pub fn build_snapshot_with_resolver(
    mut summaries: Vec<FileSummary>,
    config: &EngineConfig,
    resolver: Resolver,
) -> GraphSnapshot {
    summaries.sort_by(|a, b| a.path.cmp(&b.path));
    summaries.dedup_by(|a, b| a.path == b.path);
    let mut builder = Builder::new(config, summaries, resolver);
    builder.build();
    builder.finish()
}

impl<'a> Builder<'a> {
    /// Say how many symbols each unbounded access hides: symbols that no entry
    /// reaches and that would be reported if its targets were known. Accesses
    /// that widen the same scope are counted together at the first of them,
    /// because bounding only one of them changes nothing.
    fn hidden_candidates(
        &self,
        witnesses: &[crate::types::WitnessRecord],
        widened_by: &FastMap<String, usize>,
        eligible: impl Fn(&crate::types::SymbolRecord) -> bool,
    ) -> Vec<shrike_core::Diagnostic> {
        let mut hidden: std::collections::BTreeMap<usize, usize> =
            std::collections::BTreeMap::new();
        for witness in witnesses {
            let Some(&index) = witness.path.first().and_then(|root| widened_by.get(root)) else {
                continue;
            };
            if self
                .symbol_index
                .get(&witness.symbol)
                .is_some_and(|&symbol| eligible(&self.symbols[symbol]))
            {
                *hidden.entry(index).or_default() += 1;
            }
        }
        hidden
            .into_iter()
            .filter_map(|(index, symbols)| {
                let unknown = &self.unknowns[index];
                let place = match (unknown.scope.as_str(), &unknown.package) {
                    ("package", Some(package)) => format!("package `{package}`"),
                    ("repo", _) => "the repository".to_string(),
                    _ => return None,
                };
                let accesses = self
                    .unknowns
                    .iter()
                    .filter(|other| {
                        other.scope == unknown.scope
                            && (unknown.scope == "repo" || other.package == unknown.package)
                    })
                    .count();
                Some(
                    shrike_core::Diagnostic::info(
                        shrike_core::DiagnosticCategory::Other,
                        false,
                        "unbounded_access_hides_candidates",
                        format!(
                            "{}: {symbols} symbol(s) in {place} have no path from an entry and are kept only because of {accesses} unbounded access(es); state what they load in `dynamicTargets` to report them",
                            unknown.reason
                        ),
                    )
                    .in_file(&unknown.file)
                    .at(unknown.span),
                )
            })
            .collect()
    }

    /// Whether a file has its own top-level scope by ES module syntax. A file
    /// without it may be a classic script that declares globals.
    pub(crate) fn is_es_module(&self, path: &str) -> bool {
        self.summaries
            .binary_search_by(|summary| summary.path.as_str().cmp(path))
            .is_ok_and(|index| self.summaries[index].is_es_module())
    }

    /// Files whose dynamic code (`eval`, `new Function`) can read any local
    /// binding. Member-level diagnostics must abstain in these files even when
    /// the containing symbol is live.
    fn file_scope_opaque_files(&self) -> FastSet<String> {
        self.unknowns
            .iter()
            .filter(|unknown| unknown.scope == "file")
            .map(|unknown| unknown.file.clone())
            .collect()
    }

    pub(crate) fn new(
        config: &'a EngineConfig,
        summaries: Vec<FileSummary>,
        resolver: Resolver,
    ) -> Self {
        let mut summary_index = fast_map_with_capacity(summaries.len());
        for (index, summary) in summaries.iter().enumerate() {
            summary_index.insert(summary.path.clone(), index);
        }
        let read_manifest = |directory: &str| {
            let path = if directory.is_empty() {
                "package.json".to_string()
            } else {
                format!("{directory}/package.json")
            };
            resolver
                .source_text(&path)
                .and_then(|text| serde_json::from_str(&text).ok())
        };
        let mut package_manifests = fast_map_with_capacity(resolver.packages().len() + 1);
        for package in resolver.packages() {
            let manifest = read_manifest(&package.directory);
            package_manifests.insert(package.directory.clone(), manifest);
        }
        // Dependency checks consult the root manifest even when it is not
        // valid enough to be recorded as a package.
        if !package_manifests.contains_key("")
            && let Some(manifest) = read_manifest("")
        {
            package_manifests.insert(String::new(), Some(manifest));
        }
        let file_count = summaries.len();
        Self {
            config,
            summaries: Arc::new(summaries),
            summary_index,
            resolver,
            symbols: Vec::new(),
            symbol_index: fast_map(),
            entries: Vec::new(),
            edges: Vec::new(),
            modules: Vec::with_capacity(file_count),
            unknowns: Vec::new(),
            diagnostics: Vec::new(),
            files: Vec::with_capacity(file_count),
            exports: fast_map_with_capacity(file_count),
            locals: fast_map_with_capacity(file_count),
            imports: fast_map_with_capacity(file_count),
            namespaces: fast_map_with_capacity(file_count),
            export_alls: fast_map(),
            package_of: fast_map_with_capacity(file_count),
            package_manifests,
            page_extensions: None,
            public_files: fast_set(),
            file_generated: fast_map_with_capacity(file_count),
            file_public: fast_set(),
            file_lines: fast_map_with_capacity(file_count),
            file_parse_ok: fast_set_with_capacity(file_count),
        }
    }

    pub(crate) fn build(&mut self) {
        let timing = std::env::var_os(TIMING_ENV).is_some();
        timed!(timing, "files", self.build_files());
        timed!(timing, "symbols", self.build_symbols());
        timed!(
            timing,
            "invalid_client_exports",
            self.detect_invalid_client_exports()
        );
        timed!(
            timing,
            "invalid_server_exports",
            self.detect_invalid_server_exports()
        );
        timed!(
            timing,
            "misplaced_directives",
            self.detect_misplaced_directives()
        );
        timed!(timing, "resolve_imports", self.resolve_imports());
        timed!(
            timing,
            "mixed_barrels",
            self.detect_mixed_client_server_barrels()
        );
        timed!(
            timing,
            "client_server_leaks",
            self.detect_client_server_leaks()
        );
        timed!(timing, "edges", self.build_edges());
        timed!(timing, "entries", self.detect_entries());
        timed!(
            timing,
            "route_conflicts",
            self.detect_next_route_conflicts()
        );
        timed!(
            timing,
            "segment_conflicts",
            self.detect_next_segment_config_conflicts()
        );
        timed!(
            timing,
            "pages_router_exports",
            self.detect_next_pages_router_exports()
        );
        timed!(
            timing,
            "pages_router_conflicts",
            self.detect_next_pages_router_route_conflicts()
        );
        timed!(timing, "star_edges", self.build_star_edges());
        timed!(timing, "finish_edges", self.finish_edges());
    }

    pub(crate) fn finish(mut self) -> GraphSnapshot {
        let timing = std::env::var_os(TIMING_ENV).is_some();
        timed!(
            timing,
            "sort_symbols",
            self.symbols.par_sort_by(|a, b| {
                a.file
                    .cmp(&b.file)
                    .then_with(|| a.span.start.cmp(&b.span.start))
                    .then_with(|| a.kind.cmp(&b.kind))
                    .then_with(|| a.key.cmp(&b.key))
            })
        );
        // Recompute indices after sorting.
        let mut symbol_index = fast_map_with_capacity(self.symbols.len());
        for (index, symbol) in self.symbols.iter().enumerate() {
            symbol_index.insert(symbol.key.clone(), index);
        }
        self.symbol_index = symbol_index;
        for symbol in &mut self.symbols {
            // Use the declaration's own span. Counting from its first line to
            // the end of the file overstates impact for everything that is not
            // the final declaration (and the receipt is the product).
            symbol.lines = if symbol.span.line == 0 {
                1
            } else if symbol.span.end_line >= symbol.span.line {
                symbol.span.end_line - symbol.span.line + 1
            } else {
                self.file_lines
                    .get(&symbol.file)
                    .map_or(1, |lines| lines.saturating_sub(symbol.span.line) + 1)
                    .max(1)
            };
        }
        let analysis::Reachability {
            live,
            witnesses,
            mut proofs,
            widened_by,
        } = timed!(timing, "reachability", self.reachability());
        timed!(
            timing,
            "unused_component_props",
            self.detect_unused_component_props(&live)
        );
        // These passes only read the graph and return their own diagnostics.
        // The component-prop walk is largely sequential, while class/enum
        // collection fans out through rayon, so overlapping them keeps the
        // pool busy instead of waiting for each pass to finish in turn.
        let has_member_targets = self.summaries.iter().any(|summary| {
            summary.parse_status == shrike_syntax::ParseStatus::Ok
                && (!summary.enums.is_empty()
                    || !summary.classes.is_empty()
                    || !summary.namespaces.is_empty())
        });
        let (symbol_aliases, export_all_aliases) = if has_member_targets {
            rayon::join(
                || timed!(timing, "symbol_aliases", self.collect_symbol_aliases()),
                || {
                    timed!(
                        timing,
                        "export_all_aliases",
                        self.collect_export_all_aliases()
                    )
                },
            )
        } else {
            (fast_map(), fast_map())
        };
        let ((absent, enum_diags), (class_diags, (internal_only, sccs))) = rayon::join(
            || {
                rayon::join(
                    || {
                        timed!(
                            timing,
                            "absent_component_props",
                            self.detect_absent_component_props(&live)
                        )
                    },
                    || {
                        timed!(
                            timing,
                            "unused_enum_members",
                            self.detect_unused_enum_members(
                                &live,
                                &symbol_aliases,
                                &export_all_aliases
                            )
                        )
                    },
                )
            },
            || {
                rayon::join(
                    || {
                        timed!(
                            timing,
                            "unused_class_members",
                            self.detect_unused_class_members(
                                &live,
                                &symbol_aliases,
                                &export_all_aliases
                            )
                        )
                    },
                    || {
                        rayon::join(
                            || timed!(timing, "internal_only", self.internal_only(&live)),
                            || timed!(timing, "sccs", self.sccs()),
                        )
                    },
                )
            },
        );
        self.diagnostics.extend(absent);
        self.diagnostics.extend(enum_diags);
        self.diagnostics.extend(class_diags);
        timed!(
            timing,
            "unused_namespace_members",
            self.detect_unused_namespace_members(&live, &symbol_aliases, &export_all_aliases)
        );
        timed!(
            timing,
            "unused_page_data_keys",
            self.detect_unused_page_data_keys()
        );
        // Every dead named re-export is its own deletion candidate, even when
        // its target declaration is dead too. The declaration alone is not a
        // complete patch: the barrel line still names the removed symbol, so
        // deleting only the target leaves a dangling re-export. Fallow and Knip
        // report these aliases; Shrike reports both links so the batch removes
        // the declaration and every barrel specifier that exposed it.
        //
        // `export *` does not create per-name alias symbols, so this only
        // covers named re-exports whose specifier span the patch can remove.
        // A decorated class is instantiated or invoked by framework
        // machinery (DI containers, NestJS/Angular conventions) that no
        // static reference reaches, so the class itself abstains from
        // candidates like a public-API symbol. Its members already
        // abstain from member diagnostics through the opaque flag.
        let decorated_classes: FastSet<String> = self
            .summaries
            .iter()
            .flat_map(|summary| {
                summary
                    .classes
                    .iter()
                    .filter(|class| class.decorated)
                    .map(|class| {
                        shrike_core::symbol_key(
                            &summary.path,
                            if class.default {
                                "default"
                            } else {
                                class.name.as_str()
                            },
                        )
                    })
            })
            .collect();
        let eligible = |symbol: &crate::types::SymbolRecord| {
            symbol.kind != "module"
                && !symbol.entry
                && !symbol.public_api
                && !decorated_classes.contains(&symbol.key)
                && (self.config.include_generated || !symbol.generated)
                && self.file_parse_ok.contains(&symbol.file)
        };
        let candidates: Vec<String> = timed!(timing, "candidates", {
            self.symbols
                .iter()
                .filter(|symbol| !live.contains(&symbol.key) && eligible(symbol))
                .map(|symbol| symbol.key.clone())
                .collect()
        });
        let hidden = self.hidden_candidates(&witnesses, &widened_by, eligible);
        let candidate_set: FastSet<&str> = candidates.iter().map(String::as_str).collect();
        proofs.retain(|proof| candidate_set.contains(proof.symbol.as_str()));
        drop(candidate_set);
        let mut live_list: Vec<String> = live.into_iter().collect();
        live_list.par_sort_unstable();
        // The builder is consumed here, so move the large collections into the
        // snapshot instead of cloning every file, symbol, and edge.
        let modules = std::mem::take(&mut self.modules);
        let mut diagnostics = std::mem::take(&mut self.diagnostics);
        diagnostics.extend(hidden);
        for (tsconfig, specifier) in self.resolver.missing_configs() {
            diagnostics.push(
                shrike_core::Diagnostic::info(
                    shrike_core::DiagnosticCategory::Other,
                    false,
                    "missing_tsconfig_base",
                    format!(
                        "`{specifier}` was not found; path aliases it declares are not applied"
                    ),
                )
                .in_file(tsconfig),
            );
        }
        let unknowns = std::mem::take(&mut self.unknowns);
        let mut snapshot = timed!(
            timing,
            "snapshot",
            GraphSnapshot {
                schema_version: SNAPSHOT_SCHEMA_VERSION.to_string(),
                protocol_version: PROTOCOL_VERSION.to_string(),
                tool_version: TOOL_VERSION.to_string(),
                config_hash: self.config.config_hash(),
                resolver_hash: self.resolver.resolver_hash.clone(),
                files: std::mem::take(&mut self.files),
                symbols: std::mem::take(&mut self.symbols),
                modules,
                entries: std::mem::take(&mut self.entries),
                edges: std::mem::take(&mut self.edges),
                sccs,
                live: live_list,
                candidates,
                unused_files: Vec::new(),
                internal_only,
                witnesses: witnesses
                    .into_iter()
                    .filter(|witness| !witness.path.is_empty())
                    .collect(),
                proofs,
                unknowns,
                diagnostics,
                graph_hash: String::new(),
            }
        );
        timed!(timing, "unused_files", {
            snapshot.unused_files = crate::types::unused_files(&snapshot);
        });
        timed!(timing, "graph_hash", {
            snapshot.graph_hash = graph_hash(&snapshot);
        });
        snapshot
    }
}
