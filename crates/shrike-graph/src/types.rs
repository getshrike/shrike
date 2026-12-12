use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use shrike_core::{Diagnostic, Span};
use shrike_syntax::ParseStatus;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRecord {
    pub path: String,
    pub content_hash: String,
    pub module_kind: String,
    pub parse_status: ParseStatus,
    pub generated: bool,
    pub package: Option<String>,
    pub public_api: bool,
    pub lines: u32,
    /// Branches a boolean literal makes unreachable. Sorted by span.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dead_branches: Vec<shrike_syntax::DeadBranchRecord>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolRecord {
    pub key: String,
    pub name: String,
    pub kind: String,
    pub file: String,
    pub span: Span,
    /// Exact declarator span (`a = 1`) when it differs from the statement span
    /// (`export const a = 1, b = 2;`). Hosts patch this span for surgical
    /// single-declarator removal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declarator_span: Option<Span>,
    pub exported: bool,
    pub entry: bool,
    pub public_api: bool,
    pub generated: bool,
    pub type_only: bool,
    pub lines: u32,
    /// Non-exported variable whose initializer cannot run user code. Only
    /// module-level references keep it live; see the candidate rule.
    #[serde(default, skip_serializing_if = "is_false")]
    pub pure_initializer: bool,
    /// Every reference is a trivial top-level read (see DeclaratorRecord).
    #[serde(default, skip_serializing_if = "is_false")]
    pub module_only_trivial_refs: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryRecord {
    pub symbol: String,
    pub framework: String,
    pub kind: String,
    pub route: Option<String>,
    pub runtime: String,
    pub certainty: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeRecord {
    pub source: String,
    pub target: String,
    pub kind: String,
    pub certainty: String,
    pub file: String,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleRecord {
    pub path: String,
    pub file: String,
    pub specifiers: Vec<String>,
    pub resolved: Vec<String>,
    pub unresolved: Vec<String>,
    /// Specifiers classified as external packages by the resolver. This is the
    /// only list dependency analysis may treat as npm package evidence.
    #[serde(default)]
    pub external: Vec<String>,
    /// Type-position module references (`import("pkg")` types and JSDoc
    /// `@type {import("pkg").X}`). Dependency evidence, never runtime edges.
    #[serde(default)]
    pub type_refs: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnknownRecord {
    pub reason: String,
    pub scope: String,
    pub package: Option<String>,
    pub file: String,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WitnessRecord {
    pub symbol: String,
    pub path: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProofRecord {
    pub symbol: String,
    pub reason: String,
    pub incoming: Vec<String>,
    pub outgoing: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphSnapshot {
    pub schema_version: String,
    pub protocol_version: String,
    pub tool_version: String,
    pub config_hash: String,
    pub resolver_hash: String,
    pub files: Vec<FileRecord>,
    pub symbols: Vec<SymbolRecord>,
    pub modules: Vec<ModuleRecord>,
    pub entries: Vec<EntryRecord>,
    pub edges: Vec<EdgeRecord>,
    pub sccs: Vec<Vec<String>>,
    pub live: Vec<String>,
    pub candidates: Vec<String>,
    /// Files that no entry and no other module reach: no entry symbol, no
    /// incoming edge from another file, and a dead module symbol. A dead
    /// declaration in an otherwise imported file is not a dead file, and a
    /// file imported only by dead code is left to the cascade on a later pass.
    #[serde(default)]
    pub unused_files: Vec<String>,
    /// Exported symbols that are live only because their own module references
    /// them. They are not deletion candidates; this list exists for parity with
    /// tools that report unused exports.
    #[serde(default)]
    pub internal_only: Vec<String>,
    pub witnesses: Vec<WitnessRecord>,
    pub proofs: Vec<ProofRecord>,
    pub unknowns: Vec<UnknownRecord>,
    pub diagnostics: Vec<Diagnostic>,
    pub graph_hash: String,
}

impl GraphSnapshot {
    #[must_use]
    pub fn symbol(&self, key: &str) -> Option<&SymbolRecord> {
        self.symbols.iter().find(|symbol| symbol.key == key)
    }

    #[must_use]
    pub fn is_live(&self, key: &str) -> bool {
        self.live.iter().any(|value| value == key)
    }

    #[must_use]
    pub fn is_candidate(&self, key: &str) -> bool {
        self.candidates.iter().any(|value| value == key)
    }
}

/// Group selected deletion candidates that must be removed together.
///
/// Three rules define a group:
/// - every selected non-re-export symbol in one file, so a declaration and a
///   same-file user never split across batches; and
/// - a named re-export edge whose source and target are both selected, so a
///   dead declaration stays with the dead barrel specifier that names it; and
/// - any other edge whose source and target are both selected, so an importer
///   and its importee are removed atomically: a dead file that imports a dead
///   export of a still-live file must not lose the export in an earlier batch
///   while the import remains, which would fail every intermediate check.
///
/// Re-export aliases are not grouped by their own file: a barrel can hold
/// aliases for declarations in many files, and grouping them all by the barrel
/// would merge unrelated files into one oversized batch. Chains (`index`
/// re-exports `barrel` re-exports the declaration) still group transitively
/// through the edges. Groups are sorted by their first symbol so the result is
/// deterministic.
#[must_use]
pub fn deletion_groups(
    snapshot: &GraphSnapshot,
    selected: &BTreeSet<String>,
) -> Vec<BTreeSet<String>> {
    let symbol_by_key: HashMap<&str, &SymbolRecord> = snapshot
        .symbols
        .iter()
        .map(|symbol| (symbol.key.as_str(), symbol))
        .collect();
    let selected: BTreeSet<&str> = selected.iter().map(String::as_str).collect();
    let mut links: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    let mut first_in_file: HashMap<&str, &str> = HashMap::new();
    for &key in &selected {
        let Some(&symbol) = symbol_by_key.get(key) else {
            continue;
        };
        if symbol.kind == "re-export" {
            continue;
        }
        let file = symbol.file.as_str();
        if let Some(&first) = first_in_file.get(file) {
            if first != key {
                links.entry(first).or_default().insert(key);
                links.entry(key).or_default().insert(first);
            }
        } else {
            first_in_file.insert(file, key);
        }
    }
    for edge in &snapshot.edges {
        if edge.source == edge.target {
            continue;
        }
        let (source, target) = (edge.source.as_str(), edge.target.as_str());
        if !selected.contains(source) || !selected.contains(target) {
            continue;
        }
        links.entry(source).or_default().insert(target);
        links.entry(target).or_default().insert(source);
    }
    let mut assigned: HashSet<&str> = HashSet::with_capacity(selected.len());
    let mut groups = Vec::new();
    for &key in &selected {
        if !assigned.insert(key) {
            continue;
        }
        let mut group = BTreeSet::from([key.to_string()]);
        let mut queue = vec![key];
        while let Some(node) = queue.pop() {
            for next in links.get(node).into_iter().flatten() {
                if assigned.insert(next) {
                    group.insert((*next).to_string());
                    queue.push(next);
                }
            }
        }
        groups.push(group);
    }
    groups.sort_by(|left, right| left.iter().next().cmp(&right.iter().next()));
    groups
}

/// Files no entry and no other module reaches. A file is unused only when it
/// parsed, is neither public API nor generated, has no entry symbol, has no
/// incoming edge from another file, and its module symbol is not live. This is
/// stricter than "every declaration is a candidate": an imported barrel is
/// used even when its exports are dead, and a file imported only by dead code
/// waits for the deletion cascade.
#[must_use]
pub fn unused_files(snapshot: &GraphSnapshot) -> Vec<String> {
    let entry_files: BTreeSet<&str> = snapshot
        .entries
        .iter()
        .map(|entry| shrike_core::file_of_symbol_key(entry.symbol.as_str()))
        .collect();
    let incoming_files: BTreeSet<&str> = snapshot
        .edges
        .iter()
        .filter(|edge| {
            shrike_core::file_of_symbol_key(&edge.source)
                != shrike_core::file_of_symbol_key(&edge.target)
        })
        .map(|edge| shrike_core::file_of_symbol_key(&edge.target))
        .collect();
    let live: BTreeSet<&str> = snapshot.live.iter().map(String::as_str).collect();
    snapshot
        .files
        .iter()
        .filter(|file| file.parse_status == ParseStatus::Ok)
        .filter(|file| file.module_kind != "html")
        .filter(|file| !file.public_api && !file.generated)
        .filter(|file| !entry_files.contains(file.path.as_str()))
        .filter(|file| !incoming_files.contains(file.path.as_str()))
        .filter(|file| !live.contains(format!("{}#__module__", file.path).as_str()))
        .map(|file| file.path.clone())
        .collect()
}
