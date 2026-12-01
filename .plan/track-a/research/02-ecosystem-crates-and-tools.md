# Track A Research 02: Ecosystem Crates, TypeScript Tooling & CI Compatibility

This document records verified crate capabilities, versions, licenses, MSRV interactions, and TypeScript tooling options for Track A decisions. All claims match Shrike's workspace metadata ([`Cargo.toml`](../../../Cargo.toml), [`deny.toml`](../../../deny.toml), [`.github/workflows/ci.yml`](../../../.github/workflows/ci.yml)) and live documentation lookups.

---

## 1. Repository Guardrails Constraining All Dependencies

| Constraint | Current Repo Value | Impact on Track A Dependencies |
| --- | --- | --- |
| **Rust edition & MSRV** | `edition = "2024"`, `rust-version = "1.85"` in [`Cargo.toml`](../../../Cargo.toml#L1-L62); CI installs Rust `1.100.0` (verified locally: `rustc 1.100.0`). | Crates with higher MSRV (`oxc_resolver`, `gix-odb`, `postcard`, `redb`) require explicitly raising `rust-version` in `Cargo.toml` (for example matching CI's modern stable line) or pinning MSRV-1.85-compatible releases. |
| **Unsafe ban** | `#![forbid(unsafe_code)]` at top of all 15 `crates/shrike-*/src/lib.rs` and `crates/shrike-engine/src/main.rs`. | Applies per-crate in Rust: using `oxc_semantic`, `oxc_resolver`, `gix-odb`, `postcard`, or `redb` preserves `#![forbid(unsafe_code)]` inside every Shrike crate. Adding `napi-rs` macros in a new FFI crate would violate `#![forbid(unsafe_code)]` in that FFI crate alone unless isolated; an NDJSON stdio daemon keeps 100% of Shrike crates `#![forbid(unsafe_code)]`. |
| **License policy (`cargo deny check`)** | [`deny.toml`](../../../deny.toml#L12-L22) allows ONLY: `MIT`, `Apache-2.0`, `Apache-2.0 WITH LLVM-exception`, `BSL-1.0`, `Unicode-3.0`, `CC0-1.0`, `MIT-0`, `Unlicense`, `Zlib`. `wildcards = "deny"`, `multiple-versions = "warn"`. | **`MPL-2.0`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`, and `OpenSSL` are currently disallowed.** Any dependency adding `MPL-2.0` (such as `lightningcss`) requires explicit security/legal approval to amend `deny.toml` or must be avoided in core Rust crates. |
| **Determinism & Schemas** | `BTreeMap`/`BTreeSet` everywhere; [`schemas/*.schema.json`](../../../schemas/graph-snapshot.schema.json) enforce `"additionalProperties": false` and canonical sort orders verified in CI. | Caches, ODB diffs, and resolver caches must never expose `HashMap` iteration order, OS-specific path separators (`\`), mtimes, or host absolute paths into protocol outputs. |
| **Generated action bundle check** | [`.github/workflows/ci.yml`](../../../.github/workflows/ci.yml) verifies `packages/action/dist/main.cjs` matches build output. | Host (`packages/cli`, `packages/verifier`, `packages/type-aware`) edits require rebuilding/checking action bundle parity cleanly via repo build scripts. |

---

## 2. Rust Crates Evaluation

### 2.1 `oxc_semantic` `0.90.0` (Phase 1)

- **Version & MSRV Fit:** Workspace already uses `oxc_* = "0.90.0"` (`Cargo.toml`, resolved in `Cargo.lock`). Adding `oxc_semantic = "0.90.0"` introduces zero Oxc version skew (`multiple-versions = "warn"` stays clean).
- **License:** `MIT` (already allowed in `deny.toml`, shared with existing `oxc_*` crates).
- **Verified API Pattern:**
  ```rust
  let allocator = oxc_allocator::Allocator::default();
  let parse_ret = oxc_parser::Parser::new(&allocator, &source_text, source_type).parse();
  let semantic_ret = oxc_semantic::SemanticBuilder::new()
      .with_build_nodes(true) // retain AstNodes tree for parent/enclosing lookups
      // .with_cfg(true)      // optional per phase if CFG / dead-branch tracking needed
      .build(&parse_ret.program);
  let semantic = semantic_ret.semantic;
  let scoping = semantic.scoping();
  ```
- **Capabilities Unlocked:**
  - `scoping()` provides symbol declarations, `SymbolFlags`, lexical scope chains, resolved `ReferenceId`s per local symbol, and `root_unresolved_references()` / `root_unresolved_references_ids()` for free identifiers that genuinely escape lexical scopes.
  - Eliminates manual scope-stack guesswork for shadowing, block-scoped `let`/`const`, catch bindings, class expressions, and nested `this` scoping.
  - `semantic.nodes()` gives parent-node lookup without building duplicate ad-hoc ancestor vectors across ~20 separate walks.

### 2.2 `oxc_resolver` (Phase 2)

- **Crate Status:** `v11.24.3` latest on crates.io (independently versioned from `oxc_parser 0.90`, no shared AST type lockstep required).
- **License:** `MIT` (compatible with `deny.toml`, verify transitive tree with `cargo deny check` upon Cargo.toml edit).
- **MSRV Tradeoff:** Recent `oxc_resolver` releases target recent stable Rust (~`1.98`–`1.99`). Workspace `Cargo.toml` lists `rust-version = "1.85"` while CI builds on `1.100.0`. Decision: bump workspace `rust-version` cleanly (for example to `1.99` or CI baseline `1.100`) if adopting latest `oxc_resolver`, OR test oldest compatible `11.x`/`10.x` if keeping strict legacy MSRV.
- **Verified API & Integration Surface:**
  - `ResolveOptions { cwd, tsconfig: Some(TsconfigDiscovery::Auto | TsconfigDiscovery::Manual(TsconfigOptions { config_file, references: TsconfigReferences::Auto })), alias, extensions, extension_alias, condition_names, exports_fields, imports_fields, .. }`.
  - Handles natively what `shrike-resolve` lacks today:
    1. `tsconfig.json` `"extends"`, `"references"`, `"paths"`, `"baseUrl"`, `"rootDirs"`, JSONC without string corruption.
    2. `package.json` nested conditional `"exports"`, wildcard `"exports"`, subpath `"imports"` (`#...`), `"main"` / `"module"` / `"types"`.
    3. TypeScript extension mapping (`extension_alias`: `.js` -> `[".ts", ".tsx", ".d.ts"]`, `.mjs` -> `[".mts", ".d.mts"]`, `.cjs` -> `[".cts", ".d.cts"]`, `.jsx` -> `[".tsx", ".d.ts"]`).
  - **Shrike Normalization Requirement:** Wrap `oxc_resolver::Resolver` behind Shrike's `Resolver` facade to:
    1. Canonicalize resolved paths to workspace-relative forward-slash paths (`/`), normalizing Windows `\` and stripping UNC prefixes before caching or snapshot emission.
    2. Enforce boundary containment (distinguish internal workspace packages vs `node_modules` external dependencies) so package-boundary and `publicApi` rules remain deterministic.
    3. Compute `resolverHash` from canonicalized discovered `tsconfig` + workspace `package.json` manifest contents, not absolute paths.

### 2.3 Gitoxide (`gix-object`, `gix-odb`, `gix-diff`, `gix-discover`) (Phase 3)

- **Crate Status:** `gix-odb` ~`0.87.0`–`0.88.0`; parent `gix` targets MSRV `1.95.0` (compatible with CI `1.100.0` with workspace `rust-version` alignment).
- **License:** `MIT OR Apache-2.0` (`deny.toml`-clean).
- **Critical Feature Discipline:** Always configure `default-features = false` with minimal pure-Rust features (`sha1`, optionally `parallel` / `serde`), verifying via `cargo deny check` that no C-backed `openssl`/`libz`/`bzip2` or non-allowlisted transitive license is pulled in.
- **Shrike Integration Pattern:**
  - Read base tree entries & changed file OIDs directly from `.git` objects/packfiles (`gix-odb` + `gix-diff`), feeding unchanged `FileSummary` hits from cache and parsing only base-changed blobs directly from Git memory buffers.
  - **Zero-`git-worktree` delta mode**: eliminates disk worktree creation in `packages/cli/src/session.ts` for `--base` analysis when base objects exist locally.
  - **Fail-safe fallback:** On shallow clones or promisor/partial-clone missing OIDs (where `gix-odb` cannot materialize a blob locally), explicitly log/return a structured fallback signal to materialize a worktree or mark delta `incomparable` rather than silently omitting files.

### 2.4 Binary Per-File Cache (`postcard` + Content-Addressed Shards vs `redb`) (Phase 3)

- **`postcard` (`1.2.0`)**: Dual-licensed `MIT OR Apache-2.0`, MSRV `1.88.0`. Compact `serde`-compatible binary format with zero-allocation decoding helpers (`from_bytes`) and deterministic byte representation when paired with `BTreeMap`/`BTreeSet`.
- **`redb` (`2.4.x+`)**: Dual-licensed `MIT OR Apache-2.0`, MSRV `1.90.0+`. Pure-Rust ACID embedded B-tree database that uses `cargo-deny` upstream.
- **Architectural Choice for Phase 3:**
  - **Tier-1 Cache (`FileSummary`):** Prefer **content-addressed immutable `postcard` shards** keyed by `blake3(source_bytes || ANALYSIS_VERSION || parse_profile_hash)` under `.shrike/cache/summaries/<version>/<xx>/<hash>.bin` written via temp-file + atomic rename, OR `redb` scoped cleanly for short lock durations.
  - **Why atomic `postcard` shards beat long-lived `redb` write locks here:** Multiple processes (CLI + LSP + parallel verification worktree) can share `.shrike/cache/` concurrently with zero writer lock contention, zero file corruption risk, and zero lock-timeout handling! Use bounded LRU eviction / size cap on cold cleanup, while `redb` remains optional strictly as a single-process daemon local index if Phase 4 consolidates onto `shrike-engine serve`.

### 2.5 Persistent Daemon vs `napi-rs` (Phase 4)

- **Option A — Persistent NDJSON Stdio Daemon (`shrike-engine serve`, `protocolVersion: "1.0"`):**
  - Keeps **all 15 Rust crates** under `#![forbid(unsafe_code)]`.
  - Uses exact existing `schemas/protocol.schema.json` framing (`req_...` IDs, newline-delimited JSON), eliminating 6–7 cold process spawns per multi-step CLI/LSP run and keeping parsed summaries, `oxc_resolver` directory caches, and `gix-odb` pack caches warm in memory.
  - Works seamlessly across all 4 existing binary distribution packages (`engine-darwin-arm64`, `engine-linux-arm64-gnu`, `engine-linux-x64-gnu`, `engine-win32-x64-msvc`) with zero Node ABI build matrix.
- **Option B — `napi-rs` (`napi` `3.16.3`, `MIT`, `napi-build` MSRV `1.88.0+`):**
  - Removes JSON serialize/deserialize overhead completely for direct V8 object construction.
  - Tradeoffs: introduces an external crate exempt from `#![forbid(unsafe_code)]` (due to N-API C FFI macros), adds native `.node` ABI packaging across CI targets, and tightens Rust/Node coupling.
- **Recommendation:** Land Option A (`shrike-engine serve` persistent daemon) first in Phase 4. Measure residual JSON IPC overhead on real 10k-file repos; only consider an isolated `crates/shrike-napi` wrapper later if JSON IPC exceeds budget targets.

### 2.6 `lightningcss` License Tradeoff (`shrike-css`, Phase 5)

- **`lightningcss`**: Dual/single license **`MPL-2.0`** (verified crates.io).
- **CI Impact:** `MPL-2.0` **breaks `deny.toml` (`cargo deny check`)** today.
- **Recommendation:** Do not blindly add `lightningcss`. First decide as a project policy whether `MPL-2.0` is acceptable in `deny.toml` (weak copyleft on modified library files only, permissible to link from MIT/Apache workspace) — OR keep `shrike-css` parser-light / fix targeted CSS Modules bugs inside `shrike-css` without adding `MPL-2.0`. Phase 5 documents this explicit decision gate before implementation.

---

## 3. TypeScript 5/6 & TypeScript 7 (`tsgo` / `tsc --lsp`) Architecture (Phase 0)

- **Repo Baseline:** [`package.json`](../../../package.json) currently declares `"typescript": "^5.9.3"`.
- **Ecosystem Split Between TS 5/6 and TS 7:**
  - **TypeScript 5.x / 6.x:** Runs in-process inside Node.js (`import ts from "typescript"`). Exposes synchronous `ts.createLanguageService()` with `findReferences(fileName, position)`, `getDefinitionAtPosition()`, and `program.getTypeChecker()`.
  - **TypeScript 7 (`tsgo` / `@typescript/native-preview`):** Native Go compiler binary offering ~10x throughput and **native LSP via `tsc --lsp --stdio`** (`textDocument/references`, `textDocument/definition`, `textDocument/implementation`), **without** a built-in pure-JS synchronous compiler API (`createProgram` / `getTypeChecker`) inside V8 (external sync bridges like `libsyncrpc` are separate native addons).
- **Phase 0 Design for `@shrike/type-aware`:**
  - Define an async `SemanticOracle` interface inside [`packages/type-aware/src/index.ts`](../../../packages/type-aware/src/index.ts):
    1. `TsLanguageServiceBackend`: uses workspace `typescript` (`5.x` / `6.x`) `createLanguageService()` once per session, caching `IScriptSnapshot` across candidate queries cleanly, invoking real `findReferences()` + `getImplementationAtPosition()` + `TypeChecker` symbol equality (replacing global `node.text === name`).
    2. `TsNativeLspBackend`: detects native TypeScript 7 / `tsgo` (`tsc --lsp --stdio` when configured or available) and queries JSON-RPC LSP `textDocument/references` & `textDocument/implementation` over stdio in batches.
  - Because `SemanticOracle` is asynchronous, Shrike never blocks on synchronous N-API RPC shims (`libsyncrpc`) and cleanly supports both TS 5/6 today and TS 7 native LSP tomorrow.
