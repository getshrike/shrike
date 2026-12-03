use std::collections::{HashMap, HashSet};

use shrike_core::{PROTOCOL_VERSION, TOOL_VERSION};
use shrike_graph::{GraphSnapshot, SymbolRecord};

use crate::types::Trigger;

pub(crate) struct DeltaIndex<'a> {
    pub(crate) base_edges_by_pair: HashMap<(&'a str, &'a str), Vec<&'a str>>,
    pub(crate) head_edges: HashSet<(&'a str, &'a str, &'a str)>,
    pub(crate) base_symbols: HashMap<&'a str, &'a SymbolRecord>,
    pub(crate) head_symbols: HashMap<&'a str, &'a SymbolRecord>,
    pub(crate) base_files: HashMap<&'a str, &'a str>,
    pub(crate) head_files: HashMap<&'a str, &'a str>,
    pub(crate) base_route_entry_files: HashSet<&'a str>,
}

pub(crate) fn comparability(base: &GraphSnapshot, head: &GraphSnapshot) -> Option<String> {
    if base.config_hash != head.config_hash {
        return Some("configuration hash changed between base and head".to_string());
    }
    if base.resolver_hash != head.resolver_hash {
        return Some("resolver configuration changed between base and head".to_string());
    }
    if base.protocol_version != head.protocol_version || base.protocol_version != PROTOCOL_VERSION {
        return Some("protocol version changed between base and head".to_string());
    }
    if base.tool_version != head.tool_version || base.tool_version != TOOL_VERSION {
        return Some("tool version changed between base and head".to_string());
    }
    if base.schema_version != head.schema_version {
        return Some("snapshot schema version changed between base and head".to_string());
    }
    None
}

pub(crate) fn attribute(witness: &[String], index: &DeltaIndex<'_>) -> (Trigger, String) {
    for pair in witness.windows(2) {
        let source = pair[0].as_str();
        let target = pair[1].as_str();
        let Some(existing) = index.base_edges_by_pair.get(&(source, target)) else {
            continue;
        };
        if existing.is_empty() {
            continue;
        }
        let still_there = existing
            .iter()
            .any(|kind| index.head_edges.contains(&(source, target, kind)));
        if !still_there {
            let kind = existing[0];
            // The trigger is the owner of the removed edge: the caller that
            // stopped importing/referencing the now-dead symbol. Fall back to
            // the target when the source has no symbol record.
            let source_file = index
                .base_symbols
                .get(source)
                .map(|symbol| symbol.file.as_str())
                .or_else(|| {
                    index
                        .head_symbols
                        .get(source)
                        .map(|symbol| symbol.file.as_str())
                });
            let file = source_file
                .or_else(|| {
                    index
                        .base_symbols
                        .get(target)
                        .map(|symbol| symbol.file.as_str())
                })
                .or_else(|| {
                    index
                        .head_symbols
                        .get(target)
                        .map(|symbol| symbol.file.as_str())
                })
                .unwrap_or_default()
                .to_string();
            let source_was_entry =
                source_file.is_some_and(|path| index.base_route_entry_files.contains(path));
            let source_deleted =
                source_file.is_some_and(|path| !index.head_files.contains_key(path));
            let trigger_kind = if source_deleted && source_was_entry {
                "removed-route"
            } else {
                match kind {
                    "jsx" => "removed-jsx",
                    "re-export" => "removed-re-export",
                    "dynamic" | "worker" => "changed-dynamic",
                    "import" => "removed-import",
                    _ => "removed-call",
                }
            };
            return (
                Trigger {
                    file,
                    kind: trigger_kind.to_string(),
                    change: format!("removed {kind} edge from {source} to {target}"),
                    certainty: "certain".to_string(),
                },
                "certain".to_string(),
            );
        }
    }
    // A changed file on the witness is the closest explanation.
    for key in witness {
        if let Some(base_symbol) = index.base_symbols.get(key.as_str()) {
            let changed = match index.head_symbols.get(key.as_str()) {
                None => true,
                Some(head_symbol) => {
                    let base_hash = index.base_files.get(base_symbol.file.as_str());
                    let head_hash = index.head_files.get(head_symbol.file.as_str());
                    match (base_hash, head_hash) {
                        (Some(a), Some(b)) => a != b,
                        _ => true,
                    }
                }
            };
            if changed {
                let kind = if !index.head_symbols.contains_key(key.as_str()) {
                    "removed-route"
                } else {
                    "indirect"
                };
                return (
                    Trigger {
                        file: base_symbol.file.clone(),
                        kind: kind.to_string(),
                        change: format!("changed symbol {key} on the last witness"),
                        certainty: "probable".to_string(),
                    },
                    "probable".to_string(),
                );
            }
        }
    }
    (
        Trigger {
            file: String::new(),
            kind: "indirect".to_string(),
            change: "no single edge explains the lost witness".to_string(),
            certainty: "probable".to_string(),
        },
        "probable".to_string(),
    )
}
