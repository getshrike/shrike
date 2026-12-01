#![forbid(unsafe_code)]
//! Deterministic whole-graph construction, entry detection, reachability with
//! witnesses, SCCs, and candidate proofs.

mod builder;
mod config;
mod discovery;
mod snapshot;
mod types;

pub use crate::builder::{build_snapshot, build_snapshot_with_resolver};
pub use crate::discovery::{
    Discovery, analyze_paths, discover, discover_files, discover_tree, input_hash,
};
pub use crate::snapshot::{rehash_snapshot, snapshot_json};
pub use crate::types::{
    EdgeRecord, EntryRecord, FileRecord, GraphSnapshot, ModuleRecord, ProofRecord, SymbolRecord,
    UnknownRecord, WitnessRecord, deletion_groups, unused_files,
};
