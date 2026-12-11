use rayon::prelude::*;
use shrike_core::{FastSet, Span, is_component_file, module_symbol_key, symbol_key};
use shrike_syntax::{FileSummary, MemberAccess, ParseStatus};

use super::Builder;
use crate::builder::support::edge;
use crate::types::{EdgeRecord, UnknownRecord};

impl<'a> Builder<'a> {
    pub(super) fn build_edges(&mut self) {
        let summaries = self.summaries.clone();
        // Each file builds its edges and unknowns independently. Collecting in
        // summary order and appending afterwards keeps the pre-sort stream
        // identical to the sequential version.
        let results: Vec<(Vec<EdgeRecord>, Vec<UnknownRecord>)> = summaries
            .par_iter()
            .filter(|summary| summary.parse_status == ParseStatus::Ok)
            .map(|summary| {
                let mut edges = Vec::new();
                let mut unknowns = Vec::new();
                self.build_summary_edges(summary, &mut edges, &mut unknowns);
                (edges, unknowns)
            })
            .collect();
        for (mut part, unknown_part) in results {
            self.edges.append(&mut part);
            self.unknowns.extend(unknown_part);
        }
    }

    fn build_summary_edges(
        &self,
        summary: &FileSummary,
        edges: &mut Vec<EdgeRecord>,
        unknowns: &mut Vec<UnknownRecord>,
    ) {
        let module = module_symbol_key(&summary.path);
        // Local names bound by a type-only import (`import type ...` or an
        // inline `type` specifier). The type checker verifies every type
        // reference in the file, including references from declarations
        // reachability never visits, so a referenced type-only binding is
        // credited from the module below.
        let type_only_locals: FastSet<&str> = summary
            .imports
            .iter()
            .flat_map(|import| {
                import
                    .bindings
                    .iter()
                    .filter(move |binding| import.type_only || binding.type_only)
                    .map(|binding| binding.local.as_str())
            })
            .collect();
        for declaration in &summary.declarations {
            let source = if declaration.default {
                symbol_key(&summary.path, "default")
            } else {
                self.locals
                    .get(&summary.path)
                    .and_then(|map| map.get(&declaration.name))
                    .cloned()
                    .unwrap_or_else(|| symbol_key(&summary.path, &declaration.name))
            };
            let refs = &declaration.references;
            let member_objects: FastSet<&str> = refs
                .module_members
                .iter()
                .map(|member| member.object.as_str())
                .collect();
            for identifier in &refs.module_identifiers {
                if identifier == &declaration.name {
                    continue;
                }
                if let Some(target) = self.local_or_imported(&summary.path, identifier) {
                    // A use of an imported binding is still an import edge for
                    // delta attribution, even though the edge starts at the
                    // referencing symbol instead of the module.
                    let imported = self.is_imported_binding(&summary.path, identifier);
                    if target != source {
                        edges.push(edge(
                            &source,
                            &target,
                            if imported { "import" } else { "reference" },
                            "certain",
                            &summary.path,
                            declaration.span,
                        ));
                    }
                    // An enum member read is evidence the enum is part of the
                    // API even when the reading declaration is dead (a type
                    // alias, for example). Credit the enum from its live module
                    // so an exported enum is never proposed for deletion only
                    // because its reader was unused.
                    if member_objects.contains(identifier.as_str()) && self.is_enum_symbol(&target)
                    {
                        edges.push(edge(
                            &module,
                            &target,
                            "reference",
                            "certain",
                            &summary.path,
                            Span::default(),
                        ));
                    }
                    // The same credit for a referenced type-only import:
                    // deleting the alias (or its target) breaks this file's
                    // typecheck even when the only referencing declaration
                    // is dead, because the file itself is still checked.
                    // A value import referenced only by a dead declaration
                    // gets no module credit and stays a candidate.
                    if imported
                        && type_only_locals.contains(identifier.as_str())
                        && target != module
                    {
                        edges.push(edge(
                            &module,
                            &target,
                            "import",
                            "type",
                            &summary.path,
                            Span::default(),
                        ));
                    }
                }
            }
            for jsx in &refs.module_jsx {
                if let Some(target) = self.local_or_imported(&summary.path, jsx)
                    && target != source
                {
                    edges.push(edge(
                        &source,
                        &target,
                        "jsx",
                        "certain",
                        &summary.path,
                        declaration.span,
                    ));
                }
            }
            self.add_member_edges(
                edges,
                unknowns,
                &source,
                &summary.path,
                declaration.span,
                &refs.module_members,
            );
            self.mark_namespace_value_uses(
                edges,
                unknowns,
                &source,
                &summary.path,
                declaration.span,
                &refs.module_free,
            );
        }
        // Module-level references keep top-level side effects and roots live.
        for identifier in &summary.module_refs.module_identifiers {
            if let Some(target) = self.local_or_imported(&summary.path, identifier) {
                let imported = self.is_imported_binding(&summary.path, identifier);
                edges.push(edge(
                    &module,
                    &target,
                    if imported { "import" } else { "reference" },
                    "certain",
                    &summary.path,
                    Span::default(),
                ));
            }
        }
        for jsx in &summary.module_refs.module_jsx {
            if let Some(target) = self.local_or_imported(&summary.path, jsx) {
                edges.push(edge(
                    &module,
                    &target,
                    "jsx",
                    "certain",
                    &summary.path,
                    Span::default(),
                ));
            }
        }
        self.add_member_edges(
            edges,
            unknowns,
            &module,
            &summary.path,
            Span::default(),
            &summary.module_refs.module_members,
        );
        self.mark_namespace_value_uses(
            edges,
            unknowns,
            &module,
            &summary.path,
            Span::default(),
            &summary.module_refs.module_free,
        );
        // A framework component's template is not parsed, but it can read any
        // binding the script exposes. Keep every script declaration live with
        // the component module so a template-only use is never a deletion
        // candidate. A component nobody imports still has a dead module, so
        // this does not keep an unused file alive.
        if is_component_file(&summary.path) {
            for declaration in &summary.declarations {
                if declaration.default {
                    let target = symbol_key(&summary.path, "default");
                    if target != module {
                        edges.push(edge(
                            &module,
                            &target,
                            "reference",
                            "certain",
                            &summary.path,
                            declaration.span,
                        ));
                    }
                    continue;
                }
                // A destructuring pattern declares several bindings, and the
                // template can read any of them. Using only `declaration.name`
                // leaves every name but the first reportable despite the
                // template reading it.
                for name in &declaration.names {
                    let target = self
                        .locals
                        .get(&summary.path)
                        .and_then(|map| map.get(name))
                        .cloned()
                        .unwrap_or_else(|| symbol_key(&summary.path, name));
                    if target != module {
                        edges.push(edge(
                            &module,
                            &target,
                            "reference",
                            "certain",
                            &summary.path,
                            declaration.span,
                        ));
                    }
                }
            }
        }
        for re_export in &summary.re_exports {
            let source = symbol_key(&summary.path, &re_export.exported);
            let resolution = self
                .resolver
                .resolve_shared(&summary.path, &re_export.source);
            for target_file in resolution.targets() {
                if let Some(target) = self.resolve_export(target_file, &re_export.imported) {
                    edges.push(edge(
                        &source,
                        &target,
                        "re-export",
                        "certain",
                        &summary.path,
                        re_export.span,
                    ));
                }
            }
        }
        // `export { X }` can re-export an imported binding instead of a
        // local declaration. The alias symbol is created with the other
        // exports; connect it to the resolved import so the chain is
        // actionable exactly like `export { X } from "./module"`.
        for local_export in &summary.local_exports {
            if self
                .locals
                .get(&summary.path)
                .is_some_and(|map| map.contains_key(&local_export.local))
            {
                continue;
            }
            let source = symbol_key(&summary.path, &local_export.exported);
            let target = self
                .imports
                .get(&summary.path)
                .and_then(|map| map.get(&local_export.local))
                .and_then(|(target_file, imported)| self.resolve_export(target_file, imported));
            if let Some(target) = target {
                edges.push(edge(
                    &source,
                    &target,
                    "re-export",
                    "certain",
                    &summary.path,
                    local_export.span,
                ));
            }
        }
        if let Some(alls) = self.export_alls.get(&summary.path) {
            for source in alls {
                let resolution = self.resolver.resolve_shared(&summary.path, source);
                for target_file in resolution.targets() {
                    if let Some(target_exports) = self.exports.get(target_file) {
                        for target in target_exports.values() {
                            edges.push(edge(
                                &module,
                                target,
                                "re-export",
                                "certain",
                                &summary.path,
                                Span::default(),
                            ));
                        }
                    }
                }
            }
        }
    }

    fn add_member_edges(
        &self,
        edges: &mut Vec<EdgeRecord>,
        unknowns: &mut Vec<UnknownRecord>,
        source: &str,
        path: &str,
        span: Span,
        members: &[MemberAccess],
    ) {
        for member in members {
            let Some(target_files) = self
                .namespaces
                .get(path)
                .and_then(|map| map.get(&member.object))
            else {
                continue;
            };
            for target_file in target_files {
                match &member.property {
                    Some(property) => {
                        if let Some(target) = self.resolve_export(target_file, property) {
                            edges.push(edge(source, &target, "reference", "certain", path, span));
                        } else {
                            unknowns.push(UnknownRecord {
                                reason: format!("unknown member `{}`", member.object),
                                scope: "module".to_string(),
                                package: self.package_of.get(path).cloned(),
                                file: target_file.clone(),
                                span,
                            });
                        }
                    }
                    None => {
                        unknowns.push(UnknownRecord {
                            reason: format!("computed member access on `{}`", member.object),
                            scope: "module".to_string(),
                            package: self.package_of.get(path).cloned(),
                            file: target_file.clone(),
                            span,
                        });
                    }
                }
            }
        }
    }

    /// A namespace binding used as a value (`const all = { ...UI }`, a
    /// destructured `const { Button } = UI`, `Object.keys(UI)`) can reach any
    /// export. Widen only that target module rather than guessing one member.
    fn mark_namespace_value_uses(
        &self,
        edges: &mut Vec<EdgeRecord>,
        unknowns: &mut Vec<UnknownRecord>,
        source: &str,
        path: &str,
        span: Span,
        free: &[String],
    ) {
        let mut targets = Vec::new();
        if let Some(namespaces) = self.namespaces.get(path) {
            for identifier in free {
                if let Some(files) = namespaces.get(identifier) {
                    targets.extend(files.iter().cloned());
                }
            }
        }
        targets.sort();
        targets.dedup();
        for target in targets {
            let mut referenced = false;
            if let Some(exports) = self.exports.get(&target) {
                let mut keys: Vec<&String> = exports.values().collect();
                keys.sort();
                for key in keys {
                    if key.as_str() != source {
                        edges.push(edge(source, key, "reference", "certain", path, span));
                    }
                    referenced = true;
                }
            }
            if !referenced {
                unknowns.push(UnknownRecord {
                    reason: format!("namespace import used as a value in `{path}`"),
                    scope: "module".to_string(),
                    package: self.package_of.get(path).cloned(),
                    file: target,
                    span,
                });
            }
        }
    }

    pub(super) fn finish_edges(&mut self) {
        // Stable parallel sort: the pre-sort stream is deterministic, so equal
        // keys keep their original order and the snapshot bytes are unchanged.
        self.edges.par_sort_by(|a, b| {
            a.source
                .cmp(&b.source)
                .then_with(|| a.target.cmp(&b.target))
                .then_with(|| a.kind.cmp(&b.kind))
                .then_with(|| a.file.cmp(&b.file))
                .then_with(|| a.span.start.cmp(&b.span.start))
        });
        self.edges.dedup();
        self.entries.sort_by(|a, b| {
            a.symbol
                .cmp(&b.symbol)
                .then_with(|| a.framework.cmp(&b.framework))
        });
        self.entries
            .dedup_by(|a, b| a.symbol == b.symbol && a.framework == b.framework);
    }
}
