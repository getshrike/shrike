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
    ANALYSIS_VERSION, CACHE_MANIFEST_VERSION, CachedResolverHash, CommitPointer, ResolverMetaEntry,
    SummaryCache, commit_pointer_path, default_cache_dir, load_cached_resolver_hash,
    load_commit_pointer, load_manifest, snapshot_cache_key, snapshot_cache_path, write_cache_bytes,
    write_cached_resolver_hash, write_commit_pointer, write_manifest,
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
    /// True when the caller asked for the candidate projection instead of the
    /// full graph. `delta` only needs candidate symbols and their files.
    pub(crate) lean: bool,
}

/// One working-tree analysis. A lean `scan` or `analyze` can reuse a complete
/// cached response instead of decoding the snapshot; other callers need the
/// graph itself.
pub(crate) enum Analysis {
    Analyzed(Box<Analyzed>),
    CachedLean {
        result: Vec<u8>,
    },
    /// A full `analyze` result body served verbatim from its sidecar. The
    /// snapshot is not decoded at all on this path.
    CachedFull {
        result: Vec<u8>,
    },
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
            lean: false,
        }
    }

    pub(crate) fn snapshot_json(&self) -> &str {
        self.snapshot_json
            .get_or_init(|| shrike_graph::snapshot_json(&self.snapshot))
    }
}

pub(crate) fn analyze_payload(payload: &AnalyzePayload) -> ShrikeResult<Analyzed> {
    match analyze_with_manifests(payload, false, None, false)? {
        Analysis::Analyzed(analyzed) => Ok(*analyzed),
        Analysis::CachedLean { .. } | Analysis::CachedFull { .. } => {
            unreachable!("sidecar caches are only requested by analyze/scan commands")
        }
    }
}

/// Which lean sidecar a request may serve from cache.
#[derive(Clone, Copy)]
enum LeanSidecar {
    /// The current-state report body produced by `scan`.
    Scan,
    /// The candidate-only body produced by `analyze`.
    Analyze,
}

impl LeanSidecar {
    fn path(self, cache_path: &Path) -> PathBuf {
        match self {
            Self::Scan => crate::snapshot::lean_sidecar_path(cache_path),
            Self::Analyze => crate::snapshot::analyze_lean_sidecar_path(cache_path),
        }
    }
}

/// Analyze for the `analyze` command. A full request may be served from the
/// full-result sidecar; `includeGraph: false` returns only the candidate
/// projection and may be served from the lean analyze sidecar.
pub(crate) fn analyze_command(payload: &AnalyzePayload) -> ShrikeResult<Analysis> {
    let lean = (!payload.include_graph).then_some(LeanSidecar::Analyze);
    analyze_with_manifests(payload, false, lean, payload.include_graph)
}

/// Analyze for `scan`, allowing a lean response to be served from its sidecar
/// cache. The snapshot is not decoded when the sidecar hits.
pub(crate) fn analyze_scan(payload: &AnalyzePayload, lean: bool) -> ShrikeResult<Analysis> {
    analyze_with_manifests(payload, true, lean.then_some(LeanSidecar::Scan), false)
}

fn mtime_ns(metadata: &fs::Metadata) -> u128 {
    metadata
        .modified()
        .ok()
        .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |value| value.as_nanos())
}

fn resolver_meta_entries(
    root: &Path,
    config: &shrike_core::EngineConfig,
    tsconfigs: &[String],
    manifests: &[String],
) -> Vec<ResolverMetaEntry> {
    let mut paths: Vec<&str> = Vec::with_capacity(tsconfigs.len() + manifests.len() + 2);
    paths.push("pnpm-workspace.yaml");
    paths.extend(tsconfigs.iter().map(String::as_str));
    paths.extend(manifests.iter().map(String::as_str));
    let custom = config
        .tsconfig
        .as_deref()
        .map(shrike_core::normalize_relative)
        .filter(|value| !value.is_empty());
    if let Some(ref custom_path) = custom {
        paths.push(custom_path.as_str());
    }
    paths.sort_unstable();
    paths.dedup();
    paths
        .par_iter()
        .filter_map(|&path| {
            let metadata = fs::metadata(root.join(path)).ok()?;
            Some(ResolverMetaEntry {
                path: path.to_string(),
                size: metadata.len(),
                mtime_ns: mtime_ns(&metadata),
            })
        })
        .collect()
}

fn hash_paths(files: &[String]) -> String {
    let mut hasher = blake3::Hasher::new();
    for path in files {
        hasher.update(path.as_bytes());
        hasher.update(b"\0");
    }
    format!("blake3:{}", hasher.finalize().to_hex())
}

fn analyze_with_manifests(
    payload: &AnalyzePayload,
    collect_manifests: bool,
    lean: Option<LeanSidecar>,
    full_sidecar: bool,
) -> ShrikeResult<Analysis> {
    if let Some(commit) = payload.git_commit.as_deref() {
        return analyze_commit(payload, commit, lean);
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
    let scanned_entries: Vec<(String, Option<ManifestEntry>, Option<String>, bool)> = files
        .par_iter()
        .map(|path| {
            let full = root.join(path);
            let Ok(metadata) = fs::metadata(&full) else {
                return (path.clone(), None, None, false);
            };
            let size = metadata.len();
            let modified_ns = mtime_ns(&metadata);
            if let Some(entry) = manifest.entries.get(path)
                && entry.size == size
                && entry.mtime_ns == modified_ns
            {
                return (path.clone(), Some(entry.clone()), None, false);
            }
            match fs::read_to_string(&full) {
                Ok(source) => {
                    let hash = hash_bytes(source.as_bytes());
                    (
                        path.clone(),
                        Some(ManifestEntry {
                            size,
                            mtime_ns: modified_ns,
                            hash,
                        }),
                        Some(source),
                        true,
                    )
                }
                Err(_) => (path.clone(), None, None, true),
            }
        })
        .collect();
    let mut manifest_dirty = false;
    for (path, entry, source, dirty) in scanned_entries {
        manifest_dirty |= dirty;
        if let Some(entry) = entry {
            entries.insert(path.clone(), entry);
        }
        if let Some(source) = source {
            sources.insert(path, source);
        }
    }
    // Framework config and package manifests that are not analyzed still change
    // entry detection and workspace gates. Check their `(size, mtime_ns)` in
    // parallel via the manifest cache before re-reading from disk.
    let cache_input_entries: Vec<(String, Option<ManifestEntry>, bool)> = cache_inputs
        .par_iter()
        .filter_map(|path| {
            if entries.contains_key(path) {
                return None;
            }
            let full = root.join(path);
            let metadata = fs::metadata(&full).ok()?;
            let size = metadata.len();
            let modified_ns = mtime_ns(&metadata);
            if let Some(entry) = manifest.entries.get(path)
                && entry.size == size
                && entry.mtime_ns == modified_ns
            {
                return Some((path.clone(), Some(entry.clone()), false));
            }
            let bytes = fs::read(&full).ok()?;
            Some((
                path.clone(),
                Some(ManifestEntry {
                    size,
                    mtime_ns: modified_ns,
                    hash: hash_bytes(&bytes),
                }),
                true,
            ))
        })
        .collect();
    for (path, entry, dirty) in cache_input_entries {
        manifest_dirty |= dirty;
        if let Some(entry) = entry {
            entries.insert(path, entry);
        }
    }
    if entries.len() != manifest.entries.len() {
        manifest_dirty = true;
    }

    let config_hash = payload.config.config_hash();
    let files_hash = hash_paths(&files);
    let resolver_meta = resolver_meta_entries(root, &payload.config, &tsconfigs, &manifests);
    let resolver_cache_path = cache_dir.join(format!("v{ANALYSIS_VERSION}")).join(format!(
        "resolver-{}.bin",
        shrike_core::short_hash(&config_hash)
    ));
    let mut prebuilt_resolver = None;
    let resolver_hash = if let Some(cached) = load_cached_resolver_hash(&resolver_cache_path)
        && cached.config_hash == config_hash
        && cached.files_hash == files_hash
        && cached.entries == resolver_meta
        && cached
            .probes
            .par_iter()
            .all(|entry| *entry == ResolverMetaEntry::probe(&entry.path))
    {
        cached.resolver_hash
    } else {
        let resolver = shrike_resolve::Resolver::new_discovered(
            root,
            &files,
            &payload.config,
            &tsconfigs,
            &manifests,
        );
        let hash = resolver.resolver_hash.clone();
        write_cached_resolver_hash(
            &resolver_cache_path,
            &CachedResolverHash {
                analysis_version: ANALYSIS_VERSION.to_string(),
                config_hash: config_hash.clone(),
                files_hash: files_hash.clone(),
                entries: resolver_meta.clone(),
                probes: resolver
                    .config_probes()
                    .iter()
                    .map(|path| ResolverMetaEntry::probe(path))
                    .collect(),
                resolver_hash: hash.clone(),
            },
        );
        prebuilt_resolver = Some(resolver);
        hash
    };

    let scanned = started.elapsed();
    let cache_key = snapshot_cache_key(
        &payload.config,
        &resolver_hash,
        entries
            .iter()
            .map(|(path, entry)| (path.as_str(), entry.hash.as_str())),
    );
    let cache_path = snapshot_cache_path(&cache_dir, &cache_key);
    if crate::snapshot::cache_path_is_intact(&cache_path) {
        crate::evict::touch(&cache_path);
        let cache_read = started.elapsed();
        if full_sidecar {
            let sidecar = crate::snapshot::result_sidecar_path(&cache_path);
            if let Ok(sidecar_bytes) = fs::read(&sidecar)
                && let Some(result) = crate::snapshot::decode_lean_result_owned(sidecar_bytes)
            {
                if manifest_dirty {
                    let _ = write_manifest(
                        &manifest_path,
                        &CacheManifest {
                            version: CACHE_MANIFEST_VERSION,
                            entries,
                        },
                    );
                }
                if timing {
                    eprintln!(
                        "shrike timing: discover={}ms scan={}ms cache_read={}ms cache_parse={}ms cache=hit-result snapshot_hit=true summary_hits=0 summary_misses=0 total={}ms",
                        discovered.as_millis(),
                        (scanned - discovered).as_millis(),
                        (cache_read - scanned).as_millis(),
                        started.elapsed().as_millis() - cache_read.as_millis(),
                        started.elapsed().as_millis()
                    );
                }
                return Ok(Analysis::CachedFull { result });
            }
        }
        if let Some(kind) = lean {
            let sidecar = kind.path(&cache_path);
            if let Ok(sidecar_bytes) = fs::read(&sidecar)
                && let Some(result) = crate::snapshot::decode_lean_result_owned(sidecar_bytes)
            {
                let cache_parsed = started.elapsed();
                if manifest_dirty {
                    let _ = write_manifest(
                        &manifest_path,
                        &CacheManifest {
                            version: CACHE_MANIFEST_VERSION,
                            entries,
                        },
                    );
                }
                if timing {
                    eprintln!(
                        "shrike timing: discover={}ms scan={}ms cache_read={}ms cache_parse={}ms cache=hit-lean snapshot_hit=true summary_hits=0 summary_misses=0 total={}ms",
                        discovered.as_millis(),
                        (scanned - discovered).as_millis(),
                        (cache_read - scanned).as_millis(),
                        (cache_parsed - cache_read).as_millis(),
                        started.elapsed().as_millis()
                    );
                }
                return Ok(Analysis::CachedLean { result });
            }
        }
        if let Ok(bytes) = fs::read(&cache_path)
            && crate::snapshot::cache_file_is_intact(&bytes)
            && let Some(snapshot) = crate::snapshot::decode(&bytes)
        {
            let cache_parsed = started.elapsed();
            if snapshot.schema_version == SNAPSHOT_SCHEMA_VERSION {
                if manifest_dirty {
                    let _ = write_manifest(
                        &manifest_path,
                        &CacheManifest {
                            version: CACHE_MANIFEST_VERSION,
                            entries,
                        },
                    );
                }
                let packages = if collect_manifests {
                    crate::manifests::discover_from_paths(root, &manifests)
                } else {
                    Vec::new()
                };
                let mut analyzed = Analyzed::new(
                    snapshot,
                    CacheStats {
                        snapshot_hit: true,
                        ..CacheStats::default()
                    },
                    packages,
                );
                analyzed.cache_path = Some(cache_path);
                analyzed.snapshot_key = Some(cache_key);
                analyzed.lean = matches!(lean, Some(LeanSidecar::Analyze));
                if timing {
                    eprintln!(
                        "shrike timing: discover={}ms scan={}ms cache_read={}ms cache_parse={}ms cache=hit snapshot_hit={} summary_hits={} summary_misses={} total={}ms",
                        discovered.as_millis(),
                        (scanned - discovered).as_millis(),
                        (cache_read - scanned).as_millis(),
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
    // Tier-1 cache: hydrate a summary per file by content hash. Only misses
    // read source and parse. The parallel map preserves the sorted file order.
    let mut hydrated: Vec<(FileSummary, bool)> = files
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
    if summary_misses > 0 {
        let encoded: Vec<([u8; 32], Vec<u8>)> = hydrated
            .par_iter_mut()
            .filter(|(_, hit)| !*hit)
            .filter_map(|(summary, _)| SummaryCache::encode_canonical(summary))
            .collect();
        summary_cache.store_batch(encoded);
        summary_cache.flush(
            entries
                .iter()
                .map(|(path, entry)| (path.as_str(), entry.hash.as_str())),
        );
    }
    let stored = started.elapsed();
    let summaries: Vec<FileSummary> = hydrated.into_iter().map(|(summary, _)| summary).collect();
    let resolver = prebuilt_resolver.unwrap_or_else(|| {
        shrike_resolve::Resolver::new_discovered(
            root,
            &files,
            &payload.config,
            &tsconfigs,
            &manifests,
        )
    });
    let packages = if collect_manifests {
        crate::manifests::discover_from_paths(root, &manifests)
    } else {
        Vec::new()
    };
    let snapshot = shrike_graph::build_snapshot_with_resolver(summaries, &payload.config, resolver);
    let built = started.elapsed();
    let mut analyzed = Analyzed::new(
        snapshot,
        CacheStats {
            snapshot_hit: false,
            summary_hits,
            summary_misses,
        },
        packages,
    );
    analyzed.cache_path = Some(cache_path.clone());
    analyzed.lean = matches!(lean, Some(LeanSidecar::Analyze));
    // Cache is an optimization. A read-only checkout still analyzes, but a
    // snapshot key is only advertised when the binary is actually readable.
    if let Ok(bytes) = crate::snapshot::encode(&analyzed.snapshot)
        && write_cache_bytes(&cache_path, &bytes).is_ok()
    {
        crate::evict::evict(&cache_dir, summary_cache.directory());
        analyzed.snapshot_key = Some(cache_key);
    }
    if manifest_dirty {
        let _ = write_manifest(
            &manifest_path,
            &CacheManifest {
                version: CACHE_MANIFEST_VERSION,
                entries,
            },
        );
    }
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

/// Answer a commit analysis from the whole-snapshot cache.
fn cached_commit_snapshot(
    cache_path: &Path,
    cache_key: &str,
    lean: Option<LeanSidecar>,
) -> Option<Analysis> {
    if !crate::snapshot::cache_path_is_intact(cache_path) {
        return None;
    }
    crate::evict::touch(cache_path);
    if let Some(kind) = lean
        && let Ok(sidecar_bytes) = fs::read(kind.path(cache_path))
        && let Some(result) = crate::snapshot::decode_lean_result_owned(sidecar_bytes)
    {
        return Some(Analysis::CachedLean { result });
    }
    let bytes = fs::read(cache_path).ok()?;
    let snapshot = crate::snapshot::decode(&bytes)
        .filter(|snapshot| snapshot.schema_version == SNAPSHOT_SCHEMA_VERSION)?;
    let stats = CacheStats {
        snapshot_hit: true,
        ..CacheStats::default()
    };
    let mut analyzed = Analyzed::new(snapshot, stats, Vec::new());
    analyzed.cache_path = Some(cache_path.to_path_buf());
    analyzed.snapshot_key = Some(cache_key.to_string());
    analyzed.lean = matches!(lean, Some(LeanSidecar::Analyze));
    Some(Analysis::Analyzed(Box::new(analyzed)))
}

/// Analyze a commit tree from the Git object database.
///
/// The working tree is never read: discovery, configuration, resolution, and
/// parsing all use the tree. Summary shards are shared with working-tree runs
/// by content, so a base analysis reuses every unchanged file.
fn analyze_commit(
    payload: &AnalyzePayload,
    commit: &str,
    lean: Option<LeanSidecar>,
) -> ShrikeResult<Analysis> {
    let timing = std::env::var_os(TIMING_ENV).is_some();
    let started = std::time::Instant::now();
    payload.config.validate().map_err(ShrikeError::Config)?;
    let root = Path::new(&payload.root);
    let cache_dir = payload
        .cache_dir
        .as_ref()
        .map_or_else(|| default_cache_dir(root), PathBuf::from);
    let located = crate::git::find_tree(root, commit)?;
    let pointer_path = located
        .content_id()
        .map(|tree_id| commit_pointer_path(&cache_dir, &payload.config, &tree_id));
    if let Some(cache_key) = pointer_path.as_deref().and_then(load_commit_pointer)
        && let Some(analysis) = cached_commit_snapshot(
            &snapshot_cache_path(&cache_dir, &cache_key),
            &cache_key,
            lean,
        )
    {
        if timing {
            eprintln!(
                "shrike timing: cache=hit-commit snapshot_hit=true summary_hits=0 summary_misses=0 commit={} total={}ms",
                located.commit,
                started.elapsed().as_millis()
            );
        }
        return Ok(analysis);
    }
    let git = located.read()?;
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
    // Hash the tree before hydrating summaries so a warm commit analysis can
    // answer from the whole-snapshot cache without decoding every file.
    let entries: Vec<(String, String)> = files
        .par_iter()
        .filter_map(|path| {
            let source = git.tree.read_text(path)?;
            Some((path.clone(), hash_bytes(source.as_bytes())))
        })
        .collect();
    // Manifests, workflows, and framework config decide entries without being
    // parsed. Two commits that differ only there must not share a snapshot.
    let inputs: BTreeMap<String, String> = discovery
        .cache_inputs
        .iter()
        .filter_map(|path| {
            let source = git.tree.read_text(path)?;
            Some((path.clone(), hash_bytes(source.as_bytes())))
        })
        .collect();
    let cache_key = snapshot_cache_key(
        &payload.config,
        &resolver.resolver_hash,
        entries
            .iter()
            .chain(std::iter::once(&("\0inputs".to_string(), String::new())))
            .map(|(path, hash)| (path.as_str(), hash.as_str()))
            .chain(
                inputs
                    .iter()
                    .map(|(path, hash)| (path.as_str(), hash.as_str())),
            ),
    );
    let cache_path = snapshot_cache_path(&cache_dir, &cache_key);
    let pointer = pointer_path.as_ref().map(|path| {
        // The tree id covers every probe under the root.
        let prefix = format!("{}/", resolver.root().to_string_lossy().replace('\\', "/"));
        let probes = resolver
            .config_probes()
            .iter()
            .filter(|path| !path.starts_with(&prefix))
            .map(|path| ResolverMetaEntry::probe(path))
            .collect();
        let pointer = CommitPointer {
            snapshot_key: cache_key.clone(),
            probes,
        };
        (path, pointer)
    });
    if let Some(analysis) = cached_commit_snapshot(&cache_path, &cache_key, lean) {
        if let Some((path, pointer)) = &pointer {
            write_commit_pointer(path, pointer);
        }
        if timing {
            eprintln!(
                "shrike timing: git_tree={}ms discover={}ms cache=hit-git-tree snapshot_hit=true summary_hits=0 summary_misses=0 commit={} tree={} files={} total={}ms",
                discovered_at.as_millis(),
                (classified_at - discovered_at).as_millis(),
                git.commit,
                git.tree_oid,
                files.len(),
                started.elapsed().as_millis()
            );
        }
        return Ok(analysis);
    }
    let hashes: BTreeMap<&str, &str> = entries
        .iter()
        .map(|(path, hash)| (path.as_str(), hash.as_str()))
        .collect();
    let summary_cache = SummaryCache::new(&cache_dir);
    let mut hydrated: Vec<(FileSummary, bool, String)> = files
        .par_iter()
        .filter_map(|path| {
            let hash = hashes.get(path.as_str())?;
            if let Some(summary) = summary_cache.load(path, hash) {
                return Some((summary, true, (*hash).to_string()));
            }
            let source = git.tree.read_text(path)?;
            Some((parse_source(path, source), false, (*hash).to_string()))
        })
        .collect();
    let hydrated_at = started.elapsed();
    let summary_hits = hydrated.iter().filter(|(_, hit, _)| *hit).count();
    let summary_misses = hydrated.len() - summary_hits;
    if summary_misses > 0 {
        let encoded: Vec<([u8; 32], Vec<u8>)> = hydrated
            .par_iter_mut()
            .filter(|(_, hit, _)| !*hit)
            .filter_map(|(summary, _, _)| SummaryCache::encode_canonical(summary))
            .collect();
        summary_cache.store_batch(encoded);
        summary_cache.flush(
            entries
                .iter()
                .map(|(path, hash)| (path.as_str(), hash.as_str())),
        );
    }
    let stored = started.elapsed();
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
    analyzed.lean = matches!(lean, Some(LeanSidecar::Analyze));
    if let Ok(bytes) = crate::snapshot::encode(&analyzed.snapshot)
        && write_cache_bytes(&cache_path, &bytes).is_ok()
    {
        crate::evict::evict(&cache_dir, summary_cache.directory());
        if let Some((path, pointer)) = &pointer {
            write_commit_pointer(path, pointer);
        }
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
    Ok(Analysis::Analyzed(Box::new(analyzed)))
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

    fn copy_case(source: &Path, dest: &Path) {
        fs::create_dir_all(dest).expect("create case directory");
        for item in fs::read_dir(source).expect("read corpus case") {
            let item = item.expect("read corpus entry");
            let name = item.file_name();
            if name == ".shrike" || name == "node_modules" {
                continue;
            }
            let path = item.path();
            let target = dest.join(&name);
            if path.is_dir() {
                copy_case(&path, &target);
            } else {
                fs::copy(&path, &target).expect("copy corpus file");
            }
        }
    }

    /// Append one trailing newline to every script or component file. The edit
    /// is semantics-preserving, so the incremental result must equal a cold
    /// analysis of the same tree.
    fn mutate_semantics_preserving(directory: &Path) -> usize {
        let mut changed = 0;
        for item in fs::read_dir(directory).expect("read mutated case") {
            let item = item.expect("read mutated entry");
            let path = item.path();
            if path.is_dir() {
                changed += mutate_semantics_preserving(&path);
                continue;
            }
            let source = matches!(
                path.extension().and_then(|value| value.to_str()),
                Some(
                    "ts" | "tsx"
                        | "js"
                        | "jsx"
                        | "mjs"
                        | "cjs"
                        | "vue"
                        | "svelte"
                        | "astro"
                        | "mdx"
                )
            );
            if !source {
                continue;
            }
            let source = fs::read_to_string(&path).expect("read source");
            fs::write(&path, format!("{source}\n")).expect("append newline");
            changed += 1;
        }
        changed
    }

    #[test]
    fn corpus_semantics_preserving_edits_match_a_cold_analysis() {
        let corpus =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/must-not-report/cases");
        let entries: Vec<String> = fs::read_dir(&corpus)
            .expect("read corpus")
            .filter_map(|item| item.ok())
            .filter(|item| item.path().is_dir())
            .filter_map(|item| item.file_name().to_str().map(str::to_string))
            .collect();
        let mut ids = entries;
        ids.sort();
        // A deterministic sample keeps the test quick while covering every
        // documentation root, framework fixture, and graph shape family.
        ids.dedup();
        let sample: Vec<&String> = ids
            .iter()
            .enumerate()
            .filter(|(index, _)| index % 25 == 0)
            .map(|(_, id)| id)
            .collect();
        assert!(sample.len() >= 10, "sample: {sample:?}");
        let temp = tempdir().expect("tempdir");
        for (index, id) in sample.iter().enumerate() {
            let root = temp.path().join(format!("case-{index}"));
            copy_case(&corpus.join(id), &root);
            let cache = temp.path().join(format!("cache-{index}"));
            analyze_payload(&payload(&root, &cache)).expect("cold analysis");
            let changed = mutate_semantics_preserving(&root);
            assert!(changed > 0, "{id}: no source file to mutate");
            remove_snapshots(&cache);
            let incremental =
                analyze_payload(&payload(&root, &cache)).expect("incremental analysis");
            let analyzed_files = incremental.stats.summary_hits + incremental.stats.summary_misses;
            if changed < analyzed_files {
                assert!(
                    incremental.stats.summary_hits > 0,
                    "{id}: no summary reused ({changed} of {analyzed_files} files changed)"
                );
            }
            let fresh_cache = temp.path().join(format!("fresh-{index}"));
            let fresh = analyze_payload(&payload(&root, &fresh_cache)).expect("fresh analysis");
            assert_eq!(
                incremental.snapshot_json(),
                fresh.snapshot_json(),
                "{id}: incremental analysis differs from cold"
            );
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
    fn files_with_dynamic_imports_are_served_from_the_summary_cache() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let cache = temp.path().join("cache");
        write(&root, "package.json", r#"{"name":"dynamic-cache-app"}"#);
        write(
            &root,
            "src/page.ts",
            "export const load = () => import(\"./view\");\n",
        );
        write(
            &root,
            "src/locale.ts",
            "export const locale = (name: string) => import(`./locales/${name}.ts`);\n",
        );
        write(&root, "src/locales/en.ts", "export default {};\n");
        write(&root, "src/view.ts", "export const view = 1;\n");
        write(
            &root,
            "src/legacy.js",
            "module.exports = require(\"./view\");\n",
        );

        let cold = analyze_payload(&payload(&root, &cache)).expect("cold analysis");
        assert_eq!(cold.stats.summary_misses, 5);
        write(&root, "src/view.ts", "export const view = 2;\n");
        let edited = analyze_payload(&payload(&root, &cache)).expect("edited analysis");
        assert_eq!(
            edited.stats.summary_misses, 1,
            "only the edited file parses"
        );
        assert_eq!(edited.stats.summary_hits, 4);
        assert_eq!(edited.snapshot.candidates, cold.snapshot.candidates);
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

    /// Every file that can change the answer must change the cache key. Each
    /// case adds, edits, and removes one input that is not a parsed module.
    #[test]
    fn a_warm_cache_never_hides_an_auxiliary_input_change() {
        type Case<'a> = (&'a str, &'a [(&'a str, &'a str)], &'a str, &'a str);
        let cases: [Case<'_>; 6] = [
            (
                "workflow script",
                &[("scripts/report.mjs", "export const report = 1;\n")],
                ".github/workflows/nightly.yml",
                "jobs:\n  a:\n    steps:\n      - run: node scripts/report.mjs\n",
            ),
            (
                "action metadata",
                &[("src/main.ts", "export const main = 1;\n")],
                "action.yml",
                "runs:\n  using: node24\n  main: dist/main.js\n",
            ),
            (
                "vercel functions",
                &[("api/hello.ts", "export default function handler() {}\n")],
                "vercel.json",
                "{}\n",
            ),
            (
                "expo plugin",
                &[(
                    "plugins/with-icon.js",
                    "module.exports = (config) => config;\n",
                )],
                "app.json",
                "{\"expo\":{\"plugins\":[\"./plugins/with-icon.js\"]}}\n",
            ),
            (
                "tsconfig base",
                &[
                    ("tsconfig.json", "{\"extends\":\"./config/paths\"}\n"),
                    (
                        "src/index.ts",
                        "import { a } from \"@lib/a\";\nconsole.log(a);\n",
                    ),
                    ("lib/a.ts", "export const a = 1;\n"),
                ],
                "config/paths.json",
                "{\"compilerOptions\":{\"paths\":{\"@lib/*\":[\"../lib/*\"]}}}\n",
            ),
            (
                "installed tsconfig base",
                &[
                    (
                        "tsconfig.json",
                        "{\"extends\":\"base-config/tsconfig.json\"}\n",
                    ),
                    (
                        "src/index.ts",
                        "import { a } from \"@lib/a\";\nconsole.log(a);\n",
                    ),
                    ("lib/a.ts", "export const a = 1;\n"),
                ],
                "node_modules/base-config/tsconfig.json",
                "{\"compilerOptions\":{\"paths\":{\"@lib/*\":[\"../../lib/*\"]}}}\n",
            ),
        ];
        for (name, files, input, text) in cases {
            let temp = tempdir().expect("tempdir");
            let root = temp.path().join("repo");
            let cache = temp.path().join("cache");
            write(&root, "package.json", r#"{"name":"inputs","private":true}"#);
            for (path, source) in files {
                write(&root, path, source);
            }
            let fresh = |label: &str| {
                let cold = temp.path().join(format!("cold-{label}"));
                analyze_payload(&payload(&root, &cold))
                    .expect("cold analysis")
                    .snapshot_json()
                    .to_string()
            };
            let warm = || {
                analyze_payload(&payload(&root, &cache))
                    .expect("warm analysis")
                    .snapshot_json()
                    .to_string()
            };
            let absent = warm();
            write(&root, input, text);
            let added = warm();
            assert_eq!(added, fresh("added"), "{name}: added");
            assert_ne!(absent, added, "{name}: the input must matter");
            write(&root, input, "{}\n");
            assert_eq!(warm(), fresh("edited"), "{name}: edited");
            fs::remove_file(root.join(input)).expect("remove input");
            assert_eq!(warm(), fresh("removed"), "{name}: removed");
        }
    }

    #[test]
    fn commits_that_differ_only_in_a_manifest_do_not_share_a_snapshot() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let cache = temp.path().join("cache");
        let page = (
            "app/page.tsx",
            "export default function Page() { return null; }\n",
        );
        write(&root, "README.md", "root\n");
        let odb = init_git(&root);
        let plain = write_git_tree(
            &odb,
            &fixture(&[("package.json", r#"{"name":"app"}"#), page]),
        );
        let next = write_git_tree(
            &odb,
            &fixture(&[
                (
                    "package.json",
                    r#"{"name":"app","dependencies":{"next":"16.0.0"}}"#,
                ),
                page,
            ]),
        );
        let plain = write_git_commit(&odb, plain, None, "plain");
        let next = write_git_commit(&odb, next, Some(plain), "next");
        let before = analyze_payload(&commit_payload(&root, &cache, &plain.to_string()))
            .expect("commit without next");
        let after = analyze_payload(&commit_payload(&root, &cache, &next.to_string()))
            .expect("commit with next");
        assert!(!after.stats.snapshot_hit);
        assert_ne!(before.snapshot.entries.len(), after.snapshot.entries.len());
    }

    #[test]
    fn commit_analysis_hits_the_whole_snapshot_cache() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let cache = temp.path().join("cache");
        let files = fixture(&[
            ("package.json", r#"{"name":"cached-commit"}"#),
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
        let payload = commit_payload(&root, &cache, &commit.to_string());

        let cold = analyze_payload(&payload).expect("cold commit analysis");
        assert!(!cold.stats.snapshot_hit);
        assert!(cold.snapshot_key.is_some());

        let warm = analyze_payload(&payload).expect("warm commit analysis");
        assert!(
            warm.stats.snapshot_hit,
            "a repeated commit analysis rebuilt the graph"
        );
        assert_eq!(warm.stats.summary_hits, 0);
        assert_eq!(warm.stats.summary_misses, 0);
        assert_eq!(warm.snapshot_key, cold.snapshot_key);
        assert_eq!(warm.snapshot_json(), cold.snapshot_json());
    }

    /// A warm commit analysis reads the commit and its tree id, not the blobs.
    /// The blobs are deleted here, so any read of one fails the analysis.
    #[test]
    fn a_warm_commit_analysis_reads_no_blob() {
        use gix_object::Write as _;

        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let cache = temp.path().join("cache");
        let files = fixture(&[
            ("package.json", r#"{"name":"pointer","main":"src/a.ts"}"#),
            ("src/a.ts", "export const a = 1;\n"),
            ("src/b.ts", "export const b = 1;\n"),
        ]);
        let odb = init_git(&root);
        let tree = write_git_tree(&odb, &files);
        let first = write_git_commit(&odb, tree, None, "first");
        let same_tree = write_git_commit(&odb, tree, Some(first), "same tree");
        let payload = commit_payload(&root, &cache, &first.to_string());
        let cold = analyze_payload(&payload).expect("cold commit analysis");
        assert!(!cold.stats.snapshot_hit);

        for bytes in files.values() {
            let blob = odb
                .write_buf(gix_object::Kind::Blob, bytes)
                .expect("blob id");
            let hex = blob.to_hex().to_string();
            let path = root.join(".git/objects").join(&hex[..2]).join(&hex[2..]);
            fs::remove_file(path).expect("remove blob");
        }
        for commit in [first, same_tree] {
            let warm = analyze_payload(&commit_payload(&root, &cache, &commit.to_string()))
                .expect("warm commit analysis");
            assert!(warm.stats.snapshot_hit);
            assert_eq!(warm.snapshot_json(), cold.snapshot_json());
            assert_eq!(warm.snapshot_key, cold.snapshot_key);
        }
        remove_snapshots(&cache);
        analyze_payload(&payload).expect_err("a removed snapshot needs the blobs again");
    }

    /// A tsconfig base above the analysis root is not part of the tree.
    #[test]
    fn a_commit_pointer_follows_a_config_above_the_root() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let cache = temp.path().join("cache");
        write(
            temp.path(),
            "base.json",
            r#"{"compilerOptions":{"paths":{"@lib/*":["./repo/one/*"]}}}"#,
        );
        let files = fixture(&[
            ("package.json", r#"{"name":"above","main":"src/main.ts"}"#),
            ("tsconfig.json", r#"{"extends":"../base.json"}"#),
            (
                "src/main.ts",
                "import { value } from \"@lib/value\";\nvalue;\n",
            ),
            ("one/value.ts", "export const value = 1;\n"),
            ("two/value.ts", "export const value = 2;\n"),
        ]);
        let odb = init_git(&root);
        let tree = write_git_tree(&odb, &files);
        let commit = write_git_commit(&odb, tree, None, "base");
        let payload = commit_payload(&root, &cache, &commit.to_string());
        let first = analyze_payload(&payload).expect("first analysis");
        assert!(analyze_payload(&payload).expect("warm").stats.snapshot_hit);

        write(
            temp.path(),
            "base.json",
            r#"{"compilerOptions":{"paths":{"@lib/*":["./repo/two/*"]},"strict":true}}"#,
        );
        let second = analyze_payload(&payload).expect("analysis after the base changed");
        assert!(!second.stats.snapshot_hit);
        assert_ne!(first.snapshot_json(), second.snapshot_json());
    }

    #[test]
    fn commit_analysis_honors_the_lean_projection() {
        let temp = tempdir().expect("tempdir");
        let root = temp.path().join("repo");
        let cache = temp.path().join("cache");
        let files = fixture(&[
            (
                "package.json",
                r#"{"name":"lean-commit-app","main":"src/main.ts"}"#,
            ),
            (
                "src/main.ts",
                "import { live } from \"./a\";\nexport const main = live;\n",
            ),
            (
                "src/a.ts",
                "export const live = 1;\nexport const dead = 2;\n",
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
        let mut payload = commit_payload(&root, &cache, &commit.to_string());
        payload.include_graph = false;

        let lean = analyze_command(&payload).expect("lean commit analysis");
        let analyzed = match lean {
            Analysis::Analyzed(analyzed) => analyzed,
            _ => panic!("a cold lean commit analysis must return the snapshot"),
        };
        assert!(analyzed.lean, "the response must use the lean projection");
        assert!(
            analyzed.snapshot_key.is_some(),
            "delta needs a handle for the commit snapshot"
        );
        assert!(
            analyzed
                .snapshot
                .candidates
                .iter()
                .any(|candidate| candidate == "src/a.ts#dead"),
            "{:?}",
            analyzed.snapshot.candidates
        );

        let full = analyze_payload(&commit_payload(&root, &cache, &commit.to_string()))
            .expect("full commit analysis");
        assert!(!full.lean);
        assert!(
            full.snapshot
                .candidates
                .iter()
                .any(|candidate| candidate == "src/a.ts#dead")
        );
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
