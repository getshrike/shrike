use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::UNIX_EPOCH;

use rayon::prelude::*;
use shrike_core::{SNAPSHOT_SCHEMA_VERSION, ShrikeError, ShrikeResult, TIMING_ENV, hash_bytes};
use shrike_syntax::{FileSummary, parse_source};

use crate::cache::{
    CACHE_MANIFEST_VERSION, SummaryCache, default_cache_dir, load_manifest, snapshot_cache_key,
    write_cache_bytes, write_manifest,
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

/// A built snapshot plus its canonical JSON. The JSON is produced on demand so
/// a lean `scan` response never pays for serializing a repository-sized graph;
/// callers that need the full snapshot (or the JSON cache) request it once.
#[derive(Debug)]
pub(crate) struct Analyzed {
    pub(crate) snapshot: shrike_graph::GraphSnapshot,
    snapshot_json: OnceLock<String>,
    pub(crate) stats: CacheStats,
    /// Parsed workspace manifests for host dependency analysis. Empty unless
    /// the caller asked for them; `scan` needs them inside the response and
    /// must not walk the repository a second time.
    pub(crate) manifests: Vec<crate::manifests::PackageManifest>,
    /// Binary snapshot cache path for this analysis, when one exists. `scan`
    /// uses it to store and find the lean result sidecar; `delta` uses the key
    /// to reload the snapshot without piping repository-sized JSON.
    pub(crate) cache_path: Option<PathBuf>,
    /// Cache key of the persisted binary snapshot. Present only when the cache
    /// file was read successfully or written during this analysis, so a host
    /// can reference it from a later `delta` request.
    pub(crate) snapshot_key: Option<String>,
}

/// One working-tree analysis. A lean `scan` can reuse a complete cached
/// response instead of decoding the snapshot; every other caller needs the
/// graph itself.
pub(crate) enum Analysis {
    Analyzed(Box<Analyzed>),
    CachedLean { result: Vec<u8> },
}

impl Analyzed {
    fn new(
        snapshot: shrike_graph::GraphSnapshot,
        stats: CacheStats,
        manifests: Vec<crate::manifests::PackageManifest>,
    ) -> Self {
        Self {
            snapshot,
            snapshot_json: OnceLock::new(),
            stats,
            manifests,
            cache_path: None,
            snapshot_key: None,
        }
    }

    pub(crate) fn snapshot_json(&self) -> &str {
        self.snapshot_json
            .get_or_init(|| shrike_graph::snapshot_json(&self.snapshot))
    }
}

pub(crate) fn analyze_payload(payload: &AnalyzePayload) -> ShrikeResult<Analyzed> {
    match analyze_with_manifests(payload, false, false)? {
        Analysis::Analyzed(analyzed) => Ok(*analyzed),
        Analysis::CachedLean { .. } => unreachable!("lean cache is only requested by scan"),
    }
}

/// Analyze for `scan`, allowing a lean response to be served from its sidecar
/// cache. The snapshot is not decoded when the sidecar hits.
pub(crate) fn analyze_scan(payload: &AnalyzePayload, lean: bool) -> ShrikeResult<Analysis> {
    analyze_with_manifests(payload, true, lean)
}

fn analyze_with_manifests(
    payload: &AnalyzePayload,
    collect_manifests: bool,
    lean: bool,
) -> ShrikeResult<Analysis> {
    if let Some(commit) = payload.git_commit.as_deref() {
        return analyze_commit(payload, commit)
            .map(|analyzed| Analysis::Analyzed(Box::new(analyzed)));
    }
    let timing = std::env::var_os(TIMING_ENV).is_some();
    let started = std::time::Instant::now();
    payload.config.validate().map_err(ShrikeError::Config)?;
    let root = Path::new(&payload.root);
    let shrike_graph::Discovery {
        files,
        cache_inputs,
        tsconfigs,
        manifests,
    } = shrike_graph::discover(root, &payload.config);
    let resolver = shrike_resolve::Resolver::new_discovered(
        root,
        &files,
        &payload.config,
        &tsconfigs,
        &manifests,
    );
    // The walk already found every manifest. Parsing the bounded subset here
    // keeps the host from walking the repository again for dependency
    // analysis, and only `scan` asks for it.
    let packages = if collect_manifests {
        crate::manifests::discover_from_paths(root, &manifests)
    } else {
        Vec::new()
    };
    let mut packages = Some(packages);
    let discovered = started.elapsed();
    let cache_dir = payload
        .cache_dir
        .as_ref()
        .map_or_else(|| default_cache_dir(root), PathBuf::from);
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
    let cache_key = snapshot_cache_key(
        &payload.config,
        &resolver.resolver_hash,
        entries
            .iter()
            .map(|(path, entry)| (path.as_str(), entry.hash.as_str())),
    );
    let cache_path = cache_dir
        .join("snapshots")
        .join(format!("{}.bin", cache_key.trim_start_matches("blake3:")));
    if let Ok(bytes) = fs::read(&cache_path) {
        let cache_read = started.elapsed();
        // A lean sidecar is only trusted while the binary snapshot for the same
        // key is complete. A corrupt or truncated snapshot forces a rebuild,
        // which also rewrites the sidecar.
        if crate::snapshot::cache_file_is_intact(&bytes) {
            if lean {
                let sidecar = crate::snapshot::lean_sidecar_path(&cache_path);
                if let Ok(sidecar_bytes) = fs::read(&sidecar)
                    && let Some(result) = crate::snapshot::decode_lean_result(&sidecar_bytes)
                {
                    let cache_parsed = started.elapsed();
                    let _ = write_manifest(
                        &manifest_path,
                        &CacheManifest {
                            version: CACHE_MANIFEST_VERSION,
                            entries,
                        },
                    );
                    if timing {
                        eprintln!(
                            "shrike timing: discover={}ms scan={}ms cache_read={}ms cache_parse={}ms cache=hit-lean snapshot_hit=true summary_hits=0 summary_misses=0 total={}ms",
                            discovered.as_millis(),
                            (scanned - discovered).as_millis(),
                            (cache_read - discovered).as_millis(),
                            (cache_parsed - cache_read).as_millis(),
                            started.elapsed().as_millis()
                        );
                    }
                    return Ok(Analysis::CachedLean { result });
                }
            }
            if let Some(snapshot) = crate::snapshot::decode(&bytes) {
                let cache_parsed = started.elapsed();
                if snapshot.schema_version == SNAPSHOT_SCHEMA_VERSION {
                    let _ = write_manifest(
                        &manifest_path,
                        &CacheManifest {
                            version: CACHE_MANIFEST_VERSION,
                            entries,
                        },
                    );
                    let mut analyzed = Analyzed::new(
                        snapshot,
                        CacheStats {
                            snapshot_hit: true,
                            ..CacheStats::default()
                        },
                        packages.take().unwrap_or_default(),
                    );
                    analyzed.cache_path = Some(cache_path);
                    analyzed.snapshot_key = Some(cache_key);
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
                    return Ok(Analysis::Analyzed(Box::new(analyzed)));
                }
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
    summary_cache.flush();
    let stored = started.elapsed();
    let summaries: Vec<FileSummary> = hydrated.into_iter().map(|(summary, _)| summary).collect();
    let snapshot = shrike_graph::build_snapshot_with_resolver(summaries, &payload.config, resolver);
    let built = started.elapsed();
    let mut analyzed = Analyzed::new(
        snapshot,
        CacheStats {
            snapshot_hit: false,
            summary_hits,
            summary_misses,
        },
        packages.take().unwrap_or_default(),
    );
    analyzed.cache_path = Some(cache_path.clone());
    // Cache is an optimization. A read-only checkout still analyzes, but a
    // snapshot key is only advertised when the binary is actually readable.
    if let Ok(bytes) = crate::snapshot::encode(&analyzed.snapshot)
        && write_cache_bytes(&cache_path, &bytes).is_ok()
    {
        analyzed.snapshot_key = Some(cache_key);
    }
    let _ = write_manifest(
        &manifest_path,
        &CacheManifest {
            version: CACHE_MANIFEST_VERSION,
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
    Ok(Analysis::Analyzed(Box::new(analyzed)))
}

/// Analyze a commit tree from the Git object database.
///
/// The working tree is never read: discovery, configuration, resolution, and
/// parsing all use the tree. Summary shards are shared with working-tree runs
/// by content, so a base analysis reuses every unchanged file.
fn analyze_commit(payload: &AnalyzePayload, commit: &str) -> ShrikeResult<Analyzed> {
    let timing = std::env::var_os(TIMING_ENV).is_some();
    let started = std::time::Instant::now();
    payload.config.validate().map_err(ShrikeError::Config)?;
    let root = Path::new(&payload.root);
    let git = crate::git::read_tree(root, commit)?;
    let discovered_at = started.elapsed();
    let discovery = shrike_graph::discover_tree(&git.tree, &payload.config);
    let files = &discovery.files;
    let classified_at = started.elapsed();
    let resolver = shrike_resolve::Resolver::new_in_tree_discovered(
        root,
        files,
        &payload.config,
        std::sync::Arc::clone(&git.tree),
        &discovery.tsconfigs,
        &discovery.manifests,
    );
    let cache_dir = payload
        .cache_dir
        .as_ref()
        .map_or_else(|| default_cache_dir(root), PathBuf::from);
    let summary_cache = SummaryCache::new(&cache_dir);
    let hydrated: Vec<(FileSummary, bool, String)> = files
        .par_iter()
        .filter_map(|path| {
            let source = git.tree.read_text(path)?;
            let hash = hash_bytes(source.as_bytes());
            if let Some(summary) = summary_cache.load(path, &hash) {
                return Some((summary, true, hash));
            }
            Some((parse_source(path, source), false, hash))
        })
        .collect();
    let hydrated_at = started.elapsed();
    let summary_hits = hydrated.iter().filter(|(_, hit, _)| *hit).count();
    let summary_misses = hydrated.len() - summary_hits;
    hydrated
        .par_iter()
        .filter(|(_, hit, _)| !hit)
        .for_each(|(summary, _, _)| summary_cache.store(&summary.path, summary));
    summary_cache.flush();
    let stored = started.elapsed();
    let cache_key = snapshot_cache_key(
        &payload.config,
        &resolver.resolver_hash,
        hydrated
            .iter()
            .map(|(summary, _, hash)| (summary.path.as_str(), hash.as_str())),
    );
    let cache_path = cache_dir
        .join("snapshots")
        .join(format!("{}.bin", cache_key.trim_start_matches("blake3:")));
    let summaries: Vec<FileSummary> = hydrated
        .into_iter()
        .map(|(summary, _, _)| summary)
        .collect();
    let snapshot = shrike_graph::build_snapshot_with_resolver(summaries, &payload.config, resolver);
    let built = started.elapsed();
    let mut analyzed = Analyzed::new(
        snapshot,
        CacheStats {
            snapshot_hit: false,
            summary_hits,
            summary_misses,
        },
        Vec::new(),
    );
    analyzed.cache_path = Some(cache_path.clone());
    if let Ok(bytes) = crate::snapshot::encode(&analyzed.snapshot)
        && write_cache_bytes(&cache_path, &bytes).is_ok()
    {
        analyzed.snapshot_key = Some(cache_key);
    }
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
            include_graph: true,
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
        assert_eq!(warm.snapshot_json(), cold.snapshot_json());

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
        assert_eq!(incremental.snapshot_json(), fresh.snapshot_json());

        // The whole-snapshot cache still short-circuits an unchanged run.
        let repeat = analyze_payload(&payload(&root, &cache)).expect("repeat analysis");
        assert!(repeat.stats.snapshot_hit);
        assert_eq!(repeat.snapshot_json(), fresh.snapshot_json());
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
        assert_eq!(warm.snapshot_json(), cold.snapshot_json());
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
        assert!(warm.snapshot_json().contains("src/moved.ts"));
        assert!(!warm.snapshot_json().contains("src/original.ts"));

        let cold_cache = temp.path().join("cold-cache");
        let fresh = analyze_payload(&payload(&root, &cold_cache)).expect("fresh analysis");
        assert_eq!(warm.snapshot_json(), fresh.snapshot_json());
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
        assert_eq!(historical.snapshot_json(), clean.snapshot_json());
        assert_eq!(historical.stats.summary_misses, 0);
        assert_eq!(historical.stats.summary_hits, clean.stats.summary_misses);

        // Uncommitted edits, a rename, and an untracked file must not leak
        // into the historical snapshot.
        write(&root, "src/a.ts", "export const edited = 2;\n");
        fs::remove_file(root.join("src/b.ts")).expect("remove committed file");
        write(&root, "src/untracked.ts", "export const extra = 3;\n");
        let again = analyze_payload(&commit_payload(&root, &cache, &commit.to_string()))
            .expect("commit analysis after edits");
        assert_eq!(again.snapshot_json(), clean.snapshot_json());
        assert!(again.snapshot_json().contains("src/b.ts"));
        assert!(!again.snapshot_json().contains("src/untracked.ts"));
        assert!(!again.snapshot_json().contains("edited"));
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
        assert_eq!(historical.snapshot_json(), clean.snapshot_json());
        assert!(historical.snapshot_json().contains("src/a.ts"));
        assert!(!historical.snapshot_json().contains("apps/api"));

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
        assert_eq!(historical.snapshot_json(), clean.snapshot_json());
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

        let request = shrike_protocol::Request::new(
            "req_guard_sources",
            "guard",
            serde_json::json!({
                "baseRoot": root.to_string_lossy(),
                "headRoot": root.to_string_lossy(),
                "baseSnapshot": base.snapshot,
                "headSnapshot": head.snapshot,
                "gitCommit": commit.to_string(),
            }),
        );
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
