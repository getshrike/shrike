use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use shrike_core::{
    EngineConfig, PROTOCOL_VERSION, SNAPSHOT_SCHEMA_VERSION, ShrikeResult, TOOL_VERSION,
};
use shrike_syntax::FileSummary;

use crate::payloads::CacheManifest;

// Cache-layout / analysis version. Bump it in the same change that alters any
// of: graph construction, entry detection (new/changed framework rules),
// module or import resolution, edge attribution, reachability/liveness,
// candidate classification, or serialized diagnostics. Pure refactors, docs,
// and host-only changes must NOT bump it. The tool version alone is not
// enough: a local rebuild at the same version must not reuse snapshots built
// by older logic. After a bump, clear `.shrike/cache/` locally. Reviewers:
// a changed graph-hash fixture without a version bump in the same PR is a
// blocker (a manual checklist item, deliberately not a git-diff gate).
const ANALYSIS_VERSION: &str = "105";

// Wire layout of one cached `FileSummary`. Change it when a `FileSummary`
// field changes shape without an analysis change (for example a pure serde
// attribute edit). Analysis changes bump `ANALYSIS_VERSION` instead.
const SUMMARY_FORMAT_VERSION: &str = "2";

/// Version of the on disk cache manifest.
pub(crate) const CACHE_MANIFEST_VERSION: u32 = 1;

/// Default cache directory for a repository root.
pub(crate) fn default_cache_dir(root: &Path) -> PathBuf {
    root.join(".shrike").join("cache")
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// In-memory Tier-0 shards for a long-lived process.
///
/// The postcard shards already make a second CLI invocation warm. A persistent
/// engine session (`serve`) also serves consecutive commands for the same
/// checkout, and rereading and decoding thousands of shards between those
/// commands is pure overhead. Entries are keyed by the cache directory and the
/// same content-addressed shard key, so a different checkout or cache root
/// cannot observe another session's summaries.
const MEMORY_SHARD_LIMIT: usize = 65_536;

fn memory_shards() -> &'static Mutex<BTreeMap<String, FileSummary>> {
    static SHARDS: OnceLock<Mutex<BTreeMap<String, FileSummary>>> = OnceLock::new();
    SHARDS.get_or_init(|| Mutex::new(BTreeMap::new()))
}

fn memory_key(directory: &Path, shard: &str) -> String {
    format!("{}\0{shard}", directory.display())
}

fn memory_take(directory: &Path, shard: &str) -> Option<FileSummary> {
    let key = memory_key(directory, shard);
    let shards = memory_shards().lock().ok()?;
    shards.get(&key).cloned()
}

fn memory_store(directory: &Path, shard: &str, summary: &FileSummary) {
    let Ok(mut shards) = memory_shards().lock() else {
        return;
    };
    if !shards.contains_key(&memory_key(directory, shard)) && shards.len() >= MEMORY_SHARD_LIMIT {
        // Bound a long-lived editor session. Eviction order is deterministic;
        // an evicted shard simply falls back to the disk cache.
        let keep_from = shards.len() / 4;
        let evicted: Vec<String> = shards.keys().take(keep_from).cloned().collect();
        for key in evicted {
            shards.remove(&key);
        }
    }
    shards.insert(memory_key(directory, shard), summary.clone());
}

/// Content-addressed per-file summary cache.
///
/// A shard is keyed by the analysis version, the summary wire version, the
/// source profile (extension), and the source content hash. The path is not
/// part of the key, so a rename or a second file with identical bytes hits the
/// same shard. `FileSummary` embeds its path in the file and its diagnostics,
/// so the cached copy is canonicalized to an empty path and relocated on load.
///
/// Shards are packed into one file per analysis version. Writing one file per
/// source file cost hundreds of milliseconds of temp-file and rename syscalls
/// on a cold run; a single pack is a few milliseconds and decodes once into an
/// in-memory index for the hydration pass.
const SUMMARY_PACK_MAGIC: &[u8] = b"shrike-summary-pack\0";
const SUMMARY_PACK_VERSION: u32 = 1;

pub(crate) struct SummaryCache {
    directory: PathBuf,
    pack_path: PathBuf,
    /// Decoded pack, loaded lazily so a whole-snapshot cache hit never reads it.
    pack: OnceLock<BTreeMap<String, Vec<u8>>>,
    /// Shards written during this run, flushed once after hydration.
    pending: Mutex<BTreeMap<String, Vec<u8>>>,
}

impl SummaryCache {
    pub(crate) fn new(cache_dir: &Path) -> Self {
        let directory = cache_dir.join(format!("v{ANALYSIS_VERSION}"));
        let pack_path = directory.join("summaries.pack");
        Self {
            directory,
            pack_path,
            pack: OnceLock::new(),
            pending: Mutex::new(BTreeMap::new()),
        }
    }

    pub(crate) fn load(&self, path: &str, content_hash: &str) -> Option<FileSummary> {
        let key = summary_cache_key(path, content_hash);
        if let Some(mut summary) = memory_take(&self.directory, &key) {
            relocate_summary(&mut summary, path);
            return Some(summary);
        }
        let bytes = self.pack().get(&key)?;
        let Ok(mut summary) = postcard::from_bytes::<FileSummary>(bytes) else {
            // A truncated or old shard must never poison a run. The miss path
            // rewrites the entry on the next flush.
            return None;
        };
        if summary.content_hash != content_hash {
            return None;
        }
        memory_store(&self.directory, &key, &summary);
        relocate_summary(&mut summary, path);
        Some(summary)
    }

    pub(crate) fn store(&self, path: &str, summary: &FileSummary) {
        let key = summary_cache_key(path, &summary.content_hash);
        let canonical = canonical_summary(summary);
        memory_store(&self.directory, &key, &canonical);
        let Ok(bytes) = postcard::to_stdvec(&canonical) else {
            return;
        };
        if let Ok(mut pending) = self.pending.lock() {
            pending.insert(key, bytes);
        }
    }

    /// Merge this run's misses into the pack once. A read-only checkout or a
    /// concurrent writer must not fail the analysis; cache writes are an
    /// optimization.
    pub(crate) fn flush(&self) {
        let Ok(mut pending) = self.pending.lock() else {
            return;
        };
        if pending.is_empty() {
            return;
        }
        let mut merged = self.pack().clone();
        merged.append(&mut pending);
        let Some(bytes) = encode_pack(&merged) else {
            return;
        };
        let _ = atomic_write(&self.pack_path, &bytes);
    }

    fn pack(&self) -> &BTreeMap<String, Vec<u8>> {
        self.pack.get_or_init(|| {
            let Ok(bytes) = fs::read(&self.pack_path) else {
                return BTreeMap::new();
            };
            decode_pack(&bytes).unwrap_or_default()
        })
    }
}

fn encode_pack(shards: &BTreeMap<String, Vec<u8>>) -> Option<Vec<u8>> {
    let body = postcard::to_stdvec(shards).ok()?;
    let mut output = Vec::with_capacity(SUMMARY_PACK_MAGIC.len() + 4 + body.len());
    output.extend_from_slice(SUMMARY_PACK_MAGIC);
    output.extend_from_slice(&SUMMARY_PACK_VERSION.to_le_bytes());
    output.extend_from_slice(&body);
    Some(output)
}

fn decode_pack(bytes: &[u8]) -> Option<BTreeMap<String, Vec<u8>>> {
    let header = SUMMARY_PACK_MAGIC.len() + 4;
    if bytes.len() < header || !bytes.starts_with(SUMMARY_PACK_MAGIC) {
        return None;
    }
    let version = u32::from_le_bytes(bytes[SUMMARY_PACK_MAGIC.len()..header].try_into().ok()?);
    if version != SUMMARY_PACK_VERSION {
        return None;
    }
    postcard::from_bytes(&bytes[header..]).ok()
}

fn summary_cache_key(path: &str, content_hash: &str) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(ANALYSIS_VERSION.as_bytes());
    hasher.update(b"\0");
    hasher.update(SUMMARY_FORMAT_VERSION.as_bytes());
    hasher.update(b"\0");
    hasher.update(parse_profile(path).as_bytes());
    hasher.update(b"\0");
    hasher.update(content_hash.as_bytes());
    hasher.finalize().to_hex().to_string()
}

/// The parser profile that must participate in the cache key. `parse_source`
/// chooses its parser and `module_kind` from the suffix, so identical bytes at
/// `.ts` and `.tsx` are not interchangeable.
fn parse_profile(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    for (suffix, profile) in [
        (".d.mts", "d.mts"),
        (".d.cts", "d.cts"),
        (".d.ts", "d.ts"),
        (".tsx", "tsx"),
        (".ts", "ts"),
        (".mts", "mts"),
        (".cts", "cts"),
        (".jsx", "jsx"),
        (".mjs", "mjs"),
        (".cjs", "cjs"),
        (".js", "js"),
        (".mdx", "mdx"),
        (".md", "md"),
        (".vue", "vue"),
        (".svelte", "svelte"),
        (".astro", "astro"),
        (".html", "html"),
    ] {
        if lower.ends_with(suffix) {
            return profile;
        }
    }
    "other"
}

fn canonical_summary(summary: &FileSummary) -> FileSummary {
    let mut cached = summary.clone();
    cached.path.clear();
    for diagnostic in &mut cached.diagnostics {
        if diagnostic.file.as_deref() == Some(summary.path.as_str()) {
            diagnostic.file = Some(String::new());
        }
    }
    cached
}

fn relocate_summary(summary: &mut FileSummary, path: &str) {
    let stored = std::mem::take(&mut summary.path);
    summary.path = path.to_string();
    for diagnostic in &mut summary.diagnostics {
        let current = diagnostic.file.as_deref();
        if current == Some("") || (!stored.is_empty() && current == Some(stored.as_str())) {
            diagnostic.file = Some(path.to_string());
        }
    }
}

pub(crate) fn load_manifest(path: &Path) -> CacheManifest {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<CacheManifest>(&bytes).ok())
        .filter(|manifest| manifest.version == CACHE_MANIFEST_VERSION)
        .unwrap_or(CacheManifest {
            version: CACHE_MANIFEST_VERSION,
            entries: BTreeMap::new(),
        })
}

pub(crate) fn snapshot_cache_key<'a>(
    config: &EngineConfig,
    resolver_hash: &str,
    entries: impl IntoIterator<Item = (&'a str, &'a str)>,
) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(ANALYSIS_VERSION.as_bytes());
    hasher.update(b"\0");
    hasher.update(TOOL_VERSION.as_bytes());
    hasher.update(b"\0");
    hasher.update(PROTOCOL_VERSION.as_bytes());
    hasher.update(b"\0");
    hasher.update(SNAPSHOT_SCHEMA_VERSION.as_bytes());
    hasher.update(b"\0");
    hasher.update(config.config_hash().as_bytes());
    hasher.update(b"\0");
    hasher.update(resolver_hash.as_bytes());
    hasher.update(b"\0");
    for (path, hash) in entries {
        hasher.update(path.as_bytes());
        hasher.update(b"\0");
        hasher.update(hash.as_bytes());
        hasher.update(b"\0");
    }
    format!("blake3:{}", hasher.finalize().to_hex())
}

/// Write already-serialized snapshot cache bytes. The binary codec is the only
/// producer; protocol JSON is serialized lazily only when a response needs it.
pub(crate) fn write_cache_bytes(path: &Path, bytes: &[u8]) -> ShrikeResult<()> {
    atomic_write(path, bytes)
}

pub(crate) fn write_manifest(path: &Path, manifest: &CacheManifest) -> ShrikeResult<()> {
    atomic_write(path, &serde_json::to_vec(manifest)?)
}

pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> ShrikeResult<()> {
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    fs::create_dir_all(parent)?;
    let unique = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temporary = parent.join(format!(
        ".{}.{}.{}.tmp",
        path.file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("cache"),
        std::process::id(),
        unique
    ));
    fs::write(&temporary, bytes)?;
    if let Err(error) = fs::rename(&temporary, path) {
        let _ = fs::remove_file(&temporary);
        return Err(error.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use shrike_syntax::parse_source;

    fn roundtrip_summary(path: &str, summary: &FileSummary) -> FileSummary {
        let bytes = postcard::to_stdvec(&canonical_summary(summary)).expect("serialize");
        let mut decoded: FileSummary = postcard::from_bytes(&bytes).expect("deserialize");
        relocate_summary(&mut decoded, path);
        assert_eq!(&decoded, summary, "{path}");
        decoded
    }

    fn roundtrip(path: &str, source: &str) -> FileSummary {
        roundtrip_summary(path, &parse_source(path, source))
    }

    #[test]
    fn postcard_roundtrips_file_summaries() {
        for (path, source) in [
            ("src/ok.ts", "export const a: number = 1;\n"),
            (
                "src/error.ts",
                "export const a: number = ;\nif (false) { console.log(a); }\n",
            ),
            (
                "src/directives.tsx",
                "\"use client\";\nexport const A = () => <div />;\n",
            ),
            ("src/component.vue", "<script>export const a = 1;</script>"),
            (
                "src/eval.ts",
                "export const value = eval(\"1\");\n\
                 export const runtime = \"edge\";\n",
            ),
        ] {
            roundtrip(path, source);
        }
    }

    #[test]
    fn postcard_roundtrips_tagged_records() {
        let summary = roundtrip(
            "app/page.tsx",
            "export const value = eval(\"1\");\nexport const runtime = \"edge\";\n",
        );
        assert!(
            summary
                .unknown
                .iter()
                .any(|unknown| matches!(unknown.scope, shrike_syntax::UnknownScope::File)),
            "{:?}",
            summary.unknown
        );
        assert!(!summary.exported_const_values.is_empty());
    }

    #[test]
    fn postcard_roundtrips_every_enum_variant() {
        use shrike_core::Span;
        use shrike_syntax::{
            ExportedConstValue, ExportedConstValueRecord, UnknownRecord, UnknownScope,
        };

        let mut summary = parse_source("app/page.tsx", "export const runtime = \"edge\";\n");
        summary.exported_const_values = [
            ("string", ExportedConstValue::String("x".to_string())),
            ("number", ExportedConstValue::Number("1".to_string())),
            ("boolean", ExportedConstValue::Boolean(true)),
            ("null", ExportedConstValue::Null),
            ("array", ExportedConstValue::Array),
            ("object", ExportedConstValue::Object),
            ("regexp", ExportedConstValue::RegExp),
        ]
        .into_iter()
        .map(|(name, value)| ExportedConstValueRecord {
            name: name.to_string(),
            value,
            span: Span::default(),
        })
        .collect();
        summary.unknown = vec![
            UnknownRecord {
                reason: "repo".to_string(),
                scope: UnknownScope::Repo,
                span: Span::default(),
            },
            UnknownRecord {
                reason: "package".to_string(),
                scope: UnknownScope::Package("pkg".to_string()),
                span: Span::default(),
            },
            UnknownRecord {
                reason: "module".to_string(),
                scope: UnknownScope::Module("module".to_string()),
                span: Span::default(),
            },
            UnknownRecord {
                reason: "file".to_string(),
                scope: UnknownScope::File,
                span: Span::default(),
            },
        ];
        roundtrip_summary("app/page.tsx", &summary);
    }

    #[test]
    fn parses_profiles_from_the_full_suffix() {
        assert_eq!(parse_profile("src/a.d.ts"), "d.ts");
        assert_eq!(parse_profile("src/a.d.mts"), "d.mts");
        assert_eq!(parse_profile("src/a.tsx"), "tsx");
        assert_eq!(parse_profile("src/a.mts"), "mts");
        assert_eq!(parse_profile("src/a.TS"), "ts");
        assert_eq!(parse_profile("src/a"), "other");
    }

    #[test]
    fn cache_keys_include_profile_and_content() {
        let ts = summary_cache_key("src/a.ts", "blake3:1");
        assert_eq!(ts, summary_cache_key("other/name.ts", "blake3:1"));
        assert_ne!(ts, summary_cache_key("src/a.tsx", "blake3:1"));
        assert_ne!(ts, summary_cache_key("src/a.ts", "blake3:2"));
    }

    #[test]
    fn relocates_cached_paths_and_diagnostics() {
        let summary = roundtrip("src/original.ts", "export const a: number = ;\n");
        assert_eq!(
            summary.diagnostics[0].file.as_deref(),
            Some("src/original.ts")
        );

        let cached = canonical_summary(&summary);
        assert!(cached.path.is_empty());
        assert_eq!(cached.diagnostics[0].file.as_deref(), Some(""));

        let mut loaded = cached;
        relocate_summary(&mut loaded, "src/moved.ts");
        assert_eq!(loaded.path, "src/moved.ts");
        assert_eq!(loaded.diagnostics[0].file.as_deref(), Some("src/moved.ts"));
    }
}
