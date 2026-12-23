#![forbid(unsafe_code)]
//! Core primitives shared by every Shrike crate.
//!
//! The crate owns the stable identifiers, spans, hashing, glob matching,
//! diagnostics, errors, and the normalized engine configuration. It has no
//! dependency on any other Shrike crate and performs no I/O.

mod cleanup;
mod config;
mod diagnostic;
mod error;
mod fast_map;
mod glob;
mod hash;
mod ids;
mod order;
mod output;
mod source_tree;
mod span;

pub use cleanup::{
    CandidateDetails, CleanupCandidate, CleanupKind, Confidence, Evidence, EvidenceGap,
    EvidenceKindCount, EvidenceStatus, Impact, Risk, VerificationPlan, candidate_id,
    confidence_from_evidence, evidence_summary,
};
pub use config::{
    BatchPolicy, ClientBoundaryPolicy, ComponentPropsPolicy, DynamicTarget, EngineConfig,
    EntryPolicy, ServerActionPolicy, normalize_relative, parent_dir,
};
pub use diagnostic::{Diagnostic, DiagnosticCategory, Severity};
pub use error::{ShrikeError, ShrikeResult};
pub use fast_map::{
    FastMap, FastSet, FxBuildHasher, FxHasher, fast_map, fast_map_with_capacity, fast_set,
    fast_set_with_capacity,
};
pub use glob::{glob_match, is_included};
pub use hash::{ByteHasher, content_hash, hash_bytes, hash_joined_hex, hash_json, short_hash};
pub use ids::{
    MODULE_SYMBOL_NAME, file_of_symbol_key, is_component_file, is_declaration_file,
    module_symbol_key, symbol_key,
};
pub use order::cmp_longest_first;
pub use output::{OUTPUT_DIRECTORIES, is_output_directory};
pub use source_tree::SourceTree;
pub use span::{LineIndex, Span};

/// Product version reported by the engine and written into receipts.
pub const TOOL_VERSION: &str = env!("CARGO_PKG_VERSION");
/// Engine/host wire protocol. A breaking change bumps this value.
pub const PROTOCOL_VERSION: &str = "1.0";
/// Version of the serialized `GraphSnapshot` model.
pub const SNAPSHOT_SCHEMA_VERSION: &str = "1.0";
/// Default schema version for opt in reports whose schema is still at 1.0.
/// Reports with their own version (`flags`, `css`) keep their own constant.
pub const DEFAULT_REPORT_SCHEMA_VERSION: &str = "1.0";
/// Deterministic context token estimate per removable source line.
pub const CONTEXT_TOKENS_PER_LINE: u64 = 12;
/// Environment variable that enables stderr only timing diagnostics.
pub const TIMING_ENV: &str = "SHRIKE_TIMING";
/// Stable reason text for code with no reachable witness from an entry.
pub const NO_WITNESS_REASON: &str = "no witness from any entry";

/// Reason of the unknown recorded for `window[name]` and its aliases. It can
/// reach only declarations on the global object, never an ES module's own.
pub const GLOBAL_ACCESS_REASON: &str = "computed access on a global object";
