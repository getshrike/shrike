use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use shrike_core::{
    EngineConfig, FastMap, PROTOCOL_VERSION, SNAPSHOT_SCHEMA_VERSION, ShrikeResult, TOOL_VERSION,
    fast_map,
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
pub(crate) const ANALYSIS_VERSION: &str = "137";

// Wire layout of one cached `FileSummary`. Change it when a `FileSummary`
// field changes shape without an analysis change (for example a pure serde
// attribute edit). Analysis changes bump `ANALYSIS_VERSION` instead.
const SUMMARY_FORMAT_VERSION: &str = "3";

/// Version of the on disk cache manifest.
pub(crate) const CACHE_MANIFEST_VERSION: u32 = 1;

/// Default cache directory for a repository root.
pub(crate) fn default_cache_dir(root: &Path) -> PathBuf {
    root.join(".shrike").join("cache")
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

const MEMORY_SHARD_LIMIT: usize = 65_536;

/// How many versions of every file the summary pack may hold before it is
/// reduced to the current ones. The slack keeps small repositories from
/// rewriting history on every edit.
const PACK_GENERATIONS: usize = 4;
const PACK_SLACK: usize = 1024;

fn dir_fingerprint(directory: &Path) -> u64 {
    let mut hasher = blake3::Hasher::new();
    hasher.update(directory.as_os_str().as_encoded_bytes());
    let digest = hasher.finalize();
    u64::from_le_bytes(digest.as_bytes()[..8].try_into().unwrap_or([0; 8]))
}

type MemoryShardMap = FastMap<(u64, [u8; 32]), Arc<[u8]>>;
type PendingShards = Vec<([u8; 32], Arc<[u8]>)>;

fn memory_shards() -> &'static Mutex<MemoryShardMap> {
    static SHARDS: OnceLock<Mutex<MemoryShardMap>> = OnceLock::new();
    SHARDS.get_or_init(|| Mutex::new(fast_map()))
}

fn memory_take(dir_id: u64, key: &[u8; 32]) -> Option<Arc<[u8]>> {
    let shards = memory_shards().lock().ok()?;
    shards.get(&(dir_id, *key)).cloned()
}

fn memory_store_batch(dir_id: u64, entries: &[([u8; 32], Arc<[u8]>)]) {
    let Ok(mut shards) = memory_shards().lock() else {
        return;
    };
    if shards.len() + entries.len() > MEMORY_SHARD_LIMIT {
        // Bound long-lived editor sessions without quadratic eviction overhead.
        shards.clear();
    }
    for (key, bytes) in entries {
        shards.insert((dir_id, *key), Arc::clone(bytes));
    }
}

/// Content-addressed per-file summary cache.
///
/// A shard is keyed by the analysis version, the summary wire version, the
/// source profile (extension), and the source content hash. The path is not
/// part of the key, so a rename or a second file with identical bytes hits the
/// same shard. `FileSummary` embeds its path in the file and its diagnostics,
/// so the cached copy is canonicalized to an empty path and relocated on load.
///
/// Shards are packed into one sorted flat binary file per analysis version:
/// `[magic][version][count][sorted (32B key, u64 offset, u32 len) * count][blob]`.
/// Reading performs one `fs::read` and zero per-entry heap allocations; misses
/// decode directly via binary search on the raw sorted index table.
const SUMMARY_PACK_MAGIC: &[u8] = b"shrike-summary-pack\0";
const SUMMARY_PACK_VERSION: u32 = 2;
const PACK_HEADER_LEN: usize = SUMMARY_PACK_MAGIC.len() + 8;
const PACK_ENTRY_LEN: usize = 32 + 8 + 4;

struct SummaryPack {
    bytes: Vec<u8>,
    count: usize,
    blob_start: usize,
}

impl SummaryPack {
    fn empty() -> Self {
        Self {
            bytes: Vec::new(),
            count: 0,
            blob_start: 0,
        }
    }

    fn from_bytes(bytes: Vec<u8>) -> Option<Self> {
        if bytes.len() < PACK_HEADER_LEN || !bytes.starts_with(SUMMARY_PACK_MAGIC) {
            return None;
        }
        let ver_start = SUMMARY_PACK_MAGIC.len();
        let version = u32::from_le_bytes(bytes[ver_start..ver_start + 4].try_into().ok()?);
        if version != SUMMARY_PACK_VERSION {
            return None;
        }
        let count =
            u32::from_le_bytes(bytes[ver_start + 4..ver_start + 8].try_into().ok()?) as usize;
        let table_len = count.checked_mul(PACK_ENTRY_LEN)?;
        let blob_start = PACK_HEADER_LEN.checked_add(table_len)?;
        if bytes.len() < blob_start {
            return None;
        }
        Some(Self {
            bytes,
            count,
            blob_start,
        })
    }

    #[inline]
    fn entry_at(&self, index: usize) -> Option<(&[u8; 32], usize, usize)> {
        let base = PACK_HEADER_LEN + index * PACK_ENTRY_LEN;
        let key: &[u8; 32] = self.bytes[base..base + 32].try_into().ok()?;
        let offset = u64::from_le_bytes(self.bytes[base + 32..base + 40].try_into().ok()?) as usize;
        let len = u32::from_le_bytes(self.bytes[base + 40..base + 44].try_into().ok()?) as usize;
        let start = self.blob_start.checked_add(offset)?;
        let end = start.checked_add(len)?;
        if end > self.bytes.len() {
            return None;
        }
        Some((key, start, end))
    }

    #[inline]
    fn get(&self, target: &[u8; 32]) -> Option<&[u8]> {
        let mut low = 0usize;
        let mut high = self.count;
        while low < high {
            let mid = low + (high - low) / 2;
            let base = PACK_HEADER_LEN + mid * PACK_ENTRY_LEN;
            let mid_key = &self.bytes[base..base + 32];
            match mid_key.cmp(target.as_slice()) {
                std::cmp::Ordering::Less => low = mid + 1,
                std::cmp::Ordering::Greater => high = mid,
                std::cmp::Ordering::Equal => {
                    let (_, start, end) = self.entry_at(mid)?;
                    return Some(&self.bytes[start..end]);
                }
            }
        }
        None
    }
}

pub(crate) struct SummaryCache {
    dir_id: u64,
    pack_path: PathBuf,
    /// Raw sorted pack, loaded lazily so a whole-snapshot cache hit never reads it.
    pack: OnceLock<SummaryPack>,
    /// Shards encoded during this run, flushed once after hydration.
    pending: Mutex<PendingShards>,
}

impl SummaryCache {
    pub(crate) fn new(cache_dir: &Path) -> Self {
        let directory = cache_dir.join(format!("v{ANALYSIS_VERSION}"));
        let dir_id = dir_fingerprint(&directory);
        let pack_path = directory.join("summaries.pack");
        Self {
            dir_id,
            pack_path,
            pack: OnceLock::new(),
            pending: Mutex::new(Vec::new()),
        }
    }

    /// The directory of this analysis version.
    pub(crate) fn directory(&self) -> &Path {
        self.pack_path.parent().unwrap_or(&self.pack_path)
    }

    pub(crate) fn load(&self, path: &str, content_hash: &str) -> Option<FileSummary> {
        let key = summary_cache_key(path, content_hash);
        let decoded = if let Some(bytes) = self.pack().get(&key) {
            postcard::from_bytes::<FileSummary>(bytes).ok()
        } else {
            let mem = memory_take(self.dir_id, &key)?;
            postcard::from_bytes::<FileSummary>(&mem).ok()
        };
        let mut summary = decoded?;
        if summary.content_hash != content_hash {
            return None;
        }
        relocate_summary(&mut summary, path);
        Some(summary)
    }

    pub(crate) fn encode_canonical(summary: &mut FileSummary) -> Option<([u8; 32], Vec<u8>)> {
        let key = summary_cache_key(&summary.path, &summary.content_hash);
        let bytes = if summary.diagnostics.is_empty() {
            // Fast path: 99.9% of summaries have no diagnostics; clearing `path`
            // temporarily avoids cloning exports/imports/declarations.
            let original_path = std::mem::take(&mut summary.path);
            let encoded = postcard::to_stdvec(&*summary).ok();
            summary.path = original_path;
            encoded?
        } else {
            postcard::to_stdvec(&canonical_summary(summary)).ok()?
        };
        Some((key, bytes))
    }

    pub(crate) fn store_batch(&self, entries: Vec<([u8; 32], Vec<u8>)>) {
        if entries.is_empty() {
            return;
        }
        let arc_entries: Vec<([u8; 32], Arc<[u8]>)> = entries
            .into_iter()
            .map(|(k, v)| (k, Arc::<[u8]>::from(v)))
            .collect();
        memory_store_batch(self.dir_id, &arc_entries);
        if let Ok(mut pending) = self.pending.lock() {
            pending.extend(arc_entries);
        }
    }

    #[allow(dead_code)]
    pub(crate) fn store(&self, path: &str, summary: &FileSummary) {
        let key = summary_cache_key(path, &summary.content_hash);
        let Ok(bytes) = postcard::to_stdvec(&canonical_summary(summary)) else {
            return;
        };
        let shared = Arc::<[u8]>::from(bytes);
        memory_store_batch(self.dir_id, &[(key, Arc::clone(&shared))]);
        if let Ok(mut pending) = self.pending.lock() {
            pending.push((key, shared));
        }
    }

    /// Merge this run's misses into the pack once. A read-only checkout or a
    /// concurrent writer must not fail the analysis; cache writes are an
    /// optimization.
    ///
    /// `files` are the paths and content hashes of this analysis. Once the pack
    /// holds several times more entries than that, only their entries are kept.
    pub(crate) fn flush<'a>(&self, files: impl ExactSizeIterator<Item = (&'a str, &'a str)>) {
        let Ok(mut guard) = self.pending.lock() else {
            return;
        };
        if guard.is_empty() {
            return;
        }
        let mut pending = std::mem::take(&mut *guard);
        drop(guard);
        pending.sort_by_key(|left| left.0);
        // Keep the newest entry if duplicate keys were stored in one run.
        pending.dedup_by(|left, right| left.0 == right.0);

        let old = self.pack();
        let keep = (old.count > files.len() * PACK_GENERATIONS + PACK_SLACK).then(|| {
            files
                .map(|(path, hash)| summary_cache_key(path, hash))
                .collect::<BTreeSet<_>>()
        });
        let Some(bytes) = merge_pack(old, &pending, keep.as_ref()) else {
            return;
        };
        let _ = atomic_write(&self.pack_path, &bytes);
    }

    fn pack(&self) -> &SummaryPack {
        self.pack.get_or_init(|| {
            fs::read(&self.pack_path)
                .ok()
                .and_then(SummaryPack::from_bytes)
                .unwrap_or_else(SummaryPack::empty)
        })
    }
}

fn merge_pack(
    old: &SummaryPack,
    pending: &[([u8; 32], Arc<[u8]>)],
    keep: Option<&BTreeSet<[u8; 32]>>,
) -> Option<Vec<u8>> {
    // Pass 1: count merged entries and total blob bytes so one buffer holds the pack.
    let mut entries: Vec<([u8; 32], &[u8])> = Vec::with_capacity(old.count + pending.len());
    let mut blob_len = 0usize;
    let mut i = 0usize;
    let mut j = 0usize;
    while i < old.count || j < pending.len() {
        match (
            (i < old.count).then(|| old.entry_at(i)).flatten(),
            pending.get(j),
        ) {
            (Some((old_key, old_start, old_end)), Some((new_key, new_data))) => {
                match old_key.cmp(new_key) {
                    std::cmp::Ordering::Less => {
                        let slice = &old.bytes[old_start..old_end];
                        blob_len += slice.len();
                        entries.push((*old_key, slice));
                        i += 1;
                    }
                    std::cmp::Ordering::Greater => {
                        blob_len += new_data.len();
                        entries.push((*new_key, new_data.as_ref()));
                        j += 1;
                    }
                    std::cmp::Ordering::Equal => {
                        blob_len += new_data.len();
                        entries.push((*new_key, new_data.as_ref()));
                        i += 1;
                        j += 1;
                    }
                }
            }
            (Some((old_key, old_start, old_end)), None) => {
                let slice = &old.bytes[old_start..old_end];
                blob_len += slice.len();
                entries.push((*old_key, slice));
                i += 1;
            }
            (None, Some((new_key, new_data))) => {
                blob_len += new_data.len();
                entries.push((*new_key, new_data.as_ref()));
                j += 1;
            }
            (None, None) => break,
        }
    }

    if let Some(keep) = keep {
        entries.retain(|(key, _)| keep.contains(key));
        blob_len = entries.iter().map(|(_, slice)| slice.len()).sum();
    }

    let count = u32::try_from(entries.len()).ok()?;
    let header_and_table = PACK_HEADER_LEN + entries.len() * PACK_ENTRY_LEN;
    let mut out = Vec::with_capacity(header_and_table + blob_len);
    out.extend_from_slice(SUMMARY_PACK_MAGIC);
    out.extend_from_slice(&SUMMARY_PACK_VERSION.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());

    let mut offset: u64 = 0;
    for (key, slice) in &entries {
        let len = u32::try_from(slice.len()).ok()?;
        out.extend_from_slice(key);
        out.extend_from_slice(&offset.to_le_bytes());
        out.extend_from_slice(&len.to_le_bytes());
        offset += u64::from(len);
    }
    for (_, slice) in entries {
        out.extend_from_slice(slice);
    }
    Some(out)
}

fn summary_cache_key(path: &str, content_hash: &str) -> [u8; 32] {
    let mut hasher = blake3::Hasher::new();
    hasher.update(ANALYSIS_VERSION.as_bytes());
    hasher.update(b"\0");
    hasher.update(SUMMARY_FORMAT_VERSION.as_bytes());
    hasher.update(b"\0");
    hasher.update(parse_profile(path).as_bytes());
    hasher.update(b"\0");
    hasher.update(content_hash.as_bytes());
    *hasher.finalize().as_bytes()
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
    let bin_path = path.with_extension("bin");
    if let Ok(json_meta) = fs::metadata(path)
        && let Ok(bin_bytes) = fs::read(&bin_path)
        && let Ok((json_len, json_mtime_ns, manifest)) =
            postcard::from_bytes::<(u64, u128, CacheManifest)>(&bin_bytes)
        && manifest.version == CACHE_MANIFEST_VERSION
        && json_meta.len() == json_len
        && mtime_nanos(&json_meta) == json_mtime_ns
    {
        return manifest;
    }
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<CacheManifest>(&bytes).ok())
        .filter(|manifest| manifest.version == CACHE_MANIFEST_VERSION)
        .unwrap_or(CacheManifest {
            version: CACHE_MANIFEST_VERSION,
            entries: BTreeMap::new(),
        })
}

fn mtime_nanos(metadata: &fs::Metadata) -> u128 {
    metadata
        .modified()
        .ok()
        .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |value| value.as_nanos())
}

#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct ResolverMetaEntry {
    pub(crate) path: String,
    pub(crate) size: u64,
    pub(crate) mtime_ns: u128,
}

impl ResolverMetaEntry {
    /// The current state of an absolute path. A missing path has a state too:
    /// a base config that appears later must invalidate the cached hash.
    pub(crate) fn probe(path: &str) -> Self {
        let metadata = fs::metadata(path).ok();
        Self {
            path: path.to_string(),
            size: metadata.as_ref().map_or(u64::MAX, fs::Metadata::len),
            mtime_ns: metadata.as_ref().map_or(0, mtime_nanos),
        }
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
pub(crate) struct CachedResolverHash {
    pub(crate) analysis_version: String,
    pub(crate) config_hash: String,
    pub(crate) files_hash: String,
    pub(crate) entries: Vec<ResolverMetaEntry>,
    /// Paths found only by building the resolver: configs reached through
    /// `extends`, and the locations of configs that did not exist.
    pub(crate) probes: Vec<ResolverMetaEntry>,
    pub(crate) resolver_hash: String,
}

pub(crate) fn load_cached_resolver_hash(path: &Path) -> Option<CachedResolverHash> {
    let bytes = fs::read(path).ok()?;
    let cached: CachedResolverHash = postcard::from_bytes(&bytes).ok()?;
    if cached.analysis_version != ANALYSIS_VERSION {
        return None;
    }
    Some(cached)
}

pub(crate) fn write_cached_resolver_hash(path: &Path, entry: &CachedResolverHash) {
    if let Ok(bytes) = postcard::to_stdvec(entry) {
        let _ = atomic_write(path, &bytes);
    }
}

/// Points a commit's tree id at its snapshot, so a warm commit analysis does
/// not read the tree's blobs again to compute the content key.
#[derive(serde::Serialize, serde::Deserialize)]
pub(crate) struct CommitPointer {
    pub(crate) snapshot_key: String,
    /// The tree id covers every file under the root. A tsconfig base above the
    /// root is read from disk, so its state is part of the answer.
    pub(crate) probes: Vec<ResolverMetaEntry>,
}

pub(crate) fn commit_pointer_path(
    cache_dir: &Path,
    config: &EngineConfig,
    tree_id: &str,
) -> PathBuf {
    let key = snapshot_cache_key(config, "", [("tree", tree_id)]);
    cache_dir
        .join(format!("v{ANALYSIS_VERSION}"))
        .join("commits")
        .join(format!("{}.bin", key.trim_start_matches("blake3:")))
}

/// The snapshot key a tree id points at, while the pointer is still valid.
pub(crate) fn load_commit_pointer(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    let pointer: CommitPointer = postcard::from_bytes(&bytes).ok()?;
    pointer
        .probes
        .iter()
        .all(|entry| *entry == ResolverMetaEntry::probe(&entry.path))
        .then_some(pointer.snapshot_key)
}

pub(crate) fn write_commit_pointer(path: &Path, pointer: &CommitPointer) {
    if let Ok(bytes) = postcard::to_stdvec(pointer) {
        let _ = atomic_write(path, &bytes);
    }
}

pub(crate) fn snapshot_cache_path(cache_dir: &Path, cache_key: &str) -> PathBuf {
    cache_dir
        .join("snapshots")
        .join(format!("{}.bin", cache_key.trim_start_matches("blake3:")))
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
    atomic_write(path, &serde_json::to_vec(manifest)?)?;
    if let Ok(meta) = fs::metadata(path)
        && let Ok(bin_bytes) = postcard::to_stdvec(&(meta.len(), mtime_nanos(&meta), manifest))
    {
        let _ = atomic_write(&path.with_extension("bin"), &bin_bytes);
    }
    Ok(())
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

    /// A summary that encodes but does not decode is a permanent cache miss:
    /// the file is parsed again on every run and nothing reports it.
    #[test]
    fn postcard_roundtrips_every_dynamic_specifier_shape() {
        use shrike_syntax::DynamicSpecifier;

        for (source, expected) in [
            (
                "import(\"./a\");\n",
                DynamicSpecifier::Literal("./a".to_string()),
            ),
            (
                "export const load = (n: string) => import(`./x/${n}.ts`);\n",
                DynamicSpecifier::TemplatePrefix("./x/".to_string()),
            ),
            (
                "import.meta.glob([\"./x/*.ts\", \"!./x/a.ts\"]);\n",
                DynamicSpecifier::Glob {
                    patterns: vec!["./x/*.ts".to_string()],
                    excludes: vec!["./x/a.ts".to_string()],
                },
            ),
            (
                "export const load = (n: string) => import(n);\n",
                DynamicSpecifier::Unknown,
            ),
            (
                "new Worker(new URL(\"./w.ts\", import.meta.url));\n",
                DynamicSpecifier::Literal("./w.ts".to_string()),
            ),
            (
                "const a = require(\"./a\");\n",
                DynamicSpecifier::Literal("./a".to_string()),
            ),
        ] {
            let summary = roundtrip("src/a.ts", source);
            assert_eq!(summary.dynamic.len(), 1, "{source}");
            assert_eq!(summary.dynamic[0].specifier, expected, "{source}");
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

    fn key_with(version: &str, format: &str, path: &str, content_hash: &str) -> [u8; 32] {
        let mut hasher = blake3::Hasher::new();
        hasher.update(version.as_bytes());
        hasher.update(b"\0");
        hasher.update(format.as_bytes());
        hasher.update(b"\0");
        hasher.update(parse_profile(path).as_bytes());
        hasher.update(b"\0");
        hasher.update(content_hash.as_bytes());
        *hasher.finalize().as_bytes()
    }

    #[test]
    fn summary_cache_validity_is_exact_over_version_format_profile_and_content() {
        let paths = ["src/a.ts", "src/a.tsx", "src/a.d.ts", "src/a.mts", "src/a"];
        let hashes = ["blake3:01", "blake3:02"];
        let baseline = key_with(
            ANALYSIS_VERSION,
            SUMMARY_FORMAT_VERSION,
            paths[0],
            hashes[0],
        );

        let mut keys = std::collections::BTreeSet::new();
        for path in paths {
            for hash in hashes {
                let key = summary_cache_key(path, hash);
                assert_eq!(
                    key,
                    key_with(ANALYSIS_VERSION, SUMMARY_FORMAT_VERSION, path, hash),
                    "{path}/{hash}: the key commits to version, format, profile, and content"
                );
                assert!(keys.insert(key), "{path}/{hash}: duplicate key");
            }
        }
        assert_eq!(
            summary_cache_key("src/a.ts", hashes[0]),
            summary_cache_key("src/b.ts", hashes[0]),
            "the basename is not part of a content-addressed summary key"
        );
        assert_ne!(
            baseline,
            key_with("999", SUMMARY_FORMAT_VERSION, paths[0], hashes[0]),
            "a different analysis version must not address the same entry"
        );
        assert_ne!(
            baseline,
            key_with(ANALYSIS_VERSION, "999", paths[0], hashes[0]),
            "a different summary format must not address the same entry"
        );
    }

    #[test]
    fn a_summary_cache_serves_only_matching_profile_and_content() {
        let temp = tempfile::tempdir().expect("tempdir");
        let cache_dir = temp.path().join("cache");
        let cache = SummaryCache::new(&cache_dir);
        assert!(
            cache
                .pack_path
                .ends_with(format!("v{ANALYSIS_VERSION}/summaries.pack")),
            "{:?}",
            cache.pack_path
        );

        let mut summary = parse_source("src/a.ts", "export const a = 1;\n");
        summary.content_hash = "blake3:01".to_string();
        let mut canonical = summary.clone();
        let (key, bytes) = SummaryCache::encode_canonical(&mut canonical).expect("encode");
        cache.store_batch(vec![(key, bytes)]);
        cache.flush([("src/a.ts", "blake3:01")].into_iter());

        let reloaded = SummaryCache::new(&cache_dir);
        let loaded = reloaded
            .load("src/a.ts", "blake3:01")
            .expect("matching entry");
        assert_eq!(loaded.content_hash, "blake3:01");
        assert!(
            reloaded.load("src/a.tsx", "blake3:01").is_none(),
            "a different parser profile must miss"
        );
        assert!(
            reloaded.load("src/a.ts", "blake3:02").is_none(),
            "different content must miss"
        );
        let moved = reloaded
            .load("src/b.ts", "blake3:01")
            .expect("the same profile and content address the same entry");
        assert_eq!(moved.path, "src/b.ts");
    }

    #[test]
    fn the_summary_pack_drops_old_versions_of_edited_files() {
        let temp = tempfile::tempdir().expect("tempdir");
        let store = |entries: &[(String, String)]| {
            let cache = SummaryCache::new(temp.path());
            let batch = entries
                .iter()
                .map(|(path, hash)| {
                    let mut summary = parse_source(path, "export const a = 1;\n");
                    summary.content_hash = hash.clone();
                    SummaryCache::encode_canonical(&mut summary).expect("encode")
                })
                .collect();
            cache.store_batch(batch);
            cache.flush(
                entries
                    .iter()
                    .map(|(path, hash)| (path.as_str(), hash.as_str())),
            );
            SummaryCache::new(temp.path()).pack().count
        };
        let history: Vec<(String, String)> = (0..=PACK_SLACK + PACK_GENERATIONS)
            .map(|index| ("src/a.ts".to_string(), format!("blake3:{index:04x}")))
            .collect();
        assert_eq!(store(&history), history.len());
        let current = [("src/a.ts".to_string(), "blake3:ffff".to_string())];
        assert_eq!(store(&current), 1, "only the current version is left");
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
