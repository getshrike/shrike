#![forbid(unsafe_code)]
//! Architecture checks: cycles from the existing SCC pass and zone boundary
//! policy. A violation is policy evidence, never deletion authority.

mod analyze;
mod types;

pub use analyze::{analyze, guard_file};
pub use types::{
    ArchDiagnostic, ArchOptions, ArchReport, ArchSummary, CycleRecord, PolicyRule, ViolationRecord,
    ZoneRule,
};

/// Bumped when cycle, zone, or policy semantics change. Part of the analysis
/// cache key.
pub const ARCH_ANALYSIS_VERSION: &str = "4";

#[cfg(test)]
mod tests;
