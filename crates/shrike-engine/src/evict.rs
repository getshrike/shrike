//! Bound the size of the on-disk cache.
//!
//! Every edit produces a new snapshot key, so without eviction the cache grows
//! by one full snapshot per edit. Eviction is best effort and never changes an
//! answer: a removed entry is a miss, and hosts already recover when a snapshot
//! disappears between `analyze` and `delta`.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// Entries one directory may keep.
#[derive(Clone, Copy)]
struct Limit {
    /// The newest entries, kept whatever their size.
    newest: usize,
    /// Older entries are kept while the directory stays under this size.
    bytes: u64,
}

const SNAPSHOTS: Limit = Limit {
    newest: 8,
    bytes: 512 * 1024 * 1024,
};
const COMMITS: Limit = Limit {
    newest: 256,
    bytes: 0,
};
const ANALYSES: Limit = Limit {
    newest: 8,
    bytes: 64 * 1024 * 1024,
};
/// The current analysis version and the one a second Shrike build may use.
const VERSIONS: usize = 2;

/// Mark an entry as used, so a base snapshot survives a long editing session.
pub(crate) fn touch(path: &Path) {
    if let Ok(file) = fs::File::options().append(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
}

/// Remove entries that no recent run used. Called after a run stored a new
/// snapshot, so a warm run never pays for it.
pub(crate) fn evict(cache_dir: &Path, version_dir: &Path) {
    trim(&cache_dir.join("snapshots"), SNAPSHOTS);
    trim(&version_dir.join("commits"), COMMITS);
    trim(&cache_dir.join("delta"), ANALYSES);
    for directory in directories(&cache_dir.join("analyses")) {
        trim(&directory, ANALYSES);
    }
    let mut versions: Vec<(SystemTime, PathBuf)> = directories(cache_dir)
        .into_iter()
        .filter(|path| path != version_dir && is_version_directory(path))
        .map(|path| (modified(&path), path))
        .collect();
    versions.sort();
    let keep = VERSIONS - 1;
    for (_, path) in versions.iter().rev().skip(keep) {
        let _ = fs::remove_dir_all(path);
    }
}

fn is_version_directory(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_prefix('v'))
        .is_some_and(|version| {
            !version.is_empty() && version.bytes().all(|byte| byte.is_ascii_digit())
        })
}

fn directories(path: &Path) -> Vec<PathBuf> {
    fs::read_dir(path)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
        .collect()
}

fn modified(path: &Path) -> SystemTime {
    fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .unwrap_or(SystemTime::UNIX_EPOCH)
}

/// Files that share the name before the first dot are one entry: a snapshot
/// and its result sidecars live and die together.
fn trim(directory: &Path, limit: Limit) {
    struct Entry {
        used: SystemTime,
        bytes: u64,
        files: Vec<PathBuf>,
    }
    let mut entries: BTreeMap<String, Entry> = BTreeMap::new();
    for file in fs::read_dir(directory).into_iter().flatten().flatten() {
        let Ok(metadata) = file.metadata() else {
            continue;
        };
        let name = file.file_name().to_string_lossy().to_string();
        // A leading dot is a write in progress.
        let Some(stem) = name.split('.').next().filter(|stem| !stem.is_empty()) else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let entry = entries.entry(stem.to_string()).or_insert(Entry {
            used: SystemTime::UNIX_EPOCH,
            bytes: 0,
            files: Vec::new(),
        });
        entry.used = entry
            .used
            .max(metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH));
        entry.bytes += metadata.len();
        entry.files.push(file.path());
    }
    if entries.len() <= limit.newest {
        return;
    }
    let mut entries: Vec<Entry> = entries.into_values().collect();
    entries.sort_by_key(|entry| std::cmp::Reverse(entry.used));
    let mut total = 0;
    for (index, entry) in entries.iter().enumerate() {
        total += entry.bytes;
        if index >= limit.newest && total > limit.bytes {
            for file in &entry.files {
                let _ = fs::remove_file(file);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn write(path: &Path, bytes: usize, age: u64) {
        fs::create_dir_all(path.parent().expect("parent")).expect("directory");
        fs::write(path, vec![0; bytes]).expect("entry");
        fs::File::options()
            .write(true)
            .open(path)
            .and_then(|file| {
                file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000 - age))
            })
            .expect("mtime");
    }

    fn names(directory: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(directory)
            .expect("directory")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn trim_keeps_the_newest_entries_with_their_sidecars() {
        let temp = tempfile::tempdir().expect("tempdir");
        for (index, name) in ["a", "b", "c", "d"].into_iter().enumerate() {
            let age = index as u64 * 10;
            write(&temp.path().join(format!("{name}.bin")), 100, age);
            write(&temp.path().join(format!("{name}.lean.json")), 10, age);
        }
        write(&temp.path().join(".partial.1.tmp"), 100, 500);
        let limit = |bytes| Limit { newest: 2, bytes };
        trim(temp.path(), limit(330));
        assert_eq!(
            names(temp.path()),
            [
                ".partial.1.tmp",
                "a.bin",
                "a.lean.json",
                "b.bin",
                "b.lean.json",
                "c.bin",
                "c.lean.json"
            ],
            "the third entry fits the size budget and the fourth does not"
        );
        trim(temp.path(), limit(0));
        assert_eq!(
            names(temp.path()),
            [
                ".partial.1.tmp",
                "a.bin",
                "a.lean.json",
                "b.bin",
                "b.lean.json"
            ]
        );
    }

    #[test]
    fn evict_keeps_the_current_version_and_one_other() {
        let temp = tempfile::tempdir().expect("tempdir");
        for name in ["v7", "v8", "v9", "vendor", "snapshots"] {
            fs::create_dir_all(temp.path().join(name)).expect("directory");
        }
        evict(temp.path(), &temp.path().join("v7"));
        let left = names(temp.path());
        assert!(left.contains(&"v7".to_string()), "{left:?}");
        assert!(left.contains(&"vendor".to_string()), "{left:?}");
        let versions = ["v8", "v9"]
            .into_iter()
            .filter(|name| left.contains(&(*name).to_string()))
            .count();
        assert_eq!(versions, 1, "{left:?}");
    }
}
