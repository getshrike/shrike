#![forbid(unsafe_code)]
//! Feature-flag discovery and retirement evidence.
//!
//! This crate reports read sites and deterministic retirement reasons. It never
//! removes a branch and never calls a provider. Dynamic access widens the
//! result: when a flag name cannot be read statically, no flag in that file is
//! retirable.

mod scan;
mod types;

pub use scan::{analyze, annotate_dead_guards};
pub use types::{
    FlagInput, FlagReadSite, FlagRecord, FlagsDiagnostic, FlagsOptions, FlagsReport, FlagsSummary,
};

/// Bumped when provider patterns or retirement reasons change.
pub const FLAGS_ANALYSIS_VERSION: &str = "3";

#[cfg(test)]
mod tests;
