use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;

use serde_json::{Value, json};
use shrike_core::{Diagnostic, PROTOCOL_VERSION, ShrikeError, ShrikeResult, TOOL_VERSION};
use shrike_protocol::Request;
use shrike_syntax::ParseStatus;

use crate::analyze::{Analyzed, analyze_payload};
use crate::payloads::{
    AnalyzePayload, ArchPayload, BuildPayload, CleanupPayload, DeltaPayload, DupesPayload,
    EditsPayload, FlagsPayload, GuardPayload, HealthPayload, ManifestsPayload, PlanPayload,
    ProofPayload, SecurityPayload, SourcesPayload, StylePayload,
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
    Json(Value),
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
            write_snapshot_result(writer, id, &result.analyzed, None, None)
        }
        DispatchResult::Scan(result) => write_snapshot_result(
            writer,
            id,
            &result.analyzed,
            Some(&result.candidates),
            Some((&result.analyzed.snapshot, &result.packages)),
        ),
        DispatchResult::Json(value) => {
            let line = shrike_protocol::encode_success_line(id, value);
            writer.write_all(line.as_bytes())
        }
    }
}

fn write_snapshot_result<W: std::io::Write>(
    writer: &mut W,
    id: &str,
    analyzed: &Analyzed,
    candidates: Option<&[CandidateView]>,
    dependency_input: Option<(
        &shrike_graph::GraphSnapshot,
        &[crate::manifests::PackageManifest],
    )>,
) -> std::io::Result<()> {
    writer.write_all(b"{\"protocolVersion\":")?;
    serde_json::to_writer(&mut *writer, PROTOCOL_VERSION)?;
    writer.write_all(b",\"id\":")?;
    serde_json::to_writer(&mut *writer, id)?;
    writer.write_all(b",\"ok\":true,\"result\":{\"snapshot\":")?;
    writer.write_all(analyzed.snapshot_json.as_bytes())?;
    writer.write_all(b",\"diagnostics\":")?;
    serde_json::to_writer(&mut *writer, &analyzed.snapshot.diagnostics)?;
    if let Some(candidates) = candidates {
        writer.write_all(b",\"candidates\":")?;
        serde_json::to_writer(&mut *writer, candidates)?;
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
    writer.write_all(b"},\"error\":null}\n")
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
    packages: Vec<crate::manifests::PackageManifest>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CandidateView {
    symbol: String,
    file: String,
    kind: String,
    lines: u32,
    reason: &'static str,
}

const SOURCE_EXTENSIONS: &[&str] = &["ts", "tsx", "js", "jsx", "mjs", "cjs"];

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
            let analyzed = analyze_payload(&payload)?;
            Ok(DispatchResult::Analyze(AnalyzeResult { analyzed }))
        }
        "scan" => {
            let payload: AnalyzePayload = parse(&request.payload)?;
            let analyzed = analyze_payload(&payload)?;
            // Candidate keys are a subset of the symbol keys. Index them once
            // rather than scanning every symbol per candidate.
            let symbols: HashMap<&str, _> = analyzed
                .snapshot
                .symbols
                .iter()
                .map(|symbol| (symbol.key.as_str(), symbol))
                .collect();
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
                        reason: "no witness from any entry",
                    })
                })
                .collect();
            let packages = crate::manifests::discover(Path::new(&payload.root))?;
            Ok(DispatchResult::Scan(ScanResult {
                analyzed,
                candidates,
                packages,
            }))
        }
        "delta" => {
            let payload: DeltaPayload = parse(&request.payload)?;
            let report = shrike_delta::compute_delta(
                &payload.base_snapshot,
                &payload.head_snapshot,
                payload.base_ref,
                payload.base_commit,
                payload.head_commit,
                payload.dirty,
            );
            Ok(DispatchResult::Json(serde_json::to_value(report)?))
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

fn parse<T: serde::de::DeserializeOwned>(value: &Value) -> ShrikeResult<T> {
    // Deserialize from the borrowed value. `from_value(value.clone())` copied
    // the entire payload tree before decoding it.
    T::deserialize(value).map_err(|error| ShrikeError::Protocol(error.to_string()))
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
        Request {
            protocol_version: "1.0".to_string(),
            id: "req_contract".to_string(),
            command: command.to_string(),
            payload: json!({}),
        }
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

    use super::write_snapshot_result;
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
        })
        .expect("analyzed");

        let mut out = Vec::new();
        write_snapshot_result(
            &mut out,
            "req_scan",
            &analyzed,
            Some(&[]),
            Some((&analyzed.snapshot, &[])),
        )
        .expect("write");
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
}
