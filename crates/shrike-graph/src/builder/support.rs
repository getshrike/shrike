use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};

use shrike_core::symbol_key;
use shrike_syntax::DeclarationKind;

pub(crate) use shrike_core::parent_dir;

use super::Builder;
use crate::types::EdgeRecord;

/// Local export aliases and re-exports are separate symbols from their target
/// declarations. Walk each alias chain (breaking cycles deterministically) to
/// resolve the underlying symbol key.
pub(super) fn resolve_alias<'a>(
    aliases: &'a BTreeMap<String, String>,
    key: &'a str,
) -> Cow<'a, str> {
    let mut current = key;
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    while let Some(next) = aliases.get(current) {
        if !seen.insert(current) {
            break;
        }
        current = next;
    }
    Cow::Borrowed(current)
}

impl Builder<'_> {
    /// Collect transitive alias -> target symbol mappings from local export
    /// aliases and explicit named re-exports across the repository once.
    pub(super) fn collect_symbol_aliases(&self) -> BTreeMap<String, String> {
        let mut direct = BTreeMap::new();
        for summary in self.summaries.iter() {
            for local_export in &summary.local_exports {
                let alias = symbol_key(&summary.path, &local_export.exported);
                if let Some(target) = self.local_or_imported(&summary.path, &local_export.local) {
                    direct.insert(alias, target);
                }
            }
            for re_export in &summary.re_exports {
                let alias = symbol_key(&summary.path, &re_export.exported);
                let resolution = self.resolver.resolve(&summary.path, &re_export.source);
                for target_file in resolution.targets() {
                    if let Some(target) =
                        self.resolve_export(target_file, &re_export.imported, &mut BTreeSet::new())
                    {
                        direct.insert(alias.clone(), target);
                    }
                }
            }
        }
        let mut resolved = BTreeMap::new();
        for alias in direct.keys() {
            let target = resolve_alias(&direct, alias);
            if target.as_ref() != alias.as_str() {
                resolved.insert(alias.clone(), target.into_owned());
            }
        }
        resolved
    }

    /// `export * as ns from "./module"` creates a namespace-like alias symbol
    /// mapping the exported symbol key to all target files of the re-export.
    pub(super) fn collect_export_all_aliases(&self) -> BTreeMap<String, Vec<String>> {
        let mut aliases = BTreeMap::new();
        for summary in self.summaries.iter() {
            for export_all in &summary.export_alls {
                let Some(exported) = &export_all.exported else {
                    continue;
                };
                let key = symbol_key(&summary.path, exported);
                let targets: Vec<String> = self
                    .resolver
                    .resolve(&summary.path, &export_all.source)
                    .targets()
                    .cloned()
                    .collect();
                if !targets.is_empty() {
                    aliases.insert(key, targets);
                }
            }
        }
        aliases
    }
}

pub(crate) fn edge(
    source: &str,
    target: &str,
    kind: &str,
    certainty: &str,
    file: &str,
    span: shrike_core::Span,
) -> EdgeRecord {
    EdgeRecord {
        source: source.to_string(),
        target: target.to_string(),
        kind: kind.to_string(),
        certainty: certainty.to_string(),
        file: file.to_string(),
        span,
    }
}

pub(crate) fn declaration_kind(kind: DeclarationKind) -> &'static str {
    match kind {
        DeclarationKind::Function => "function",
        DeclarationKind::Class => "class",
        DeclarationKind::Variable => "variable",
        DeclarationKind::Type => "type",
        DeclarationKind::Interface => "interface",
        DeclarationKind::Enum => "enum",
        DeclarationKind::Namespace => "namespace",
        DeclarationKind::Default => "default",
    }
}

pub(crate) fn route_of(path: &str) -> Option<String> {
    let stripped = path
        .strip_prefix("app/")
        .or_else(|| path.split_once("/app/").map(|(_, rest)| rest))
        .or_else(|| path.strip_prefix("pages/"))
        .or_else(|| path.split_once("/pages/").map(|(_, rest)| rest))?;
    let mut route = stripped.to_string();
    for suffix in [".tsx", ".ts", ".jsx", ".js", ".mdx"] {
        if let Some(stem) = route.strip_suffix(suffix) {
            route = stem.to_string();
            break;
        }
    }
    for suffix in ["/page", "/route", "/layout", "/index"] {
        if let Some(stem) = route.strip_suffix(suffix) {
            route = stem.to_string();
        }
    }
    if route.is_empty() {
        route = "/".to_string();
    } else if !route.starts_with('/') {
        route = format!("/{route}");
    }
    Some(route)
}
