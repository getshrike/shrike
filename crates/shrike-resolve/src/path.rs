use std::path::{Component, Path, PathBuf};

pub(crate) use shrike_core::parent_dir;

pub(crate) fn split_package(specifier: &str) -> Option<(String, Option<String>)> {
    if specifier.starts_with('@') {
        let mut parts = specifier.splitn(3, '/');
        let scope = parts.next()?;
        let name = parts.next()?;
        let subpath = parts.next().map(ToString::to_string);
        Some((format!("{scope}/{name}"), subpath))
    } else {
        let mut parts = specifier.splitn(2, '/');
        let name = parts.next()?;
        if name.is_empty() {
            return None;
        }
        Some((name.to_string(), parts.next().map(ToString::to_string)))
    }
}

/// Resolve `.` and `..` in an absolute path without touching the filesystem.
/// `root/../base.json` is a file next to the root, not one inside it.
pub(crate) fn clean_path(path: &Path) -> PathBuf {
    let mut cleaned = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                cleaned.pop();
            }
            Component::CurDir => {}
            other => cleaned.push(other),
        }
    }
    cleaned
}

/// Normalize a path without touching the filesystem, resolving `..` lexically.
#[must_use]
pub fn normalize_path(path: &Path) -> String {
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(value) => parts.push(value.to_string_lossy().to_string()),
            Component::ParentDir => {
                parts.pop();
            }
            Component::CurDir | Component::RootDir | Component::Prefix(_) => {}
        }
    }
    parts.join("/")
}
