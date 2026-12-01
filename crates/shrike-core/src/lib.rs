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
mod glob;
mod hash;
mod ids;
mod order;
mod source_tree;
mod span;

pub use cleanup::{
    CandidateDetails, CleanupCandidate, CleanupKind, Confidence, Evidence, EvidenceGap,
    EvidenceKindCount, EvidenceStatus, Impact, Risk, VerificationPlan, candidate_id,
    confidence_from_evidence, evidence_summary,
};
pub use config::{
    BatchPolicy, ClientBoundaryPolicy, EngineConfig, EntryPolicy, ServerActionPolicy,
    normalize_relative, parent_dir,
};
pub use diagnostic::{Diagnostic, DiagnosticCategory, Severity};
pub use error::{ShrikeError, ShrikeResult};
pub use glob::{glob_match, is_included};
pub use hash::{content_hash, hash_bytes, hash_json, short_hash};
pub use ids::{
    EdgeId, EntryId, FileId, MODULE_SYMBOL_NAME, ModuleId, SccId, SymbolId, file_of_symbol_key,
    is_component_file, is_declaration_file, module_symbol_key, symbol_key,
};
pub use order::cmp_longest_first;
pub use source_tree::SourceTree;
pub use span::{LineIndex, Span};

/// Product version reported by the engine and written into receipts.
pub const TOOL_VERSION: &str = env!("CARGO_PKG_VERSION");
/// Engine/host wire protocol. A breaking change bumps this value.
pub const PROTOCOL_VERSION: &str = "1.0";
/// Version of the framework entry adapters. A change invalidates deltas.
pub const ENTRY_ADAPTER_VERSION: &str = "1.0";
/// Version of the serialized `GraphSnapshot` model.
pub const SNAPSHOT_SCHEMA_VERSION: &str = "1.0";
/// Version of the receipt schema written by the host.
pub const RECEIPT_SCHEMA_VERSION: &str = "1.0";
/// Cache layout version. Bumping it discards old cache entries.
pub const CACHE_VERSION: &str = "1";
