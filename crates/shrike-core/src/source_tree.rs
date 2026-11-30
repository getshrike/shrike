//! An immutable repository tree used to analyze a commit without a worktree.
//!
//! A `SourceTree` is a path-to-bytes map plus the directories implied by those
//! paths. The engine fills it from the Git object database; the graph and
//! resolver crates read it instead of the working tree. Records are stored in
//! sorted maps so iteration order is deterministic.
//!
//! Git can track arbitrary bytes. A blob that is not valid UTF-8 is retained as
//! a path that exists but has no source text, matching `fs::read_to_string`
//! failing on the same working-tree file.

use std::collections::{BTreeMap, BTreeSet};

/// A read-only snapshot of the files in a repository tree.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SourceTree {
    files: BTreeMap<String, Option<String>>,
    directories: BTreeSet<String>,
}

impl SourceTree {
    /// Build a tree from `(normalized relative path, bytes)` pairs.
    #[must_use]
    pub fn new(entries: impl IntoIterator<Item = (String, Vec<u8>)>) -> Self {
        let mut tree = Self::default();
        for (path, bytes) in entries {
            tree.insert(path, bytes);
        }
        tree
    }

    /// Add one file. Paths must be normalized repository-relative paths.
    pub fn insert(&mut self, path: String, bytes: Vec<u8>) {
        if path.is_empty() {
            return;
        }
        let mut directory = String::new();
        for segment in path.split('/') {
            if !directory.is_empty() {
                directory.push('/');
            }
            directory.push_str(segment);
            if directory != path {
                self.directories.insert(directory.clone());
            }
        }
        self.directories.insert(String::new());
        let text = String::from_utf8(bytes).ok();
        self.files.insert(path, text);
    }

    /// Whether the tree contains this file, including files that are not text.
    #[must_use]
    pub fn is_file(&self, path: &str) -> bool {
        self.files.contains_key(path)
    }

    /// Whether the tree contains this directory. The repository root is `""`.
    #[must_use]
    pub fn is_dir(&self, path: &str) -> bool {
        self.directories.contains(path.trim_end_matches('/'))
    }

    /// Raw bytes for a text file. Binary blobs return `None`.
    #[must_use]
    pub fn read(&self, path: &str) -> Option<&[u8]> {
        self.read_text(path).map(str::as_bytes)
    }

    /// Source text for a UTF-8 file. Binary blobs return `None`.
    #[must_use]
    pub fn read_text(&self, path: &str) -> Option<&str> {
        self.files.get(path)?.as_deref()
    }

    /// Every file path in sorted order.
    pub fn paths(&self) -> impl Iterator<Item = &str> {
        self.files.keys().map(String::as_str)
    }

    /// Every directory path in sorted order.
    pub fn directories(&self) -> impl Iterator<Item = &str> {
        self.directories.iter().map(String::as_str)
    }

    /// Number of files, including binary blobs.
    #[must_use]
    pub fn len(&self) -> usize {
        self.files.len()
    }

    /// Whether the tree has no files.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.files.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracks_files_directories_and_binary_entries() {
        let tree = SourceTree::new([
            ("src/a.ts".to_string(), b"export const a = 1;".to_vec()),
            (
                "src/nested/b.ts".to_string(),
                b"export const b = 2;".to_vec(),
            ),
            ("assets/logo.bin".to_string(), vec![0xff, 0xfe]),
        ]);
        assert_eq!(
            tree.paths().collect::<Vec<_>>(),
            ["assets/logo.bin", "src/a.ts", "src/nested/b.ts",]
        );
        assert!(tree.is_file("assets/logo.bin"));
        assert!(tree.read_text("assets/logo.bin").is_none());
        assert!(tree.read("assets/logo.bin").is_none());
        assert!(tree.is_dir(""));
        assert!(tree.is_dir("src"));
        assert!(tree.is_dir("src/nested"));
        assert!(!tree.is_dir("assets/logo.bin"));
        assert!(!tree.is_file("src"));
        assert_eq!(
            tree.directories().collect::<Vec<_>>(),
            ["", "assets", "src", "src/nested"]
        );
        assert_eq!(tree.len(), 3);
    }
}
