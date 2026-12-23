//! Read a commit tree from the Git object database without a worktree.
//!
//! The host resolves a base revision to a commit with `git merge-base` and
//! sends the object id. The engine then reads the commit's tree and blobs
//! directly, so base analysis sees exactly the committed files and never
//! writes a second checkout. Missing objects (shallow or partial clones) are a
//! structured error; the host can fall back to a worktree and say so.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::path::{Component, Path};
use std::sync::Arc;

use gix_object::FindExt;
use gix_object::bstr::ByteSlice;
use shrike_core::{ShrikeError, ShrikeResult, SourceTree};

/// A commit tree loaded into memory.
pub(crate) struct GitTree {
    pub(crate) tree: Arc<SourceTree>,
    pub(crate) commit: String,
    pub(crate) tree_oid: String,
}

/// The tree a commit holds at the analysis root, located but not read.
pub(crate) struct CommitTree {
    odb: gix_odb::Handle,
    hash: gix_hash::Kind,
    pub(crate) commit: String,
    /// The tree at the analysis root, or the last tree above it when the
    /// directory did not exist at the commit.
    oid: gix_hash::ObjectId,
    present: bool,
}

impl CommitTree {
    /// The object id that identifies every file under the analysis root, or
    /// `None` when the directory did not exist at the commit.
    pub(crate) fn content_id(&self) -> Option<String> {
        self.present.then(|| self.oid.to_hex().to_string())
    }

    /// Read every blob under the tree.
    pub(crate) fn read(&self) -> ShrikeResult<GitTree> {
        let mut entries = Vec::new();
        if self.present {
            walk_tree(&self.odb, self.hash, &self.oid, "", &mut entries)?;
        }
        Ok(GitTree {
            tree: Arc::new(SourceTree::new(entries)),
            commit: self.commit.clone(),
            tree_oid: self.oid.to_hex().to_string(),
        })
    }
}

/// Load the tree for `commit` from the repository containing `root`.
///
/// Paths in the returned tree are relative to `root`. When `root` is a
/// subdirectory of the worktree, the commit's subtree for that directory is
/// loaded, matching a checkout of the commit and analyzing that directory.
pub(crate) fn read_tree(root: &Path, commit: &str) -> ShrikeResult<GitTree> {
    find_tree(root, commit)?.read()
}

/// Locate the tree for `commit` at `root`. This reads the commit and one tree
/// per path component, never a blob.
pub(crate) fn find_tree(root: &Path, commit: &str) -> ShrikeResult<CommitTree> {
    let (repository, _trust) = gix_discover::upwards(root).map_err(|error| {
        ShrikeError::Config(format!(
            "git commit analysis requires a repository at {}: {error}",
            root.display()
        ))
    })?;
    let (git_dir, worktree) = repository.into_repository_and_work_tree_directories();
    let worktree = worktree.ok_or_else(|| {
        ShrikeError::Config("git commit analysis requires a worktree checkout".to_string())
    })?;
    let root = std::fs::canonicalize(root)?;
    let worktree = std::fs::canonicalize(&worktree)?;
    let subtree = root.strip_prefix(&worktree).map_err(|_| {
        ShrikeError::Config(format!(
            "git commit analysis requires a directory inside the repository; {} is not inside {}",
            root.display(),
            worktree.display()
        ))
    })?;

    let common_dir = common_dir(&git_dir);
    let hash = object_hash_kind(&common_dir);
    let odb = open_odb(&common_dir, hash)?;
    let commit_oid = gix_hash::ObjectId::from_hex(commit.as_bytes())
        .map_err(|_| ShrikeError::Protocol(format!("invalid git commit id: {commit}")))?;
    let mut buffer = Vec::new();
    let mut tree_oid = {
        let object = odb.find(&commit_oid, &mut buffer).map_err(|error| {
            ShrikeError::GitObjects(format!(
                "git object {commit} is unavailable; fetch the base revision or use a full clone: {error}"
            ))
        })?;
        if object.kind != gix_object::Kind::Commit {
            return Err(ShrikeError::Protocol(format!(
                "git object {commit} is a {}, not a commit",
                object.kind
            )));
        }
        let parsed = gix_object::CommitRef::from_bytes(object.data, hash).map_err(|error| {
            ShrikeError::Analysis(format!("could not parse git commit {commit}: {error}"))
        })?;
        parsed.tree().to_owned()
    };

    // Descend to the analysis root. A project directory that did not exist at
    // the commit has no files, just as a checkout of that commit would not
    // contain it.
    for component in subtree.components() {
        let Component::Normal(name) = component else {
            return Err(ShrikeError::Config(format!(
                "git commit analysis requires a filesystem path; {} is not relative to {}",
                root.display(),
                worktree.display()
            )));
        };
        let Some(child) = child_tree(&odb, hash, &tree_oid, name)? else {
            return Ok(CommitTree {
                odb,
                hash,
                commit: commit_oid.to_hex().to_string(),
                oid: tree_oid,
                present: false,
            });
        };
        tree_oid = child;
    }

    Ok(CommitTree {
        odb,
        hash,
        commit: commit_oid.to_hex().to_string(),
        oid: tree_oid,
        present: true,
    })
}

/// Open the object database, reusing the handle for this process.
///
/// A persistent engine session serves several commands for the same
/// repository. Opening the ODB walks the alternates and pack indexes each
/// time; reusing the handle keeps consecutive base and source reads warm.
/// Objects written after the handle opened (for example by a fetch) are still
/// visible because the handle reads refs and packs on demand.
fn open_odb(common_dir: &Path, hash: gix_hash::Kind) -> ShrikeResult<gix_odb::Handle> {
    // The gix handle is intentionally single-threaded (it contains `Rc`), so
    // it is cached per thread. The engine dispatches requests on one thread,
    // which is the thread that opens the repository for every command.
    thread_local! {
        static HANDLES: RefCell<BTreeMap<String, gix_odb::Handle>> =
            const { RefCell::new(BTreeMap::new()) };
    }
    let key = format!("{}\0{hash:?}", common_dir.display());
    if let Some(handle) = HANDLES.with(|handles| handles.borrow().get(&key).cloned()) {
        return Ok(handle);
    }
    let handle = gix_odb::at(common_dir.join("objects"), hash).map_err(|error| {
        ShrikeError::Analysis(format!("could not open the Git object database: {error}"))
    })?;
    HANDLES.with(|handles| {
        handles.borrow_mut().insert(key, handle.clone());
    });
    Ok(handle)
}

/// The tree entry named exactly `name`, or `None` when the directory is absent.
fn child_tree(
    odb: &gix_odb::Handle,
    hash: gix_hash::Kind,
    tree_oid: &gix_hash::oid,
    name: &std::ffi::OsStr,
) -> ShrikeResult<Option<gix_hash::ObjectId>> {
    let mut buffer = Vec::new();
    let object = odb.find(tree_oid, &mut buffer).map_err(|error| {
        ShrikeError::GitObjects(format!(
            "could not read git tree {tree_oid}; fetch the base revision or use a full clone: {error}"
        ))
    })?;
    if object.kind != gix_object::Kind::Tree {
        return Err(ShrikeError::Analysis(format!(
            "git object {tree_oid} is a {}, not a tree",
            object.kind
        )));
    }
    let data = object.data.to_vec();
    drop(buffer);
    for entry in gix_object::TreeRefIter::from_bytes(&data, hash) {
        let entry = entry.map_err(|error| {
            ShrikeError::Analysis(format!("could not parse git tree {tree_oid}: {error}"))
        })?;
        if entry.filename == name.as_encoded_bytes() && entry.mode.is_tree() {
            return Ok(Some(entry.oid.to_owned()));
        }
    }
    Ok(None)
}

/// Read exact repository-relative source paths from a commit tree.
///
/// Paths that do not exist at the commit are omitted. A path that is absolute
/// or escapes the repository is a protocol error, never a filesystem read.
pub(crate) fn read_sources(
    root: &Path,
    commit: &str,
    paths: &[String],
) -> ShrikeResult<BTreeMap<String, String>> {
    for path in paths {
        if !is_repository_relative(path) {
            return Err(ShrikeError::Protocol(format!(
                "source path must be repository-relative: {path}"
            )));
        }
    }
    let git = read_tree(root, commit)?;
    Ok(paths
        .iter()
        .filter_map(|path| {
            git.tree
                .read_text(path)
                .map(|text| (path.clone(), text.to_string()))
        })
        .collect())
}

fn is_repository_relative(path: &str) -> bool {
    !path.is_empty()
        && Path::new(path).is_relative()
        && Path::new(path)
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
}

/// The common Git directory. Linked worktrees keep objects, refs, and config
/// in the main repository and name it in `commondir`.
fn common_dir(git_dir: &Path) -> std::path::PathBuf {
    let Some(common) = std::fs::read_to_string(git_dir.join("commondir")).ok() else {
        return git_dir.to_path_buf();
    };
    let common = git_dir.join(common.trim());
    std::fs::canonicalize(&common).unwrap_or(common)
}

/// SHA-1 is the default. SHA-256 repositories declare the format in
/// `extensions.objectFormat`.
fn object_hash_kind(common_dir: &Path) -> gix_hash::Kind {
    let Ok(config) = std::fs::read_to_string(common_dir.join("config")) else {
        return gix_hash::Kind::Sha1;
    };
    let sha256 = config.lines().any(|line| {
        let line = line.trim().to_ascii_lowercase().replace(' ', "");
        line == "objectformat=sha256"
    });
    if sha256 {
        gix_hash::Kind::Sha256
    } else {
        gix_hash::Kind::Sha1
    }
}

fn walk_tree(
    odb: &gix_odb::Handle,
    hash: gix_hash::Kind,
    tree_oid: &gix_hash::oid,
    prefix: &str,
    entries: &mut Vec<(String, Vec<u8>)>,
) -> ShrikeResult<()> {
    let mut buffer = Vec::new();
    let object = odb.find(tree_oid, &mut buffer).map_err(|error| {
        ShrikeError::GitObjects(format!(
            "could not read git tree {tree_oid}; fetch the base revision or use a full clone: {error}"
        ))
    })?;
    if object.kind != gix_object::Kind::Tree {
        return Err(ShrikeError::Analysis(format!(
            "git object {tree_oid} is a {}, not a tree",
            object.kind
        )));
    }
    // The iterator borrows the tree bytes; copy them once so recursive reads
    // can use their own buffers without holding a second mutable borrow.
    let data = object.data.to_vec();
    drop(buffer);
    for entry in gix_object::TreeRefIter::from_bytes(&data, hash) {
        let entry = entry.map_err(|error| {
            ShrikeError::Analysis(format!("could not parse git tree {tree_oid}: {error}"))
        })?;
        let Some(name) = entry.filename.to_str().ok() else {
            // Analysis paths are UTF-8 strings. A non-UTF-8 name cannot be
            // represented in the snapshot, so it is not an analysis input.
            continue;
        };
        let path = if prefix.is_empty() {
            name.to_string()
        } else {
            format!("{prefix}/{name}")
        };
        if entry.mode.is_tree() {
            walk_tree(odb, hash, entry.oid, &path, entries)?;
        } else if entry.mode.is_blob() {
            let mut blob = Vec::new();
            let object = odb.find(entry.oid, &mut blob).map_err(|error| {
                ShrikeError::GitObjects(format!(
                    "could not read git blob for {path}; fetch the base revision or use a full clone: {error}"
                ))
            })?;
            if object.kind == gix_object::Kind::Blob {
                entries.push((path, object.data.to_vec()));
            }
        }
        // Symlink blobs and submodule commits are not source files. A clean
        // worktree would follow a symlink, but a tree has no checkout to
        // follow, so the link is skipped rather than parsed as its target text.
    }
    Ok(())
}
