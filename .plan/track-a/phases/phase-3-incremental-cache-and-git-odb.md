# Phase 3: Per-File Binary Cache (`postcard`) & Zero-Worktree Git ODB Delta (`gix-odb`)

> **Master Plan:** [MASTER.md](../MASTER.md)  
> **Prerequisites:** [Phase 1](phase-1-oxc-semantic-and-single-pass.md) & [Phase 2](phase-2-oxc-resolver-and-monorepos.md) cleanly stabilized so cached `FileSummary` formats and resolver overlays share final contracts  
> **Research Inputs:** [01-current-codebase-audit.md](../research/01-current-codebase-audit.md#4-whole-repo-snapshot-cache--git-worktree-cost), [02-ecosystem-crates-and-tools.md](../research/02-ecosystem-crates-and-tools.md#23-gitoxide-gix-object-gix-odb-gix-diff-gix-discover-phase-3)

---

## 1. Goal

Eliminate whole-repo invalidation and disk-worktree double scanning so incremental 1-file edits and `--base` PR deltas scale sub-linearly with repo size:
1. Replace coarse whole-repo [`snapshot_cache_key`](../../../crates/shrike-engine/src/cache.rs#L33) invalidation with a **Tier-1 content-addressed per-file binary `FileSummary` store** encoded with `postcard`.
2. Replace `git worktree add` inside [`packages/cli/src/session.ts`](../../../packages/cli/src/session.ts#L65) (`analyzePair`) for delta computation with direct in-process **Git object database (`gix-odb` + `gix-diff`)** tree/blob reads cleanly paired with a virtual Git-tree resolver filesystem.
3. Preserve byte-identical [`schemas/graph-snapshot.schema.json`](../../../schemas/graph-snapshot.schema.json) and [`schemas/delta.schema.json`](../../../schemas/delta.schema.json) outputs across cold runs, warm incremental runs, and ODB delta runs.

---

## 2. Exact Scope & Files Touched

| Component | Target Files | Change Summary |
| --- | --- | --- |
| **Dependencies & `deny.toml`** | [`Cargo.toml`](../../../Cargo.toml), [`crates/shrike-engine/Cargo.toml`](../../../crates/shrike-engine/Cargo.toml), `crates/shrike-resolve/Cargo.toml` | Add `postcard` (`1.2.x`, `MIT OR Apache-2.0`) and minimal Gitoxide crates (`gix-object`, `gix-odb`, `gix-diff`, `gix-discover` with `default-features = false`, `MIT OR Apache-2.0`); verify with `cargo deny check`. |
| **Tier-1 Binary Cache** | [`crates/shrike-engine/src/cache.rs`](../../../crates/shrike-engine/src/cache.rs#L33), `crates/shrike-syntax/src/summary.rs` | Ensure `FileSummary` derives clean binary-safe `serde` types; implement lock-free atomic content-addressed `postcard` shard store + optional bounded LRU pruning. |
| **Tier-2 Snapshot Graph Incremental Rebuild** | [`crates/shrike-engine/src/analyze.rs`](../../../crates/shrike-engine/src/analyze.rs), `crates/shrike-graph/src/builder/mod.rs` | Reuse cached `FileSummary` records for all unchanged files (parsing ONLY dirty/new files), skipping redundant full-snapshot disk rewrites when inputs haven't changed. |
| **Virtual Git Tree `FileSystem`** | [`crates/shrike-resolve/src/resolver.rs`](../../../crates/shrike-resolve/src/resolver.rs) | Implement virtual tree filesystem adapter over `gix-odb` blob/tree lookups so base-commit module resolution uses exact historical `tsconfig.json` and `package.json` states. |
| **Git ODB Pair Delta** | [`crates/shrike-engine/src/dispatch.rs`](../../../crates/shrike-engine/src/dispatch.rs), [`crates/shrike-protocol/src/types.rs`](../../../crates/shrike-protocol/src/types.rs), [`schemas/protocol.schema.json`](../../../schemas/protocol.schema.json), [`packages/cli/src/session.ts`](../../../packages/cli/src/session.ts#L65) | Add native ODB-backed `--base` snapshot / delta resolution in Rust; keep `git worktree add` only as explicit fallback on shallow/partial-clone missing OIDs (or writable `prune` execution in Phase 0). |

---

## 3. Detailed Design

### 3.1 Tier-1 Content-Addressed `FileSummary` Store (`postcard`)

1. **Shard Key:**
   Compute `entry_key = blake3(ANALYSIS_VERSION || "\0" || parse_profile_version || "\0" || normalized_ext_or_source_type || "\0" || source_bytes)`.
   - Independent of filesystem path or mtime: renamed/moved files with identical bytes or unchanged files across base & head commits hit the exact same cached `FileSummary` cleanly (after rewriting/injecting the current relative `path` field in memory)!
   - Store shards at `.shrike/cache/v<ANALYSIS_VERSION>/summaries/<xx>/<hash>.pc` using temp-file write + atomic rename (`persist`), avoiding `redb` single-writer lock contention when CLI, LSP, and CI jobs overlap.
2. **Tier-1 Fast Path in `analyze.rs`:**
   - Walk/stat repository files in deterministic order; compare `(relative_path, size, mtime_ns)` against lightweight index cache first, computing `blake3` only on files whose stat changed or whose hash isn't indexed yet (always verifying bytes on `--strict-cache` / CI cold paths if configured).
   - Fetch cached `postcard::from_bytes::<FileSummary>(&bytes)` in parallel across Rayon workers; parse and serialize ONLY cache misses.
3. **Deterministic Equivalence Guarantee:**
   - Every `FileSummary` field order uses `Vec` sorted canonically during extraction or `BTreeMap`/`BTreeSet`.
   - `snapshotHash` (`blake3`) computed on a warm Tier-1 run **must match byte-for-byte** with a `--no-cache` cold run.

### 3.2 Pure-Rust Git ODB Base Snapshot & Zero-Worktree `--base` Delta

1. **Reading Base Tree Without Worktrees (`gix-discover`, `gix-odb`, `gix-diff`):**
   - Given `--base <rev>` resolved to commit OID `base_oid`:
     - Read `base_oid` commit & root tree OID via `gix-odb`.
     - Diff `base_tree` vs `head` file list (working tree / target commit) using `gix-diff` to partition repo paths into:
       - `Unchanged(blob_oid == working_blake3/oid)`: share the **already-parsed in-memory `FileSummary`** directly between head and base!
       - `ModifiedInBase(base_blob_oid)` or `OnlyInBase(base_blob_oid)`: read raw blob bytes from `gix-odb`, check Tier-1 `postcard` cache first (often pre-warmed across branches!), or parse straight from memory bytes in Rayon.
       - `AddedAtHead`: absent from base graph.
2. **Historical Resolver Parity (`GitOdbFs` for `oxc_resolver`):**
   - Resolving base commit imports against working tree `tsconfig.json` or `package.json` would produce subtly wrong edges whenever config/aliases/packages changed in a PR.
   - Implement `oxc_resolver::FileSystem` backed cleanly by `gix-odb` tree index for files under `repo_root` (delegating `node_modules` lookups carefully when `node_modules` is untracked, or modeling `External` package boundary purely from historical `package.json` workspace names + `node_modules` fallback behavior consistently). Document exact fallback semantics for untracked `node_modules` type declarations!
3. **Fail-Safe Shallow / Promisor Clone Fallback:**
   - If `gix-odb` encounters a missing blob OID (shallow clone depth 1 or Git LFS/partial-clone promisor remote), emit a structured engine fallback status rather than skipping files; allow host `session.ts` either to materialize worktree/shallow-fetch or mark `delta.incomparable` accurately per [`schemas/delta.schema.json`](../../../schemas/delta.schema.json#L55-L64).

---

## 4. Schema & Protocol Additions

Inspect and extend [`schemas/protocol.schema.json`](../../../schemas/protocol.schema.json) and `crates/shrike-protocol/src/types.rs` cleanly:
- Add optional `baseCommit` / `baseTreeOid` parameters to `"delta"` / `"analyze"` requests so host can invoke ODB-backed analysis without creating temporary disk worktrees.
- Preserve `"additionalProperties": false` on every request and response schema variant and verify via `node scripts/check.mjs`.

---

## 5. PR Breakdown (One Concern per PR)

1. **PR 3.1 (`feat(engine):`):** Add `postcard` Tier-1 content-addressed per-file `FileSummary` store in `shrike-engine/src/cache.rs`, wire parallel hit/miss hydration in `analyze.rs`, add strict determinism byte-identity test (`--no-cache` vs warm Tier-1 cache).
2. **PR 3.2 (`feat(resolve,engine):`):** Add `gix-object` / `gix-odb` / `gix-diff` (`default-features = false`, `cargo deny check` verified) + historical tree `FileSystem` for `oxc_resolver` and ODB base-snapshot builder in Rust.
3. **PR 3.3 (`perf(cli):`):** Route [`packages/cli/src/session.ts`](../../../packages/cli/src/session.ts#L65) (`analyzePair`) through Rust ODB delta path with explicit shallow/promisor worktree fallback, keeping `git worktree add` strictly for isolated writable `prune` execution checks.

---

## 6. Verification Gates

- Automated tests proving:
  - Editing 1 file in a multi-hundred/thousand-file fixture re-parses **only 1 file** (verified via parser invocation counter / cache stats in debug telemetry) and produces **byte-identical** `GraphSnapshot` bytes to a clean cold parse.
  - `--base <commit>` delta via `gix-odb` produces identical `DeltaReport` (`newlyDead`, `newlyDeadFiles`, `cascade`) to worktree-based analysis across renames, deletions, and `package.json`/`tsconfig.json` changes.
  - Shallow clone missing-object condition fails cleanly/falls back safely rather than silently dropping nodes.
- Required workspace commands:
  ```bash
  cargo deny check
  cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
  cargo build --release -p shrike-engine
  pnpm -r typecheck && pnpm run lint && pnpm test
  node scripts/check.mjs
  ```
