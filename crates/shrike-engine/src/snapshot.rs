//! Binary encoding for the whole-snapshot cache.
//!
//! `GraphSnapshot` and its nested records use `skip_serializing_if` for JSON
//! size and schema compatibility. Those attributes are fine for a
//! self-describing format, but a non-self-describing format such as postcard
//! cannot tell a skipped field from the next field: bytes shift and decoding
//! fails or silently misreads. The cache writes a mirror that always includes
//! every field. JSON output is unaffected because it still serializes the
//! original types.
//!
//! The file starts with one JSON header line. The host's `cache verify`
//! command reads that line without a postcard decoder, and the payload length
//! catches truncation. The header is not an artifact and never reaches scan
//! output.

use serde::{Deserialize, Serialize};
use shrike_core::{Diagnostic, DiagnosticCategory, Severity, Span};
use shrike_graph::{
    EdgeRecord, EntryRecord, FileRecord, GraphSnapshot, ModuleRecord, ProofRecord, SymbolRecord,
    UnknownRecord, WitnessRecord,
};
use shrike_syntax::{DeadBranchRecord, ParseStatus};

const MAGIC: &[u8] = b"SHRIKE-SNAPSHOT\0";
const LEAN_MAGIC: &[u8] = b"SHRIKE-LEAN\0";
const FORMAT_VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CacheHeader {
    format: u32,
    schema_version: String,
    bytes: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LeanHeader {
    format: u32,
    schema_version: String,
    bytes: u64,
    /// BLAKE3 of the payload. The lean result is served verbatim, so a
    /// truncated write must not reach a host as malformed JSON.
    hash: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedFileRecord {
    path: String,
    content_hash: String,
    module_kind: String,
    parse_status: ParseStatus,
    generated: bool,
    package: Option<String>,
    public_api: bool,
    lines: u32,
    dead_branches: Vec<DeadBranchRecord>,
}

impl From<&FileRecord> for CachedFileRecord {
    fn from(file: &FileRecord) -> Self {
        Self {
            path: file.path.clone(),
            content_hash: file.content_hash.clone(),
            module_kind: file.module_kind.clone(),
            parse_status: file.parse_status,
            generated: file.generated,
            package: file.package.clone(),
            public_api: file.public_api,
            lines: file.lines,
            dead_branches: file.dead_branches.clone(),
        }
    }
}

impl From<CachedFileRecord> for FileRecord {
    fn from(file: CachedFileRecord) -> Self {
        Self {
            path: file.path,
            content_hash: file.content_hash,
            module_kind: file.module_kind,
            parse_status: file.parse_status,
            generated: file.generated,
            package: file.package,
            public_api: file.public_api,
            lines: file.lines,
            dead_branches: file.dead_branches,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedSymbolRecord {
    key: String,
    name: String,
    kind: String,
    file: String,
    span: Span,
    declarator_span: Option<Span>,
    exported: bool,
    entry: bool,
    public_api: bool,
    generated: bool,
    type_only: bool,
    lines: u32,
}

impl From<&SymbolRecord> for CachedSymbolRecord {
    fn from(symbol: &SymbolRecord) -> Self {
        Self {
            key: symbol.key.clone(),
            name: symbol.name.clone(),
            kind: symbol.kind.clone(),
            file: symbol.file.clone(),
            span: symbol.span,
            declarator_span: symbol.declarator_span,
            exported: symbol.exported,
            entry: symbol.entry,
            public_api: symbol.public_api,
            generated: symbol.generated,
            type_only: symbol.type_only,
            lines: symbol.lines,
        }
    }
}

impl From<CachedSymbolRecord> for SymbolRecord {
    fn from(symbol: CachedSymbolRecord) -> Self {
        Self {
            key: symbol.key,
            name: symbol.name,
            kind: symbol.kind,
            file: symbol.file,
            span: symbol.span,
            declarator_span: symbol.declarator_span,
            exported: symbol.exported,
            entry: symbol.entry,
            public_api: symbol.public_api,
            generated: symbol.generated,
            type_only: symbol.type_only,
            lines: symbol.lines,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedDiagnostic {
    code: String,
    severity: Severity,
    message: String,
    category: DiagnosticCategory,
    actionable: bool,
    file: Option<String>,
    span: Option<Span>,
    removal_span: Option<Span>,
}

impl From<&Diagnostic> for CachedDiagnostic {
    fn from(diagnostic: &Diagnostic) -> Self {
        Self {
            code: diagnostic.code.clone(),
            severity: diagnostic.severity,
            message: diagnostic.message.clone(),
            category: diagnostic.category,
            actionable: diagnostic.actionable,
            file: diagnostic.file.clone(),
            span: diagnostic.span,
            removal_span: diagnostic.removal_span,
        }
    }
}

impl From<CachedDiagnostic> for Diagnostic {
    fn from(diagnostic: CachedDiagnostic) -> Self {
        Self {
            code: diagnostic.code,
            severity: diagnostic.severity,
            message: diagnostic.message,
            category: diagnostic.category,
            actionable: diagnostic.actionable,
            file: diagnostic.file,
            span: diagnostic.span,
            removal_span: diagnostic.removal_span,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedSnapshot {
    schema_version: String,
    protocol_version: String,
    tool_version: String,
    config_hash: String,
    resolver_hash: String,
    files: Vec<CachedFileRecord>,
    symbols: Vec<CachedSymbolRecord>,
    modules: Vec<ModuleRecord>,
    entries: Vec<EntryRecord>,
    edges: Vec<EdgeRecord>,
    sccs: Vec<Vec<String>>,
    live: Vec<String>,
    candidates: Vec<String>,
    unused_files: Vec<String>,
    internal_only: Vec<String>,
    witnesses: Vec<WitnessRecord>,
    proofs: Vec<ProofRecord>,
    unknowns: Vec<UnknownRecord>,
    diagnostics: Vec<CachedDiagnostic>,
    graph_hash: String,
}

impl From<&GraphSnapshot> for CachedSnapshot {
    fn from(snapshot: &GraphSnapshot) -> Self {
        Self {
            schema_version: snapshot.schema_version.clone(),
            protocol_version: snapshot.protocol_version.clone(),
            tool_version: snapshot.tool_version.clone(),
            config_hash: snapshot.config_hash.clone(),
            resolver_hash: snapshot.resolver_hash.clone(),
            files: snapshot.files.iter().map(CachedFileRecord::from).collect(),
            symbols: snapshot
                .symbols
                .iter()
                .map(CachedSymbolRecord::from)
                .collect(),
            modules: snapshot.modules.clone(),
            entries: snapshot.entries.clone(),
            edges: snapshot.edges.clone(),
            sccs: snapshot.sccs.clone(),
            live: snapshot.live.clone(),
            candidates: snapshot.candidates.clone(),
            unused_files: snapshot.unused_files.clone(),
            internal_only: snapshot.internal_only.clone(),
            witnesses: snapshot.witnesses.clone(),
            proofs: snapshot.proofs.clone(),
            unknowns: snapshot.unknowns.clone(),
            diagnostics: snapshot
                .diagnostics
                .iter()
                .map(CachedDiagnostic::from)
                .collect(),
            graph_hash: snapshot.graph_hash.clone(),
        }
    }
}

impl From<CachedSnapshot> for GraphSnapshot {
    fn from(snapshot: CachedSnapshot) -> Self {
        Self {
            schema_version: snapshot.schema_version,
            protocol_version: snapshot.protocol_version,
            tool_version: snapshot.tool_version,
            config_hash: snapshot.config_hash,
            resolver_hash: snapshot.resolver_hash,
            files: snapshot.files.into_iter().map(FileRecord::from).collect(),
            symbols: snapshot
                .symbols
                .into_iter()
                .map(SymbolRecord::from)
                .collect(),
            modules: snapshot.modules,
            entries: snapshot.entries,
            edges: snapshot.edges,
            sccs: snapshot.sccs,
            live: snapshot.live,
            candidates: snapshot.candidates,
            unused_files: snapshot.unused_files,
            internal_only: snapshot.internal_only,
            witnesses: snapshot.witnesses,
            proofs: snapshot.proofs,
            unknowns: snapshot.unknowns,
            diagnostics: snapshot
                .diagnostics
                .into_iter()
                .map(Diagnostic::from)
                .collect(),
            graph_hash: snapshot.graph_hash,
        }
    }
}

/// Encode a snapshot for the whole-snapshot cache.
///
/// # Errors
/// Returns a protocol error if postcard cannot encode the snapshot.
pub(crate) fn encode(snapshot: &GraphSnapshot) -> shrike_core::ShrikeResult<Vec<u8>> {
    let payload = postcard::to_allocvec(&CachedSnapshot::from(snapshot))
        .map_err(|error| shrike_core::ShrikeError::Protocol(error.to_string()))?;
    let header = CacheHeader {
        format: FORMAT_VERSION,
        schema_version: snapshot.schema_version.clone(),
        bytes: payload.len() as u64,
    };
    let header = serde_json::to_vec(&header)
        .map_err(|error| shrike_core::ShrikeError::Protocol(error.to_string()))?;
    let mut bytes = Vec::with_capacity(MAGIC.len() + header.len() + 1 + payload.len());
    bytes.extend_from_slice(MAGIC);
    bytes.extend_from_slice(&header);
    bytes.push(b'\n');
    bytes.extend_from_slice(&payload);
    Ok(bytes)
}

/// Parse the header and return it with the number of bytes consumed after the
/// magic prefix (the JSON line plus its newline).
fn parse_header<'a, T: Deserialize<'a>>(bytes: &'a [u8], magic: &[u8]) -> Option<(T, usize)> {
    let rest = bytes.strip_prefix(magic)?;
    let newline = rest.iter().position(|byte| *byte == b'\n')?;
    let header = serde_json::from_slice(&rest[..newline]).ok()?;
    Some((header, newline + 1))
}

/// Whether a binary snapshot file looks complete, without decoding its
/// payload. This is the cheap guard that decides whether the lean sidecar may
/// be trusted for this cache key.
pub(crate) fn cache_file_is_intact(bytes: &[u8]) -> bool {
    let Some((header, consumed)) = parse_header::<CacheHeader>(bytes, MAGIC) else {
        return false;
    };
    header.format == FORMAT_VERSION
        && header.schema_version == shrike_core::SNAPSHOT_SCHEMA_VERSION
        && bytes.len() == MAGIC.len() + consumed + header.bytes as usize
}

/// Decode a cached snapshot, returning `None` for any corrupt or stale file.
///
/// A cache miss must fall back to analysis, so malformed bytes are an expected
/// outcome rather than an error.
pub(crate) fn decode(bytes: &[u8]) -> Option<GraphSnapshot> {
    let (header, consumed) = parse_header::<CacheHeader>(bytes, MAGIC)?;
    if header.format != FORMAT_VERSION
        || header.schema_version != shrike_core::SNAPSHOT_SCHEMA_VERSION
    {
        return None;
    }
    let payload = bytes.get(MAGIC.len() + consumed..)?;
    if payload.len() as u64 != header.bytes {
        return None;
    }
    let snapshot: GraphSnapshot = postcard::from_bytes(payload).ok()?;
    if snapshot.schema_version != header.schema_version {
        return None;
    }
    Some(snapshot)
}

/// Load a whole-snapshot cache entry by key.
///
/// The engine hands hosts an opaque key after `analyze`, and a later `delta`
/// request can reference it instead of retransmitting the snapshot JSON. A
/// missing or damaged file is a cache miss so the caller can fall back to an
/// inline snapshot or report a retryable snapshot error.
pub(crate) fn load_cached(cache_dir: &std::path::Path, key: &str) -> Option<GraphSnapshot> {
    let name = key.strip_prefix("blake3:")?;
    if name.len() != 64
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return None;
    }
    let path = cache_dir.join("snapshots").join(format!("{name}.bin"));
    let bytes = std::fs::read(path).ok()?;
    if !cache_file_is_intact(&bytes) {
        return None;
    }
    decode(&bytes)
}

/// The sidecar that stores one already-serialized lean `scan` result.
#[must_use]
pub(crate) fn lean_sidecar_path(cache_path: &std::path::Path) -> std::path::PathBuf {
    cache_path.with_extension("lean.json")
}

/// Encode a lean `scan` result body for the sidecar cache.
///
/// # Errors
/// Returns a protocol error if the header cannot be serialized.
pub(crate) fn encode_lean_result(payload: &[u8]) -> shrike_core::ShrikeResult<Vec<u8>> {
    let header = LeanHeader {
        format: FORMAT_VERSION,
        schema_version: shrike_core::SNAPSHOT_SCHEMA_VERSION.to_string(),
        bytes: payload.len() as u64,
        hash: shrike_core::hash_bytes(payload),
    };
    let header = serde_json::to_vec(&header)
        .map_err(|error| shrike_core::ShrikeError::Protocol(error.to_string()))?;
    let mut bytes = Vec::with_capacity(LEAN_MAGIC.len() + header.len() + 1 + payload.len());
    bytes.extend_from_slice(LEAN_MAGIC);
    bytes.extend_from_slice(&header);
    bytes.push(b'\n');
    bytes.extend_from_slice(payload);
    Ok(bytes)
}

/// Decode a lean result sidecar, returning `None` for a corrupt or stale file.
pub(crate) fn decode_lean_result(bytes: &[u8]) -> Option<Vec<u8>> {
    let (header, consumed) = parse_header::<LeanHeader>(bytes, LEAN_MAGIC)?;
    if header.format != FORMAT_VERSION
        || header.schema_version != shrike_core::SNAPSHOT_SCHEMA_VERSION
    {
        return None;
    }
    let payload = bytes.get(LEAN_MAGIC.len() + consumed..)?;
    if payload.len() as u64 != header.bytes {
        return None;
    }
    if shrike_core::hash_bytes(payload) != header.hash {
        return None;
    }
    Some(payload.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;
    use shrike_core::SNAPSHOT_SCHEMA_VERSION;

    fn diagnostic() -> Diagnostic {
        Diagnostic {
            code: "test".to_string(),
            severity: Severity::Warning,
            message: "message".to_string(),
            category: DiagnosticCategory::Other,
            actionable: false,
            file: None,
            span: None,
            removal_span: None,
        }
    }

    fn snapshot() -> GraphSnapshot {
        GraphSnapshot {
            schema_version: SNAPSHOT_SCHEMA_VERSION.to_string(),
            protocol_version: shrike_core::PROTOCOL_VERSION.to_string(),
            tool_version: shrike_core::TOOL_VERSION.to_string(),
            config_hash: "config".to_string(),
            resolver_hash: "resolver".to_string(),
            files: vec![FileRecord {
                path: "src/a.ts".to_string(),
                content_hash: "hash".to_string(),
                module_kind: "module".to_string(),
                parse_status: ParseStatus::Ok,
                generated: false,
                package: None,
                public_api: false,
                lines: 1,
                dead_branches: Vec::new(),
            }],
            symbols: vec![SymbolRecord {
                key: "src/a.ts#a".to_string(),
                name: "a".to_string(),
                kind: "const".to_string(),
                file: "src/a.ts".to_string(),
                span: Span::new(0, 1, 1, 1),
                declarator_span: None,
                exported: true,
                entry: false,
                public_api: false,
                generated: false,
                type_only: false,
                lines: 1,
            }],
            modules: vec![ModuleRecord {
                path: "src/a.ts".to_string(),
                file: "src/a.ts".to_string(),
                specifiers: vec!["b".to_string()],
                resolved: vec!["src/b.ts".to_string()],
                unresolved: Vec::new(),
                external: Vec::new(),
                type_refs: Vec::new(),
            }],
            entries: Vec::new(),
            edges: Vec::new(),
            sccs: Vec::new(),
            live: Vec::new(),
            candidates: vec!["src/a.ts#a".to_string()],
            unused_files: Vec::new(),
            internal_only: Vec::new(),
            witnesses: Vec::new(),
            proofs: Vec::new(),
            unknowns: Vec::new(),
            diagnostics: vec![diagnostic()],
            graph_hash: "graph".to_string(),
        }
    }

    #[test]
    fn binary_cache_round_trips_records_json_skips() {
        let original = snapshot();
        let bytes = encode(&original).expect("encode");
        let decoded = decode(&bytes).expect("decode");
        assert_eq!(
            shrike_graph::snapshot_json(&decoded),
            shrike_graph::snapshot_json(&original)
        );
        // The same snapshot through JSON would omit the empty dead-branch list
        // and the absent declarator span, which is exactly what desynchronized
        // the earlier postcard attempt.
        assert!(!shrike_graph::snapshot_json(&original).contains("\"deadBranches\""));
    }

    #[test]
    fn corrupt_and_truncated_cache_files_are_misses() {
        let bytes = encode(&snapshot()).expect("encode");
        assert!(!cache_file_is_intact(b"not a snapshot"));
        assert!(!cache_file_is_intact(&bytes[..bytes.len() - 1]));
        assert!(cache_file_is_intact(&bytes));
        assert!(decode(b"not a snapshot").is_none());
        assert!(decode(&bytes[..bytes.len() - 1]).is_none());
        let mut corrupted = bytes;
        let last = corrupted.len() - 1;
        corrupted[last] ^= 0xff;
        assert!(decode(&corrupted).is_none());
    }

    #[test]
    fn cached_snapshot_handles_are_content_addressed_and_contained() {
        let temp = tempfile::tempdir().expect("tempdir");
        let bytes = encode(&snapshot()).expect("encode");
        let name = "a".repeat(64);
        let snapshots = temp.path().join("snapshots");
        std::fs::create_dir_all(&snapshots).expect("snapshots dir");
        std::fs::write(snapshots.join(format!("{name}.bin")), &bytes).expect("snapshot");

        assert!(load_cached(temp.path(), &format!("blake3:{name}")).is_some());
        assert!(load_cached(temp.path(), &format!("blake3:{}", "A".repeat(64))).is_none());
        assert!(load_cached(temp.path(), &format!("blake3:../{name}")).is_none());
        assert!(load_cached(temp.path(), "../../etc/passwd").is_none());
        assert!(load_cached(temp.path(), &format!("sha256:{name}")).is_none());
    }

    #[test]
    fn lean_result_round_trips_and_rejects_corruption() {
        let payload = b"{\"snapshot\":{},\"candidates\":[]}";
        let bytes = encode_lean_result(payload).expect("encode");
        assert_eq!(
            decode_lean_result(&bytes).as_deref(),
            Some(payload.as_slice())
        );
        assert!(decode_lean_result(&bytes[..bytes.len() - 1]).is_none());
        let mut corrupted = bytes;
        let last = corrupted.len() - 1;
        corrupted[last] ^= 0xff;
        assert!(decode_lean_result(&corrupted).is_none());
    }
}
