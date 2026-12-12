use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;

use serde_json::{Value, json, value::RawValue};
use shrike_core::{
    Diagnostic, NO_WITNESS_REASON, PROTOCOL_VERSION, ShrikeError, ShrikeResult, TIMING_ENV,
    TOOL_VERSION,
};
use shrike_protocol::Request;
use shrike_syntax::ParseStatus;

use crate::analyze::{Analysis, Analyzed, analyze_command, analyze_scan};
use crate::inputs::SOURCE_EXTENSIONS;
use crate::payloads::{
    AnalyzePayload, ArchPayload, BuildPayload, CleanupPayload, DeltaPayload, DupesPayload,
    EditsPayload, FlagsPayload, GuardPayload, HealthPayload, ManifestsPayload,
    MeasureDeletionPayload, PlanPayload, ProofPayload, SecurityPayload, SnapshotHandle,
    SourcesPayload, StylePayload,
};

/// A command result that can be serialized straight into the response.
///
/// `analyze` and `scan` keep the snapshot as pre-serialized JSON instead of
/// materializing a `serde_json::Value` tree: a repository-sized snapshot is
/// tens of megabytes, and the extra tree allocation and second serialization
/// dominated the protocol path.
#[derive(Debug)]
pub enum DispatchResult {
    Analyze(AnalyzeResult),
    Scan(ScanResult),
    /// A lean `scan` result body served verbatim from the sidecar cache.
    CachedScan {
        result: Vec<u8>,
    },
    /// A command result body served verbatim from a derived-result cache.
    CachedJson(Vec<u8>),
    Json(Value),
}

/// The graph fields a lean `scan` keeps. Files and symbols are filtered to the
/// ones the report names; edges, witnesses, proofs, SCCs, and the live set are
/// the bulk of a snapshot and are not needed to print current-state evidence.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LeanSnapshot<'a> {
    schema_version: &'a str,
    protocol_version: &'a str,
    tool_version: &'a str,
    config_hash: &'a str,
    resolver_hash: &'a str,
    files: Vec<&'a shrike_graph::FileRecord>,
    symbols: Vec<&'a shrike_graph::SymbolRecord>,
    modules: &'a [shrike_graph::ModuleRecord],
    entries: &'a [shrike_graph::EntryRecord],
    edges: &'a [shrike_graph::EdgeRecord],
    sccs: &'a [Vec<String>],
    live: &'a [String],
    candidates: &'a [String],
    unused_files: &'a [String],
    internal_only: &'a [String],
    witnesses: &'a [shrike_graph::WitnessRecord],
    proofs: &'a [shrike_graph::ProofRecord],
    unknowns: &'a [shrike_graph::UnknownRecord],
    diagnostics: &'a [shrike_core::Diagnostic],
    graph_hash: &'a str,
}

fn lean_snapshot_json(snapshot: &shrike_graph::GraphSnapshot) -> String {
    let candidates: std::collections::HashSet<&str> =
        snapshot.candidates.iter().map(String::as_str).collect();
    let symbols: Vec<&shrike_graph::SymbolRecord> = snapshot
        .symbols
        .iter()
        .filter(|symbol| candidates.contains(symbol.key.as_str()))
        .collect();
    let mut file_paths: std::collections::HashSet<&str> =
        symbols.iter().map(|symbol| symbol.file.as_str()).collect();
    file_paths.extend(snapshot.unused_files.iter().map(String::as_str));
    let files: Vec<&shrike_graph::FileRecord> = snapshot
        .files
        .iter()
        .filter(|file| file_paths.contains(file.path.as_str()))
        .collect();
    let lean = LeanSnapshot {
        schema_version: &snapshot.schema_version,
        protocol_version: &snapshot.protocol_version,
        tool_version: &snapshot.tool_version,
        config_hash: &snapshot.config_hash,
        resolver_hash: &snapshot.resolver_hash,
        files,
        symbols,
        modules: &[],
        entries: &[],
        edges: &[],
        sccs: &[],
        live: &[],
        candidates: &snapshot.candidates,
        unused_files: &snapshot.unused_files,
        internal_only: &snapshot.internal_only,
        witnesses: &[],
        proofs: &[],
        unknowns: &snapshot.unknowns,
        diagnostics: &snapshot.diagnostics,
        graph_hash: &snapshot.graph_hash,
    };
    serde_json::to_string(&lean).expect("lean snapshot is serializable")
}

/// Write a success response directly to the output.
///
/// The snapshot is already JSON, so the envelope and the trailing fields are
/// written around it instead of copying the whole payload into one string.
/// The bytes are identical to `encode_success_line` on the same result.
///
/// # Errors
/// Propagates output errors.
pub fn write_response<W: std::io::Write>(
    writer: &mut W,
    id: &str,
    result: &DispatchResult,
) -> std::io::Result<()> {
    match result {
        DispatchResult::Analyze(result) => {
            if result.analyzed.lean {
                // `delta` only needs candidate symbols and their files. Build
                // that projection once, serve it verbatim on later warm runs.
                let lean_snapshot = lean_snapshot_json(&result.analyzed.snapshot);
                let mut body = Vec::new();
                write_scan_body(
                    &mut body,
                    &result.analyzed,
                    None,
                    None,
                    Some(&lean_snapshot),
                    result.analyzed.snapshot_key.as_deref(),
                )?;
                if let Some(cache_path) = &result.analyzed.cache_path
                    && let Ok(bytes) = crate::snapshot::encode_lean_result(&body)
                {
                    let _ = crate::cache::write_cache_bytes(
                        &crate::snapshot::analyze_lean_sidecar_path(cache_path),
                        &bytes,
                    );
                }
                write_envelope_start(writer, id)?;
                writer.write_all(&body)?;
                return write_envelope_end(writer);
            }
            if let Some(cache_path) = &result.analyzed.cache_path {
                let sidecar = crate::snapshot::result_sidecar_path(cache_path);
                if let Ok(bytes) = std::fs::read(&sidecar)
                    && let Some(body) = crate::snapshot::decode_lean_result_owned(bytes)
                {
                    write_envelope_start(writer, id)?;
                    writer.write_all(&body)?;
                    return write_envelope_end(writer);
                }
            }
            let mut body = Vec::new();
            write_scan_body(
                &mut body,
                &result.analyzed,
                None,
                None,
                None,
                result.analyzed.snapshot_key.as_deref(),
            )?;
            if let Some(cache_path) = &result.analyzed.cache_path
                && let Ok(bytes) = crate::snapshot::encode_lean_result(&body)
            {
                let _ = crate::cache::write_cache_bytes(
                    &crate::snapshot::result_sidecar_path(cache_path),
                    &bytes,
                );
            }
            write_envelope_start(writer, id)?;
            writer.write_all(&body)?;
            write_envelope_end(writer)
        }
        DispatchResult::Scan(result) => {
            let dependency_input = Some((
                &result.analyzed.snapshot,
                result.analyzed.manifests.as_slice(),
            ));
            if let (Some(cache_path), Some(lean_snapshot)) =
                (&result.analyzed.cache_path, result.lean_snapshot.as_deref())
            {
                // Build the body once: the sidecar serves it verbatim on the
                // next warm run, and the current response reuses the same bytes.
                let mut body = Vec::new();
                write_scan_body(
                    &mut body,
                    &result.analyzed,
                    Some(&result.candidates),
                    dependency_input,
                    Some(lean_snapshot),
                    None,
                )?;
                if let Ok(bytes) = crate::snapshot::encode_lean_result(&body) {
                    let _ = crate::cache::write_cache_bytes(
                        &crate::snapshot::lean_sidecar_path(cache_path),
                        &bytes,
                    );
                }
                write_envelope_start(writer, id)?;
                writer.write_all(&body)?;
                write_envelope_end(writer)
            } else {
                write_envelope_start(writer, id)?;
                write_scan_body(
                    writer,
                    &result.analyzed,
                    Some(&result.candidates),
                    dependency_input,
                    result.lean_snapshot.as_deref(),
                    None,
                )?;
                write_envelope_end(writer)
            }
        }
        DispatchResult::CachedScan { result } => {
            write_envelope_start(writer, id)?;
            writer.write_all(result)?;
            write_envelope_end(writer)
        }
        DispatchResult::CachedJson(result) => {
            write_envelope_start(writer, id)?;
            writer.write_all(result)?;
            write_envelope_end(writer)
        }
        DispatchResult::Json(value) => {
            let line = shrike_protocol::encode_success_line(id, value);
            writer.write_all(line.as_bytes())
        }
    }
}

fn write_envelope_start<W: std::io::Write>(writer: &mut W, id: &str) -> std::io::Result<()> {
    writer.write_all(b"{\"protocolVersion\":")?;
    serde_json::to_writer(&mut *writer, PROTOCOL_VERSION)?;
    writer.write_all(b",\"id\":")?;
    serde_json::to_writer(&mut *writer, id)?;
    writer.write_all(b",\"ok\":true,\"result\":")
}

fn write_envelope_end<W: std::io::Write>(writer: &mut W) -> std::io::Result<()> {
    writer.write_all(b",\"error\":null}\n")
}

fn write_scan_body<W: std::io::Write>(
    writer: &mut W,
    analyzed: &Analyzed,
    candidates: Option<&[CandidateView]>,
    dependency_input: Option<(
        &shrike_graph::GraphSnapshot,
        &[crate::manifests::PackageManifest],
    )>,
    lean_snapshot: Option<&str>,
    snapshot_key: Option<&str>,
) -> std::io::Result<()> {
    writer.write_all(b"{\"snapshot\":")?;
    match lean_snapshot {
        Some(json) => writer.write_all(json.as_bytes())?,
        None => writer.write_all(analyzed.snapshot_json().as_bytes())?,
    }
    // The lean projection carries diagnostics inside the snapshot only; the
    // top-level copy exists for older hosts and would duplicate ~100 KB.
    if lean_snapshot.is_none() {
        writer.write_all(b",\"diagnostics\":")?;
        serde_json::to_writer(&mut *writer, &analyzed.snapshot.diagnostics)?;
    }
    if let Some(key) = snapshot_key {
        writer.write_all(b",\"snapshotKey\":")?;
        serde_json::to_writer(&mut *writer, key)?;
    }
    if let Some(candidates) = candidates {
        writer.write_all(b",\"candidates\":")?;
        serde_json::to_writer(&mut *writer, candidates)?;
    }
    if lean_snapshot.is_some() {
        writer.write_all(b",\"fileCount\":")?;
        serde_json::to_writer(&mut *writer, &analyzed.snapshot.files.len())?;
    }
    if let Some((snapshot, packages)) = dependency_input {
        let mut input = DependencyInput::from(snapshot);
        input.packages = packages;
        writer.write_all(b",\"dependencyInput\":")?;
        let bytes = {
            let mut counted = CountingWriter {
                inner: &mut *writer,
                bytes: 0,
            };
            serde_json::to_writer(&mut counted, &input)?;
            counted.bytes
        };
        // A declared envelope field carries the exact projection byte length.
        // The host reads it from a bounded suffix scan and splices the snapshot
        // without searching the whole response or decoding it.
        writer.write_all(b",\"dependencyInputBytes\":\"")?;
        write!(writer, "{:016x}", bytes)?;
        writer.write_all(b"\"")?;
    }
    writer.write_all(b"}")
}

/// Count bytes written without buffering the value. Only the small dependency
/// projection goes through here; the snapshot is still written verbatim.
struct CountingWriter<'a, W: ?Sized> {
    inner: &'a mut W,
    bytes: u64,
}

impl<W: std::io::Write + ?Sized> std::io::Write for CountingWriter<'_, W> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        let written = self.inner.write(bytes)?;
        self.bytes += written as u64;
        Ok(written)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

/// The subset of the snapshot dependency analysis needs.
///
/// The CLI decodes only this projection and splices the already-serialized
/// snapshot into its output. Keeping it small is the point: the full snapshot
/// carries edges, witnesses, proofs, and every symbol record, none of which
/// affect dependency hygiene.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DependencyInput<'a> {
    files: Vec<&'a str>,
    generated_files: Vec<&'a str>,
    unparsed_files: Vec<&'a str>,
    unknowns: Vec<DependencyUnknown<'a>>,
    modules: Vec<DependencyModule<'a>>,
    entries: Vec<DependencyEntry<'a>>,
    module_keys: Vec<&'a str>,
    live_modules: Vec<&'a str>,
    /// Parsed workspace manifests, so the host does not walk the repository
    /// again for dependency analysis.
    packages: &'a [crate::manifests::PackageManifest],
    diagnostics: &'a [Diagnostic],
    candidate_count: usize,
    unused_file_count: usize,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DependencyUnknown<'a> {
    file: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    package: Option<&'a str>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DependencyModule<'a> {
    path: &'a str,
    specifiers: &'a [String],
    #[serde(skip_serializing_if = "slice_is_empty")]
    external: &'a [String],
    #[serde(skip_serializing_if = "slice_is_empty")]
    type_refs: &'a [String],
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DependencyEntry<'a> {
    symbol: &'a str,
    framework: &'a str,
}

fn slice_is_empty<T>(values: &[T]) -> bool {
    values.is_empty()
}

impl<'a> From<&'a shrike_graph::GraphSnapshot> for DependencyInput<'a> {
    fn from(snapshot: &'a shrike_graph::GraphSnapshot) -> Self {
        let module_keys: Vec<&str> = snapshot
            .symbols
            .iter()
            .filter(|symbol| symbol.kind == "module")
            .map(|symbol| symbol.key.as_str())
            .collect();
        let key_set: BTreeSet<&str> = module_keys.iter().copied().collect();
        let live_modules = snapshot
            .live
            .iter()
            .map(String::as_str)
            .filter(|key| key_set.contains(key))
            .collect();
        Self {
            files: snapshot
                .files
                .iter()
                .map(|file| file.path.as_str())
                .collect(),
            generated_files: snapshot
                .files
                .iter()
                .filter(|file| file.generated)
                .map(|file| file.path.as_str())
                .collect(),
            unparsed_files: snapshot
                .files
                .iter()
                .filter(|file| file.parse_status == ParseStatus::Error)
                .map(|file| file.path.as_str())
                .collect(),
            unknowns: snapshot
                .unknowns
                .iter()
                .map(|unknown| DependencyUnknown {
                    file: unknown.file.as_str(),
                    package: unknown.package.as_deref(),
                })
                .collect(),
            modules: snapshot
                .modules
                .iter()
                .map(|module| DependencyModule {
                    path: &module.path,
                    specifiers: &module.specifiers,
                    external: &module.external,
                    type_refs: &module.type_refs,
                })
                .collect(),
            entries: snapshot
                .entries
                .iter()
                .map(|entry| DependencyEntry {
                    symbol: &entry.symbol,
                    framework: &entry.framework,
                })
                .collect(),
            module_keys,
            live_modules,
            packages: &[],
            diagnostics: &snapshot.diagnostics,
            candidate_count: snapshot.candidates.len(),
            unused_file_count: snapshot.unused_files.len(),
        }
    }
}

#[derive(Debug)]
pub struct AnalyzeResult {
    analyzed: Analyzed,
}

#[derive(Debug)]
pub struct ScanResult {
    analyzed: Analyzed,
    candidates: Vec<CandidateView>,
    /// Serialized lean snapshot when the request omitted the full graph.
    lean_snapshot: Option<String>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CandidateView {
    symbol: String,
    file: String,
    kind: String,
    lines: u32,
    reason: &'static str,
    incoming: usize,
}

fn source_map(
    root: &str,
    snapshot: &shrike_graph::GraphSnapshot,
    git_commit: Option<&str>,
) -> ShrikeResult<BTreeMap<String, String>> {
    if let Some(commit) = git_commit {
        let git = crate::git::read_tree(Path::new(root), commit)?;
        return Ok(snapshot
            .files
            .iter()
            .filter(|file| crate::inputs::has_extension(&file.path, SOURCE_EXTENSIONS))
            .filter_map(|file| {
                git.tree
                    .read_text(&file.path)
                    .map(|source| (file.path.clone(), source.to_string()))
            })
            .collect());
    }
    Ok(
        crate::inputs::load(Path::new(root), snapshot, SOURCE_EXTENSIONS)
            .into_iter()
            .map(|source| (source.path, source.source))
            .collect(),
    )
}

pub fn dispatch(request: &Request) -> ShrikeResult<DispatchResult> {
    match request.command.as_str() {
        "ping" | "version" => Ok(DispatchResult::Json(
            json!({"version": TOOL_VERSION, "protocolVersion": PROTOCOL_VERSION}),
        )),
        // A session control request: the transport loop stops after writing
        // this response. One-shot callers may ignore it.
        "shutdown" => Ok(DispatchResult::Json(json!({"shutdown": true}))),
        "analyze" => {
            let payload: AnalyzePayload = parse(&request.payload)?;
            match analyze_command(&payload)? {
                Analysis::Analyzed(analyzed) => Ok(DispatchResult::Analyze(AnalyzeResult {
                    analyzed: *analyzed,
                })),
                Analysis::CachedFull { result } | Analysis::CachedLean { result } => {
                    Ok(DispatchResult::CachedJson(result))
                }
            }
        }
        "scan" => {
            let payload: AnalyzePayload = parse(&request.payload)?;
            let analyzed = match analyze_scan(&payload, !payload.include_graph)? {
                Analysis::Analyzed(analyzed) => *analyzed,
                Analysis::CachedLean { result } => {
                    return Ok(DispatchResult::CachedScan { result });
                }
                Analysis::CachedFull { .. } => {
                    unreachable!("scan never requests the full analyze sidecar")
                }
            };
            // Candidate keys are a subset of the symbol keys. Index them once
            // rather than scanning every symbol per candidate.
            let symbols: HashMap<&str, _> = analyzed
                .snapshot
                .symbols
                .iter()
                .map(|symbol| (symbol.key.as_str(), symbol))
                .collect();
            let mut incoming: HashMap<&str, usize> = HashMap::new();
            for edge in &analyzed.snapshot.edges {
                *incoming.entry(edge.target.as_str()).or_default() += 1;
            }
            let candidates: Vec<CandidateView> = analyzed
                .snapshot
                .candidates
                .iter()
                .filter_map(|key| {
                    let symbol = symbols.get(key.as_str())?;
                    Some(CandidateView {
                        symbol: key.clone(),
                        file: symbol.file.clone(),
                        kind: symbol.kind.clone(),
                        lines: symbol.lines,
                        reason: NO_WITNESS_REASON,
                        incoming: incoming.get(key.as_str()).copied().unwrap_or(0),
                    })
                })
                .collect();
            let lean_snapshot =
                (!payload.include_graph).then(|| lean_snapshot_json(&analyzed.snapshot));
            Ok(DispatchResult::Scan(ScanResult {
                analyzed,
                candidates,
                lean_snapshot,
            }))
        }
        "delta" => {
            let timing = std::env::var_os(TIMING_ENV).is_some();
            let decode_start = std::time::Instant::now();
            let payload: DeltaPayload = parse(&request.payload)?;
            let decoded = decode_start.elapsed();
            let DeltaPayload {
                base_snapshot,
                head_snapshot,
                base_snapshot_key,
                head_snapshot_key,
                base_ref,
                base_commit,
                head_commit,
                dirty,
            } = payload;
            let delta_sidecar = delta_sidecar_path(
                base_snapshot_key.as_ref(),
                head_snapshot_key.as_ref(),
                base_ref.as_deref(),
                &base_commit,
                &head_commit,
                dirty,
            );
            if let Some(path) = &delta_sidecar
                && let Ok(bytes) = std::fs::read(path)
                && let Some(body) = crate::snapshot::decode_lean_result_owned(bytes)
            {
                return Ok(DispatchResult::CachedJson(body));
            }
            let load_start = std::time::Instant::now();
            let (base, head) = rayon::join(
                || delta_snapshot(base_snapshot, base_snapshot_key, "base"),
                || delta_snapshot(head_snapshot, head_snapshot_key, "head"),
            );
            let base = base?;
            let head = head?;
            let loaded = load_start.elapsed();
            let compute_start = std::time::Instant::now();
            let report = shrike_delta::compute_delta(
                &base,
                &head,
                base_ref,
                base_commit,
                head_commit,
                dirty,
            );
            let computed = compute_start.elapsed();
            let encode_start = std::time::Instant::now();
            let body = serde_json::to_vec(&report)?;
            if let Some(path) = &delta_sidecar
                && let Ok(bytes) = crate::snapshot::encode_lean_result(&body)
            {
                let _ = crate::cache::write_cache_bytes(path, &bytes);
            }
            if timing {
                eprintln!(
                    "shrike timing: delta_decode={}ms delta_load={}ms delta_compute={}ms delta_encode={}ms",
                    decoded.as_millis(),
                    loaded.as_millis(),
                    computed.as_millis(),
                    encode_start.elapsed().as_millis()
                );
            }
            Ok(DispatchResult::CachedJson(body))
        }
        "guard" => {
            let payload: GuardPayload = parse(&request.payload)?;
            let base_sources = source_map(
                &payload.base_root,
                &payload.base_snapshot,
                payload.git_commit.as_deref(),
            )?;
            let head_sources = source_map(&payload.head_root, &payload.head_snapshot, None)?;
            let report = shrike_delta::detect_guard_and_go(
                &payload.base_snapshot,
                &payload.head_snapshot,
                &base_sources,
                &head_sources,
            );
            Ok(DispatchResult::Json(serde_json::to_value(report)?))
        }
        "sources" => {
            let payload: SourcesPayload = parse(&request.payload)?;
            let sources = crate::git::read_sources(
                Path::new(&payload.root),
                &payload.git_commit,
                &payload.paths,
            )?;
            Ok(DispatchResult::Json(json!({ "sources": sources })))
        }
        "manifests" => {
            let payload: ManifestsPayload = parse(&request.payload)?;
            let packages = crate::manifests::discover(Path::new(&payload.root))?;
            Ok(DispatchResult::Json(json!({ "packages": packages })))
        }
        "plan" => {
            let payload: PlanPayload = parse(&request.payload)?;
            let plan = shrike_plan::build_plan(&payload.snapshot, &payload.delta, &payload.config);
            Ok(DispatchResult::Json(serde_json::to_value(plan)?))
        }
        "edits" => {
            let payload: EditsPayload = parse(&request.payload)?;
            let files = crate::edits::compute(
                Path::new(&payload.root),
                &payload.snapshot,
                &payload.symbols,
                &payload.whole_files,
            )?;
            Ok(DispatchResult::Json(json!({ "files": files })))
        }
        "apply" => {
            let payload: EditsPayload = parse(&request.payload)?;
            let outcome = crate::edits::apply_batch(
                Path::new(&payload.root),
                &payload.snapshot,
                &payload.symbols,
                &payload.whole_files,
            )?;
            Ok(DispatchResult::Json(serde_json::to_value(outcome)?))
        }
        "cleanLoop" => {
            let payload: crate::cleanloop::CleanLoopPayload = parse(&request.payload)?;
            let outcome = crate::cleanloop::clean_loop(&payload)?;
            Ok(DispatchResult::Json(serde_json::to_value(outcome)?))
        }
        "verifyBatch" => {
            let payload: crate::verify::VerifyBatchPayload = parse(&request.payload)?;
            let outcome = crate::verify::verify_batch(&payload)?;
            Ok(DispatchResult::Json(serde_json::to_value(outcome)?))
        }
        "measureDeletion" => {
            let payload: MeasureDeletionPayload = parse(&request.payload)?;
            let scope: Option<std::collections::BTreeSet<String>> =
                payload.file_scope.map(|files| files.into_iter().collect());
            let coverage =
                crate::coverage::measure(&payload.patch, &payload.planned, scope.as_ref());
            Ok(DispatchResult::Json(serde_json::to_value(coverage)?))
        }
        "proof" => {
            let payload: ProofPayload = parse(&request.payload)?;
            let witness = payload
                .snapshot
                .witnesses
                .iter()
                .find(|w| w.symbol == payload.symbol);
            let proof = payload
                .snapshot
                .proofs
                .iter()
                .find(|p| p.symbol == payload.symbol);
            Ok(DispatchResult::Json(json!({
                "symbol": payload.symbol,
                "live": payload.snapshot.is_live(&payload.symbol),
                "witness": witness.map_or_else(Vec::new, |w| w.path.clone()),
                "trace": proof.map_or_else(Vec::new, |p| vec![json!({"reason": p.reason, "incoming": p.incoming, "outgoing": p.outgoing})]),
            })))
        }
        "join-build" => {
            let payload: BuildPayload = parse(&request.payload)?;
            Ok(DispatchResult::Json(serde_json::to_value(
                shrike_evidence::join_build(&payload.snapshot, &payload.build),
            )?))
        }
        "augment-build" => {
            let payload: BuildPayload = parse(&request.payload)?;
            let join = shrike_evidence::join_build(&payload.snapshot, &payload.build);
            let snapshot =
                shrike_evidence::augment_snapshot(&payload.snapshot, &payload.build, &join);
            Ok(DispatchResult::Json(
                json!({"snapshot": snapshot, "join": join}),
            ))
        }
        "cleanup" => {
            let payload: CleanupPayload = parse(&request.payload)?;
            let projection = if payload.options.duplicates {
                let root = payload.root.as_deref().ok_or_else(|| {
                    ShrikeError::Protocol(
                        "cleanup with duplicates requires the repository root".to_string(),
                    )
                })?;
                let report = crate::optin::dupes(
                    root,
                    payload.config,
                    payload.cache_dir,
                    &shrike_clones::DuplicationOptions::default(),
                )?;
                crate::cleanup::project_with_duplicates(
                    &payload.snapshot,
                    &payload.options,
                    &report,
                )
            } else {
                crate::cleanup::project(&payload.snapshot, &payload.options)
            };
            Ok(DispatchResult::Json(serde_json::to_value(projection)?))
        }
        "dupes" => {
            let payload: DupesPayload = parse(&request.payload)?;
            Ok(DispatchResult::Json(serde_json::to_value(
                crate::optin::dupes(
                    &payload.root,
                    payload.config,
                    payload.cache_dir,
                    &payload.options,
                )?,
            )?))
        }
        "health" => {
            let payload: HealthPayload = parse(&request.payload)?;
            Ok(DispatchResult::Json(serde_json::to_value(
                crate::optin::health(
                    &payload.root,
                    payload.config,
                    payload.cache_dir,
                    &payload.options,
                )?,
            )?))
        }
        "arch" => {
            let payload: ArchPayload = parse(&request.payload)?;
            Ok(DispatchResult::Json(serde_json::to_value(
                crate::optin::arch(
                    &payload.root,
                    payload.config,
                    payload.cache_dir,
                    &payload.options,
                )?,
            )?))
        }
        "flags" => {
            let payload: FlagsPayload = parse(&request.payload)?;
            Ok(DispatchResult::Json(serde_json::to_value(
                crate::optin::flags(
                    &payload.root,
                    payload.config,
                    payload.cache_dir,
                    &payload.options,
                )?,
            )?))
        }
        "style" => {
            let payload: StylePayload = parse(&request.payload)?;
            Ok(DispatchResult::Json(serde_json::to_value(
                crate::optin::style(
                    &payload.root,
                    payload.config,
                    payload.cache_dir,
                    &payload.options,
                )?,
            )?))
        }
        "security" => {
            let payload: SecurityPayload = parse(&request.payload)?;
            Ok(DispatchResult::Json(serde_json::to_value(
                crate::optin::security(&payload.root, payload.config, payload.cache_dir)?,
            )?))
        }
        other => Err(ShrikeError::UnknownCommand(other.to_string())),
    }
}

fn parse<T: serde::de::DeserializeOwned>(payload: &RawValue) -> ShrikeResult<T> {
    // Deserialize directly from the raw JSON payload slice without allocating an
    // intermediate `serde_json::Value` DOM tree for large request snapshots.
    serde_json::from_str(payload.get()).map_err(|error| ShrikeError::Protocol(error.to_string()))
}

/// Resolve one side of a delta request.
///
/// A readable cache handle keeps repository-sized snapshots off the wire. When
/// both a handle and an inline snapshot are present, the handle wins and a miss
/// falls back to the inline copy. A handle-only miss is a retryable snapshot
/// error so the host can resend the snapshot it still holds in memory.
fn delta_sidecar_path(
    base: Option<&SnapshotHandle>,
    head: Option<&SnapshotHandle>,
    base_ref: Option<&str>,
    base_commit: &str,
    head_commit: &str,
    dirty: bool,
) -> Option<std::path::PathBuf> {
    let base = base?;
    let head = head?;
    let meta = format!(
        "{}\0{}\0{}\0{}\0{}\0{}",
        shrike_core::TOOL_VERSION,
        base.key,
        head.key,
        base_ref.unwrap_or(""),
        base_commit,
        head_commit
    );
    let meta = format!("{meta}\0{dirty}");
    let digest = shrike_core::hash_bytes(meta.as_bytes());
    Some(
        Path::new(&head.cache_dir)
            .join("delta")
            .join(format!("{}.json", digest.trim_start_matches("blake3:"))),
    )
}

fn delta_snapshot(
    inline: Option<shrike_graph::GraphSnapshot>,
    handle: Option<SnapshotHandle>,
    side: &str,
) -> ShrikeResult<shrike_graph::GraphSnapshot> {
    if let Some(handle) = handle
        && let Some(snapshot) =
            crate::snapshot::load_cached(Path::new(&handle.cache_dir), &handle.key)
    {
        return Ok(snapshot);
    }
    inline.ok_or_else(|| {
        ShrikeError::Snapshot(format!(
            "delta {side} snapshot is unavailable; resend it inline or rerun analyze"
        ))
    })
}

#[cfg(test)]
mod command_contract_tests {
    use serde_json::json;
    use shrike_core::ShrikeError;
    use shrike_protocol::{COMMANDS, Request};

    use super::dispatch;

    /// Must mirror the match arms in `dispatch` above. Keeping the list next
    /// to the match makes a one-sided change fail `commands_match_dispatch`.
    const DISPATCH_ARMS: &[&str] = &[
        "ping",
        "version",
        "analyze",
        "scan",
        "delta",
        "plan",
        "proof",
        "join-build",
        "augment-build",
        "cleanup",
        "dupes",
        "health",
        "arch",
        "flags",
        "style",
        "security",
        "guard",
        "sources",
        "manifests",
        "edits",
        "shutdown",
    ];

    fn request(command: &str) -> Request {
        Request::new("req_contract", command, json!({}))
    }

    #[test]
    fn commands_match_dispatch() {
        assert_eq!(
            DISPATCH_ARMS, COMMANDS,
            "a command was added to the dispatcher or COMMANDS but not both"
        );
    }

    #[test]
    fn every_command_reaches_a_dispatch_arm() {
        for command in COMMANDS {
            // An empty payload is invalid for most commands, but it proves the
            // command reached its match arm: only genuinely unknown commands
            // return UnknownCommand.
            let result = dispatch(&request(command));
            assert!(
                !matches!(result, Err(ShrikeError::UnknownCommand(_))),
                "{command} is published in COMMANDS but has no dispatch arm"
            );
        }
        assert!(matches!(
            dispatch(&request("definitely-not-a-command")),
            Err(ShrikeError::UnknownCommand(_))
        ));
    }
}

#[cfg(test)]
mod envelope_tests {
    use std::fs;

    use shrike_core::EngineConfig;
    use tempfile::tempdir;

    use super::{
        DispatchResult, dispatch, write_envelope_end, write_envelope_start, write_response,
        write_scan_body,
    };
    use crate::analyze::analyze_payload;
    use crate::payloads::AnalyzePayload;

    /// A scan response declares the exact projection byte length so the host
    /// can splice the snapshot by offset instead of searching for a marker.
    #[test]
    fn scan_response_declares_exact_projection_length() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path();
        fs::write(root.join("package.json"), r#"{"name":"scan-envelope"}"#).expect("manifest");
        fs::write(root.join("a.ts"), "export const a = 1;\n").expect("source");
        let analyzed = analyze_payload(&AnalyzePayload {
            root: root.to_string_lossy().into_owned(),
            config: EngineConfig::default(),
            cache_dir: Some(temp.path().join("cache").to_string_lossy().into_owned()),
            git_commit: None,
            include_graph: true,
        })
        .expect("analyzed");

        let mut out = Vec::new();
        write_envelope_start(&mut out, "req_scan").expect("envelope start");
        write_scan_body(
            &mut out,
            &analyzed,
            Some(&[]),
            Some((&analyzed.snapshot, &[])),
            None,
            None,
        )
        .expect("body");
        write_envelope_end(&mut out).expect("envelope end");
        let line = String::from_utf8(out).expect("utf8");

        const PROJECTION_FIELD_LEN: usize = ",\"dependencyInput\":".len();
        let field = ",\"dependencyInputBytes\":\"";
        let field_at = line.rfind(field).expect("length field");
        let hex = &line[field_at + field.len()..field_at + field.len() + 16];
        assert!(
            hex.bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        );
        let length = u64::from_str_radix(hex, 16).expect("hex length");
        let result_end = line.rfind(",\"error\":null}").expect("error field") - 1;
        assert_eq!(line.as_bytes()[result_end], b'}');
        let projection_start = field_at - length as usize;
        assert_eq!(
            &line[projection_start - PROJECTION_FIELD_LEN..projection_start],
            ",\"dependencyInput\":"
        );
        let projection: serde_json::Value =
            serde_json::from_str(&line[projection_start..field_at]).expect("projection json");
        assert!(projection["candidateCount"].is_number());
        assert!(projection["diagnostics"].is_array());
        let envelope: serde_json::Value = serde_json::from_str(line.trim_end()).expect("envelope");
        assert_eq!(envelope["result"]["dependencyInputBytes"], hex);
        assert_eq!(envelope["result"]["dependencyInput"], projection);
    }

    /// The lean projection keeps every report input and drops the graph lists
    /// that dominate response bytes. Candidate symbols and their files must
    /// survive or the host cannot render evidence without a full scan.
    #[test]
    fn lean_scan_keeps_report_evidence_and_drops_the_full_graph() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path();
        fs::write(root.join("package.json"), r#"{"name":"lean-scan"}"#).expect("manifest");
        fs::write(
            root.join("a.ts"),
            "export const dead = 1;\nexport const live = 2;\n",
        )
        .expect("source");
        fs::write(
            root.join("b.ts"),
            "import { live } from \"./a\";\nconsole.log(live);\n",
        )
        .expect("consumer");
        let analyzed = analyze_payload(&AnalyzePayload {
            root: root.to_string_lossy().into_owned(),
            config: EngineConfig::default(),
            cache_dir: Some(temp.path().join("cache").to_string_lossy().into_owned()),
            git_commit: None,
            include_graph: true,
        })
        .expect("analyzed");
        let snapshot = &analyzed.snapshot;
        let lean: serde_json::Value =
            serde_json::from_str(&super::lean_snapshot_json(snapshot)).expect("lean json");

        for field in [
            "edges",
            "witnesses",
            "proofs",
            "sccs",
            "live",
            "modules",
            "entries",
        ] {
            assert_eq!(
                lean[field].as_array().map(Vec::len),
                Some(0),
                "{field} must be empty in the lean projection"
            );
        }
        assert_eq!(
            lean["candidates"],
            serde_json::to_value(&snapshot.candidates).expect("candidates")
        );
        assert_eq!(
            lean["unusedFiles"],
            serde_json::to_value(&snapshot.unused_files).expect("unused files")
        );
        assert_eq!(
            lean["internalOnly"],
            serde_json::to_value(&snapshot.internal_only).expect("internal only")
        );
        assert_eq!(
            lean["diagnostics"],
            serde_json::to_value(&snapshot.diagnostics).expect("diagnostics")
        );
        assert_eq!(
            lean["graphHash"],
            serde_json::Value::String(snapshot.graph_hash.clone())
        );

        let candidates: std::collections::BTreeSet<&str> =
            snapshot.candidates.iter().map(String::as_str).collect();
        for symbol in lean["symbols"].as_array().expect("symbols") {
            let key = symbol["key"].as_str().expect("symbol key");
            assert!(candidates.contains(key), "lean symbols must be candidates");
        }
        let mut expected_files: std::collections::BTreeSet<&str> =
            snapshot.unused_files.iter().map(String::as_str).collect();
        for symbol in &snapshot.symbols {
            if candidates.contains(symbol.key.as_str()) {
                expected_files.insert(symbol.file.as_str());
            }
        }
        let files: std::collections::BTreeSet<&str> = lean["files"]
            .as_array()
            .expect("files")
            .iter()
            .map(|file| file["path"].as_str().expect("file path"))
            .collect();
        assert_eq!(files, expected_files);
    }

    /// The lean projection is a pure, exact projection: for every candidate and
    /// unused-file shape it keeps exactly the candidate symbols, their files, and
    /// the unused files, and it empties every bulk graph list.
    #[test]
    fn lean_projection_is_exact_for_every_candidate_and_unused_file_shape() {
        use shrike_core::Span;
        use shrike_graph::{EdgeRecord, EntryRecord, ModuleRecord, ProofRecord, WitnessRecord};

        let temp = tempdir().expect("tempdir");
        let root = temp.path();
        fs::write(root.join("package.json"), r#"{"name":"lean-property"}"#).expect("manifest");
        fs::write(
            root.join("a.ts"),
            "export const dead = 1;\nexport const live = 2;\n",
        )
        .expect("source");
        fs::write(
            root.join("b.ts"),
            "import { live } from \"./a\";\nconsole.log(live);\n",
        )
        .expect("consumer");
        let analyzed = analyze_payload(&AnalyzePayload {
            root: root.to_string_lossy().into_owned(),
            config: EngineConfig::default(),
            cache_dir: Some(temp.path().join("cache").to_string_lossy().into_owned()),
            git_commit: None,
            include_graph: true,
        })
        .expect("analyzed");
        let mut snapshot = analyzed.snapshot;
        assert!(snapshot.symbol("a.ts#dead").is_some());
        assert!(snapshot.symbol("a.ts#live").is_some());

        snapshot.modules.push(ModuleRecord {
            path: "./a".to_string(),
            file: "b.ts".to_string(),
            specifiers: vec!["./a".to_string()],
            resolved: vec!["a.ts".to_string()],
            unresolved: Vec::new(),
            external: Vec::new(),
            type_refs: Vec::new(),
        });
        snapshot.entries.push(EntryRecord {
            symbol: "a.ts#live".to_string(),
            framework: "test".to_string(),
            kind: "test".to_string(),
            route: None,
            runtime: "node".to_string(),
            certainty: "exact".to_string(),
        });
        if snapshot.edges.is_empty() {
            snapshot.edges.push(EdgeRecord {
                source: "b.ts#live".to_string(),
                target: "a.ts#live".to_string(),
                kind: "import".to_string(),
                certainty: "exact".to_string(),
                file: "b.ts".to_string(),
                span: Span::default(),
            });
        }
        snapshot.sccs.push(vec!["a.ts#dead".to_string()]);
        snapshot.live.push("a.ts#live".to_string());
        snapshot.witnesses.push(WitnessRecord {
            symbol: "a.ts#live".to_string(),
            path: vec!["b.ts#live".to_string(), "a.ts#live".to_string()],
        });
        snapshot.proofs.push(ProofRecord {
            symbol: "a.ts#live".to_string(),
            reason: "test".to_string(),
            incoming: vec!["b.ts#live".to_string()],
            outgoing: Vec::new(),
        });

        let cases = vec![
            (Vec::<String>::new(), Vec::<String>::new()),
            (vec!["a.ts#dead".to_string()], Vec::new()),
            (vec!["a.ts#dead".to_string()], vec!["b.ts".to_string()]),
            (
                vec!["a.ts#dead".to_string(), "a.ts#dead".to_string()],
                vec!["a.ts".to_string()],
            ),
        ];
        for (candidates, unused_files) in cases {
            snapshot.candidates = candidates.clone();
            snapshot.unused_files = unused_files.clone();
            let lean: serde_json::Value =
                serde_json::from_str(&super::lean_snapshot_json(&snapshot)).expect("lean json");

            let keys: std::collections::BTreeSet<&str> = lean
                .as_object()
                .expect("lean object")
                .keys()
                .map(String::as_str)
                .collect();
            let expected_keys: std::collections::BTreeSet<&str> = [
                "schemaVersion",
                "protocolVersion",
                "toolVersion",
                "configHash",
                "resolverHash",
                "files",
                "symbols",
                "modules",
                "entries",
                "edges",
                "sccs",
                "live",
                "candidates",
                "unusedFiles",
                "internalOnly",
                "witnesses",
                "proofs",
                "unknowns",
                "diagnostics",
                "graphHash",
            ]
            .into_iter()
            .collect();
            assert_eq!(keys, expected_keys, "the lean field set is exact");

            for field in [
                "modules",
                "entries",
                "edges",
                "sccs",
                "live",
                "witnesses",
                "proofs",
            ] {
                assert_eq!(
                    lean[field].as_array().map(Vec::len),
                    Some(0),
                    "{field} must be empty for {candidates:?}"
                );
            }

            let selected: std::collections::HashSet<&str> =
                candidates.iter().map(String::as_str).collect();
            let expected_symbols: Vec<&str> = snapshot
                .symbols
                .iter()
                .filter(|symbol| selected.contains(symbol.key.as_str()))
                .map(|symbol| symbol.key.as_str())
                .collect();
            let symbols: Vec<&str> = lean["symbols"]
                .as_array()
                .expect("symbols")
                .iter()
                .map(|symbol| symbol["key"].as_str().expect("symbol key"))
                .collect();
            assert_eq!(symbols, expected_symbols, "symbols for {candidates:?}");

            let mut expected_files: Vec<&str> = Vec::new();
            for symbol in &snapshot.symbols {
                if selected.contains(symbol.key.as_str())
                    && !expected_files.contains(&symbol.file.as_str())
                {
                    expected_files.push(symbol.file.as_str());
                }
            }
            for file in &unused_files {
                if !expected_files.contains(&file.as_str()) {
                    expected_files.push(file.as_str());
                }
            }
            expected_files.retain(|path| snapshot.files.iter().any(|file| file.path == *path));
            let files: Vec<&str> = lean["files"]
                .as_array()
                .expect("files")
                .iter()
                .map(|file| file["path"].as_str().expect("file path"))
                .collect();
            assert_eq!(files, expected_files, "files for {candidates:?}");

            assert_eq!(
                lean["candidates"],
                serde_json::to_value(&candidates).expect("candidates")
            );
            assert_eq!(
                lean["unusedFiles"],
                serde_json::to_value(&unused_files).expect("unused files")
            );
            assert_eq!(
                lean["internalOnly"],
                serde_json::to_value(&snapshot.internal_only).expect("internal only")
            );
            assert_eq!(
                lean["unknowns"],
                serde_json::to_value(&snapshot.unknowns).expect("unknowns")
            );
            assert_eq!(
                lean["diagnostics"],
                serde_json::to_value(&snapshot.diagnostics).expect("diagnostics")
            );
            assert_eq!(
                lean["graphHash"],
                serde_json::Value::String(snapshot.graph_hash.clone())
            );
        }
    }

    /// A warm lean scan must serve the exact body the cold run produced,
    /// without decoding the snapshot. A damaged sidecar falls back to the
    /// snapshot cache and is rewritten.
    #[test]
    fn lean_scan_sidecar_serves_exact_body_and_recovers_from_corruption() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        fs::create_dir_all(&root).expect("repo dir");
        fs::write(root.join("package.json"), r#"{"name":"lean-sidecar"}"#).expect("manifest");
        fs::write(
            root.join("a.ts"),
            "export const dead = 1;\nexport const live = 2;\n",
        )
        .expect("source");
        fs::write(
            root.join("b.ts"),
            "import { live } from \"./a\";\nconsole.log(live);\n",
        )
        .expect("consumer");
        let cache = temp.path().join("cache");
        let request = shrike_protocol::Request::new(
            "req_scan",
            "scan",
            serde_json::json!({
                "root": root.to_string_lossy(),
                "config": EngineConfig::default(),
                "cacheDir": cache.to_string_lossy(),
                "includeGraph": false,
            }),
        );

        let cold = dispatch(&request).expect("cold dispatch");
        assert!(matches!(cold, DispatchResult::Scan(_)));
        let mut cold_bytes = Vec::new();
        write_response(&mut cold_bytes, "req_scan", &cold).expect("cold response");
        let envelope: serde_json::Value =
            serde_json::from_slice(cold_bytes.strip_suffix(b"\n").unwrap_or(&cold_bytes))
                .expect("envelope json");
        assert_eq!(envelope["result"]["fileCount"], 2);
        assert!(
            envelope["result"]["snapshot"]["edges"]
                .as_array()
                .expect("edges")
                .is_empty()
        );

        let warm = dispatch(&request).expect("warm dispatch");
        assert!(matches!(warm, DispatchResult::CachedScan { .. }));
        let mut warm_bytes = Vec::new();
        write_response(&mut warm_bytes, "req_scan", &warm).expect("warm response");
        assert_eq!(warm_bytes, cold_bytes);

        let sidecar = fs::read_dir(cache.join("snapshots"))
            .expect("snapshots")
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .find(|path| {
                path.file_name()
                    .is_some_and(|name| name.to_string_lossy().ends_with(".lean.json"))
            })
            .expect("lean sidecar");
        fs::write(&sidecar, b"not a lean result").expect("corrupt sidecar");

        let recovered = dispatch(&request).expect("fallback dispatch");
        assert!(matches!(recovered, DispatchResult::Scan(_)));
        let mut recovered_bytes = Vec::new();
        write_response(&mut recovered_bytes, "req_scan", &recovered).expect("recovered response");
        assert_eq!(recovered_bytes, cold_bytes);
        assert!(
            crate::snapshot::decode_lean_result(&fs::read(&sidecar).expect("repaired sidecar"))
                .is_some()
        );
    }

    /// A lean analyze used by `delta` keeps only candidate symbols and their
    /// files. It must expose the snapshot key plus enough evidence to scope
    /// suppression warnings, and a warm request must serve the exact body from
    /// its own sidecar without decoding the snapshot.
    #[test]
    fn lean_analyze_keeps_candidate_evidence_and_recovers_from_corruption() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        fs::create_dir_all(&root).expect("repo dir");
        fs::write(root.join("package.json"), r#"{"name":"lean-analyze"}"#).expect("manifest");
        fs::write(
            root.join("a.ts"),
            "export const dead = 1;\nexport const live = 2;\n",
        )
        .expect("source");
        fs::write(
            root.join("b.ts"),
            "import { live } from \"./a\";\nconsole.log(live);\n",
        )
        .expect("consumer");
        let cache = temp.path().join("cache");
        let request = shrike_protocol::Request::new(
            "req_analyze_lean",
            "analyze",
            serde_json::json!({
                "root": root.to_string_lossy(),
                "config": EngineConfig::default(),
                "cacheDir": cache.to_string_lossy(),
                "includeGraph": false,
            }),
        );

        let cold = dispatch(&request).expect("cold dispatch");
        assert!(matches!(cold, DispatchResult::Analyze(_)));
        let mut cold_bytes = Vec::new();
        write_response(&mut cold_bytes, "req_analyze_lean", &cold).expect("cold response");
        let envelope: serde_json::Value =
            serde_json::from_slice(cold_bytes.strip_suffix(b"\n").unwrap_or(&cold_bytes))
                .expect("envelope json");
        let snapshot = &envelope["result"]["snapshot"];
        assert_eq!(envelope["result"]["fileCount"], 2);
        assert!(
            envelope["result"]["snapshotKey"]
                .as_str()
                .is_some_and(|key| key.starts_with("blake3:")),
            "a lean analyze must still hand delta a snapshot handle"
        );
        for field in ["edges", "witnesses", "proofs", "sccs", "live"] {
            assert!(
                snapshot[field].as_array().expect(field).is_empty(),
                "{field} must be empty in a lean analyze"
            );
        }
        let candidates: std::collections::BTreeSet<&str> = snapshot["candidates"]
            .as_array()
            .expect("candidates")
            .iter()
            .map(|candidate| candidate.as_str().expect("candidate key"))
            .collect();
        assert!(!candidates.is_empty());
        for symbol in snapshot["symbols"].as_array().expect("symbols") {
            assert!(
                candidates.contains(symbol["key"].as_str().expect("symbol key")),
                "lean analyze symbols must be candidates"
            );
        }

        let warm = dispatch(&request).expect("warm dispatch");
        assert!(matches!(warm, DispatchResult::CachedJson(_)));
        let mut warm_bytes = Vec::new();
        write_response(&mut warm_bytes, "req_analyze_lean", &warm).expect("warm response");
        assert_eq!(warm_bytes, cold_bytes);

        let sidecar = fs::read_dir(cache.join("snapshots"))
            .expect("snapshots")
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .find(|path| {
                path.file_name()
                    .is_some_and(|name| name.to_string_lossy().ends_with(".analyze-lean.json"))
            })
            .expect("lean analyze sidecar");
        fs::write(&sidecar, b"not a lean result").expect("corrupt sidecar");

        let recovered = dispatch(&request).expect("fallback dispatch");
        assert!(matches!(recovered, DispatchResult::Analyze(_)));
        let mut recovered_bytes = Vec::new();
        write_response(&mut recovered_bytes, "req_analyze_lean", &recovered)
            .expect("recovered response");
        assert_eq!(recovered_bytes, cold_bytes);
        assert!(
            crate::snapshot::decode_lean_result(&fs::read(&sidecar).expect("repaired sidecar"))
                .is_some()
        );
    }

    /// A warm full analyze must serve the exact body the cold run produced,
    /// without decoding the snapshot. A damaged sidecar falls back to the
    /// snapshot cache and is rewritten.
    #[test]
    fn analyze_result_sidecar_serves_exact_body_and_recovers_from_corruption() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        fs::create_dir_all(&root).expect("repo dir");
        fs::write(root.join("package.json"), r#"{"name":"analyze-sidecar"}"#).expect("manifest");
        fs::write(
            root.join("a.ts"),
            "export const dead = 1;\nexport const live = 2;\n",
        )
        .expect("source");
        fs::write(
            root.join("b.ts"),
            "import { live } from \"./a\";\nconsole.log(live);\n",
        )
        .expect("consumer");
        let cache = temp.path().join("cache");
        let request = shrike_protocol::Request::new(
            "req_analyze",
            "analyze",
            serde_json::json!({
                "root": root.to_string_lossy(),
                "config": EngineConfig::default(),
                "cacheDir": cache.to_string_lossy(),
                "includeGraph": true,
            }),
        );

        let cold = dispatch(&request).expect("cold dispatch");
        assert!(matches!(cold, DispatchResult::Analyze(_)));
        let mut cold_bytes = Vec::new();
        write_response(&mut cold_bytes, "req_analyze", &cold).expect("cold response");
        let envelope: serde_json::Value =
            serde_json::from_slice(cold_bytes.strip_suffix(b"\n").unwrap_or(&cold_bytes))
                .expect("envelope json");
        assert!(envelope["result"]["snapshotKey"].is_string());

        let warm = dispatch(&request).expect("warm dispatch");
        assert!(matches!(warm, DispatchResult::CachedJson(_)));
        let mut warm_bytes = Vec::new();
        write_response(&mut warm_bytes, "req_analyze", &warm).expect("warm response");
        assert_eq!(warm_bytes, cold_bytes);

        let sidecar = fs::read_dir(cache.join("snapshots"))
            .expect("snapshots")
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .find(|path| {
                path.file_name()
                    .is_some_and(|name| name.to_string_lossy().ends_with(".result.json"))
            })
            .expect("result sidecar");
        fs::write(&sidecar, b"not a lean result").expect("corrupt sidecar");

        let recovered = dispatch(&request).expect("fallback dispatch");
        assert!(matches!(recovered, DispatchResult::Analyze(_)));
        let mut recovered_bytes = Vec::new();
        write_response(&mut recovered_bytes, "req_analyze", &recovered)
            .expect("recovered response");
        assert_eq!(recovered_bytes, cold_bytes);
        assert!(
            crate::snapshot::decode_lean_result(&fs::read(&sidecar).expect("repaired sidecar"))
                .is_some()
        );
    }

    /// Delta can reload persisted snapshots by cache handle. The handle path
    /// must produce the same report as inline snapshots so the faster wire
    /// format cannot change analysis output.
    #[test]
    fn delta_snapshot_handles_match_inline_snapshots() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        fs::create_dir_all(&root).expect("repo dir");
        fs::write(
            root.join("package.json"),
            r#"{"name":"delta-handle","main":"b.ts"}"#,
        )
        .expect("manifest");
        fs::write(
            root.join("a.ts"),
            "export const dead = 1;\nexport const live = 2;\n",
        )
        .expect("source");
        fs::write(
            root.join("b.ts"),
            "import { live } from \"./a\";\nconsole.log(live);\n",
        )
        .expect("consumer");
        let cache = temp.path().join("cache");
        let payload = || AnalyzePayload {
            root: root.to_string_lossy().into_owned(),
            config: EngineConfig::default(),
            cache_dir: Some(cache.to_string_lossy().into_owned()),
            git_commit: None,
            include_graph: true,
        };

        let base = analyze_payload(&payload()).expect("base analysis");
        let base_key = base.snapshot_key.clone().expect("base snapshot key");
        fs::write(root.join("b.ts"), "console.log(\"no imports\");\n").expect("edit consumer");
        let head = analyze_payload(&payload()).expect("head analysis");
        let head_key = head.snapshot_key.clone().expect("head snapshot key");
        assert_ne!(base_key, head_key, "an edit must change the snapshot key");

        let inline = dispatch(&shrike_protocol::Request::new(
            "req_inline",
            "delta",
            serde_json::json!({
                "baseSnapshot": base.snapshot.clone(),
                "headSnapshot": head.snapshot.clone(),
                "baseRef": "base",
                "baseCommit": "base",
                "headCommit": "head",
                "dirty": false,
            }),
        ))
        .expect("inline delta");
        let cached = dispatch(&shrike_protocol::Request::new(
            "req_cached",
            "delta",
            serde_json::json!({
                "baseSnapshotKey": {
                    "cacheDir": cache.to_string_lossy(),
                    "key": base_key,
                },
                "headSnapshotKey": {
                    "cacheDir": cache.to_string_lossy(),
                    "key": head_key,
                },
                "baseRef": "base",
                "baseCommit": "base",
                "headCommit": "head",
                "dirty": false,
            }),
        ))
        .expect("cached delta");

        let inline: serde_json::Value = match inline {
            DispatchResult::Json(value) => value,
            DispatchResult::CachedJson(bytes) => serde_json::from_slice(&bytes).expect("body"),
            other => panic!("inline delta returned {other:?}"),
        };
        let cached: serde_json::Value = match cached {
            DispatchResult::Json(value) => value,
            DispatchResult::CachedJson(bytes) => serde_json::from_slice(&bytes).expect("body"),
            other => panic!("cached delta returned {other:?}"),
        };
        assert_eq!(inline, cached);
        assert!(
            inline["newlyDead"]
                .as_array()
                .expect("newlyDead")
                .iter()
                .any(|item| item["symbol"] == "a.ts#live"),
            "the removed consumer must make live newly dead: {inline}"
        );

        // A cache eviction between analyze and delta must not fail when the
        // host still has the snapshot, and a handle-only miss must fail closed.
        let missing = serde_json::json!({
            "cacheDir": cache.to_string_lossy(),
            "key": format!("blake3:{}", "0".repeat(64)),
        });
        let mixed = dispatch(&shrike_protocol::Request::new(
            "req_mixed",
            "delta",
            serde_json::json!({
                "baseSnapshotKey": missing.clone(),
                "baseSnapshot": base.snapshot,
                "headSnapshotKey": {
                    "cacheDir": cache.to_string_lossy(),
                    "key": head_key,
                },
                "baseRef": "base",
                "baseCommit": "base",
                "headCommit": "head",
                "dirty": false,
            }),
        ))
        .expect("inline fallback delta");
        let mixed: serde_json::Value = match mixed {
            DispatchResult::Json(value) => value,
            DispatchResult::CachedJson(bytes) => serde_json::from_slice(&bytes).expect("body"),
            other => panic!("fallback delta returned {other:?}"),
        };
        assert_eq!(inline, mixed);

        let missing_only = dispatch(&shrike_protocol::Request::new(
            "req_missing",
            "delta",
            serde_json::json!({
                "baseSnapshotKey": missing,
                "headSnapshotKey": {
                    "cacheDir": cache.to_string_lossy(),
                    "key": head_key,
                },
                "baseCommit": "base",
                "headCommit": "head",
            }),
        ));
        assert!(matches!(
            missing_only,
            Err(shrike_core::ShrikeError::Snapshot(_))
        ));
    }
}
