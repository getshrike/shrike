//! Shared source loading for opt-in analyses.
//!
//! The default analyze path already discovered the files, so an opt-in command
//! runs the same cached snapshot and then reads only the source text it needs.
//! This keeps file selection, generated-file handling, and parse status in one
//! place instead of re-implementing discovery in every analyzer.

use std::fs;
use std::path::Path;

use rayon::prelude::*;
use shrike_graph::GraphSnapshot;
use shrike_syntax::ParseStatus;

/// Extensions treated as analyzable JavaScript or TypeScript source.
pub(crate) const SOURCE_EXTENSIONS: &[&str] = &["ts", "tsx", "js", "jsx", "mjs", "cjs"];

/// One source file with the metadata the analyzers need.
pub(crate) struct SourceInput {
    pub(crate) path: String,
    pub(crate) source: String,
    pub(crate) generated: bool,
    pub(crate) parse_status: &'static str,
    pub(crate) lines: u32,
    pub(crate) test_file: bool,
}

fn parse_status(status: ParseStatus) -> &'static str {
    match status {
        ParseStatus::Ok => "ok",
        ParseStatus::Error => "error",
        ParseStatus::Skipped => "skipped",
    }
}

pub(crate) fn is_test_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.contains(".test.")
        || lower.contains(".spec.")
        || lower.contains("__tests__/")
        || lower.contains("/tests/")
        || lower.contains("/test/")
        || lower.starts_with("tests/")
        || lower.starts_with("test/")
        || lower.starts_with("cypress/")
        || lower.starts_with("e2e/")
}

pub(crate) fn has_extension(path: &str, extensions: &[&str]) -> bool {
    let extension = path
        .rsplit_once('.')
        .map_or("", |(_, extension)| extension)
        .to_ascii_lowercase();
    extensions.iter().any(|candidate| *candidate == extension)
}

/// Read every snapshot file whose extension is in `extensions`.
///
/// The output order follows the snapshot's deterministic file order. Files
/// that cannot be read are omitted rather than guessed at.
pub(crate) fn load(root: &Path, snapshot: &GraphSnapshot, extensions: &[&str]) -> Vec<SourceInput> {
    let files: Vec<_> = snapshot
        .files
        .iter()
        .filter(|file| has_extension(&file.path, extensions))
        .collect();
    files
        .par_iter()
        .filter_map(|file| {
            let source = fs::read_to_string(root.join(&file.path)).ok()?;
            Some(SourceInput {
                path: file.path.clone(),
                source,
                generated: file.generated,
                parse_status: parse_status(file.parse_status),
                lines: file.lines,
                test_file: is_test_file(&file.path),
            })
        })
        .collect()
}
