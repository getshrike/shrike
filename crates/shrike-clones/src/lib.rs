#![forbid(unsafe_code)]
//! Deterministic token-based clone detection for JavaScript and TypeScript.
//!
//! The crate is deliberately independent of the graph builder: it reads source
//! text, emits clone groups with spans, and never decides that code is dead.
//! The engine projects clone groups into `CleanupCandidate` records; only the
//! verifier can act on them.
//!
//! Determinism rules:
//! - token streams are ordered by byte offset,
//! - hash buckets use `BTreeMap`,
//! - groups and instances are sorted before output,
//! - the output contains no source text, timestamps, or host paths.

mod group;
mod index;
mod lexer;
mod tokens;
mod types;

pub use group::detect;
pub use lexer::{Token, TokenKind, lex};
pub use tokens::{Normalization, normalize};
pub use types::{
    CloneGroup, CloneInput, CloneInstance, DuplicationDiagnostic, DuplicationOptions,
    DuplicationReport, DuplicationSummary, OptionsRecord,
};

/// Bumped when the lexer or grouping algorithm changes in a way that alters
/// clone IDs or group membership. It is part of the analysis cache key.
pub const CLONE_ANALYSIS_VERSION: &str = "1";

#[cfg(test)]
mod tests;
