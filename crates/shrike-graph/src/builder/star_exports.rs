//! Liveness through `export * from "./module"`.
//!
//! An importer that names an export already has an edge to its declaration, so
//! a barrel that is only imported by name keeps nothing else alive. A barrel is
//! *open* when something can observe the full set of its names: it is an entry
//! or public API, it is used as a namespace or loaded dynamically, or an
//! imported name did not resolve. Only an open barrel keeps every export of the
//! modules it forwards, and it opens those modules in turn.

use std::collections::BTreeSet;

use shrike_core::{Span, file_of_symbol_key, is_component_file, module_symbol_key};
use shrike_syntax::BindingKind;

use super::Builder;
use super::support::edge;

impl Builder<'_> {
    /// Must run after entries and import edges are known.
    pub(super) fn build_star_edges(&mut self) {
        if self.export_alls.is_empty() {
            return;
        }
        let mut open = self.open_modules();
        let mut pending: Vec<String> = open.iter().cloned().collect();
        let mut edges = Vec::new();
        while let Some(file) = pending.pop() {
            let Some(sources) = self.export_alls.get(&file) else {
                continue;
            };
            for source in sources {
                let resolution = self.resolver.resolve_shared(&file, source);
                for target in resolution.targets() {
                    for key in self
                        .exports
                        .get(target)
                        .into_iter()
                        .flat_map(|map| map.values())
                    {
                        edges.push(edge(
                            &module_symbol_key(&file),
                            key,
                            "re-export",
                            "certain",
                            &file,
                            Span::default(),
                        ));
                    }
                    if open.insert(target.clone()) {
                        pending.push(target.clone());
                    }
                }
            }
        }
        self.edges.extend(edges);
    }

    /// Files whose complete export list is observable.
    fn open_modules(&self) -> BTreeSet<String> {
        let mut open: BTreeSet<String> = self
            .entries
            .iter()
            .map(|entry| file_of_symbol_key(&entry.symbol).to_string())
            .chain(self.public_files.iter().cloned())
            .chain(self.file_public.iter().cloned())
            .chain(
                self.namespaces
                    .values()
                    .flat_map(|names| names.values())
                    .flatten()
                    .cloned(),
            )
            .chain(self.unknowns.iter().map(|unknown| unknown.file.clone()))
            .chain(
                self.edges
                    .iter()
                    .filter(|edge| matches!(edge.kind.as_str(), "dynamic" | "worker"))
                    .map(|edge| file_of_symbol_key(&edge.target).to_string()),
            )
            .collect();
        for summary in self.summaries.iter() {
            // A template or MDX body can use names the script does not show.
            let opaque = summary.module_kind == "mdx" || is_component_file(&summary.path);
            for import in &summary.imports {
                let namespace = import
                    .bindings
                    .iter()
                    .any(|binding| matches!(binding.kind, BindingKind::Namespace));
                let names = import.bindings.iter().map(|binding| &binding.imported);
                self.open_unless_named(
                    &mut open,
                    summary,
                    &import.source,
                    names,
                    opaque || namespace,
                );
            }
            for export in &summary.re_exports {
                self.open_unless_named(
                    &mut open,
                    summary,
                    &export.source,
                    std::iter::once(&export.imported),
                    export.imported == "*",
                );
            }
            for export in &summary.export_alls {
                self.open_unless_named(
                    &mut open,
                    summary,
                    &export.source,
                    std::iter::empty(),
                    export.exported.is_some(),
                );
            }
            for import in &summary.type_imports {
                self.open_unless_named(
                    &mut open,
                    summary,
                    &import.source,
                    import.imported.iter(),
                    import.imported.is_none(),
                );
            }
        }
        open
    }

    /// Open the targets of one import unless every name it uses resolves in the
    /// only module it can load.
    fn open_unless_named<'n>(
        &self,
        open: &mut BTreeSet<String>,
        summary: &shrike_syntax::FileSummary,
        source: &str,
        mut names: impl Iterator<Item = &'n String>,
        observed: bool,
    ) {
        let resolution = self.resolver.resolve_shared(&summary.path, source);
        let mut targets = resolution.targets();
        let Some(first) = targets.next() else {
            return;
        };
        if observed
            || targets.next().is_some()
            || names.any(|name| self.resolve_export(first, name).is_none())
        {
            open.extend(resolution.targets().cloned());
        }
    }
}
