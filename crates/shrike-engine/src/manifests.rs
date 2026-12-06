//! Workspace package discovery for the host's dependency analysis.
//!
//! The host used to walk the repository in JavaScript and read every
//! `package.json` itself. That duplicated the engine's traversal rules and
//! reread manifests for every command. This bounded walk returns the parsed
//! manifests once, with the same ignore rules the source discovery uses;
//! dependency declarations, scripts, and `bin` names still stay host-side.

use std::path::Path;

use serde::Serialize;
use serde_json::Value;
use shrike_core::{ShrikeResult, is_output_directory};

const MAX_DEPTH: usize = 3;

/// Vendored dependencies hold their own manifests but never workspace source.
/// They are not part of the shared output list because the source walk does
/// not prune them.
const VENDOR_DIRECTORIES: &[&str] = &["vendor"];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PackageManifest {
    /// Repository-relative directory, `""` for the root package.
    directory: String,
    json: Value,
}

/// Discover package manifests under `root`, sorted by directory.
pub(crate) fn discover(root: &Path) -> ShrikeResult<Vec<PackageManifest>> {
    let mut manifests = Vec::new();
    collect(root, "", 0, &mut manifests)?;
    manifests.sort_by(|left, right| left.directory.cmp(&right.directory));
    Ok(manifests)
}

/// Build the same bounded manifest set from paths the source walk already
/// collected. Dependency analysis runs after analysis, so a second directory
/// traversal would only repeat work.
pub(crate) fn discover_from_paths(root: &Path, paths: &[String]) -> Vec<PackageManifest> {
    let mut manifests: Vec<PackageManifest> = paths
        .iter()
        .filter_map(|path| {
            let directory = if path == "package.json" {
                ""
            } else {
                path.strip_suffix("/package.json")?
            };
            if !is_manifest_directory(root, directory) {
                return None;
            }
            let json = read_manifest(&root.join(path))?;
            Some(PackageManifest {
                directory: directory.to_string(),
                json,
            })
        })
        .collect();
    manifests.sort_by(|left, right| left.directory.cmp(&right.directory));
    manifests
}

/// The walk's bounded package scope: root plus directories up to `MAX_DEPTH`,
/// skipping hidden and output directories. The caller has already applied the
/// walk's ignore rules; this only restores the manifest limit.
fn is_manifest_directory(root: &Path, directory: &str) -> bool {
    if directory.is_empty() {
        return true;
    }
    let mut depth = 0;
    let mut prefix = String::new();
    for segment in directory.split('/') {
        depth += 1;
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(segment);
        if segment.starts_with('.')
            || VENDOR_DIRECTORIES.contains(&segment)
            || is_output_directory(segment, root.join(&prefix).join("package.json").is_file())
        {
            return false;
        }
    }
    depth <= MAX_DEPTH
}

fn collect(
    root: &Path,
    directory: &str,
    depth: usize,
    manifests: &mut Vec<PackageManifest>,
) -> ShrikeResult<()> {
    let current = if directory.is_empty() {
        root.to_path_buf()
    } else {
        root.join(directory)
    };
    if let Some(json) = read_manifest(&current.join("package.json")) {
        manifests.push(PackageManifest {
            directory: directory.to_string(),
            json,
        });
    }
    if depth >= MAX_DEPTH {
        return Ok(());
    }
    // Directory order is normalized before the caller sees it. Reading is
    // nested up to the same depth as the host's previous walk.
    let entries = match std::fs::read_dir(&current) {
        Ok(entries) => entries,
        Err(_) => return Ok(()),
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.starts_with('.')
            || VENDOR_DIRECTORIES.contains(&name)
            || is_output_directory(name, entry.path().join("package.json").is_file())
        {
            continue;
        }
        let child = if directory.is_empty() {
            name.to_string()
        } else {
            format!("{directory}/{name}")
        };
        collect(root, &child, depth + 1, manifests)?;
    }
    Ok(())
}

fn read_manifest(path: &Path) -> Option<Value> {
    let bytes = std::fs::read(path).ok()?;
    let parsed: Value = serde_json::from_slice(&bytes).ok()?;
    parsed.is_object().then_some(parsed)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::tempdir;

    use super::discover;

    fn write(root: &std::path::Path, path: &str, source: &str) {
        let full = root.join(path);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).expect("create parents");
        }
        fs::write(full, source).expect("write fixture");
    }

    #[test]
    fn discovers_bounded_sorted_manifests_and_skips_ignored_directories() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path();
        write(root, "package.json", r#"{"name":"root"}"#);
        write(root, "packages/ui/package.json", r#"{"name":"ui"}"#);
        write(
            root,
            "packages/coverage/package.json",
            r#"{"name":"coverage"}"#,
        );
        write(root, "apps/web/package.json", r#"{"name":"web"}"#);
        write(root, "node_modules/dep/package.json", r#"{"name":"dep"}"#);
        write(root, "packages/ui/dist/package.json", r#"{"name":"dist"}"#);
        write(root, "packages/broken/package.json", "not json");

        let manifests = discover(root).expect("discover");
        let directories: Vec<&str> = manifests
            .iter()
            .map(|manifest| manifest.directory.as_str())
            .collect();
        assert_eq!(
            directories,
            ["", "apps/web", "packages/coverage", "packages/ui"]
        );
    }

    #[test]
    fn path_based_discovery_matches_the_bounded_walk() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path();
        write(root, "package.json", r#"{"name":"root"}"#);
        write(root, "packages/ui/package.json", r#"{"name":"ui"}"#);
        write(
            root,
            "packages/coverage/package.json",
            r#"{"name":"coverage"}"#,
        );
        write(root, "apps/web/package.json", r#"{"name":"web"}"#);
        // Deeper than the host's manifest scope.
        write(
            root,
            "packages/ui/src/fixtures/x/package.json",
            r#"{"name":"x"}"#,
        );
        // Hidden and output directories are not package scopes.
        write(root, ".storybook/package.json", r#"{"name":"story"}"#);
        write(root, "vendor/dep/package.json", r#"{"name":"vendor"}"#);
        write(root, "node_modules/dep/package.json", r#"{"name":"dep"}"#);

        let discovery = shrike_graph::discover(root, &shrike_core::EngineConfig::default());
        let walked = discover(root).expect("discover");
        let from_paths = super::discover_from_paths(root, &discovery.manifests);
        let dirs = |manifests: &[super::PackageManifest]| -> Vec<String> {
            manifests
                .iter()
                .map(|manifest| manifest.directory.clone())
                .collect()
        };
        assert_eq!(
            dirs(&walked),
            ["", "apps/web", "packages/coverage", "packages/ui"]
        );
        assert_eq!(dirs(&from_paths), dirs(&walked));
    }
}
