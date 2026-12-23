//! Files that decide entries but are not parsed as modules.
//!
//! The graph builder reads these through [`crate::Resolver::source_text`],
//! `has_file`, and `directory_files`. Each one must take part in the snapshot
//! cache key, otherwise an edit to it returns the previous answer. Discovery
//! uses the same predicate to collect them, and `source_text` asserts in debug
//! builds that nothing else is read, so a new entry rule cannot add an input
//! that the cache does not know about.

/// Directory whose YAML files name script entries.
pub const WORKFLOW_DIRECTORY: &str = ".github/workflows";

/// Whether a repository-relative path is read for entry detection without
/// being an analyzed module.
#[must_use]
pub fn is_auxiliary_input(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    is_workflow(path)
        || matches!(
            name,
            "package.json"
                | "pnpm-workspace.yaml"
                | "cosmos.config.json"
                | "action.yml"
                | "action.yaml"
                | "vercel.json"
                | "app.json"
        )
        || (name.starts_with("app.config.") && !name.ends_with(".map"))
}

/// Whether a path is a GitHub Actions workflow of this repository.
#[must_use]
pub fn is_workflow(path: &str) -> bool {
    path.strip_prefix(WORKFLOW_DIRECTORY)
        .and_then(|rest| rest.strip_prefix('/'))
        .is_some_and(|name| {
            !name.contains('/') && (name.ends_with(".yml") || name.ends_with(".yaml"))
        })
}
