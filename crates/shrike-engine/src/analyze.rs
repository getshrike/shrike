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
}
