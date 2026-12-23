#![forbid(unsafe_code)]
//! Module resolution: relative paths, tsconfig `paths`/`baseUrl`, workspace
//! packages, package entry points, framework aliases, and extension probing.
//!
//! `oxc_resolver` performs filesystem-backed resolution (nearest tsconfig
//! discovery, `extends` chains, project references, package `exports` and
//! `imports`, symlinks, extension aliases). Its result is accepted only when
//! it names a file in the analyzed set, so output stays deterministic and
//! repository-relative. Unknown bare specifiers are classified as external
//! rather than guessed.

mod config;
mod inputs;
mod path;
mod resolver;
mod tsconfig;
mod types;

#[cfg(test)]
mod tests;

pub use crate::inputs::{WORKFLOW_DIRECTORY, is_auxiliary_input, is_workflow};
pub use crate::path::normalize_path;
pub use crate::types::{PackageInfo, ResolvedSpecifier, Resolver};
