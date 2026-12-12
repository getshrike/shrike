//! Byte-exact source edits for a verified deletion batch.
//!
//! The host used to translate a symbol's line span into line deletions and
//! repair commas and braces with regular expressions. That is correct only for
//! the formatting the patterns were written for: a multi-declarator statement,
//! a multiline import, or an aliased re-export could lose a live sibling. This
//! module builds the edits from the parsed file summary instead, so every byte
//! range comes from the AST. The host only splices the returned byte ranges.
//!
//! Edits are strictly ascending and non-overlapping. A file whose edits do not
//! reproduce a parseable module fails closed: the host never receives a plan it
//! could write over the user's source.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use shrike_core::{ShrikeError, ShrikeResult, Span};
use shrike_syntax::{
    BindingKind, DeclarationRecord, ExportAllRecord, FileSummary, ImportBinding, ImportRecord,
    LocalExportRecord, ParseStatus, ReExportRecord,
};

/// The slice of a graph snapshot the edit planner needs.
///
/// The full snapshot is accepted as input because serde ignores unknown fields,
/// and tests can build a small one without every graph section.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Snapshot {
    pub(crate) files: Vec<FileEntry>,
    pub(crate) symbols: Vec<SymbolEntry>,
    pub(crate) edges: Vec<EdgeEntry>,
    pub(crate) live: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct FileEntry {
    pub(crate) path: String,
    pub(crate) parse_status: String,
    pub(crate) generated: bool,
    pub(crate) public_api: bool,
    pub(crate) lines: u32,
    /// BLAKE3 hash from the analyzed snapshot. An empty hash is accepted for
    /// older or synthetic snapshots.
    pub(crate) content_hash: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct SymbolEntry {
    pub(crate) key: String,
    pub(crate) file: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct EdgeEntry {
    pub(crate) kind: String,
    pub(crate) file: String,
    pub(crate) target: String,
    pub(crate) span: EditSpan,
}

/// `start`/`end` are the only fields the planner reads. Full spans also carry
/// line and column data, which serde ignores here.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct EditSpan {
    pub(crate) start: u32,
    pub(crate) end: u32,
}

/// One non-overlapping UTF-8 byte replacement.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TextEdit {
    pub(crate) start_byte: usize,
    pub(crate) end_byte: usize,
    pub(crate) replacement: String,
}

impl TextEdit {
    fn remove(start: usize, end: usize) -> Self {
        Self {
            start_byte: start,
            end_byte: end,
            replacement: String::new(),
        }
    }
}

/// Every edit for one file, plus the measured effect the host records.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileEdits {
    pub(crate) file: String,
    /// The whole file is removed; `edits` is empty.
    pub(crate) delete: bool,
    pub(crate) edits: Vec<TextEdit>,
    pub(crate) lines_removed: u32,
    /// Input and output byte lengths let the host reject a file that changed
    /// between planning and application before it writes anything.
    pub(crate) source_bytes: usize,
    pub(crate) edited_bytes: usize,
}

/// Plan the edits for the selected symbols and whole-file removals.
pub(crate) fn compute(
    root: &Path,
    snapshot: &Snapshot,
    symbols: &[String],
    whole_files: &[String],
) -> ShrikeResult<Vec<FileEdits>> {
    let selected: BTreeSet<&str> = symbols.iter().map(String::as_str).collect();
    let known: BTreeSet<&str> = snapshot
        .symbols
        .iter()
        .map(|symbol| symbol.key.as_str())
        .collect();
    let mut whole: BTreeSet<&str> = whole_files.iter().map(String::as_str).collect();
    for key in &selected {
        if let Some(file) = module_file(key)
            && known.contains(key)
        {
            whole.insert(file);
        }
    }

    let mut symbols_by_file: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for symbol in &snapshot.symbols {
        if symbol.key.ends_with("#__module__") {
            continue;
        }
        symbols_by_file
            .entry(symbol.file.as_str())
            .or_default()
            .push(symbol.key.as_str());
    }

    let live: BTreeSet<&str> = snapshot.live.iter().map(String::as_str).collect();
    let record_for = |file: &str| snapshot.files.iter().find(|record| record.path == file);
    let eligible = |file: &str| {
        record_for(file).is_some_and(|record| {
            !record.public_api
                && !record.generated
                && record.parse_status == "ok"
                && !live.contains(format!("{file}#__module__").as_str())
        })
    };
    let all_selected = |file: &str| {
        symbols_by_file
            .get(file)
            .is_some_and(|keys| !keys.is_empty() && keys.iter().all(|key| selected.contains(key)))
    };
    let deleted_files: BTreeSet<&str> = whole
        .iter()
        .copied()
        .chain(symbols_by_file.keys().copied())
        .filter(|file| (whole.contains(*file) || all_selected(file)) && eligible(file))
        .collect();

    // Import edges are the only record that a retained file imported a symbol
    // or module this batch removes. Module edges carry the import statement
    // span; per-binding edges also exist for ambiguous platform targets and
    // remain a fallback for synthetic snapshots.
    let mut import_targets: BTreeMap<&str, BTreeMap<(u32, u32), Vec<&str>>> = BTreeMap::new();
    let mut binding_edges: BTreeMap<&str, Vec<EditSpan>> = BTreeMap::new();
    let mut importers: BTreeSet<&str> = BTreeSet::new();
    let selected_files: BTreeSet<&str> = selected
        .iter()
        .filter(|key| known.contains(*key) && !key.ends_with("#__module__"))
        .filter_map(|key| key.split_once('#').map(|(file, _)| file))
        .collect();
    for edge in &snapshot.edges {
        if edge.kind != "import" || edge.span.end <= edge.span.start {
            continue;
        }
        if let Some(target) = module_file(&edge.target) {
            import_targets
                .entry(&edge.file)
                .or_default()
                .entry((edge.span.start, edge.span.end))
                .or_default()
                .push(target);
            if deleted_files.contains(target) || selected_files.contains(target) {
                importers.insert(&edge.file);
            }
        } else if selected.contains(edge.target.as_str()) {
            binding_edges.entry(&edge.file).or_default().push(edge.span);
            importers.insert(&edge.file);
        }
    }

    let mut files: BTreeSet<&str> = deleted_files.clone();
    for (file, keys) in &symbols_by_file {
        if keys.iter().any(|key| selected.contains(key)) {
            files.insert(file);
        }
    }
    files.extend(whole.iter().copied());
    files.extend(importers);
    // Files with no selected symbols can still carry unused import bindings
    // the batch should prune (the `*Config` shape in otherwise-live files).
    // Discover them by parsing untouched eligible files once here.
    let no_selected: BTreeSet<&str> = BTreeSet::new();
    let mut discovery: Vec<&str> = Vec::new();
    for record in &snapshot.files {
        if files.contains(record.path.as_str()) || record.generated {
            continue;
        }
        let Ok(path) = safe_path(root, &record.path) else {
            continue;
        };
        let Ok(Some((_source, summary))) = read_summary(&record.path, &path) else {
            continue;
        };
        if summary.parse_status != ParseStatus::Ok {
            continue;
        }
        let Some(used) = used_binding_names(&summary, &record.path, &no_selected) else {
            continue;
        };
        let has_unused = summary
            .imports
            .iter()
            .flat_map(|import| &import.bindings)
            .any(|binding| {
                binding.kind != BindingKind::Namespace && !used.contains(&binding.local)
            });
        if has_unused {
            discovery.push(record.path.as_str());
        }
    }
    files.extend(discovery);

    let mut results = Vec::new();
    for file in files {
        let path = safe_path(root, file)?;
        let record = record_for(file);
        if deleted_files.contains(file) {
            let bytes = match std::fs::read(&path) {
                Ok(bytes) => bytes,
                // A missing file was already removed by an earlier step.
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => {
                    return Err(ShrikeError::Analysis(format!(
                        "could not read {file} for whole-file deletion: {error}"
                    )));
                }
            };
            verify_bytes(file, &bytes, record)?;
            let lines = record
                .filter(|record| record.lines > 0)
                .map_or_else(|| line_count(&bytes), |record| record.lines);
            results.push(FileEdits {
                file: file.to_string(),
                delete: true,
                edits: Vec::new(),
                lines_removed: lines,
                source_bytes: bytes.len(),
                edited_bytes: 0,
            });
            continue;
        }
        if whole.contains(file) {
            // An explicit whole-file request that is not eligible (public API,
            // generated, unparsed, or live) is never partially stripped.
            continue;
        }
        let Some((source, summary)) = read_summary(file, &path)? else {
            continue;
        };
        verify_source(file, &source, record)?;
        let edits = plan_file(
            file,
            &source,
            &summary,
            &selected,
            symbols_by_file.get(file).map(Vec::as_slice).unwrap_or(&[]),
            FileEdges {
                deleted_files: &deleted_files,
                targets: import_targets.get(file),
                binding: binding_edges.get(file).map(Vec::as_slice).unwrap_or(&[]),
            },
        )?;
        if edits.is_empty() {
            continue;
        }
        let edited = apply(file, &source, &edits)?;
        validate_parse(file, &edited)?;
        results.push(FileEdits {
            file: file.to_string(),
            delete: false,
            edits,
            lines_removed: line_count(source.as_bytes())
                .saturating_sub(line_count(edited.as_bytes())),
            source_bytes: source.len(),
            edited_bytes: edited.len(),
        });
    }
    Ok(results)
}

fn module_file(key: &str) -> Option<&str> {
    key.strip_suffix("#__module__")
}

fn safe_path(root: &Path, file: &str) -> ShrikeResult<std::path::PathBuf> {
    let relative = Path::new(file);
    let unsafe_path = file.is_empty()
        || relative.is_absolute()
        || relative
            .components()
            .any(|component| !matches!(component, Component::Normal(_)));
    if unsafe_path {
        return Err(ShrikeError::Analysis(format!(
            "refusing to edit a path outside the repository: {file}"
        )));
    }
    Ok(root.join(relative))
}

fn verify_source(file: &str, source: &str, record: Option<&FileEntry>) -> ShrikeResult<()> {
    if let Some(record) = record
        && !record.content_hash.is_empty()
        && shrike_core::content_hash(source) != record.content_hash
    {
        return Err(ShrikeError::Analysis(format!(
            "{file} changed since analysis; refusing stale deletion edits"
        )));
    }
    Ok(())
}

fn verify_bytes(file: &str, bytes: &[u8], record: Option<&FileEntry>) -> ShrikeResult<()> {
    if let Some(record) = record
        && !record.content_hash.is_empty()
        && shrike_core::hash_bytes(bytes) != record.content_hash
    {
        return Err(ShrikeError::Analysis(format!(
            "{file} changed since analysis; refusing stale deletion edits"
        )));
    }
    Ok(())
}

fn read_summary(file: &str, path: &Path) -> ShrikeResult<Option<(String, FileSummary)>> {
    let source = match std::fs::read_to_string(path) {
        Ok(source) => source,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(ShrikeError::Analysis(format!(
                "could not read {file} for deletion edits: {error}"
            )));
        }
    };
    let summary = shrike_syntax::parse_source(file, &source);
    Ok(Some((source, summary)))
}

struct FileEdges<'a> {
    deleted_files: &'a BTreeSet<&'a str>,
    targets: Option<&'a BTreeMap<(u32, u32), Vec<&'a str>>>,
    binding: &'a [EditSpan],
}

/// Names referenced by retained code: module-level refs (top-level
/// statements) plus every retained declaration's own references and local
/// exports. Bindings outside this set are unused after the batch; abstain
/// entirely (`None`) when the file has unknown constructs (eval/dynamic
/// reads) that could reference a binding invisibly.
fn used_binding_names(
    summary: &FileSummary,
    file: &str,
    selected_in_file: &BTreeSet<&str>,
) -> Option<BTreeSet<String>> {
    if !summary.unknown.is_empty() {
        return None;
    }
    let mut used: BTreeSet<String> = BTreeSet::new();
    let extend_refs = |refs: &shrike_syntax::ModuleRefs, used: &mut BTreeSet<String>| {
        used.extend(refs.identifiers.iter().cloned());
        used.extend(refs.module_identifiers.iter().cloned());
        used.extend(refs.free.iter().cloned());
        used.extend(refs.module_free.iter().cloned());
        used.extend(refs.members.iter().map(|member| member.object.clone()));
        used.extend(refs.jsx.iter().cloned());
        used.extend(refs.module_jsx.iter().cloned());
    };
    extend_refs(&summary.module_refs, &mut used);
    for declaration in &summary.declarations {
        let keys: Vec<String> = if declaration.default {
            vec![format!("{file}#default")]
        } else {
            declaration
                .names
                .iter()
                .map(|name| format!("{file}#{name}"))
                .collect()
        };
        let retained = !keys
            .iter()
            .all(|key| selected_in_file.contains(key.as_str()));
        if retained {
            extend_refs(&declaration.references, &mut used);
        }
    }
    used.extend(
        summary
            .local_exports
            .iter()
            .map(|export| export.local.clone()),
    );
    Some(used)
}

fn plan_file(
    file: &str,
    source: &str,
    summary: &FileSummary,
    selected: &BTreeSet<&str>,
    file_symbols: &[&str],
    edges: FileEdges<'_>,
) -> ShrikeResult<Vec<TextEdit>> {
    let FileEdges {
        deleted_files,
        targets,
        binding,
    } = edges;
    let selected_in_file: BTreeSet<&str> = file_symbols
        .iter()
        .copied()
        .filter(|key| selected.contains(key))
        .collect();
    let no_imports = binding.is_empty() && targets.is_none_or(|targets| targets.is_empty());
    let used_names = used_binding_names(summary, file, &selected_in_file);
    let has_unused_bindings = used_names.as_ref().is_some_and(|used| {
        summary
            .imports
            .iter()
            .flat_map(|import| &import.bindings)
            .any(|binding| binding.kind != BindingKind::Namespace && !used.contains(&binding.local))
    });
    if selected_in_file.is_empty() && no_imports && !has_unused_bindings {
        return Ok(Vec::new());
    }
    if summary.parse_status != ParseStatus::Ok {
        return Err(ShrikeError::Analysis(format!(
            "{file} did not parse; refusing to edit it: {}",
            summary.parse_message.as_deref().unwrap_or("parse failed")
        )));
    }

    let mut planner = Planner {
        file,
        source,
        selected,
        deleted_files,
        edits: Vec::new(),
        covered: BTreeSet::new(),
    };
    planner.declarations(&summary.declarations)?;
    planner.local_exports(&summary.local_exports)?;
    planner.re_exports(&summary.re_exports)?;
    planner.export_alls(&summary.export_alls)?;
    planner.imports(&summary.imports, targets, binding, used_names.as_ref())?;
    // Remove trivial void/bare reads of deleted bindings with them: leaving
    // `void name;` behind after removing its declarator breaks the parse
    // validation below (and the typecheck after it).
    let removed_names: BTreeSet<&str> = selected_in_file
        .iter()
        .filter_map(|key| key.split_once('#').map(|(_, name)| name))
        .collect();
    for void_ref in &summary.void_refs {
        if removed_names.contains(void_ref.name.as_str()) {
            planner.edits.push(TextEdit::remove(
                void_ref.statement_span.start as usize,
                void_ref.statement_span.end as usize,
            ));
        }
    }
    planner.require_coverage(&selected_in_file)?;

    let mut edits = planner.edits;
    edits.sort_by(|left, right| {
        left.start_byte
            .cmp(&right.start_byte)
            .then_with(|| left.end_byte.cmp(&right.end_byte))
    });
    edits.dedup();
    // Adjacent list items claim the separator between them from opposite
    // sides: removing `a` takes the comma after it, while removing `b` takes
    // the comma before it. The union is the intended removal, so coalesce
    // touching or overlapping pure removals before validating. A replacement
    // edit never participates in a merge.
    let mut merged: Vec<TextEdit> = Vec::with_capacity(edits.len());
    for edit in edits {
        if let Some(previous) = merged.last_mut()
            && edit.start_byte <= previous.end_byte
            && previous.replacement.is_empty()
            && edit.replacement.is_empty()
        {
            previous.end_byte = previous.end_byte.max(edit.end_byte);
            continue;
        }
        merged.push(edit);
    }
    // A merged run that starts at the first list item has no leading separator
    // to remove. Each item's edit consumed the separator before the next, so
    // the one after the run is orphaned (`{ , live }`). A run that starts at a
    // later item already consumed its leading separator, and the separator
    // after it must stay.
    let bytes = source.as_bytes();
    for edit in &mut merged {
        if !edit.replacement.is_empty() || bytes.get(edit.start_byte) == Some(&b',') {
            continue;
        }
        let next = skip_trivia_forward(bytes, edit.end_byte);
        if bytes.get(next) == Some(&b',') {
            edit.end_byte = skip_trivia_forward(bytes, next + 1);
        }
    }
    let edits = merged;
    for edit in &edits {
        if edit.start_byte >= edit.end_byte {
            return Err(ShrikeError::Analysis(format!(
                "{file}: empty edit at byte {}",
                edit.start_byte
            )));
        }
        if source.get(edit.start_byte..edit.end_byte).is_none() {
            return Err(ShrikeError::Analysis(format!(
                "{file}: edit {}..{} is not a UTF-8 byte range",
                edit.start_byte, edit.end_byte
            )));
        }
    }
    for pair in edits.windows(2) {
        if pair[1].start_byte < pair[0].end_byte {
            return Err(ShrikeError::Analysis(format!(
                "{file}: overlapping edits {}..{} and {}..{}",
                pair[0].start_byte, pair[0].end_byte, pair[1].start_byte, pair[1].end_byte
            )));
        }
    }
    Ok(edits)
}

struct Planner<'a> {
    file: &'a str,
    source: &'a str,
    selected: &'a BTreeSet<&'a str>,
    deleted_files: &'a BTreeSet<&'a str>,
    edits: Vec<TextEdit>,
    covered: BTreeSet<String>,
}

impl Planner<'_> {
    fn declarations(&mut self, declarations: &[DeclarationRecord]) -> ShrikeResult<()> {
        for declaration in declarations {
            let keys = self.declaration_keys(declaration);
            let selected_count = keys
                .iter()
                .filter(|key| self.selected.contains(key.as_str()))
                .count();
            if selected_count == 0 {
                continue;
            }
            if selected_count == keys.len() {
                self.statement(declaration.span);
                self.covered.extend(keys);
                continue;
            }
            if declaration.declarators.is_empty() {
                return Err(self.partial(declaration.span));
            }
            for declarator in &declaration.declarators {
                let declarator_keys: Vec<String> = declarator
                    .names
                    .iter()
                    .map(|name| format!("{}#{name}", self.file))
                    .collect();
                let selected_in_declarator = declarator_keys
                    .iter()
                    .filter(|key| self.selected.contains(key.as_str()))
                    .count();
                if selected_in_declarator == 0 {
                    continue;
                }
                if selected_in_declarator != declarator_keys.len() {
                    return Err(self.partial(declarator.span));
                }
                self.covered.extend(declarator_keys);
                let (start, end) = list_item_edit(self.source, span_bytes(declarator.span));
                self.edits.push(TextEdit::remove(start, end));
            }
        }
        Ok(())
    }

    fn local_exports(&mut self, records: &[LocalExportRecord]) -> ShrikeResult<()> {
        let mut groups: BTreeMap<(u32, u32), Vec<&LocalExportRecord>> = BTreeMap::new();
        for record in records {
            let exported = format!("{}#{}", self.file, record.exported);
            let local = format!("{}#{}", self.file, record.local);
            let mut selected = false;
            if self.selected.contains(exported.as_str()) {
                self.covered.insert(exported);
                selected = true;
            }
            if self.selected.contains(local.as_str()) {
                self.covered.insert(local);
                selected = true;
            }
            if selected {
                groups
                    .entry((record.statement_span.start, record.statement_span.end))
                    .or_default()
                    .push(record);
            }
        }
        for ((start, end), group) in groups {
            let same_statement = records
                .iter()
                .filter(|record| {
                    record.statement_span.start == start && record.statement_span.end == end
                })
                .count();
            if group.len() == same_statement {
                self.statement(group[0].statement_span);
                continue;
            }
            for record in group {
                let (start, end) = list_item_edit(self.source, span_bytes(record.span));
                self.edits.push(TextEdit::remove(start, end));
            }
        }
        Ok(())
    }

    fn re_exports(&mut self, records: &[ReExportRecord]) -> ShrikeResult<()> {
        let mut groups: BTreeMap<(u32, u32), Vec<&ReExportRecord>> = BTreeMap::new();
        for record in records {
            let key = format!("{}#{}", self.file, record.exported);
            if self.selected.contains(key.as_str()) {
                groups
                    .entry((record.statement_span.start, record.statement_span.end))
                    .or_default()
                    .push(record);
                self.covered.insert(key);
            }
        }
        for ((start, end), group) in groups {
            let same_statement = records
                .iter()
                .filter(|record| {
                    record.statement_span.start == start && record.statement_span.end == end
                })
                .count();
            if group.len() == same_statement {
                self.statement(group[0].statement_span);
                continue;
            }
            for record in group {
                let (start, end) = list_item_edit(self.source, span_bytes(record.span));
                self.edits.push(TextEdit::remove(start, end));
            }
        }
        Ok(())
    }

    fn export_alls(&mut self, records: &[ExportAllRecord]) -> ShrikeResult<()> {
        for record in records {
            let Some(exported) = &record.exported else {
                // A bare `export *` has no symbol of its own; the statements
                // disappear with the file or when the source module is gone.
                continue;
            };
            let key = format!("{}#{}", self.file, exported);
            if self.selected.contains(key.as_str()) {
                self.statement(record.span);
                self.covered.insert(key);
            }
        }
        Ok(())
    }

    fn imports(
        &mut self,
        imports: &[ImportRecord],
        targets: Option<&BTreeMap<(u32, u32), Vec<&str>>>,
        edges: &[EditSpan],
        used_names: Option<&BTreeSet<String>>,
    ) -> ShrikeResult<()> {
        for import in imports {
            if import.bindings.is_empty() {
                continue;
            }
            let target_files = targets
                .and_then(|targets| targets.get(&(import.span.start, import.span.end)))
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let deleted: Vec<&ImportBinding> = import
                .bindings
                .iter()
                .filter(|binding| {
                    if target_files.is_empty() {
                        // A synthetic snapshot without module edges can still
                        // identify bindings through the per-specifier edges the
                        // graph records for ambiguous platform targets.
                        return edges.iter().any(|edge| {
                            overlaps(
                                edge.start as usize,
                                edge.end as usize,
                                binding.span.start as usize,
                                binding.span.end as usize,
                            )
                        });
                    }
                    if target_files
                        .iter()
                        .all(|target| self.deleted_files.contains(target))
                    {
                        return true;
                    }
                    if binding.kind == BindingKind::Namespace {
                        // A namespace still exposes the live exports of a
                        // retained module.
                        return false;
                    }
                    // A neutral import can resolve to several platform
                    // variants. Remove the specifier only when every variant
                    // of that name is deleted; one dead variant must not strip
                    // the import that keeps a live sibling variant reachable.
                    target_files.iter().all(|target| {
                        self.selected
                            .contains(format!("{target}#{}", binding.imported).as_str())
                    })
                })
                .collect();
            // Prune bindings nothing in the file references (the unused
            // `Config` import shape), but keep at least one binding so the
            // import statement — and its module-load side effects — survives
            // when every binding is unused. Namespace bindings are never
            // pruned here for the same reason.
            let mut deleted = deleted;
            if let Some(used) = used_names {
                let unused: Vec<&ImportBinding> = import
                    .bindings
                    .iter()
                    .filter(|binding| {
                        binding.kind != BindingKind::Namespace
                            && !used.contains(&binding.local)
                            && !deleted.iter().any(|d| d.span == binding.span)
                    })
                    .collect();
                if !unused.is_empty() && deleted.len() + unused.len() < import.bindings.len() {
                    deleted.extend(unused);
                }
            }
            if deleted.is_empty() {
                continue;
            }
            if deleted.len() == import.bindings.len() {
                self.statement(import.span);
                continue;
            }
            let named: Vec<&ImportBinding> = import
                .bindings
                .iter()
                .filter(|binding| binding.kind == BindingKind::Named)
                .collect();
            let deleted_named = named
                .iter()
                .filter(|binding| {
                    deleted
                        .iter()
                        .any(|candidate| candidate.span == binding.span)
                })
                .count();
            if !named.is_empty() && deleted_named == named.len() {
                // Every named specifier is gone, but a default binding remains.
                // Remove `, { ... }` so the import stays valid.
                let (start, end) = self.named_clause(import, &named)?;
                self.edits.push(TextEdit::remove(start, end));
                continue;
            }
            for binding in deleted {
                let (start, end) = list_item_edit(self.source, span_bytes(binding.span));
                self.edits.push(TextEdit::remove(start, end));
            }
        }
        Ok(())
    }

    fn named_clause(
        &self,
        import: &ImportRecord,
        named: &[&ImportBinding],
    ) -> ShrikeResult<(usize, usize)> {
        let first = named
            .iter()
            .map(|binding| binding.span.start as usize)
            .min()
            .unwrap_or_default();
        let last = named
            .iter()
            .map(|binding| binding.span.end as usize)
            .max()
            .unwrap_or_default();
        let bytes = self.source.as_bytes();
        let mut open = first;
        while open > import.span.start as usize && bytes[open] != b'{' {
            open -= 1;
        }
        let mut close = last;
        while close < import.span.end as usize && bytes[close] != b'}' {
            close += 1;
        }
        if bytes.get(open) != Some(&b'{') || bytes.get(close) != Some(&b'}') {
            return Err(ShrikeError::Analysis(format!(
                "{}: could not locate the named import clause",
                self.file
            )));
        }
        let mut start = open;
        let cursor = skip_trivia_backward(bytes, open);
        if cursor > import.span.start as usize && bytes[cursor - 1] == b',' {
            start = cursor - 1;
        }
        Ok((start, close + 1))
    }

    fn statement(&mut self, span: Span) {
        let (start, end) = statement_edit(self.source, span);
        self.edits.push(TextEdit::remove(start, end));
    }

    fn declaration_keys(&self, declaration: &DeclarationRecord) -> Vec<String> {
        if declaration.default {
            return vec![format!("{}#default", self.file)];
        }
        declaration
            .names
            .iter()
            .map(|name| format!("{}#{}", self.file, name))
            .collect()
    }

    fn require_coverage(&self, selected: &BTreeSet<&str>) -> ShrikeResult<()> {
        let missing: Vec<&&str> = selected
            .iter()
            .filter(|key| !self.covered.contains(**key))
            .collect();
        if missing.is_empty() {
            return Ok(());
        }
        let names: Vec<&str> = missing.iter().map(|key| **key).collect();
        Err(ShrikeError::Analysis(format!(
            "{}: no byte-exact edit was found for {}",
            self.file,
            names.join(", ")
        )))
    }

    fn partial(&self, span: Span) -> ShrikeError {
        ShrikeError::Analysis(format!(
            "{}: only part of the declaration at byte {} is selected; refusing a partial removal",
            self.file, span.start
        ))
    }
}

fn span_bytes(value: Span) -> (usize, usize) {
    (value.start as usize, value.end as usize)
}

fn overlaps(left_start: usize, left_end: usize, right_start: usize, right_end: usize) -> bool {
    left_start < right_end && right_start < left_end
}

fn is_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r' | b'\n')
}

fn line_start(source: &str, offset: usize) -> usize {
    source.as_bytes()[..offset.min(source.len())]
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map_or(0, |index| index + 1)
}

fn line_end(source: &str, offset: usize) -> usize {
    let bytes = source.as_bytes();
    let offset = offset.min(bytes.len());
    bytes[offset..]
        .iter()
        .position(|byte| *byte == b'\n')
        .map_or(bytes.len(), |index| offset + index)
}

fn line_end_with_newline(source: &str, offset: usize) -> usize {
    let end = line_end(source, offset);
    if end < source.len() { end + 1 } else { end }
}

fn line_is_blank(source: &str, start: usize) -> bool {
    source[start..line_end(source, start)].trim().is_empty()
}

/// The start of the line immediately above `offset`, where `offset` begins a
/// line. Returns `None` at the start of the file.
fn previous_line_start(source: &str, offset: usize) -> Option<usize> {
    if offset == 0 {
        return None;
    }
    Some(line_start(source, offset - 1))
}

/// Attach the comment block immediately above a declaration, never a comment
/// separated by a blank line and never a trailing comment on code.
fn leading_comment_start(source: &str, start: usize) -> usize {
    let mut include = line_start(source, start);
    while let Some(previous_start) = previous_line_start(source, include) {
        let previous_end = include - 1;
        let line = source[previous_start..previous_end].trim();
        if line.is_empty() {
            break;
        }
        if line.starts_with("//") {
            include = previous_start;
            continue;
        }
        if !line.ends_with("*/") || !(line.starts_with("/*") || line.starts_with('*')) {
            break;
        }
        let mut block_start = previous_start;
        let mut opened = source[block_start..previous_end]
            .trim_start()
            .starts_with("/*");
        while !opened {
            let Some(up) = previous_line_start(source, block_start) else {
                break;
            };
            if !source[up..block_start - 1].trim_start().starts_with('*') {
                break;
            }
            block_start = up;
            opened = source[block_start..previous_end]
                .trim_start()
                .starts_with("/*");
        }
        if !opened {
            break;
        }
        include = block_start;
    }
    include
}

/// Remove a complete statement and its attached trivia.
fn statement_edit(source: &str, span: Span) -> (usize, usize) {
    let (start, end) = span_bytes(span);
    let bytes = source.as_bytes();
    let own_line = bytes[line_start(source, start)..start]
        .iter()
        .all(|byte| is_space(*byte));
    let mut edit_start = if own_line {
        leading_comment_start(source, start)
    } else {
        start
    };
    let mut edit_end = end;
    while edit_end < bytes.len() && matches!(bytes[edit_end], b' ' | b'\t' | b'\r') {
        edit_end += 1;
    }
    if edit_end < bytes.len() && bytes[edit_end] == b';' {
        edit_end += 1;
        while edit_end < bytes.len() && matches!(bytes[edit_end], b' ' | b'\t' | b'\r') {
            edit_end += 1;
        }
    }
    let tail = &source[edit_end..line_end(source, edit_end)];
    if tail.trim().is_empty() || tail.trim_start().starts_with("//") {
        edit_end = line_end_with_newline(source, edit_end);
    }
    // A declaration between two blank lines owns one of them. Pull in the
    // preceding blank line so removing the last declaration leaves a single
    // trailing newline and removing a middle declaration keeps one separator.
    if own_line {
        let before_blank = previous_line_start(source, edit_start)
            .is_some_and(|previous| line_is_blank(source, previous));
        let after_blank = edit_end >= source.len() || line_is_blank(source, edit_end);
        if before_blank
            && after_blank
            && let Some(previous) = previous_line_start(source, edit_start)
        {
            edit_start = previous;
        }
    }
    (edit_start, edit_end)
}

/// Remove one item from a comma-separated list and one adjacent separator.
fn list_item_edit(source: &str, (start, end): (usize, usize)) -> (usize, usize) {
    let bytes = source.as_bytes();
    let before = skip_trivia_backward(bytes, start);
    if before > 0 && bytes[before - 1] == b',' {
        return (before - 1, end);
    }
    let after = skip_trivia_forward(bytes, end);
    if after < bytes.len() && bytes[after] == b',' {
        return (start, skip_trivia_forward(bytes, after + 1));
    }
    (start, end)
}

/// Skip whitespace and comments before a list item so the preceding comma is
/// found even when a comment sits between the comma and the item.
fn skip_trivia_backward(bytes: &[u8], mut cursor: usize) -> usize {
    loop {
        while cursor > 0 && is_space(bytes[cursor - 1]) {
            cursor -= 1;
        }
        if cursor >= 2 && bytes[cursor - 2] == b'*' && bytes[cursor - 1] == b'/' {
            let mut open = cursor - 2;
            while open >= 2 && !(bytes[open - 2] == b'/' && bytes[open - 1] == b'*') {
                open -= 1;
            }
            if open < 2 {
                return cursor;
            }
            cursor = open - 2;
            continue;
        }
        let line_start = bytes[..cursor]
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |index| index + 1);
        if let Some(offset) = bytes[line_start..cursor]
            .windows(2)
            .position(|window| window == b"//")
        {
            cursor = line_start + offset;
            continue;
        }
        break;
    }
    cursor
}

/// Skip whitespace and comments after a list item or its comma.
fn skip_trivia_forward(bytes: &[u8], mut cursor: usize) -> usize {
    loop {
        while cursor < bytes.len() && is_space(bytes[cursor]) {
            cursor += 1;
        }
        if cursor + 1 < bytes.len() && bytes[cursor] == b'/' && bytes[cursor + 1] == b'*' {
            cursor += 2;
            while cursor + 1 < bytes.len() && !(bytes[cursor] == b'*' && bytes[cursor + 1] == b'/')
            {
                cursor += 1;
            }
            if cursor + 1 >= bytes.len() {
                return bytes.len();
            }
            cursor += 2;
            continue;
        }
        if cursor + 1 < bytes.len() && bytes[cursor] == b'/' && bytes[cursor + 1] == b'/' {
            while cursor < bytes.len() && bytes[cursor] != b'\n' {
                cursor += 1;
            }
            continue;
        }
        break;
    }
    cursor
}

fn apply(file: &str, source: &str, edits: &[TextEdit]) -> ShrikeResult<String> {
    let mut output = String::with_capacity(source.len());
    let mut cursor = 0;
    for edit in edits {
        let start = edit.start_byte;
        let end = edit.end_byte;
        if start < cursor {
            return Err(ShrikeError::Analysis(format!(
                "{file}: overlapping edit at byte {start}"
            )));
        }
        let Some(prefix) = source.get(cursor..start) else {
            return Err(ShrikeError::Analysis(format!(
                "{file}: edit starts inside a UTF-8 sequence"
            )));
        };
        output.push_str(prefix);
        output.push_str(&edit.replacement);
        cursor = end;
    }
    let Some(tail) = source.get(cursor..) else {
        return Err(ShrikeError::Analysis(format!(
            "{file}: edit ends inside a UTF-8 sequence"
        )));
    };
    output.push_str(tail);
    Ok(output)
}

fn validate_parse(file: &str, after: &str) -> ShrikeResult<()> {
    let parsed = shrike_syntax::parse_source(file, after);
    if parsed.parse_status == ParseStatus::Ok {
        return Ok(());
    }
    Err(ShrikeError::Analysis(format!(
        "{file}: edits would break the parse: {}",
        parsed.parse_message.as_deref().unwrap_or("parse failed")
    )))
}

fn line_count(bytes: &[u8]) -> u32 {
    if bytes.is_empty() {
        return 0;
    }
    let newlines = bytes.iter().filter(|byte| **byte == b'\n').count();
    let lines = newlines + usize::from(!bytes.ends_with(b"\n"));
    u32::try_from(lines).unwrap_or(u32::MAX)
}

/// Per-file outcome of an applied deletion batch.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ApplyFileOutcome {
    pub(crate) file: String,
    pub(crate) deleted: bool,
    pub(crate) lines_removed: u32,
}

/// Outcome of `apply`: every staged write succeeded or none was attempted.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ApplyOutcome {
    pub(crate) files: Vec<ApplyFileOutcome>,
    pub(crate) lines_removed: u32,
    /// Exact line spans the edits touched, for deletion-coverage accounting.
    /// Derived from the planner's byte ranges, so leading comments and
    /// void-read statements removed with a declaration are in scope.
    pub(crate) planned_spans: Vec<PlannedSpanOut>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlannedSpanOut {
    pub(crate) file: String,
    pub(crate) start_line: u32,
    pub(crate) end_line: u32,
}

fn byte_line(bytes: &[u8], offset: usize) -> u32 {
    let bounded = offset.min(bytes.len());
    1 + u32::try_from(
        bytes[..bounded]
            .iter()
            .filter(|byte| **byte == b'\n')
            .count(),
    )
    .unwrap_or(u32::MAX)
}

pub(crate) fn resolve_inside_public(root: &Path, file: &str) -> ShrikeResult<PathBuf> {
    resolve_inside(root, file)
}

fn resolve_inside(root: &Path, file: &str) -> ShrikeResult<PathBuf> {
    let normalized = file.replace('\\', "/");
    let clean = normalized.trim_start_matches("./");
    let drive = clean.as_bytes().get(1) == Some(&b':');
    if clean.is_empty() || clean.starts_with('/') || drive {
        return Err(ShrikeError::Protocol(format!(
            "invalid file path for apply: {file}"
        )));
    }
    let mut target = root.to_path_buf();
    for part in clean
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
    {
        if part == ".." {
            return Err(ShrikeError::Protocol(format!(
                "path traversal is not allowed: {file}"
            )));
        }
        target.push(part);
    }
    if !target.starts_with(root) {
        return Err(ShrikeError::Protocol(format!(
            "path escapes the repository: {file}"
        )));
    }
    Ok(target)
}

/// Plan and apply a deletion batch inside `root`.
///
/// Every file is staged in memory and validated (source byte length against
/// the plan, edit ranges ascending within bounds, edited length against the
/// planner's measurement) before the first write, so a bad plan can never
/// leave the tree half-patched — the same contract the TS applier enforced,
/// now enforced where the edits are computed.
pub(crate) fn apply_batch(
    root: &Path,
    snapshot: &Snapshot,
    symbols: &[String],
    whole_files: &[String],
) -> ShrikeResult<ApplyOutcome> {
    let planned = compute(root, snapshot, symbols, whole_files)?;
    let mut writes: Vec<(PathBuf, Option<String>)> = Vec::new();
    let mut files = Vec::new();
    let mut planned_spans: Vec<PlannedSpanOut> = Vec::new();
    let mut lines_removed = 0u32;
    for edit in &planned {
        let path = resolve_inside(root, &edit.file)?;
        if edit.delete {
            if !edit.edits.is_empty() || edit.edited_bytes != 0 {
                return Err(ShrikeError::Protocol(format!(
                    "invalid edit plan for {}: whole-file deletion with partial edits",
                    edit.file
                )));
            }
            // Count lines from the bytes actually removed, not the snapshot
            // record (which counts a trailing newline as an extra line).
            let end_line = std::fs::read(&path)
                .map_or(edit.lines_removed, |bytes| line_count(&bytes))
                .max(1);
            planned_spans.push(PlannedSpanOut {
                file: edit.file.clone(),
                start_line: 1,
                end_line,
            });
            writes.push((path, None));
        } else {
            let bytes = std::fs::read(&path)?;
            if bytes.len() != edit.source_bytes {
                return Err(ShrikeError::Protocol(format!(
                    "source is {} bytes, analysis expected {}: {}",
                    bytes.len(),
                    edit.source_bytes,
                    edit.file
                )));
            }
            let source = String::from_utf8(bytes).map_err(|error| {
                ShrikeError::Protocol(format!("{} is not valid UTF-8: {error}", edit.file))
            })?;
            let mut output = String::with_capacity(edit.edited_bytes);
            let mut cursor = 0usize;
            for change in &edit.edits {
                if change.start_byte < cursor
                    || change.end_byte < change.start_byte
                    || change.end_byte > source.len()
                {
                    return Err(ShrikeError::Protocol(format!(
                        "invalid edit range in {}",
                        edit.file
                    )));
                }
                output.push_str(&source[cursor..change.start_byte]);
                output.push_str(&change.replacement);
                cursor = change.end_byte;
            }
            output.push_str(&source[cursor..]);
            if output.len() != edit.edited_bytes {
                return Err(ShrikeError::Protocol(format!(
                    "edited length mismatch for {}",
                    edit.file
                )));
            }
            for change in &edit.edits {
                let start_line = byte_line(source.as_bytes(), change.start_byte);
                let end_line = byte_line(
                    source.as_bytes(),
                    change.end_byte.saturating_sub(1).max(change.start_byte),
                );
                planned_spans.push(PlannedSpanOut {
                    file: edit.file.clone(),
                    start_line,
                    end_line: end_line.max(start_line),
                });
            }
            writes.push((path, Some(output)));
        }
        lines_removed += edit.lines_removed;
        files.push(ApplyFileOutcome {
            file: edit.file.clone(),
            deleted: edit.delete,
            lines_removed: edit.lines_removed,
        });
    }
    for (path, content) in writes {
        match content {
            Some(text) => std::fs::write(&path, text)?,
            None => std::fs::remove_file(&path)?,
        }
    }
    Ok(ApplyOutcome {
        files,
        lines_removed,
        planned_spans,
    })
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::fs;

    use shrike_core::Span;
    use shrike_syntax::ParseStatus;
    use tempfile::tempdir;

    use super::{
        EdgeEntry, EditSpan, FileEntry, Snapshot, SymbolEntry, compute, line_count, validate_parse,
    };

    fn file_record(path: &str, source: &str) -> FileEntry {
        FileEntry {
            path: path.to_string(),
            parse_status: "ok".to_string(),
            generated: false,
            public_api: false,
            lines: line_count(source.as_bytes()),
            content_hash: shrike_core::content_hash(source),
        }
    }

    fn symbol(file: &str, name: &str) -> SymbolEntry {
        SymbolEntry {
            key: format!("{file}#{name}"),
            file: file.to_string(),
        }
    }

    fn import_edge(file: &str, target: &str, span: Span) -> EdgeEntry {
        EdgeEntry {
            kind: "import".to_string(),
            file: file.to_string(),
            target: target.to_string(),
            span: EditSpan {
                start: span.start,
                end: span.end,
            },
        }
    }

    fn apply_all(root: &std::path::Path, edits: &[super::FileEdits]) -> Vec<(String, String)> {
        edits
            .iter()
            .filter(|edit| !edit.delete)
            .map(|edit| {
                let source = fs::read_to_string(root.join(&edit.file)).expect("source");
                let mut output = String::new();
                let mut cursor = 0;
                for change in &edit.edits {
                    output.push_str(&source[cursor..change.start_byte]);
                    output.push_str(&change.replacement);
                    cursor = change.end_byte;
                }
                output.push_str(&source[cursor..]);
                (edit.file.clone(), output)
            })
            .collect()
    }

    #[test]
    fn one_declarator_from_a_multi_declarator_statement_preserves_the_sibling() {
        let temp = tempdir().expect("tempdir");
        let source = "export const live = 1, dead = 2;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "live"), symbol("a.ts", "dead")],
            ..Snapshot::default()
        };
        let edits = compute(temp.path(), &snapshot, &["a.ts#dead".to_string()], &[]).expect("plan");
        assert_eq!(
            apply_all(temp.path(), &edits)[0].1,
            "export const live = 1;\n"
        );
    }

    #[test]
    fn the_first_declarator_of_a_statement_keeps_its_live_sibling() {
        let temp = tempdir().expect("tempdir");
        let source = "export const dead = 1, live = 2;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "dead"), symbol("a.ts", "live")],
            ..Snapshot::default()
        };
        let edits = compute(temp.path(), &snapshot, &["a.ts#dead".to_string()], &[]).expect("plan");
        assert_eq!(
            apply_all(temp.path(), &edits)[0].1,
            "export const live = 2;\n"
        );
    }

    #[test]
    fn removing_every_declarator_removes_the_statement() {
        let temp = tempdir().expect("tempdir");
        let source = "export const dead = 1, other = 2;\nexport const live = 3;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![
                symbol("a.ts", "dead"),
                symbol("a.ts", "other"),
                symbol("a.ts", "live"),
            ],
            ..Snapshot::default()
        };
        let edits = compute(
            temp.path(),
            &snapshot,
            &["a.ts#dead".to_string(), "a.ts#other".to_string()],
            &[],
        )
        .expect("plan");
        assert_eq!(
            apply_all(temp.path(), &edits)[0].1,
            "export const live = 3;\n"
        );
    }

    #[test]
    fn every_single_declarator_removal_preserves_its_live_siblings() {
        let temp = tempdir().expect("tempdir");
        let names = ["alpha", "βeta", "café", "delta"];
        let values = ["1", "\"two\"", "{ x: 1, y: 2 }", "make(1, 2)"];
        let separators = [", ", ",\n  ", ", /* between */ ", ", // between\n  "];
        let mut failures = Vec::new();
        let mut cases = 0;
        for qualifier in ["", "export "] {
            for kind in ["const", "let", "var"] {
                for count in 2..=names.len() {
                    for removed in 0..count {
                        for separator in separators {
                            cases += 1;
                            let declarators: Vec<String> = (0..count)
                                .map(|index| format!("{} = {}", names[index], values[index]))
                                .collect();
                            let source = format!(
                                "{qualifier}{kind} {};\nconst keep = 0;\n",
                                declarators.join(separator)
                            );
                            fs::write(temp.path().join("a.ts"), &source).expect("write");
                            let mut symbols: Vec<SymbolEntry> = (0..count)
                                .map(|index| symbol("a.ts", names[index]))
                                .collect();
                            symbols.push(symbol("a.ts", "keep"));
                            let snapshot = Snapshot {
                                files: vec![file_record("a.ts", &source)],
                                symbols,
                                ..Snapshot::default()
                            };
                            let selected = format!("a.ts#{}", names[removed]);
                            let label = format!(
                                "{qualifier}{kind} count={count} removed={removed} separator={separator:?}"
                            );
                            let edits = match compute(
                                temp.path(),
                                &snapshot,
                                std::slice::from_ref(&selected),
                                &[],
                            ) {
                                Ok(edits) => edits,
                                Err(error) => {
                                    failures.push(format!("{label}: {error}"));
                                    continue;
                                }
                            };
                            let Some((_, output)) = apply_all(temp.path(), &edits)
                                .into_iter()
                                .find(|(file, _)| file == "a.ts")
                            else {
                                failures.push(format!("{label}: a.ts was not edited"));
                                continue;
                            };
                            let parsed = shrike_syntax::parse_source("a.ts", &output);
                            if parsed.parse_status != ParseStatus::Ok {
                                failures.push(format!(
                                    "{label}: output did not parse: {output:?}: {}",
                                    parsed.parse_message.as_deref().unwrap_or("")
                                ));
                                continue;
                            }
                            let anchor = names[if removed == 0 { 1 } else { 0 }];
                            let Some(declaration) =
                                parsed.declarations.iter().find(|declaration| {
                                    declaration.names.contains(&anchor.to_string())
                                })
                            else {
                                failures.push(format!(
                                    "{label}: surviving declaration missing: {output:?}"
                                ));
                                continue;
                            };
                            let expected: BTreeSet<String> = (0..count)
                                .filter(|index| *index != removed)
                                .map(|index| names[index].to_string())
                                .collect();
                            let actual: BTreeSet<String> =
                                declaration.names.iter().cloned().collect();
                            if actual != expected {
                                failures.push(format!(
                                    "{label}: names {actual:?} != {expected:?}: {output:?}"
                                ));
                                continue;
                            }
                            for index in (0..count).filter(|index| *index != removed) {
                                if !output.contains(values[index]) {
                                    failures.push(format!(
                                        "{label}: initializer for {} disappeared: {output:?}",
                                        names[index]
                                    ));
                                }
                            }
                        }
                    }
                }
            }
        }
        assert!(
            failures.is_empty(),
            "{} of {cases} cases failed:\n{}",
            failures.len(),
            failures.join("\n")
        );
    }

    #[test]
    fn every_import_binding_subset_removal_keeps_the_remaining_import_valid() {
        let temp = tempdir().expect("tempdir");
        let target_names = ["dead0", "dead1", "dead2", "live"];
        let target = format!(
            "export default function impl() {{ return 1; }}\n{}",
            target_names
                .iter()
                .map(|name| format!("export const {name} = 1;"))
                .collect::<Vec<_>>()
                .join("\n")
        );
        fs::write(temp.path().join("impl.ts"), &target).expect("write target");
        let mut failures = Vec::new();
        let mut cases = 0;
        for type_only in [false, true] {
            for default_present in [false, true] {
                for named_count in 1..=3 {
                    let all_named: Vec<String> = (0..named_count)
                        .map(|index| format!("dead{index}"))
                        .chain(["live".to_string()])
                        .collect();
                    for mask in 1..(1u8 << all_named.len()) {
                        let removed_named: Vec<String> = all_named
                            .iter()
                            .enumerate()
                            .filter(|(index, _)| mask & (1 << index) != 0)
                            .map(|(_, name)| name.clone())
                            .collect();
                        let remaining_named: Vec<String> = all_named
                            .iter()
                            .enumerate()
                            .filter(|(index, _)| mask & (1 << index) == 0)
                            .map(|(_, name)| name.clone())
                            .collect();
                        for remove_default in [false, true] {
                            if remove_default && !default_present {
                                continue;
                            }
                            for format in 0..2 {
                                for comment in 0..3 {
                                    for comment_space in [" ", "\n  "] {
                                        cases += 1;
                                        let type_prefix = if type_only { "type " } else { "" };
                                        let between = match comment {
                                            0 => String::new(),
                                            1 => format!("/* note */{comment_space}"),
                                            _ => String::new(),
                                        };
                                        // The removed names are still present in
                                        // the generated source: build the clause
                                        // from every name, then select a subset.
                                        let (source_clause, source_separator) = if format == 0 {
                                            (format!("{{ {} }}", all_named.join(", ")), " ")
                                        } else {
                                            (
                                                format!("{{\n  {},\n}}", all_named.join(",\n  ")),
                                                "\n",
                                            )
                                        };
                                        let source = if default_present {
                                            format!(
                                                "import {type_prefix}impl,{source_separator}{between}{source_clause} from \"./impl\";\nexport const value = impl;\n"
                                            )
                                        } else {
                                            format!(
                                                "import {type_prefix}{source_clause} from \"./impl\";\nexport const value = 1;\n"
                                            )
                                        };
                                        fs::write(temp.path().join("a.ts"), &source)
                                            .expect("write source");
                                        let summary = shrike_syntax::parse_source("a.ts", &source);
                                        if summary.parse_status != ParseStatus::Ok {
                                            failures.push(format!(
                                                "case {cases}: source did not parse: {source:?}: {}",
                                                summary.parse_message.as_deref().unwrap_or("")
                                            ));
                                            continue;
                                        }
                                        let import_span = summary.imports[0].span;
                                        let mut selected = Vec::new();
                                        let mut symbols = vec![symbol("impl.ts", "__module__")];
                                        for name in &target_names {
                                            symbols.push(symbol("impl.ts", name));
                                        }
                                        for name in &removed_named {
                                            selected.push(format!("impl.ts#{name}"));
                                        }
                                        if remove_default {
                                            selected.push("impl.ts#default".to_string());
                                        }
                                        let snapshot = Snapshot {
                                            files: vec![
                                                file_record("a.ts", &source),
                                                file_record("impl.ts", &target),
                                            ],
                                            symbols,
                                            edges: vec![EdgeEntry {
                                                kind: "import".to_string(),
                                                file: "a.ts".to_string(),
                                                target: "impl.ts#__module__".to_string(),
                                                span: EditSpan {
                                                    start: import_span.start,
                                                    end: import_span.end,
                                                },
                                            }],
                                            live: vec![
                                                "a.ts#__module__".to_string(),
                                                "impl.ts#__module__".to_string(),
                                            ],
                                        };
                                        let label = format!(
                                            "case {cases}: type_only={type_only} default={default_present} named={named_count} mask={mask} remove_default={remove_default} format={format} comment={comment}"
                                        );
                                        let edits =
                                            match compute(temp.path(), &snapshot, &selected, &[]) {
                                                Ok(edits) => edits,
                                                Err(error) => {
                                                    failures.push(format!("{label}: {error}"));
                                                    continue;
                                                }
                                            };
                                        let Some((_, output)) = apply_all(temp.path(), &edits)
                                            .into_iter()
                                            .find(|(file, _)| file == "a.ts")
                                        else {
                                            failures.push(format!(
                                                "{label}: a.ts was not edited: {source:?}"
                                            ));
                                            continue;
                                        };
                                        let reparsed = shrike_syntax::parse_source("a.ts", &output);
                                        if reparsed.parse_status != ParseStatus::Ok {
                                            failures.push(format!(
                                                "{label}: output did not parse: {output:?}: {}",
                                                reparsed.parse_message.as_deref().unwrap_or("")
                                            ));
                                            continue;
                                        }
                                        let remaining_locals: BTreeSet<String> = reparsed
                                            .imports
                                            .iter()
                                            .flat_map(|import| {
                                                import
                                                    .bindings
                                                    .iter()
                                                    .map(|binding| binding.local.clone())
                                            })
                                            .collect();
                                        // The planner also prunes named bindings
                                        // nothing references (keeping at least one
                                        // binding overall), so the oracle filters
                                        // mask-kept names by body references.
                                        let referenced: BTreeSet<String> = summary
                                            .module_refs
                                            .module_identifiers
                                            .iter()
                                            .cloned()
                                            .chain(summary.module_refs.identifiers.iter().cloned())
                                            .collect();
                                        let mut expected: BTreeSet<String> = remaining_named
                                            .iter()
                                            .filter(|name| referenced.contains(*name))
                                            .cloned()
                                            .collect();
                                        if default_present && !remove_default {
                                            expected.insert("impl".to_string());
                                        } else if expected.is_empty() && !remaining_named.is_empty()
                                        {
                                            expected = remaining_named.iter().cloned().collect();
                                        }
                                        if remaining_locals != expected {
                                            failures.push(format!(
                                                "{label}: locals {remaining_locals:?} != {expected:?}: {output:?}"
                                            ));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        assert!(
            failures.is_empty(),
            "{} of {cases} cases failed:\n{}",
            failures.len(),
            failures.join("\n")
        );
    }

    #[test]
    fn an_aliased_export_all_is_removed_with_its_symbol() {
        let temp = tempdir().expect("tempdir");
        let source = "export * as ns from \"./impl\";\nexport const live = 1;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let summary = shrike_syntax::parse_source("a.ts", source);
        assert_eq!(summary.export_alls.len(), 1);
        assert_eq!(summary.export_alls[0].exported.as_deref(), Some("ns"));
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "ns"), symbol("a.ts", "live")],
            live: vec!["a.ts#__module__".to_string()],
            ..Snapshot::default()
        };
        let edits = compute(temp.path(), &snapshot, &["a.ts#ns".to_string()], &[]).expect("plan");
        assert_eq!(
            apply_all(temp.path(), &edits)[0].1,
            "export const live = 1;\n"
        );
    }

    #[test]
    fn a_plain_import_is_cleaned_through_its_module_edge() {
        let temp = tempdir().expect("tempdir");
        let source = "import { live, dead } from \"./impl\";\nexport const value = live;\n";
        let target = "export const live = 1;\nexport const dead = 2;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        fs::write(temp.path().join("impl.ts"), target).expect("write target");
        let summary = shrike_syntax::parse_source("a.ts", source);
        let import_span = summary.imports[0].span;
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source), file_record("impl.ts", target)],
            symbols: vec![
                symbol("impl.ts", "__module__"),
                symbol("impl.ts", "live"),
                symbol("impl.ts", "dead"),
            ],
            edges: vec![EdgeEntry {
                kind: "import".to_string(),
                file: "a.ts".to_string(),
                target: "impl.ts#__module__".to_string(),
                span: EditSpan {
                    start: import_span.start,
                    end: import_span.end,
                },
            }],
            live: vec![
                "a.ts#__module__".to_string(),
                "impl.ts#__module__".to_string(),
            ],
        };
        let edits =
            compute(temp.path(), &snapshot, &["impl.ts#dead".to_string()], &[]).expect("plan");
        assert_eq!(
            apply_all(temp.path(), &edits)[0].1,
            "import { live } from \"./impl\";\nexport const value = live;\n"
        );
    }

    #[test]
    fn removing_a_default_import_keeps_the_named_clause() {
        let temp = tempdir().expect("tempdir");
        let source = "import impl, { live } from \"./impl\";\nexport const value = live;\n";
        let target = "export default function impl() { return 1; }\nexport const live = 1;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        fs::write(temp.path().join("impl.ts"), target).expect("write target");
        let summary = shrike_syntax::parse_source("a.ts", source);
        let import_span = summary.imports[0].span;
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source), file_record("impl.ts", target)],
            symbols: vec![
                symbol("impl.ts", "__module__"),
                symbol("impl.ts", "default"),
                symbol("impl.ts", "live"),
            ],
            edges: vec![EdgeEntry {
                kind: "import".to_string(),
                file: "a.ts".to_string(),
                target: "impl.ts#__module__".to_string(),
                span: EditSpan {
                    start: import_span.start,
                    end: import_span.end,
                },
            }],
            live: vec![
                "a.ts#__module__".to_string(),
                "impl.ts#__module__".to_string(),
            ],
        };
        let edits = compute(
            temp.path(),
            &snapshot,
            &["impl.ts#default".to_string()],
            &[],
        )
        .expect("plan");
        assert_eq!(
            apply_all(temp.path(), &edits)[0].1,
            "import { live } from \"./impl\";\nexport const value = live;\n"
        );
    }

    #[test]
    fn an_import_of_a_wholly_deleted_module_is_removed() {
        let temp = tempdir().expect("tempdir");
        let consumer = "import { dead } from \"./impl\";\nexport const value = 1;\n";
        let target = "export const dead = 1;\n";
        fs::write(temp.path().join("a.ts"), consumer).expect("write consumer");
        fs::write(temp.path().join("impl.ts"), target).expect("write target");
        let summary = shrike_syntax::parse_source("a.ts", consumer);
        let import_span = summary.imports[0].span;
        let snapshot = Snapshot {
            files: vec![
                file_record("a.ts", consumer),
                file_record("impl.ts", target),
            ],
            symbols: vec![symbol("impl.ts", "__module__"), symbol("impl.ts", "dead")],
            edges: vec![EdgeEntry {
                kind: "import".to_string(),
                file: "a.ts".to_string(),
                target: "impl.ts#__module__".to_string(),
                span: EditSpan {
                    start: import_span.start,
                    end: import_span.end,
                },
            }],
            live: vec!["a.ts#__module__".to_string()],
        };
        let edits = compute(
            temp.path(),
            &snapshot,
            &["impl.ts#__module__".to_string(), "impl.ts#dead".to_string()],
            &[],
        )
        .expect("plan");
        let consumer = edits
            .iter()
            .find(|edit| edit.file == "a.ts")
            .expect("consumer");
        assert_eq!(edits.iter().filter(|edit| edit.delete).count(), 1);
        assert_eq!(consumer.edited_bytes, "export const value = 1;\n".len());
    }

    #[test]
    fn one_dead_platform_variant_does_not_strip_the_live_import() {
        let temp = tempdir().expect("tempdir");
        let source = "import { Button } from \"./Button\";\nexport const value = Button;\n";
        let live = "export const Button = 1;\n";
        let dead = "export const Button = 2;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        fs::write(temp.path().join("Button.tsx"), live).expect("write live");
        fs::write(temp.path().join("Button.ios.tsx"), dead).expect("write dead");
        let summary = shrike_syntax::parse_source("a.ts", source);
        let import_span = summary.imports[0].span;
        let span = EditSpan {
            start: import_span.start,
            end: import_span.end,
        };
        let snapshot = Snapshot {
            files: vec![
                file_record("a.ts", source),
                file_record("Button.tsx", live),
                file_record("Button.ios.tsx", dead),
            ],
            symbols: vec![
                symbol("Button.tsx", "__module__"),
                symbol("Button.tsx", "Button"),
                symbol("Button.ios.tsx", "__module__"),
                symbol("Button.ios.tsx", "Button"),
            ],
            edges: vec![
                EdgeEntry {
                    kind: "import".to_string(),
                    file: "a.ts".to_string(),
                    target: "Button.tsx#__module__".to_string(),
                    span,
                },
                EdgeEntry {
                    kind: "import".to_string(),
                    file: "a.ts".to_string(),
                    target: "Button.ios.tsx#__module__".to_string(),
                    span,
                },
                EdgeEntry {
                    kind: "import".to_string(),
                    file: "a.ts".to_string(),
                    target: "Button.ios.tsx#Button".to_string(),
                    span,
                },
            ],
            live: vec![
                "a.ts#__module__".to_string(),
                "Button.tsx#__module__".to_string(),
                "Button.ios.tsx#__module__".to_string(),
            ],
        };
        let edits = compute(
            temp.path(),
            &snapshot,
            &["Button.ios.tsx#Button".to_string()],
            &[],
        )
        .expect("plan");
        assert!(!edits.iter().any(|edit| edit.file == "a.ts"));
    }

    #[test]
    fn a_namespace_import_survives_a_partial_module_deletion() {
        let temp = tempdir().expect("tempdir");
        let source = "import * as impl from \"./impl\";\nexport const value = impl.live;\n";
        let target = "export const live = 1;\nexport const dead = 2;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        fs::write(temp.path().join("impl.ts"), target).expect("write target");
        let summary = shrike_syntax::parse_source("a.ts", source);
        let import_span = summary.imports[0].span;
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source), file_record("impl.ts", target)],
            symbols: vec![
                symbol("impl.ts", "__module__"),
                symbol("impl.ts", "live"),
                symbol("impl.ts", "dead"),
            ],
            edges: vec![EdgeEntry {
                kind: "import".to_string(),
                file: "a.ts".to_string(),
                target: "impl.ts#__module__".to_string(),
                span: EditSpan {
                    start: import_span.start,
                    end: import_span.end,
                },
            }],
            live: vec![
                "a.ts#__module__".to_string(),
                "impl.ts#__module__".to_string(),
            ],
        };
        let edits =
            compute(temp.path(), &snapshot, &["impl.ts#dead".to_string()], &[]).expect("plan");
        assert!(!edits.iter().any(|edit| edit.file == "a.ts"));
    }

    #[test]
    fn a_multiline_import_loses_only_the_dead_specifier() {
        let temp = tempdir().expect("tempdir");
        let source = "import {\n  live,\n  dead,\n} from \"./impl\";\nexport const value = live;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            edges: vec![import_edge("a.ts", "impl.ts#dead", Span::new(19, 23, 3, 3))],
            live: vec!["a.ts#__module__".to_string()],
            ..Snapshot::default()
        };
        let edits =
            compute(temp.path(), &snapshot, &["impl.ts#dead".to_string()], &[]).expect("plan");
        assert_eq!(
            apply_all(temp.path(), &edits)[0].1,
            "import {\n  live,\n} from \"./impl\";\nexport const value = live;\n"
        );
    }

    #[test]
    fn a_multibyte_comment_does_not_shift_a_declaration_edit() {
        let temp = tempdir().expect("tempdir");
        let source = "// — loading helpers\nconst dead = 1;\nconst live = 2;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "dead"), symbol("a.ts", "live")],
            ..Snapshot::default()
        };
        let edits = compute(temp.path(), &snapshot, &["a.ts#dead".to_string()], &[]).expect("plan");
        assert_eq!(apply_all(temp.path(), &edits)[0].1, "const live = 2;\n");
    }

    #[test]
    fn an_unsafe_path_is_refused() {
        let temp = tempdir().expect("tempdir");
        let snapshot = Snapshot::default();
        let error = compute(temp.path(), &snapshot, &[], &["../outside.ts".to_string()])
            .expect_err("outside path");
        assert!(error.to_string().contains("outside the repository"));
    }

    #[test]
    fn a_whole_file_removal_is_marked_delete() {
        let temp = tempdir().expect("tempdir");
        let source = "export const dead = 1;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "__module__"), symbol("a.ts", "dead")],
            ..Snapshot::default()
        };
        let edits = compute(
            temp.path(),
            &snapshot,
            &["a.ts#__module__".to_string()],
            &[],
        )
        .expect("plan");
        assert_eq!(edits.len(), 1);
        assert!(edits[0].delete);
        assert_eq!(edits[0].lines_removed, 1);
    }

    #[test]
    fn a_partial_destructured_declarator_fails_closed() {
        let temp = tempdir().expect("tempdir");
        let source = "const { dead, live } = source;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "dead"), symbol("a.ts", "live")],
            ..Snapshot::default()
        };
        let error =
            compute(temp.path(), &snapshot, &["a.ts#dead".to_string()], &[]).expect_err("partial");
        assert!(error.to_string().contains("partial"));
    }

    #[test]
    fn an_edit_that_breaks_the_parse_is_refused() {
        let error = validate_parse("a.ts", "export const live = ;\n").expect_err("parse");
        assert!(error.to_string().contains("break the parse"));
    }

    #[test]
    fn duplicate_and_adjacent_edits_are_deduplicated_and_accepted() {
        let temp = tempdir().expect("tempdir");
        let source = "const a = 1;\nconst b = 2;\nconst live = 3;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![
                symbol("a.ts", "a"),
                symbol("a.ts", "b"),
                symbol("a.ts", "live"),
            ],
            ..Snapshot::default()
        };
        let edits = compute(
            temp.path(),
            &snapshot,
            &["a.ts#a".to_string(), "a.ts#b".to_string()],
            &[],
        )
        .expect("plan");
        assert_eq!(apply_all(temp.path(), &edits)[0].1, "const live = 3;\n");
        assert_eq!(edits[0].lines_removed, 2);
    }

    #[test]
    fn a_local_export_specifier_is_removed_with_its_declaration() {
        let temp = tempdir().expect("tempdir");
        let source = "export const live = 1;\nconst dead = 2;\nexport { dead };\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "live"), symbol("a.ts", "dead")],
            ..Snapshot::default()
        };
        let edits = compute(temp.path(), &snapshot, &["a.ts#dead".to_string()], &[]).expect("plan");
        assert_eq!(
            apply_all(temp.path(), &edits)[0].1,
            "export const live = 1;\n"
        );
    }

    #[test]
    fn an_aliased_re_export_removes_the_whole_specifier() {
        let temp = tempdir().expect("tempdir");
        let source =
            "export { live, dead as deadAlias } from \"./impl\";\nexport const keep = 1;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "deadAlias"), symbol("a.ts", "keep")],
            ..Snapshot::default()
        };
        let edits =
            compute(temp.path(), &snapshot, &["a.ts#deadAlias".to_string()], &[]).expect("plan");
        assert_eq!(
            apply_all(temp.path(), &edits)[0].1,
            "export { live } from \"./impl\";\nexport const keep = 1;\n"
        );
    }

    #[test]
    fn removing_every_named_import_keeps_a_live_default() {
        let temp = tempdir().expect("tempdir");
        let source = "import impl, { dead } from \"./impl\";\nexport const value = impl;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            edges: vec![import_edge(
                "a.ts",
                "impl.ts#dead",
                Span::new(15, 19, 1, 15),
            )],
            live: vec!["a.ts#__module__".to_string()],
            ..Snapshot::default()
        };
        let edits =
            compute(temp.path(), &snapshot, &["impl.ts#dead".to_string()], &[]).expect("plan");
        assert_eq!(
            apply_all(temp.path(), &edits)[0].1,
            "import impl from \"./impl\";\nexport const value = impl;\n"
        );
    }

    #[test]
    fn removing_every_named_import_skips_a_comment_before_the_clause() {
        for (comment, separator) in [
            ("/* note */", " "),
            ("/* note */", "\n"),
            ("/* one *//* two */", " "),
        ] {
            let temp = tempdir().expect("tempdir");
            let source = format!(
                "import impl,{separator}{comment} {{ dead }} from \"./impl\";\nexport const value = impl;\n"
            );
            fs::write(temp.path().join("a.ts"), &source).expect("write");
            let summary = shrike_syntax::parse_source("a.ts", &source);
            assert!(
                !summary.imports.is_empty(),
                "{comment}: status {:?} message {:?}",
                summary.parse_status,
                summary.parse_message
            );
            let binding = summary.imports[0]
                .bindings
                .iter()
                .find(|binding| binding.local == "dead")
                .expect("dead binding");
            let snapshot = Snapshot {
                files: vec![file_record("a.ts", &source)],
                edges: vec![import_edge("a.ts", "impl.ts#dead", binding.span)],
                live: vec!["a.ts#__module__".to_string()],
                ..Snapshot::default()
            };
            let edits = compute(temp.path(), &snapshot, &["impl.ts#dead".to_string()], &[])
                .unwrap_or_else(|error| panic!("{comment}: {error}"));
            assert!(
                !edits.is_empty(),
                "{comment}: imports {:?}, binding {:?}",
                summary.imports,
                binding.span
            );
            assert_eq!(
                apply_all(temp.path(), &edits)[0].1,
                "import impl from \"./impl\";\nexport const value = impl;\n",
                "{comment}"
            );
        }
    }

    #[test]
    fn deleting_a_declaration_between_blank_lines_keeps_one_separator() {
        let temp = tempdir().expect("tempdir");
        let source = "export const a = 1;\n\nexport const dead = () => {\n  return 2;\n};\n\nexport const b = 3;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![
                symbol("a.ts", "a"),
                symbol("a.ts", "dead"),
                symbol("a.ts", "b"),
            ],
            ..Snapshot::default()
        };
        let edits = compute(temp.path(), &snapshot, &["a.ts#dead".to_string()], &[]).expect("plan");
        assert_eq!(
            apply_all(temp.path(), &edits)[0].1,
            "export const a = 1;\n\nexport const b = 3;\n"
        );
        assert_eq!(edits[0].lines_removed, 4);
    }

    #[test]
    fn deleting_the_last_declaration_leaves_one_trailing_newline() {
        let temp = tempdir().expect("tempdir");
        let source = "export const a = 1;\n\nexport const dead = () => {\n  return 2;\n};\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "a"), symbol("a.ts", "dead")],
            ..Snapshot::default()
        };
        let edits = compute(temp.path(), &snapshot, &["a.ts#dead".to_string()], &[]).expect("plan");
        assert_eq!(apply_all(temp.path(), &edits)[0].1, "export const a = 1;\n");
    }

    #[test]
    fn a_source_that_changed_since_analysis_is_refused() {
        let temp = tempdir().expect("tempdir");
        let source = "export const dead = 1;\nexport const live = 2;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "dead"), symbol("a.ts", "live")],
            ..Snapshot::default()
        };
        fs::write(
            temp.path().join("a.ts"),
            "export const dead = 9;\nexport const live = 2;\n",
        )
        .expect("write changed source");
        let error = compute(temp.path(), &snapshot, &["a.ts#dead".to_string()], &[])
            .expect_err("stale source");
        assert!(error.to_string().contains("changed since analysis"));
    }

    #[test]
    fn a_doc_comment_is_removed_with_its_declaration() {
        let temp = tempdir().expect("tempdir");
        let source = "/** The dead helper. */\nexport function dead() {\n  return 1;\n}\nexport function live() {}\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "dead"), symbol("a.ts", "live")],
            ..Snapshot::default()
        };
        let edits = compute(temp.path(), &snapshot, &["a.ts#dead".to_string()], &[]).expect("plan");
        assert_eq!(
            apply_all(temp.path(), &edits)[0].1,
            "export function live() {}\n"
        );
    }

    #[test]
    fn apply_removes_same_line_void_read_with_its_declarator() {
        let temp = tempdir().expect("tempdir");
        let source = "const note = 'mention'; void note;\nexport const live = 1;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "note"), symbol("a.ts", "live")],
            ..Snapshot::default()
        };
        let outcome = super::apply_batch(temp.path(), &snapshot, &["a.ts#note".to_string()], &[])
            .expect("apply");
        let written = fs::read_to_string(temp.path().join("a.ts")).expect("read back");
        assert!(
            !written.contains("void note"),
            "the void read must not dangle: {written:?}"
        );
        assert!(written.contains("export const live = 1;"), "{written:?}");
        assert_eq!(outcome.files.len(), 1);
    }

    #[test]
    fn apply_prunes_unused_import_bindings_but_keeps_the_import() {
        let temp = tempdir().expect("tempdir");
        let source = "import { used, unusedCfg } from './b';\n\
                      export const live = used;\n\
                      export const dead = 2;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "live"), symbol("a.ts", "dead")],
            ..Snapshot::default()
        };
        let outcome = super::apply_batch(temp.path(), &snapshot, &["a.ts#dead".to_string()], &[])
            .expect("apply");
        let written = fs::read_to_string(temp.path().join("a.ts")).expect("read back");
        assert_eq!(
            written, "import { used } from './b';\nexport const live = used;\n",
            "unused binding pruned, used binding and import kept"
        );
        assert_eq!(outcome.files.len(), 1);
    }

    #[test]
    fn apply_keeps_unused_bindings_when_file_has_unknown_constructs() {
        let temp = tempdir().expect("tempdir");
        let source = "import { used, unusedCfg } from './b';\n\
                      eval('1');\n\
                      export const live = used;\n\
                      export const dead = 2;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "live"), symbol("a.ts", "dead")],
            ..Snapshot::default()
        };
        super::apply_batch(temp.path(), &snapshot, &["a.ts#dead".to_string()], &[]).expect("apply");
        let written = fs::read_to_string(temp.path().join("a.ts")).expect("read back");
        assert!(
            written.contains("unusedCfg"),
            "abstains on unknown constructs so bindings stay: {written:?}"
        );
        assert!(
            !written.contains("dead = 2"),
            "dead export still removed: {written:?}"
        );
    }

    #[test]
    fn apply_prunes_unused_imports_in_untouched_files_too() {
        let temp = tempdir().expect("tempdir");
        let source_a = "import { used, unusedCfg } from './b';\nexport const live = used;\n";
        let source_b = "export const used = 1;\nexport const dead = 2;\n";
        fs::write(temp.path().join("a.ts"), source_a).expect("write a");
        fs::write(temp.path().join("b.ts"), source_b).expect("write b");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source_a), file_record("b.ts", source_b)],
            symbols: vec![
                symbol("a.ts", "live"),
                symbol("b.ts", "used"),
                symbol("b.ts", "dead"),
            ],
            ..Snapshot::default()
        };
        super::apply_batch(temp.path(), &snapshot, &["b.ts#dead".to_string()], &[]).expect("apply");
        assert_eq!(
            fs::read_to_string(temp.path().join("a.ts")).expect("read a"),
            "import { used } from './b';\nexport const live = used;\n"
        );
        assert_eq!(
            fs::read_to_string(temp.path().join("b.ts")).expect("read b"),
            "export const used = 1;\n"
        );
    }

    #[test]
    fn apply_writes_spliced_files_and_reports_lines() {
        let temp = tempdir().expect("tempdir");
        let source = "export const live = 1, dead = 2;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "live"), symbol("a.ts", "dead")],
            ..Snapshot::default()
        };
        let outcome = super::apply_batch(temp.path(), &snapshot, &["a.ts#dead".to_string()], &[])
            .expect("apply");
        assert_eq!(
            fs::read_to_string(temp.path().join("a.ts")).expect("read back"),
            "export const live = 1;\n"
        );
        assert_eq!(outcome.files.len(), 1);
        assert!(!outcome.files[0].deleted);
    }

    #[test]
    fn apply_refuses_stale_source_without_writing() {
        let temp = tempdir().expect("tempdir");
        let source = "export const live = 1, dead = 2;\n";
        fs::write(temp.path().join("a.ts"), source).expect("write");
        let snapshot = Snapshot {
            files: vec![file_record("a.ts", source)],
            symbols: vec![symbol("a.ts", "live"), symbol("a.ts", "dead")],
            ..Snapshot::default()
        };
        fs::write(temp.path().join("a.ts"), "export const changed = 3;\n").expect("rewrite");
        let result = super::apply_batch(temp.path(), &snapshot, &["a.ts#dead".to_string()], &[]);
        assert!(result.is_err(), "stale source must fail closed");
        assert_eq!(
            fs::read_to_string(temp.path().join("a.ts")).expect("read back"),
            "export const changed = 3;\n"
        );
    }
}
