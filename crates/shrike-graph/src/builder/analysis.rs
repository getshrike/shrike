use std::collections::VecDeque;

use rayon::prelude::*;
use shrike_core::{
    FastMap, FastSet, NO_WITNESS_REASON, fast_map, fast_map_with_capacity, fast_set,
    fast_set_with_capacity,
};

use super::Builder;
use crate::types::{EdgeRecord, ProofRecord, WitnessRecord};

/// The live set and how each member became live.
pub(super) struct Reachability {
    pub(super) live: FastSet<String>,
    pub(super) witnesses: Vec<WitnessRecord>,
    pub(super) proofs: Vec<ProofRecord>,
    /// Symbols that no entry reaches and an unknown keeps alive, by the index
    /// of the unknown that widened their scope first. Only witness roots are
    /// listed; every other symbol is found through its witness path.
    pub(super) widened_by: FastMap<String, usize>,
}

impl<'a> Builder<'a> {
    pub(super) fn reachability(&self) -> Reachability {
        let mut outgoing: FastMap<&str, Vec<&EdgeRecord>> =
            fast_map_with_capacity(self.symbols.len());
        let mut incoming: FastMap<&str, Vec<&EdgeRecord>> =
            fast_map_with_capacity(self.symbols.len());
        for edge in &self.edges {
            outgoing.entry(&edge.source).or_default().push(edge);
            incoming.entry(&edge.target).or_default().push(edge);
        }
        // Every live symbol expands once, so sort each adjacency list once
        // rather than cloning and sorting it on every visit.
        for edges in outgoing.values_mut() {
            if edges.len() > 1 {
                edges.sort_by(|a, b| a.target.cmp(&b.target).then_with(|| a.kind.cmp(&b.kind)));
            }
        }
        // BFS membership borrows `&str` directly to avoid cloning 30k strings in
        // the traversal loop.
        let mut live: FastSet<&str> = fast_set_with_capacity(self.symbols.len());
        // Parent links borrow from `self.edges`: a witness path only needs the
        // source of the edge that first reached the symbol.
        let mut parent: FastMap<&str, &str> = fast_map_with_capacity(self.symbols.len());
        let mut queue: VecDeque<&str> = VecDeque::new();
        let mut entries: Vec<&crate::types::EntryRecord> = self.entries.iter().collect();
        entries.sort_by(|a, b| a.symbol.cmp(&b.symbol));
        for entry in entries {
            if live.insert(entry.symbol.as_str()) {
                queue.push_back(entry.symbol.as_str());
            }
        }
        // Unknown edges widen the live set in their bounded scope. Widened
        // symbols are seeded into the queue like entries: a symbol that is live
        // must expand its own references, or its helpers are misreported as
        // dead.
        let mut widened_repo = false;
        let mut seen_packages: FastSet<(&str, bool)> = fast_set();
        let mut seen_modules: FastSet<&str> = fast_set();
        let mut seen_files: FastSet<&str> = fast_set();
        let mut file_set: Option<FastSet<&str>> = None;
        let mut symbols_by_file: Option<FastMap<&str, Vec<&str>>> = None;
        let mut symbols_by_package: Option<FastMap<&str, Vec<&str>>> = None;

        let mut widened_by: FastMap<String, usize> = fast_map();
        // Everything an entry reaches is settled first. A symbol that becomes
        // live afterwards is live only because of an unknown.
        for widening in [false, true] {
            if widening {
                for (index, unknown) in self.unknowns.iter().enumerate() {
                    match unknown.scope.as_str() {
                        "repo" => {
                            if widened_repo {
                                continue;
                            }
                            widened_repo = true;
                            for symbol in &self.symbols {
                                if live.insert(symbol.key.as_str()) {
                                    queue.push_back(symbol.key.as_str());
                                    widened_by.insert(symbol.key.as_str().to_string(), index);
                                }
                            }
                        }
                        "package" => {
                            if widened_repo {
                                continue;
                            }
                            let Some(package) = unknown.package.as_deref() else {
                                continue;
                            };
                            // A top-level declaration of an ES module is not on the
                            // global object; only a script file's declaration is.
                            let scripts_only = unknown.reason == shrike_core::GLOBAL_ACCESS_REASON;
                            if seen_packages.contains(&(package, false))
                                || !seen_packages.insert((package, scripts_only))
                            {
                                continue;
                            }
                            let by_package = symbols_by_package.get_or_insert_with(|| {
                                let mut grouped: FastMap<&str, Vec<&str>> = fast_map();
                                for symbol in &self.symbols {
                                    if let Some(pkg) = self.package_of.get(&symbol.file) {
                                        grouped
                                            .entry(pkg.as_str())
                                            .or_default()
                                            .push(symbol.key.as_str());
                                    }
                                }
                                grouped
                            });
                            if let Some(keys) = by_package.get(package) {
                                for &key in keys {
                                    if scripts_only
                                        && self.is_es_module(shrike_core::file_of_symbol_key(key))
                                    {
                                        continue;
                                    }
                                    if live.insert(key) {
                                        queue.push_back(key);
                                        widened_by.insert(key.to_string(), index);
                                    }
                                }
                            }
                        }
                        "module" => {
                            if !seen_modules.insert(unknown.file.as_str()) {
                                continue;
                            }
                            let known_files = file_set.get_or_insert_with(|| {
                                self.files.iter().map(|file| file.path.as_str()).collect()
                            });
                            if known_files.contains(unknown.file.as_str())
                                && let Some(exports) = self.exports.get(&unknown.file)
                            {
                                for key in exports.values() {
                                    if live.insert(key.as_str()) {
                                        queue.push_back(key.as_str());
                                        widened_by.insert(key.as_str().to_string(), index);
                                    }
                                }
                            }
                        }
                        "file" => {
                            // `eval` and `new Function` can read any binding in the
                            // file, including private declarations that never leave it.
                            if widened_repo || !seen_files.insert(unknown.file.as_str()) {
                                continue;
                            }
                            let by_file = symbols_by_file.get_or_insert_with(|| {
                                let mut grouped: FastMap<&str, Vec<&str>> = fast_map();
                                for symbol in &self.symbols {
                                    grouped
                                        .entry(symbol.file.as_str())
                                        .or_default()
                                        .push(symbol.key.as_str());
                                }
                                grouped
                            });
                            if let Some(keys) = by_file.get(unknown.file.as_str()) {
                                for &key in keys {
                                    if live.insert(key) {
                                        queue.push_back(key);
                                        widened_by.insert(key.to_string(), index);
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            while let Some(source) = queue.pop_front() {
                if let Some(edges) = outgoing.get(source) {
                    for edge in edges {
                        // A pure-initializer local referenced only at module level
                        // (the `void name;` shape) is not made live by its own
                        // module symbol: evaluating the initializer cannot run
                        // user code, so the binding and its module-level
                        // references are removable together. Side-effectful
                        // initializers keep the edge and stay live. A component
                        // script is excluded: its template is not parsed, so a
                        // binding with no script reference may still be rendered
                        // or bound as an event handler (R11).
                        let pure_module_edge = self
                            .symbol_index
                            .get(edge.target.as_str())
                            .is_some_and(|&index| {
                                let target = &self.symbols[index];
                                target.pure_initializer
                                    && target.module_only_trivial_refs
                                    && !target.exported
                                    && target.kind == "variable"
                                    && edge.source == shrike_core::module_symbol_key(&target.file)
                                    && !shrike_core::is_component_file(&target.file)
                            });
                        if pure_module_edge {
                            continue;
                        }
                        if live.insert(edge.target.as_str()) {
                            parent.insert(edge.target.as_str(), edge.source.as_str());
                            queue.push_back(edge.target.as_str());
                        }
                    }
                }
            }
        }
        let mut live_sorted: Vec<&str> = live.iter().copied().collect();
        live_sorted.par_sort_unstable();
        let witnesses: Vec<WitnessRecord> = live_sorted
            .par_iter()
            .map(|&symbol| {
                let mut path = vec![symbol.to_string()];
                let mut current = symbol;
                let mut guard = 0;
                while let Some(&next) = parent.get(current) {
                    path.push(next.to_string());
                    current = next;
                    guard += 1;
                    if guard > 4096 {
                        break;
                    }
                }
                path.reverse();
                WitnessRecord {
                    symbol: symbol.to_string(),
                    path,
                }
            })
            .collect();
        let proofs: Vec<ProofRecord> = self
            .symbols
            .par_iter()
            .filter(|symbol| !live.contains(symbol.key.as_str()))
            .map(|symbol| {
                let incoming_edges = incoming.get(symbol.key.as_str()).map_or(0, Vec::len);
                let outgoing_edges = outgoing.get(symbol.key.as_str()).map_or(0, Vec::len);
                let own_module_key = shrike_core::module_symbol_key(&symbol.file);
                let pure_module_only = symbol.pure_initializer
                    && symbol.module_only_trivial_refs
                    && !symbol.exported
                    && symbol.kind == "variable"
                    && !shrike_core::is_component_file(&symbol.file)
                    && incoming.get(symbol.key.as_str()).is_some_and(|edges| {
                        !edges.is_empty() && edges.iter().all(|edge| edge.source == own_module_key)
                    });
                ProofRecord {
                    symbol: symbol.key.clone(),
                    reason: if symbol.public_api {
                        "blocked by public API".to_string()
                    } else if symbol.generated && !self.config.include_generated {
                        "blocked by generated file".to_string()
                    } else if symbol.entry {
                        "entry".to_string()
                    } else if pure_module_only {
                        "referenced only at module level with a pure initializer".to_string()
                    } else if incoming_edges == 0 && outgoing_edges == 0 {
                        "no witness; isolated symbol".to_string()
                    } else {
                        NO_WITNESS_REASON.to_string()
                    },
                    incoming: incoming
                        .get(symbol.key.as_str())
                        .map_or_else(Vec::new, |edges| {
                            edges.iter().map(|edge| edge.source.clone()).collect()
                        }),
                    outgoing: outgoing
                        .get(symbol.key.as_str())
                        .map_or_else(Vec::new, |edges| {
                            edges.iter().map(|edge| edge.target.clone()).collect()
                        }),
                }
            })
            .collect();
        let mut owned_live: FastSet<String> = fast_set_with_capacity(live_sorted.len());
        for key in live_sorted {
            owned_live.insert(key.to_string());
        }
        Reachability {
            live: owned_live,
            witnesses,
            proofs,
            widened_by,
        }
    }

    /// Exported symbols that are live only because their own file references
    /// them. A cross-file edge proves external use; same-file `re-export`
    /// aliases propagate that proof to the local symbol they expose. A type
    /// imported externally also makes the types in its shape externally
    /// visible, so type-to-type references propagate too. Value references do
    /// not: a helper used by an externally called function stays internal and
    /// can be de-exported.
    pub(super) fn internal_only(&self, live: &FastSet<String>) -> Vec<String> {
        // A cross-file use only proves external visibility when the using
        // symbol is live. Imports and re-exports from dead modules cannot
        // reach the symbol today, so they must not keep a same-file-only
        // export out of `internalOnly`. Unknown source keys fail closed and
        // count as external.
        let mut known: FastSet<&str> = fast_set_with_capacity(self.symbols.len());
        let mut type_only: FastSet<&str> = fast_set();
        for symbol in &self.symbols {
            known.insert(symbol.key.as_str());
            if symbol.type_only {
                type_only.insert(symbol.key.as_str());
            }
        }
        let counts_as_external = |key: &str| !known.contains(key) || live.contains(key);
        // Same-file re-export and type-to-type reference edges propagate
        // external visibility. Build that adjacency and the external set in
        // one pass over the edges, borrowing keys instead of cloning them:
        // this set and its worklist can hold most of the graph.
        let mut external: FastSet<&str> = fast_set();
        let mut propagates: FastMap<&str, Vec<&str>> = fast_map();
        for edge in &self.edges {
            if shrike_core::file_of_symbol_key(&edge.source)
                != shrike_core::file_of_symbol_key(&edge.target)
            {
                if counts_as_external(&edge.source) {
                    external.insert(edge.target.as_str());
                }
                continue;
            }
            let propagates_edge = edge.kind == "re-export"
                || (edge.kind == "reference"
                    && type_only.contains(edge.source.as_str())
                    && type_only.contains(edge.target.as_str()));
            if propagates_edge {
                propagates
                    .entry(edge.source.as_str())
                    .or_default()
                    .push(edge.target.as_str());
            }
        }
        let mut queue: VecDeque<&str> = external.iter().copied().collect();
        while let Some(source) = queue.pop_front() {
            if !counts_as_external(source) {
                continue;
            }
            if let Some(targets) = propagates.get(source) {
                for target in targets {
                    if external.insert(*target) {
                        queue.push_back(*target);
                    }
                }
            }
        }
        self.symbols
            .iter()
            .filter(|symbol| {
                symbol.exported
                    && !symbol.entry
                    && !symbol.public_api
                    && !symbol.generated
                    && live.contains(&symbol.key)
                    && !external.contains(symbol.key.as_str())
            })
            .map(|symbol| symbol.key.clone())
            .collect()
    }

    pub(super) fn sccs(&self) -> Vec<Vec<String>> {
        // Tarjan over symbol keys, iterative to avoid recursion limits.
        let keys: Vec<&str> = self
            .symbols
            .iter()
            .map(|symbol| symbol.key.as_str())
            .collect();
        let mut index_of: FastMap<&str, usize> = fast_map_with_capacity(keys.len());
        for (index, key) in keys.iter().enumerate() {
            index_of.insert(*key, index);
        }
        let mut adjacency: Vec<Vec<usize>> = vec![Vec::new(); keys.len()];
        for edge in &self.edges {
            if let (Some(source), Some(target)) = (
                index_of.get(edge.source.as_str()),
                index_of.get(edge.target.as_str()),
            ) {
                adjacency[*source].push(*target);
            }
        }
        for targets in &mut adjacency {
            if targets.len() > 1 {
                targets.sort_unstable();
                targets.dedup();
            }
        }
        let mut indices = vec![usize::MAX; keys.len()];
        let mut low = vec![0usize; keys.len()];
        let mut on_stack = vec![false; keys.len()];
        let mut stack = Vec::new();
        let mut next_index = 0usize;
        let mut components = Vec::new();
        for start in 0..keys.len() {
            if indices[start] != usize::MAX {
                continue;
            }
            let mut call_stack: Vec<(usize, usize)> = vec![(start, 0)];
            while let Some((node, edge_index)) = call_stack.pop() {
                if edge_index == 0 {
                    indices[node] = next_index;
                    low[node] = next_index;
                    next_index += 1;
                    stack.push(node);
                    on_stack[node] = true;
                }
                if edge_index < adjacency[node].len() {
                    let target = adjacency[node][edge_index];
                    call_stack.push((node, edge_index + 1));
                    if indices[target] == usize::MAX {
                        call_stack.push((target, 0));
                    } else if on_stack[target] {
                        low[node] = low[node].min(indices[target]);
                    }
                } else {
                    if low[node] == indices[node] {
                        let mut component = Vec::new();
                        while let Some(member) = stack.pop() {
                            on_stack[member] = false;
                            component.push(keys[member].to_string());
                            if member == node {
                                break;
                            }
                        }
                        if component.len() > 1 {
                            component.sort_unstable();
                        }
                        components.push(component);
                    }
                    if let Some((parent, _)) = call_stack.last() {
                        low[*parent] = low[*parent].min(low[node]);
                    }
                }
            }
        }
        components.par_sort_by(|a, b| {
            a.first()
                .cmp(&b.first())
                .then_with(|| a.len().cmp(&b.len()))
        });
        components
    }
}
