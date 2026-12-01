# Track A Master Plan & Agent Execution Prompt

> **Status:** Planning complete (zero source files edited)  
> **Scope:** Track A only — re-architecting Shrike's Rust engine (`shrike-syntax`, `shrike-resolve`, `shrike-graph`, `shrike-engine`, `shrike-plan`, opt-in analyzers) and TypeScript host (`@shrike/type-aware`, `verifier`, `cli`, `lsp`, opt-ins) to achieve high semantic accuracy, sub-linear incremental/delta speed, and strict fail-closed verification.

---

## 1. Master Prompt (Copy/Invoke to Execute Track A)

> You are implementing **Track A** for **Shrike**, a polyglot static-reachability engine (Rust) and Guard-and-Go verification host (TypeScript).
>
> Before modifying any code for an assigned phase, read:
> 1. [`AGENTS.md`](../../AGENTS.md), [`docs/architecture.md`](../../docs/architecture.md), [`docs/code-patterns.md`](../../docs/code-patterns.md), and [`docs/testing.md`](../../docs/testing.md)
> 2. Both Track A research audits:
>    - [Research 01 — Current Codebase Audit](research/01-current-codebase-audit.md)
>    - [Research 02 — Ecosystem Crates, TypeScript Tooling & CI Compatibility](research/02-ecosystem-crates-and-tools.md)
> 3. Your target Phase plan under [Section 4](#4-complete-plan-index) below, plus every schema file it references under [`schemas/`](../../schemas).
>
> **Strict Execution Rules:**
> - Follow **one PR concern per branch** with Conventional Commit titles (`feat:`, `fix:`, `perf:`, `test:`, `build:`); never commit directly to `main`.
> - Preserve `#![forbid(unsafe_code)]` across all 15 Rust crates, communicate across Rust/TypeScript **only** via [`schemas/`](../../schemas) JSON contracts, and maintain byte-identical determinism (`BTreeMap`/`BTreeSet`, forward-slash relative paths, zero timestamps/host paths).
> - Never add dependencies that fail `cargo deny check` against [`deny.toml`](../../deny.toml); verify `rust-version` alignment intentionally when adding `oxc_resolver`, `gix-*`, or `postcard`.
> - Bump `ANALYSIS_VERSION` in [`crates/shrike-engine/src/cache.rs`](../../crates/shrike-engine/src/cache.rs) whenever analysis output, spans, or graph semantics change.
> - Never hand-edit generated bundles (`packages/action/dist/main.cjs`, `packages/*/dist/`, `Cargo.lock` without dependency changes); regenerate build artifacts cleanly via workspace scripts and run every verification gate listed below before reporting completion.

---

## 2. Strategic Architecture Thesis

Shrike already owns strong differentiating primitives—whole-graph PR delta computation (`L(base) \ L(head)`), Tarjan SCC batching, and automated rollback verification receipts—that generic linters lack. Track A fixes the underlying trust, accuracy, and performance blockers inside Shrike itself rather than delegating core graph identity to external tools:

1. **Restore fail-closed verification & real TypeScript checking first (Phase 0):** Stop marking skipped/baseline-failed deletions `"verified"`, wire `node_modules` into isolated worktrees, replace `@shrike/type-aware`'s global `node.text === name` heuristic with `SemanticOracle` (`ts.createLanguageService()` on TS 5/6 + `tsc --lsp --stdio` on TS 7), fix UTF-8 byte vs UTF-16 slicing, and separate multi-declarator spans.
2. **Eliminate redundant walks & unscoped heuristics (Phase 1):** Wire `oxc_semantic` `0.90.0` (exact version match with existing `oxc_*` crates) into a fused single-pass AST extractor, attribute imports to consumer symbols instead of `#__module__`, fix class/overload/nested-`this` bugs, and parse `.vue`/`.svelte`/`.astro` + `.d.mts`/`.d.cts`.
3. **Replace hand-rolled module resolution (Phase 2):** Adopt `oxc_resolver` behind Shrike's deterministic path-normalizing facade so monorepo `extends`, project `references`, conditional/wildcard `exports`, `#imports`, and `.mts`/`.cts`/`.jsx->.tsx` resolve accurately.
4. **Make warm & `--base` PR runs sub-linear (Phase 3):** Introduce content-addressed `postcard` Tier-1 `FileSummary` shards and pure-Rust Git ODB (`gix-odb` + `gix-diff`) zero-worktree base analysis cleanly paired with a virtual Git-tree resolver filesystem.
5. **Kill per-command cold IPC spawns & AST patching hacks (Phases 4–5):** Run a persistent NDJSON `shrike-engine serve` daemon (`req_` ID schema parity, warm LSP overlays, zero redundant JS directory scans) and move `apply.ts` + opt-in analyzers off regex/brace hacks onto AST-computed byte `TextEdit`s.
6. **Prove numbers on realistic repos (Phase 6):** Upgrade synthetic stubs and ground-truth fixtures so every budget and precision claim is reproducibly verified.

---

## 3. Phase Dependency DAG

```mermaid
flowchart TD
    R1["Research 01: Codebase Audit"] --> P0["Phase 0: Fail-Closed Verification & Type-Aware"]
    R2["Research 02: Crates & Tooling"] --> P1["Phase 1: Single-Pass oxc_semantic & Graph"]
    R2 --> P2["Phase 2: oxc_resolver & Monorepos"]
    P0 --> P1
    P0 --> P2
    P1 --> P3["Phase 3: postcard Cache & gix-odb Delta"]
    P2 --> P3
    P3 --> P4["Phase 4: Persistent NDJSON Daemon & Warm LSP"]
    P0 --> P5["Phase 5: AST Byte TextEdits & Opt-In Cleanup"]
    P1 --> P5
    P4 --> P6["Phase 6: Ground-Truth Parity & Benchmarks"]
    P5 --> P6
```

---

## 4. Complete Plan Index

### Research & Audit Foundations

| Document | Purpose | Key Grounded Findings |
| --- | --- | --- |
| [research/01-current-codebase-audit.md](research/01-current-codebase-audit.md) | File-and-line baseline audit | Worktree missing `node_modules`, `known-failure` / `null` test false `"verified"`, global string `type-aware`, ~20 AST walks, `#__module__` import leakage, `shrike-resolve` gaps, coarse cache + `git worktree add`, 6–7 CLI spawns, `apply.ts` regexes |
| [research/02-ecosystem-crates-and-tools.md](research/02-ecosystem-crates-and-tools.md) | Crates, TS 5/6/7 & CI constraints | `oxc_semantic` `0.90.0` (MIT), `oxc_resolver` (`11.24.x`, MIT, MSRV check), `gix-odb` / `postcard` (`MIT OR Apache-2.0`), persistent daemon vs `napi-rs`, `lightningcss` `MPL-2.0` conflict with `deny.toml`, TS 5/6 `LanguageService` + TS 7 `tsc --lsp --stdio` |

### Execution Phases

| Phase | Target Scope | Prerequisites | Key Risk / Gate |
| --- | --- | --- | --- |
| [Phase 0 — Fail-Closed Verification & Type-Aware](phases/phase-0-verification-and-type-aware.md) | `git.ts`, `test-impact.ts`, `classify.ts`, `prune.ts`, `type-aware`, `flags.ts`, `branches.ts`, `files.rs` | None | Must update `receipt*.schema.json` + e2e tests before auto-commit; handle UTF-8/UTF-16 offsets |
| [Phase 1 — Single-Pass `oxc_semantic` & Graph](phases/phase-1-oxc-semantic-and-single-pass.md) | `shrike-syntax`, `shrike-graph` (`imports.rs`, `*_members.rs`) | Phase 0 recommended | Must bump `ANALYSIS_VERSION` and keep AST iteration strictly deterministic (`BTreeMap`/`BTreeSet`) |
| [Phase 2 — `oxc_resolver` & Monorepos](phases/phase-2-oxc-resolver-and-monorepos.md) | `shrike-resolve`, `Cargo.toml` MSRV | Phase 0 recommended | Align `rust-version` with `oxc_resolver` / CI `1.100.0`; pass `cargo deny check` & Windows `/` normalization |
| [Phase 3 — `postcard` Cache & `gix-odb` Delta](phases/phase-3-incremental-cache-and-git-odb.md) | `shrike-engine` (`cache.rs`, `analyze.rs`), `shrike-resolve` virtual FS, `session.ts` | Phases 1 & 2 | Exact `--no-cache` vs warm `snapshotHash` byte identity; safe fallback on shallow/promisor clones |
| [Phase 4 — Persistent NDJSON Daemon & Warm LSP](phases/phase-4-persistent-ipc-deps-and-lsp.md) | `shrike-engine` `serve`, `protocol.schema.json`, `engine.ts`, `dependencies.ts`, `config.ts`, `lsp` | Phase 3 | Clean EOF shutdown (no orphan processes); fix `requestId` (`^req_`); phase-4b gate before considering `napi-rs` |
| [Phase 5 — AST Patching & Opt-In Rationalization](phases/phase-5-ast-patching-and-optin-rationalization.md) | `shrike-plan`, `deletion-plan.schema.json`, `apply.ts`, `security`, `flags`, `css`, `mutation`, `similar`, `surface` | Phases 0 & 1 | Zero corrupt multi-declarator/comma edits; no `MPL-2.0` in `deny.toml` without explicit maintainer RFC |
| [Phase 6 — Ground-Truth & Realistic Benchmarks](phases/phase-6-ground-truth-and-benchmarks.md) | `benchmarks/generate.mjs`, `fixtures/must-not-report/`, `benchmarks/competitors/` | Concurrent fixture setup; final validation post Phase 5 | Reproducible 1k/10k cold, warm, `--base`, RSS metrics vs `README.md` budgets |

---

## 5. Non-Negotiable Architecture & CI Invariants

Every PR across Phases 0–6 must uphold the contracts verified in [`Cargo.toml`](../../Cargo.toml), [`deny.toml`](../../deny.toml), and [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml):

1. **Contract Boundary (`schemas/`):**
   - [`schemas/protocol.schema.json`](../../schemas/protocol.schema.json) (`additionalProperties: false`, `requestId` matching `^req_[A-Za-z0-9_-]{1,64}$`)
   - [`schemas/graph-snapshot.schema.json`](../../schemas/graph-snapshot.schema.json) (`ANALYSIS_VERSION` / `snapshotHash` deterministically sorted per invariants `A1`, `H1`)
   - [`schemas/delta.schema.json`](../../schemas/delta.schema.json) & [`schemas/deletion-plan.schema.json`](../../schemas/deletion-plan.schema.json)
   - `schemas/receipt.schema.json` & `schemas/receipt-summary.schema.json`
2. **Memory Safety & Purity:** `#![forbid(unsafe_code)]` on every Rust crate (`shrike-*`).
3. **Supply Chain & License Allowlist (`cargo deny check`):**
   - Only `MIT`, `Apache-2.0`, `Apache-2.0 WITH LLVM-exception`, `BSL-1.0`, `Unicode-3.0`, `CC0-1.0`, `MIT-0`, `Unlicense`, `Zlib`. Always test full transitive trees before finalizing a `Cargo.toml` change.
4. **Generated Artifacts:** Rebuild `packages/action/dist/main.cjs` and `shrike-engine --release` cleanly before final gate runs; never hand-edit generated JS bundles.

---

## 6. Authoritative Verification Protocol (Per PR)

Run the full gate sequence matching [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) before considering any Track A PR ready:

```bash
# 1. Rust build, safety, license, lint & unit tests
cargo build --release -p shrike-engine
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo deny check

# 2. TypeScript typecheck, lint, tests & action bundle parity
pnpm -r typecheck
pnpm run lint
pnpm test

# 3. Repository schema, determinism, fixture, corpus & doc gates
node scripts/check.mjs
node scripts/check-determinism.mjs
node scripts/check-docs.mjs && node scripts/check-links.mjs
```

---

## 7. Related Repo Documentation

- [`docs/architecture.md`](../../docs/architecture.md) — Crate/package graph and component ownership
- [`docs/how-it-works.md`](../../docs/how-it-works.md) — Pipeline phases, BFS, Tarjan SCC, batching, build evidence
- [`docs/features.md`](../../docs/features.md) — Guard-and-Go workflow and `--with` feature matrix
- [`docs/code-patterns.md`](../../docs/code-patterns.md) — Schema-first conventions and style rules
- [`docs/testing.md`](../../docs/testing.md) — Fixtures, e2e suites, corpus & differential testing
- [`README.md`](../../README.md) — Documented latency & RSS performance budgets
