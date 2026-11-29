#![forbid(unsafe_code)]
//! Complexity and health metrics for JavaScript and TypeScript.
//!
//! Health is a refactoring signal, never a deletion candidate. The metrics are
//! computed only when `shrike health` runs; the base snapshot does not change.
//!
//! Rule table (documented and tested):
//!
//! Cyclomatic: start at 1; `if`, `for`, `for-in`, `for-of`, `while`, `do`,
//! `case` (except `default`), `catch`, `&&`, `||`, `??`, and `?:` each add 1.
//!
//! Cognitive: `if`/loop/`switch` add `1 + nesting`; `else` adds 1; `catch`
//! adds `1 + nesting`; `&&`, `||`, `??`, and `?:` add 1. Nesting increases
//! inside branches and loop bodies. Nested functions are measured separately.

mod metrics;
mod types;

pub use metrics::{analyze, cyclomatic_of};
pub use types::{
    FileChurn, FileHealth, FunctionHealth, HealthCoverage, HealthInput, HealthOptions,
    HealthReport, HealthSummary,
};

/// Bumped when a metric rule changes. It is part of the analysis cache key.
pub const HEALTH_ANALYSIS_VERSION: &str = "2";

#[cfg(test)]
mod tests;
