#![forbid(unsafe_code)]
//! Security candidates from source-to-sink pattern matching.
//!
//! Candidates only. The crate never deletes, rewrites, executes, or fetches
//! anything. A candidate can raise the priority of a dead-code cleanup; it can
//! never authorize deletion.

mod scan;
mod types;

pub use scan::analyze;
pub use types::{
    SecurityBlindSpot, SecurityCandidate, SecurityDiagnostic, SecurityInput, SecurityReport,
    SecuritySummary,
};

/// Bumped when source, sink, or sanitizer patterns change.
pub const SECURITY_ANALYSIS_VERSION: &str = "1";

#[cfg(test)]
mod tests;
