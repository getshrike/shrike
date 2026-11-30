//! Read a commit tree from the Git object database without a worktree.
//!
//! The host resolves a base revision to a commit with `git merge-base` and
//! sends the object id. The engine then reads the commit's tree and blobs
//! directly, so base analysis sees exactly the committed files and never
//! writes a second checkout. Missing objects (shallow or partial clones) are a
//! structured error; the host can fall back to a worktree and say so.

use std::path::Path;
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

/// Load the complete tree for `commit` from the repository containing `root`.
///
/// `root` must be the worktree root: analysis paths are relative to it, and a
/// commit tree has no way to express a subdirectory root.
pub(crate) fn read_tree(root: &Path, commit: &str) -> ShrikeResult<GitTree> {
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
    if root != worktree {
        return Err(ShrikeError::Config(format!(
            "git commit analysis requires the repository root; {} is not {}",
            root.display(),
            worktree.display()
        )));
    }

    let hash = object_hash_kind(&common_dir(&git_dir));
    let odb = gix_odb::at(common_dir(&git_dir).join("objects"), hash).map_err(|error| {
        ShrikeError::Analysis(format!("could not open the Git object database: {error}"))
    })?;
    let oid = gix_hash::ObjectId::from_hex(commit.as_bytes())
        .map_err(|_| ShrikeError::Protocol(format!("invalid git commit id: {commit}")))?;
    let mut buffer = Vec::new();
    let tree_oid = {
        let object = odb.find(&oid, &mut buffer).map_err(|error| {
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

    let mut entries = Vec::new();
    walk_tree(&odb, hash, &tree_oid, "", &mut entries)?;
    Ok(GitTree {
        tree: Arc::new(SourceTree::new(entries)),
        commit: oid.to_hex().to_string(),
        tree_oid: tree_oid.to_hex().to_string(),
    })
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
