# Phase 4: Persistent NDJSON Engine Daemon, Protocol Alignment & Warm LSP

> **Master Plan:** [MASTER.md](../MASTER.md)  
> **Prerequisites:** [Phase 3](phase-3-incremental-cache-and-git-odb.md) (in-memory Tier-1 cache and ODB handles make a warm daemon maximally effective)  
> **Research Inputs:** [01-current-codebase-audit.md](../research/01-current-codebase-audit.md#5-subprocess-per-command-ipc--host-duplication), [02-ecosystem-crates-and-tools.md](../research/02-ecosystem-crates-and-tools.md#25-persistent-daemon-vs-napi-rs-phase-4)

---

## 1. Goal

Eliminate Shrike's 6–7 separate cold `shrike-engine` subprocess spawns per CLI workflow and full-CLI spawns in LSP:
1. Introduce a long-lived **NDJSON stdio daemon mode** (`shrike-engine serve` / persistent session transport) keeping `#![forbid(unsafe_code)]` intact across every Rust crate.
2. Hold warm parsed `FileSummary` maps, `oxc_resolver` state, `gix-odb` handles, and unsaved editor overlay buffers in memory across consecutive commands (`analyze`, `delta`, `plan`, `proof`, `cleanup`, `health`, etc.).
3. Fix the existing `requestId` protocol drift (`host_...` vs `^req_[A-Za-z0-9_-]{1,64}$`) between [`packages/cli/src/engine.ts`](../../../packages/cli/src/engine.ts#L183) and [`schemas/protocol.schema.json`](../../../schemas/protocol.schema.json).
4. Stop duplicating Rust work inside Node (`packages/cli/src/dependencies.ts` directory walking and unnecessary `loadConfig` subprocess spawns).

---

## 2. Exact Scope & Files Touched

| Component | Target Files | Change Summary |
| --- | --- | --- |
| **Protocol contract & validation** | [`schemas/protocol.schema.json`](../../../schemas/protocol.schema.json), [`crates/shrike-protocol/src/types.rs`](../../../crates/shrike-protocol/src/types.rs), [`packages/protocol/src/index.ts`](../../../packages/protocol/src/index.ts) | Document persistent NDJSON loop (`serve` / session commands like `shutdown` & overlay updates if needed); validate `requestId` pattern (`^req_`) strictly in tests. |
| **Rust persistent server loop** | [`crates/shrike-engine/src/main.rs`](../../../crates/shrike-engine/src/main.rs), [`crates/shrike-engine/src/dispatch.rs`](../../../crates/shrike-engine/src/dispatch.rs) | Add `shrike-engine serve` reading one JSON request per line on stdin and writing one JSON response per line on stdout cleanly with shared `EngineSessionState`. |
| **Persistent TS client** | [`packages/cli/src/engine.ts`](../../../packages/cli/src/engine.ts#L183-L185), [`packages/cli/src/session.ts`](../../../packages/cli/src/session.ts) | Fix `requestId` prefix (`req_...`); manage a pooled persistent `EngineClient` across multi-call CLI commands (`report`, `prune`, `clean`, `scan`), closing stdin cleanly on teardown. |
| **Remove JS traversal & spawn overhead** | [`packages/cli/src/dependencies.ts`](../../../packages/cli/src/dependencies.ts), [`packages/cli/src/config.ts`](../../../packages/cli/src/config.ts#L381) | Query workspace file/package/dep imports from engine snapshot/manifest rather than re-walking repo dirs in JS; avoid spawning Node for standard JSON config loading. |
| **Warm LSP session** | [`packages/lsp/src/server.ts`](../../../packages/lsp/src/server.ts) | Keep a warm `EngineClient` attached to the LSP process and stream buffer dirty overlays / incremental refreshes rather than invoking the CLI binary on edits. |

---

## 3. Detailed Design

### 3.1 Persistent NDJSON Daemon (`shrike-engine serve`)

1. **Transport & Framing (`protocolVersion: "1.0"`):**
   - `shrike-engine` continues supporting single-request stdin execution for backward compatibility and one-shot scripts.
   - `shrike-engine serve` enters an NDJSON loop over buffered `stdin` -> `stdout` (strictly flushing after every JSON line; diagnostics/timing logs stay strictly on `stderr` so `stdout` never mixes telemetry with protocol frames!).
   - Clean shutdown triggers: EOF on `stdin`, explicit `shutdown` request, or `SIGINT`/`SIGTERM` — ensuring child engine processes never become orphaned zombies if Node crashes (`stdin` pipe breaks cleanly on parent exit).
2. **`EngineSessionState` Kept Warm in Memory:**
   - `repo_root` -> cached `HashMap<PathBuf, SummaryCacheEntry>` (`blake3` + `FileSummary`), `Resolver` instance (re-built only when discovered `tsconfig*.json` / `package.json` hashes change), and opened `gix-odb` handle.
   - Optional unsaved buffer overlay map (`BTreeMap<String, Vec<u8>>`) scoped cleanly per session/LSP request so open editor buffers evaluate immediately without touching disk — strictly cleared or disabled for non-LSP reproducible CLI runs so CI artifacts remain purely repository-sourced and deterministic!
3. **Host Client Pooling (`packages/cli/src/engine.ts`):**
   - Fix [`packages/cli/src/engine.ts`](../../../packages/cli/src/engine.ts#L183) to emit `req_${process.pid}_${++counter}` matching [`schemas/protocol.schema.json`](../../../schemas/protocol.schema.json#L24)'s `^req_[A-Za-z0-9_-]{1,64}$`.
   - Maintain a scoped `EngineSession` helper reused automatically across `report --base --cleanup`, `scan`, `prune`, `deps`, and `lsp` diagnostics instead of calling `execFile`/`spawn` per engine command.

### 3.2 Eliminate Redundant Host Work

1. **`packages/cli/src/dependencies.ts`:**
   - Currently walks project directories inside JavaScript (`fs.readdir` recursion) to locate `package.json` files and imported packages.
   - Emit discovered workspace packages + external package specifiers cleanly from Rust `shrike-resolve` / `GraphSnapshot` metadata (or dedicated engine response payload), leaving JS only to cross-check declared `dependencies`/`devDependencies` / publish commands.
2. **`packages/cli/src/config.ts` (`loadConfig` at line 381):**
   - Parse pure JSON/JSONC configs directly in-process in Node.js without spawning a child `node` process; reserve isolated module execution only when loading executable `.ts`/`.mjs`/`.js` config files explicitly.

### 3.3 Warm LSP Architecture (`packages/lsp/src/server.ts`)

- Launch ONE persistent `shrike-engine serve` worker tied to workspace root when the LSP initializes.
- Debounce buffer changes (`didChange` / `didSave`) cleanly and pass changed document bytes (or save triggers) to the warm daemon rather than spawning `node cli.js`.
- Publish updated unused-symbol / import diagnostics keyed accurately via shared UTF-8 byte -> LSP `(line, character)` coordinate conversion.

### 3.4 Decision Gate for Phase 4b (`napi-rs`)

After Phase 4 lands and Phase 6 benchmarks measure warm multi-command latency on 5k/10k-file repos:
- **Keep NDJSON stdio ONLY** if JSON IPC overhead (`serde_json` + Node `JSON.parse`) measures **< 5%** of warm wall time (preserves `#![forbid(unsafe_code)]` across 100% of Rust crates and existing 4-platform binary distribution).
- **Only open an optional `crates/shrike-napi` crate** if IPC serialization remains a verified dominant bottleneck on 10k+ repos; if opened, document its explicit exemption from `#![forbid(unsafe_code)]` and isolate pure-Rust core crates beneath it.

---

## 4. PR Breakdown (One Concern per PR)

1. **PR 4.1 (`fix(protocol,cli):`):** Fix `requestId` pattern drift (`req_...`) in `packages/cli/src/engine.ts` and enforce strict protocol schema validation on host-generated requests in unit tests.
2. **PR 4.2 (`feat(engine,cli):`):** Implement `shrike-engine serve` NDJSON persistent daemon loop with in-memory `EngineSessionState`, wire `EngineSession` client pooling in `packages/cli/src/engine.ts` / `session.ts`, and eliminate multiple spawns on `report --base --cleanup`.
3. **PR 4.3 (`perf(cli,lsp):`):** Remove redundant JS directory traversal in `packages/cli/src/dependencies.ts`, skip child-Node spawns for JSON config files in `config.ts`, and migrate `packages/lsp/src/server.ts` onto the persistent daemon.

---

## 5. Verification Gates

- Integration & process-lifecycle tests verifying:
  - `report --base --cleanup` completes with **1 persistent engine process** (verified by spawn spy/counter in tests), producing **byte-identical** JSON/artifacts to single-shot mode.
  - Parent process exit cleanly terminates `shrike-engine serve` on stdin EOF with zero orphan engine processes.
  - Host protocol payloads validate 100% against `schemas/protocol.schema.json` including `^req_` IDs.
  - Warm LSP round-trip latency measures well below cold CLI invocation thresholds.
- Required workspace commands:
  ```bash
  cargo build --release -p shrike-engine
  cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
  pnpm -r typecheck && pnpm run lint && pnpm test
  node scripts/check.mjs
  ```
