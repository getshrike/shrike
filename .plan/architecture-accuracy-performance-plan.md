# Shrike Accuracy & Performance Plan (Moved to Track A Master Plan)

> **Superseded by:** [`.plan/track-a/MASTER.md`](track-a/MASTER.md)

Track A (re-architecting Shrike's Rust engine and TypeScript host directly) was selected as the execution strategy and expanded into a full master prompt, grounded research audits, and seven phase-level implementation plans under [`.plan/track-a/`](track-a/MASTER.md):

- **Master Prompt & DAG:** [track-a/MASTER.md](track-a/MASTER.md)
- **Research 01 (Codebase Audit):** [track-a/research/01-current-codebase-audit.md](track-a/research/01-current-codebase-audit.md)
- **Research 02 (Crates, TypeScript 5/6/7 & CI):** [track-a/research/02-ecosystem-crates-and-tools.md](track-a/research/02-ecosystem-crates-and-tools.md)
- **Phases 0–6:**
  - [Phase 0 — Verification & Type-Aware](track-a/phases/phase-0-verification-and-type-aware.md)
  - [Phase 1 — Single-Pass `oxc_semantic` & Graph](track-a/phases/phase-1-oxc-semantic-and-single-pass.md)
  - [Phase 2 — `oxc_resolver` & Monorepos](track-a/phases/phase-2-oxc-resolver-and-monorepos.md)
  - [Phase 3 — `postcard` Cache & `gix-odb` Delta](track-a/phases/phase-3-incremental-cache-and-git-odb.md)
  - [Phase 4 — Persistent NDJSON Daemon & Warm LSP](track-a/phases/phase-4-persistent-ipc-deps-and-lsp.md)
  - [Phase 5 — AST Patching & Opt-In Rationalization](track-a/phases/phase-5-ast-patching-and-optin-rationalization.md)
  - [Phase 6 — Ground-Truth & Benchmarks](track-a/phases/phase-6-ground-truth-and-benchmarks.md)
