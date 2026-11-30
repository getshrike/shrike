use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use rayon::prelude::*;
use shrike_core::{SNAPSHOT_SCHEMA_VERSION, ShrikeError, ShrikeResult, hash_bytes};
use shrike_syntax::{FileSummary, parse_source};

use crate::cache::{
    SummaryCache, load_manifest, snapshot_cache_key, write_cache_bytes, write_manifest,
};
use crate::payloads::{AnalyzePayload, CacheManifest, ManifestEntry};

/// Cache outcomes for one analysis. Timing output and tests use these to prove
/// that a warm run skipped parsing instead of merely producing the same bytes.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct CacheStats {
    pub(crate) snapshot_hit: bool,
    pub(crate) summary_hits: usize,
    pub(crate) summary_misses: usize,
}

/// A built snapshot plus its canonical JSON. The JSON is produced once and
/// reused for the cache file and the protocol response; serializing a
/// repository-sized snapshot is expensive enough to matter on every scan.
#[derive(Debug)]
pub(crate) struct Analyzed {
    pub(crate) snapshot: shrike_graph::GraphSnapshot,
    pub(crate) snapshot_json: String,
    pub(crate) stats: CacheStats,
}

impl Analyzed {
    fn new(snapshot: shrike_graph::GraphSnapshot, stats: CacheStats) -> Self {
        let snapshot_json = shrike_graph::snapshot_json(&snapshot);
        Self {
            snapshot,
            snapshot_json,
            stats,
        }
    }
}

pub(crate) fn analyze_payload(payload: &AnalyzePayload) -> ShrikeResult<Analyzed> {
    if let Some(commit) = payload.git_commit.as_deref() {
        return analyze_commit(payload, commit);
    }
    let timing = std::env::var_os("SHRIKE_TIMING").is_some();
    let started = std::time::Instant::now();
    payload.config.validate().map_err(ShrikeError::Config)?;
    let root = Path::new(&payload.root);
    let shrike_graph::Discovery {
        files,
        cache_inputs,
    } = shrike_graph::discover(root, &payload.config);
    let resolver = shrike_resolve::Resolver::new(root, &files, &payload.config);
    let discovered = started.elapsed();
    let cache_dir = payload
        .cache_dir
        .as_ref()
        .map_or_else(|| root.join(".shrike").join("cache"), PathBuf::from);
    let summary_cache = SummaryCache::new(&cache_dir);
    let manifest_path = cache_dir.join("manifest.json");
    let manifest = load_manifest(&manifest_path);

    let mut entries = BTreeMap::new();
    let mut sources: BTreeMap<String, String> = BTreeMap::new();
    let scanned_entries: Vec<(String, Option<ManifestEntry>, Option<String>)> = files
        .par_iter()
        .map(|path| {
            let full = root.join(path);
            let Ok(metadata) = fs::metadata(&full) else {
                return (path.clone(), None, None);
            };
            let size = metadata.len();
            let mtime_ns = metadata
                .modified()
                .ok()
                .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |value| value.as_nanos());
            if let Some(entry) = manifest.entries.get(path)
                && entry.size == size
                && entry.mtime_ns == mtime_ns
            {
                return (path.clone(), Some(entry.clone()), None);
            }
            match fs::read_to_string(&full) {
                Ok(source) => {
                    let hash = hash_bytes(source.as_bytes());
                    (
                        path.clone(),
                        Some(ManifestEntry {
                            size,
                            mtime_ns,
                            hash,
                        }),
                        Some(source),
                    )
                }
                Err(_) => (path.clone(), None, None),
            }
        })
        .collect();
    for (path, entry, source) in scanned_entries {
        if let Some(entry) = entry {
            entries.insert(path.clone(), entry);
        }
        if let Some(source) = source {
            sources.insert(path, source);
        }
    }
    // Framework config that is not analyzed still changes entry detection.
    // Hash it into the cache key so a config edit cannot reuse a stale
    // snapshot. These files are never added to `files` or parsed.
    for path in &cache_inputs {
        if entries.contains_key(path) {
            continue;
        }
        let full = root.join(path);
        let Ok(metadata) = fs::metadata(&full) else {
            continue;
        };
        let Ok(bytes) = fs::read(&full) else {
            continue;
        };
        let mtime_ns = metadata
            .modified()
            .ok()
            .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |value| value.as_nanos());
        entries.insert(
            path.clone(),
            ManifestEntry {
                size: metadata.len(),
                mtime_ns,
                hash: hash_bytes(&bytes),
            },
        );
    }
    let scanned = started.elapsed();
    let cache_key = snapshot_cache_key(&payload.config, &resolver.resolver_hash, &entries);
    let cache_path = cache_dir
        .join("snapshots")
        .join(format!("{}.json", cache_key.trim_start_matches("blake3:")));
    if let Ok(bytes) = fs::read(&cache_path) {
        let cache_read = started.elapsed();
        if let Ok(snapshot) = serde_json::from_slice::<shrike_graph::GraphSnapshot>(&bytes) {
            let cache_parsed = started.elapsed();
            if snapshot.schema_version == SNAPSHOT_SCHEMA_VERSION {
                let _ = write_manifest(
                    &manifest_path,
                    &CacheManifest {
                        version: 1,
                        entries,
                    },
                );
                // The cache file is canonical snapshot JSON. Reuse it for the
                // response instead of re-serializing the snapshot.
                let snapshot_json = String::from_utf8(bytes)
                    .map_err(|error| ShrikeError::Protocol(error.to_string()))?;
                let analyzed = Analyzed {
                    snapshot,
                    snapshot_json,
                    stats: CacheStats {
                        snapshot_hit: true,
                        ..CacheStats::default()
                    },
                };
                if timing {
                    eprintln!(
                        "shrike timing: discover={}ms scan={}ms cache_read={}ms cache_parse={}ms cache=hit snapshot_hit={} summary_hits={} summary_misses={} total={}ms",
                        discovered.as_millis(),
                        (scanned - discovered).as_millis(),
                        (cache_read - discovered).as_millis(),
                        (cache_parsed - cache_read).as_millis(),
                        analyzed.stats.snapshot_hit,
                        analyzed.stats.summary_hits,
                        analyzed.stats.summary_misses,
                        started.elapsed().as_millis()
                    );
                }
                return Ok(analyzed);
            }
        }
    }
    // Tier-1 cache: hydrate a summary per file by content hash. Only misses
    // read source and parse. The parallel map preserves the sorted file order.
    let hydrated: Vec<(FileSummary, bool)> = files
        .par_iter()
        .filter_map(|path| {
            let entry = entries.get(path)?;
            if let Some(summary) = summary_cache.load(path, &entry.hash) {
                return Some((summary, true));
            }
            let source = match sources.get(path) {
                Some(source) => Cow::Borrowed(source.as_str()),
                None => Cow::Owned(fs::read_to_string(root.join(path)).ok()?),
            };
            Some((parse_source(path, source.as_ref()), false))
        })
        .collect();
    let hydrated_at = started.elapsed();
    let summary_hits = hydrated.iter().filter(|(_, hit)| *hit).count();
    let summary_misses = hydrated.len() - summary_hits;
    hydrated
        .par_iter()
        .filter(|(_, hit)| !hit)
        .for_each(|(summary, _)| summary_cache.store(&summary.path, summary));
    let stored = started.elapsed();
    let summaries: Vec<FileSummary> = hydrated.into_iter().map(|(summary, _)| summary).collect();
    let snapshot = shrike_graph::build_snapshot_with_resolver(summaries, &payload.config, resolver);
    let built = started.elapsed();
    let analyzed = Analyzed::new(
        snapshot,
        CacheStats {
            snapshot_hit: false,
            summary_hits,
            summary_misses,
        },
    );
    // Cache is an optimization. A read-only checkout still analyzes.
    let _ = write_cache_bytes(&cache_path, analyzed.snapshot_json.as_bytes());
    let _ = write_manifest(
        &manifest_path,
        &CacheManifest {
            version: 1,
            entries,
        },
    );
    if timing {
        eprintln!(
            "shrike timing: discover={}ms scan={}ms hydrate={}ms store={}ms build={}ms cache_write={}ms snapshot_hit={} summary_hits={} summary_misses={} total={}ms",
            discovered.as_millis(),
            (scanned - discovered).as_millis(),
            (hydrated_at - scanned).as_millis(),
            (stored - hydrated_at).as_millis(),
            (built - stored).as_millis(),
            (started.elapsed() - built).as_millis(),
            analyzed.stats.snapshot_hit,
            analyzed.stats.summary_hits,
            analyzed.stats.summary_misses,
            started.elapsed().as_millis()
        );
    }
    Ok(analyzed)
}

/// Analyze a commit tree from the Git object database.
///
/// The working tree is never read: discovery, configuration, resolution, and
/// parsing all use the tree. Summary shards are shared with working-tree runs
/// by content, so a base analysis reuses every unchanged file.
fn analyze_commit(payload: &AnalyzePayload, commit: &str) -> ShrikeResult<Analyzed> {
    let timing = std::env::var_os("SHRIKE_TIMING").is_some();
    let started = std::time::Instant::now();
    payload.config.validate().map_err(ShrikeError::Config)?;
    let root = Path::new(&payload.root);
    let git = crate::git::read_tree(root, commit)?;
    let discovered_at = started.elapsed();
    let shrike_graph::Discovery { files, .. } =
        shrike_graph::discover_tree(&git.tree, &payload.config);
    let classified_at = started.elapsed();
    let resolver = shrike_resolve::Resolver::new_in_tree(
        root,
        &files,
        &payload.config,
        std::sync::Arc::clone(&git.tree),
    );
    let cache_dir = payload
        .cache_dir
        .as_ref()
        .map_or_else(|| root.join(".shrike").join("cache"), PathBuf::from);
    let summary_cache = SummaryCache::new(&cache_dir);
    let hydrated: Vec<(FileSummary, bool)> = files
        .par_iter()
        .filter_map(|path| {
            let source = git.tree.read_text(path)?;
            let hash = hash_bytes(source.as_bytes());
            if let Some(summary) = summary_cache.load(path, &hash) {
                return Some((summary, true));
            }
            Some((parse_source(path, source), false))
        })
        .collect();
    let hydrated_at = started.elapsed();
    let summary_hits = hydrated.iter().filter(|(_, hit)| *hit).count();
    let summary_misses = hydrated.len() - summary_hits;
    hydrated
        .par_iter()
        .filter(|(_, hit)| !hit)
        .for_each(|(summary, _)| summary_cache.store(&summary.path, summary));
    let stored = started.elapsed();
    let summaries: Vec<FileSummary> = hydrated.into_iter().map(|(summary, _)| summary).collect();
    let snapshot = shrike_graph::build_snapshot_with_resolver(summaries, &payload.config, resolver);
    let built = started.elapsed();
    let analyzed = Analyzed::new(
        snapshot,
        CacheStats {
            snapshot_hit: false,
            summary_hits,
            summary_misses,
        },
    );
    if timing {
        eprintln!(
            "shrike timing: git_tree={}ms discover={}ms hydrate={}ms store={}ms build={}ms commit={} tree={} files={} summary_hits={} summary_misses={} total={}ms",
            discovered_at.as_millis(),
            (classified_at - discovered_at).as_millis(),
            (hydrated_at - classified_at).as_millis(),
            (stored - hydrated_at).as_millis(),
            (built - stored).as_millis(),
            git.commit,
            git.tree_oid,
            files.len(),
            analyzed.stats.summary_hits,
            analyzed.stats.summary_misses,
            started.elapsed().as_millis()
        );
    }
    Ok(analyzed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use shrike_core::EngineConfig;
    use tempfile::tempdir;

    fn write(root: &Path, path: &str, source: &str) {
        let full = root.join(path);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).expect("create parents");
        }
        fs::write(full, source).expect("write fixture");
    }

    fn payload(root: &Path, cache: &Path) -> AnalyzePayload {
        AnalyzePayload {
            root: root.to_string_lossy().into_owned(),
            config: EngineConfig::default(),
            cache_dir: Some(cache.to_string_lossy().into_owned()),
            git_commit: None,
        }
    }

    fn remove_snapshots(cache: &Path) {
        let snapshots = cache.join("snapshots");
        let Ok(entries) = fs::read_dir(snapshots) else {
            return;
        };
        for entry in entries.flatten() {
            fs::remove_file(entry.path()).expect("remove snapshot");
        }
    }

    #[test]
    fn warm_summary_cache_parses_only_changed_files_and_matches_cold() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let cache = temp.path().join("cache");
        write(&root, "package.json", r#"{"name":"cache-app"}"#);
        write(&root, "src/a.ts", "export const a = 1;\n");
        write(
            &root,
            "src/b.ts",
            "import { a } from \"./a\";\nexport const b = a + 1;\n",
        );
        write(
            &root,
            "src/c.ts",
            "import { b } from \"./b\";\nexport const c = b + 1;\n",
        );
        write(
            &root,
            "src/page.ts",
            "import { c } from \"./c\";\nexport const page = c;\n",
        );
        let files = shrike_graph::discover_files(&root, &EngineConfig::default());
        assert_eq!(files.len(), 4, "{files:?}");

        let cold = analyze_payload(&payload(&root, &cache)).expect("cold analysis");
        assert!(!cold.stats.snapshot_hit);
        assert_eq!(cold.stats.summary_hits, 0);
        assert_eq!(cold.stats.summary_misses, files.len());

        // Force Tier-1 hydration by invalidating only the whole-snapshot cache.
        remove_snapshots(&cache);
        let warm = analyze_payload(&payload(&root, &cache)).expect("warm analysis");
        assert!(!warm.stats.snapshot_hit);
        assert_eq!(warm.stats.summary_hits, files.len());
        assert_eq!(warm.stats.summary_misses, 0);
        assert_eq!(warm.snapshot_json, cold.snapshot_json);

        // One edit invalidates the snapshot and exactly one summary.
        write(
            &root,
            "src/b.ts",
            "import { a } from \"./a\";\nexport const b = a + 100;\n",
        );
        let incremental = analyze_payload(&payload(&root, &cache)).expect("incremental analysis");
        assert!(!incremental.stats.snapshot_hit);
        assert_eq!(incremental.stats.summary_hits, files.len() - 1);
        assert_eq!(incremental.stats.summary_misses, 1);

        // A cold cache must produce byte-identical canonical JSON.
        let cold_cache = temp.path().join("cold-cache");
        let fresh = analyze_payload(&payload(&root, &cold_cache)).expect("fresh analysis");
        assert_eq!(fresh.stats.summary_misses, files.len());
        assert_eq!(incremental.snapshot_json, fresh.snapshot_json);

        // The whole-snapshot cache still short-circuits an unchanged run.
        let repeat = analyze_payload(&payload(&root, &cache)).expect("repeat analysis");
        assert!(repeat.stats.snapshot_hit);
        assert_eq!(repeat.snapshot_json, fresh.snapshot_json);
    }

    #[test]
    fn a_session_reuses_summaries_after_the_disk_cache_is_removed() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let cache = temp.path().join("cache");
        write(&root, "package.json", r#"{"name":"session-app"}"#);
        write(&root, "src/a.ts", "export const a = 1;\n");
        write(
            &root,
            "src/page.ts",
            "import { a } from \"./a\";\nexport const page = a;\n",
        );
        let files = shrike_graph::discover_files(&root, &EngineConfig::default());
        let cold = analyze_payload(&payload(&root, &cache)).expect("cold analysis");
        assert_eq!(cold.stats.summary_misses, files.len());

        // A persistent engine serves the next command from memory even when a
        // separate process removed every on-disk shard.
        fs::remove_dir_all(&cache).expect("remove cache");
        let warm = analyze_payload(&payload(&root, &cache)).expect("session analysis");
        assert!(!warm.stats.snapshot_hit);
        assert_eq!(warm.stats.summary_hits, files.len());
        assert_eq!(warm.stats.summary_misses, 0);
        assert_eq!(warm.snapshot_json, cold.snapshot_json);
    }

    #[test]
    fn renamed_file_reuses_summary_and_relocates_paths() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let cache = temp.path().join("cache");
        write(&root, "package.json", r#"{"name":"rename-app"}"#);
        write(
            &root,
            "src/original.ts",
            "export const broken: number = ;\n",
        );
        write(
            &root,
            "src/page.ts",
            "import { broken } from \"./original\";\nexport const page = broken;\n",
        );

        let cold = analyze_payload(&payload(&root, &cache)).expect("cold analysis");
        assert_eq!(cold.stats.summary_misses, 2);

        fs::rename(root.join("src/original.ts"), root.join("src/moved.ts"))
            .expect("rename fixture");
        write(
            &root,
            "src/page.ts",
            "import { broken } from \"./moved\";\nexport const page = broken;\n",
        );
        remove_snapshots(&cache);

        let warm = analyze_payload(&payload(&root, &cache)).expect("warm analysis");
        assert_eq!(warm.stats.summary_hits, 1);
        assert_eq!(warm.stats.summary_misses, 1);
        assert!(warm.snapshot_json.contains("src/moved.ts"));
        assert!(!warm.snapshot_json.contains("src/original.ts"));

        let cold_cache = temp.path().join("cold-cache");
        let fresh = analyze_payload(&payload(&root, &cold_cache)).expect("fresh analysis");
        assert_eq!(warm.snapshot_json, fresh.snapshot_json);
    }

    /// Create the minimal `.git` layout that `gix_discover` recognizes and
    /// return a handle to its object database. Tests write loose objects
    /// directly instead of spawning `git`.
    fn init_git(root: &Path) -> gix_odb::Handle {
        fs::create_dir_all(root.join(".git/objects")).expect("objects dir");
        fs::create_dir_all(root.join(".git/refs/heads")).expect("refs dir");
        fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").expect("HEAD");
        fs::write(
            root.join(".git/config"),
            "[core]\n\trepositoryformatversion = 0\n",
        )
        .expect("config");
        gix_odb::at(root.join(".git/objects"), gix_hash::Kind::Sha1).expect("object database")
    }

    /// Write a nested Git tree for `files` and return its object id.
    fn write_git_tree(
        odb: &gix_odb::Handle,
        files: &BTreeMap<String, Vec<u8>>,
    ) -> gix_hash::ObjectId {
        #[derive(Default)]
        struct Node {
            files: BTreeMap<String, Vec<u8>>,
            directories: BTreeMap<String, Node>,
        }
        fn write_node(odb: &gix_odb::Handle, node: &Node) -> gix_hash::ObjectId {
            use gix_object::Write as _;
            let mut entries: Vec<(String, bool, gix_hash::ObjectId)> = Vec::new();
            for (name, bytes) in &node.files {
                let oid = odb
                    .write_buf(gix_object::Kind::Blob, bytes)
                    .expect("write blob");
                entries.push((name.clone(), false, oid));
            }
            for (name, child) in &node.directories {
                entries.push((name.clone(), true, write_node(odb, child)));
            }
            // Git sorts directory names as if they ended with `/`.
            entries.sort_by_key(|(name, is_dir, _)| {
                format!("{name}{}", if *is_dir { "/" } else { "" })
            });
            let mut data = Vec::new();
            for (name, is_dir, oid) in entries {
                let mode = if is_dir { "40000" } else { "100644" };
                data.extend_from_slice(mode.as_bytes());
                data.push(b' ');
                data.extend_from_slice(name.as_bytes());
                data.push(0);
                data.extend_from_slice(oid.as_bytes());
            }
            odb.write_buf(gix_object::Kind::Tree, &data)
                .expect("write tree")
        }

        let mut root = Node::default();
        for (path, bytes) in files {
            let mut node = &mut root;
            let mut segments = path.split('/').peekable();
            while let Some(segment) = segments.next() {
                if segments.peek().is_none() {
                    node.files.insert(segment.to_string(), bytes.clone());
                } else {
                    node = node.directories.entry(segment.to_string()).or_default();
                }
            }
        }
        write_node(odb, &root)
    }

    fn write_git_commit(
        odb: &gix_odb::Handle,
        tree: gix_hash::ObjectId,
        parent: Option<gix_hash::ObjectId>,
        message: &str,
    ) -> gix_hash::ObjectId {
        use gix_object::Write as _;
        let mut body = format!("tree {tree}\n");
        if let Some(parent) = parent {
            body.push_str(&format!("parent {parent}\n"));
        }
        body.push_str("author Test <test@example.com> 1700000000 +0000\n");
        body.push_str("committer Test <test@example.com> 1700000000 +0000\n\n");
        body.push_str(message);
        body.push('\n');
        odb.write_buf(gix_object::Kind::Commit, body.as_bytes())
            .expect("write commit")
    }

    fn commit_payload(root: &Path, cache: &Path, commit: &str) -> AnalyzePayload {
        AnalyzePayload {
            git_commit: Some(commit.to_string()),
            ..payload(root, cache)
        }
    }

    fn fixture(files: &[(&str, &str)]) -> BTreeMap<String, Vec<u8>> {
        files
            .iter()
            .map(|(path, text)| ((*path).to_string(), text.as_bytes().to_vec()))
            .collect()
    }

    #[test]
    fn commit_analysis_matches_a_clean_worktree_and_ignores_edits() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let cache = temp.path().join("cache");
        let files = fixture(&[
            ("package.json", r#"{"name":"commit-app"}"#),
            ("src/a.ts", "export const a = 1;\n"),
            (
                "src/b.ts",
                "import { a } from \"./a\";\nexport const b = a + 1;\n",
            ),
        ]);
        for (path, bytes) in &files {
            write(
                &root,
                path,
                std::str::from_utf8(bytes).expect("utf-8 fixture"),
            );
        }
        let odb = init_git(&root);
        let tree = write_git_tree(&odb, &files);
        let commit = write_git_commit(&odb, tree, None, "base");

        let clean = analyze_payload(&payload(&root, &cache)).expect("clean worktree analysis");
        let historical = analyze_payload(&commit_payload(&root, &cache, &commit.to_string()))
            .expect("commit analysis");
        assert_eq!(historical.snapshot_json, clean.snapshot_json);
        assert_eq!(historical.stats.summary_misses, 0);
        assert_eq!(historical.stats.summary_hits, clean.stats.summary_misses);

        // Uncommitted edits, a rename, and an untracked file must not leak
        // into the historical snapshot.
        write(&root, "src/a.ts", "export const edited = 2;\n");
        fs::remove_file(root.join("src/b.ts")).expect("remove committed file");
        write(&root, "src/untracked.ts", "export const extra = 3;\n");
        let again = analyze_payload(&commit_payload(&root, &cache, &commit.to_string()))
            .expect("commit analysis after edits");
        assert_eq!(again.snapshot_json, clean.snapshot_json);
        assert!(again.snapshot_json.contains("src/b.ts"));
        assert!(!again.snapshot_json.contains("src/untracked.ts"));
        assert!(!again.snapshot_json.contains("edited"));
    }

    #[test]
    fn commit_analysis_scopes_a_subdirectory_root() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let project = root.join("apps/web");
        let cache = temp.path().join("cache");
        let files = fixture(&[
            ("package.json", r#"{"name":"workspace"}"#),
            (
                "apps/web/package.json",
                r#"{"name":"web","private":true,"main":"src/index.ts"}"#,
            ),
            (
                "apps/web/src/index.ts",
                "import { a } from \"./a\";\nexport const web = a;\n",
            ),
            ("apps/web/src/a.ts", "export const a = 1;\n"),
            ("apps/api/src/index.ts", "export const api = 1;\n"),
        ]);
        for (path, bytes) in &files {
            write(
                &root,
                path,
                std::str::from_utf8(bytes).expect("utf-8 fixture"),
            );
        }
        let odb = init_git(&root);
        let tree = write_git_tree(&odb, &files);
        let commit = write_git_commit(&odb, tree, None, "base");

        let clean = analyze_payload(&payload(&project, &cache)).expect("clean project analysis");
        let historical = analyze_payload(&commit_payload(&project, &cache, &commit.to_string()))
            .expect("historical project analysis");
        assert_eq!(historical.snapshot_json, clean.snapshot_json);
        assert!(historical.snapshot_json.contains("src/a.ts"));
        assert!(!historical.snapshot_json.contains("apps/api"));

        // The project directory did not exist at this older commit. Analysis
        // succeeds with an empty tree rather than reading the working copy.
        let empty_tree = write_git_tree(&odb, &fixture(&[("README.md", "root\n")]));
        let older = write_git_commit(&odb, empty_tree, Some(commit), "older");
        let missing = analyze_payload(&commit_payload(&project, &cache, &older.to_string()))
            .expect("absent project analysis");
        assert!(
            missing.snapshot.files.is_empty(),
            "{:?}",
            missing.snapshot.files
        );
    }

    #[test]
    fn commit_analysis_uses_the_historical_tsconfig() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let cache = temp.path().join("cache");
        let files = fixture(&[
            ("package.json", r#"{"name":"alias-app"}"#),
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}"#,
            ),
            (
                "src/main.ts",
                "import { a } from \"@/a\";\nexport const main = a;\n",
            ),
            ("src/a.ts", "export const a = 1;\n"),
        ]);
        for (path, bytes) in &files {
            write(
                &root,
                path,
                std::str::from_utf8(bytes).expect("utf-8 fixture"),
            );
        }
        let odb = init_git(&root);
        let tree = write_git_tree(&odb, &files);
        let commit = write_git_commit(&odb, tree, None, "base");
        let clean = analyze_payload(&payload(&root, &cache)).expect("clean worktree analysis");

        // The working tree moves to a different source root and alias.
        write(
            &root,
            "tsconfig.json",
            r#"{"compilerOptions":{"baseUrl":".","paths":{"@/*":["app/*"]}}}"#,
        );
        write(
            &root,
            "src/main.ts",
            "import { b } from \"@/b\";\nexport const main = b;\n",
        );
        write(&root, "app/b.ts", "export const b = 1;\n");
        let head = analyze_payload(&payload(&root, &cache)).expect("head analysis");
        let historical = analyze_payload(&commit_payload(&root, &cache, &commit.to_string()))
            .expect("commit analysis");

        let target = |snapshot: &shrike_graph::GraphSnapshot| {
            snapshot
                .modules
                .iter()
                .find(|module| module.file == "src/main.ts")
                .and_then(|module| module.resolved.first())
                .cloned()
        };
        assert_eq!(target(&clean.snapshot).as_deref(), Some("src/a.ts"));
        assert_eq!(target(&head.snapshot).as_deref(), Some("app/b.ts"));
        assert_eq!(target(&historical.snapshot).as_deref(), Some("src/a.ts"));
        assert_eq!(historical.snapshot_json, clean.snapshot_json);
    }

    #[test]
    fn commit_analysis_reports_missing_base_objects() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let cache = temp.path().join("cache");
        let files = fixture(&[
            ("package.json", r#"{"name":"missing-app"}"#),
            ("src/a.ts", "export const a = 1;\n"),
        ]);
        for (path, bytes) in &files {
            write(
                &root,
                path,
                std::str::from_utf8(bytes).expect("utf-8 fixture"),
            );
        }
        let odb = init_git(&root);
        let tree = write_git_tree(&odb, &files);
        let commit = write_git_commit(&odb, tree, None, "base");

        // A shallow or promisor clone lacks the blob even though the commit
        // and tree objects are present.
        let blob = gix_object::compute_hash(
            gix_hash::Kind::Sha1,
            gix_object::Kind::Blob,
            b"export const a = 1;\n",
        )
        .expect("hash blob");
        let hex = blob.to_string();
        fs::remove_file(root.join(".git/objects").join(&hex[..2]).join(&hex[2..]))
            .expect("remove blob");

        let error = analyze_payload(&commit_payload(&root, &cache, &commit.to_string()))
            .expect_err("missing blob must fail");
        assert_eq!(error.code(), "git_objects_missing");
        assert!(
            error.to_string().contains("fetch the base revision"),
            "{error}"
        );
    }

    #[test]
    fn commit_sources_read_only_requested_paths() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let files = fixture(&[
            ("package.json", r#"{"name":"sources-app"}"#),
            ("src/a.ts", "export const a = 1;\n"),
        ]);
        for (path, bytes) in &files {
            write(
                &root,
                path,
                std::str::from_utf8(bytes).expect("utf-8 fixture"),
            );
        }
        let odb = init_git(&root);
        let tree = write_git_tree(&odb, &files);
        let commit = write_git_commit(&odb, tree, None, "base");
        write(&root, "src/a.ts", "export const head = 2;\n");

        let sources = crate::git::read_sources(
            &root,
            &commit.to_string(),
            &["src/a.ts".to_string(), "missing.ts".to_string()],
        )
        .expect("commit sources");
        assert_eq!(
            sources.get("src/a.ts").map(String::as_str),
            Some("export const a = 1;\n")
        );
        assert!(!sources.contains_key("missing.ts"));

        let error =
            crate::git::read_sources(&root, &commit.to_string(), &["../outside.ts".to_string()])
                .expect_err("escaping path must fail");
        assert_eq!(error.code(), "protocol_error");
    }

    #[test]
    fn guard_reads_base_sources_from_the_commit_tree() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let cache = temp.path().join("cache");
        let files = fixture(&[
            (
                "package.json",
                r#"{"name":"guard-app","private":true,"main":"app/page.tsx"}"#,
            ),
            (
                "lib/format.ts",
                "export function oldPath() {\n  return 1;\n}\n\nexport function caller() {\n  return oldPath();\n}\n",
            ),
            (
                "app/page.tsx",
                "import { caller } from \"../lib/format\";\n\nexport default function Page() {\n  return caller();\n}\n",
            ),
        ]);
        for (path, bytes) in &files {
            write(
                &root,
                path,
                std::str::from_utf8(bytes).expect("utf-8 fixture"),
            );
        }
        let odb = init_git(&root);
        let tree = write_git_tree(&odb, &files);
        let commit = write_git_commit(&odb, tree, None, "base");
        let base =
            analyze_payload(&commit_payload(&root, &cache, &commit.to_string())).expect("base");

        write(
            &root,
            "lib/format.ts",
            "export function oldPath() {\n  if (false) {\n    return 1;\n  }\n}\n",
        );
        write(
            &root,
            "app/page.tsx",
            "export default function Page() {\n  return null;\n}\n",
        );
        let head = analyze_payload(&payload(&root, &cache)).expect("head");

        let request = shrike_protocol::Request {
            protocol_version: "1.0".to_string(),
            id: "req_guard_sources".to_string(),
            command: "guard".to_string(),
            payload: serde_json::json!({
                "baseRoot": root.to_string_lossy(),
                "headRoot": root.to_string_lossy(),
                "baseSnapshot": base.snapshot,
                "headSnapshot": head.snapshot,
                "gitCommit": commit.to_string(),
            }),
        };
        let crate::dispatch::DispatchResult::Json(value) =
            crate::dispatch::dispatch(&request).expect("guard")
        else {
            panic!("guard returns JSON");
        };
        let findings = value["findings"].as_array().expect("findings");
        assert_eq!(findings.len(), 1, "{value}");
        assert_eq!(findings[0]["details"]["symbol"], "lib/format.ts#oldPath");
        assert_eq!(findings[0]["details"]["headGuard"], "if (false) {");
    }
}
