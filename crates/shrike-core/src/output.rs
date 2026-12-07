//! Directory names that conventionally hold generated output.
//!
//! Source discovery, workspace manifest discovery, and the resolver's
//! configuration walk must agree on which directories are never analysis
//! input. Keeping the names and the one exception here stops the three lists
//! from drifting apart.

/// Directory names pruned at any depth.
pub const OUTPUT_DIRECTORIES: &[&str] = &[
    "node_modules",
    ".git",
    ".next",
    "dist",
    "build",
    "out",
    "coverage",
    ".turbo",
    ".vercel",
    ".shrike",
];

/// Whether a directory named `name` is generated output.
///
/// `coverage` is the one ambiguous name. A coverage report contains HTML,
/// JSON, and reporter assets but no package manifest, while a workspace
/// package may legitimately be named `coverage`. Published `dist`/`build`
/// output does carry a generated manifest, so those names stay output even
/// when a manifest is present.
#[must_use]
pub fn is_output_directory(name: &str, has_package_manifest: bool) -> bool {
    OUTPUT_DIRECTORIES.contains(&name) && !(name == "coverage" && has_package_manifest)
}
