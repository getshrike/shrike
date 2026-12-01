# Phase 6: Realistic Benchmarks, Ground-Truth Parity & CI Performance Gates

> **Master Plan:** [MASTER.md](../MASTER.md)  
> **Prerequisites:** Can start fixture/generator improvements early alongside Phases 1–2; final measurements and budget sign-off occur after [Phases 0–5](../MASTER.md) land  
> **Research Inputs:** [01-current-codebase-audit.md](../research/01-current-codebase-audit.md#7-benchmark--ground-truth-blind-spots)

---

## 1. Goal

Make Shrike's accuracy claims and [`README.md`](../../../README.md) performance budgets empirically verifiable on realistic repositories rather than simplistic 2-line synthetic stubs:
1. Upgrade `synthetic-5k` / `synthetic-10k` benchmark generators to mirror real-world TS/React monorepo AST density, barrel chains, and tsconfig/exports complexity.
2. Fix skewed test-entry ground-truth fixtures (`package.json` dependency parity) and expand ground-truth precision/recall suites for Track A features (`ts` overload/interface dispatch, monorepo `exports`/`imports`/`extends`, `.vue`/`.svelte`/`.astro`, fail-closed verification).
3. Record repeatable cold, warm-1-file, `--base` ODB delta, and memory RSS benchmarks against documented budgets.

---

## 2. Exact Scope & Files Touched

| File | Planned Change |
| --- | --- |
| [`benchmarks/generate.mjs`](../../../benchmarks/generate.mjs) | Replace 2-line stub generation with parameterized realistic TS/TSX modules (nested scopes, classes, multi-declarators, barrel re-exports, workspace `packages/*` with `tsconfig` `extends`/`references`/`exports`, UTF-8 trivia, known dead-ratio ground truth). |
| [`fixtures/must-not-report/manifest.json`](../../../fixtures/must-not-report/manifest.json), `fixtures/must-not-report/cases/*` | Audit fixtures missing runner deps (`vitest`/`jest` in `package.json`); separate framework-declared test fixtures from convention-only fixtures cleanly so corpus/cross-tool checks remain fair. |
| [`benchmarks/competitors/fixtures.json`](../../../benchmarks/competitors/fixtures.json), `benchmarks/competitors/accuracy.py`, `benchmarks/competitors/bench.py` | Add ground-truth fixtures covering monorepo `exports`/aliases, SFC `.vue`/`.svelte`/`.astro`, TS overloads, and `--base` PR deltas; enforce apples-to-apples runner invocation. |
| `benchmarks/` (new Track A baseline report) | Record before/after numbers on real OSS repositories + upgraded synthetic-5k / synthetic-10k benchmarks verifying [`README.md`](../../../README.md) budgets. |

---

## 3. Detailed Design

### 3.1 Realistic Synthetic Scale Generator (`benchmarks/generate.mjs`)

Upgrade generated fixtures so performance regressions or wins cannot hide behind empty 2-line modules:
- **AST Density:** ~40–120 lines per module mixing ES imports, local shadowed bindings, classes/methods, TypeScript interfaces/generics, React/JSX components, multi-declarators, and barrel `export *` / named re-exports.
- **Monorepo Layout:** N workspace packages (`apps/web`, `packages/ui`, `packages/core`, etc.) linked cleanly via `package.json` nested conditional `"exports"` (`import` -> `types`/`default`), subpath `"imports"` (`#internal/*`), and `tsconfig.json` `"extends"` + project `"references"`.
- **Planted Ground Truth (`truth.json`):** Emit deterministic exact lists of planted unreachable symbols, unreachable files, unused exports, and false-positive trap symbols (shadowed names, framework lifecycles, interface implementations) so precision and recall are scored automatically alongside latency!

### 3.2 Ground-Truth Precision/Recall & Apples-to-Apples Corpus Hygiene

1. **Test-Entry Fixtures (`fixtures/must-not-report/cases/test-entry-1` etc.):**
   - Ensure test-runner cases declare realistic `devDependencies` (`vitest` / `jest`) when modeling standard configured test suites, and add an explicit separate category if testing convention-only detection without `package.json` entries.
2. **Track A Accuracy Matrix:**
   Measure false positives and false negatives automatically across:
   - Lexical shadowing vs global name reuse (Phase 1 + Phase 0 TS oracle).
   - Partially live modules importing unused exports cleanly (Phase 1 `imports.rs`).
   - Monorepo `tsconfig` `extends` + `references` + conditional `exports` + `#imports` (Phase 2).
   - `.vue`, `.svelte`, `.astro`, `.d.mts`, `.d.cts` (Phase 1).
   - Fail-closed `prune` verification with missing runner, red baseline, and multi-declarator AST patches (Phase 0 + Phase 5).

### 3.3 Target Performance Budgets & Measurement Protocol

Measure median across 5 runs (after warmup for warm targets) on the upgraded realistic suites and real OSS repositories, tracking regressions against [`README.md`](../../../README.md):
- **1k-file repo:** cold `<= 1.5s`, warm 1-file edit `<= 400ms`
- **10k-file repo:** cold `<= 6s`, warm 1-file edit `<= 2s`, peak RSS `<= 600MB`
- **`--base` PR delta (10k-file repo, 1–20 changed files):** measure speedup from zero-worktree `gix-odb` + Tier-1 `postcard` cache + persistent `shrike-engine serve` IPC vs Phase-0 baseline.

---

## 4. PR Breakdown (One Concern per PR)

1. **PR 6.1 (`test(fixtures):`):** Fix missing `package.json` runner deps in `fixtures/must-not-report/cases/*` where intended and add Track A ground-truth accuracy cases (shadowing, monorepo `exports`, SFCs, fail-closed `prune`).
2. **PR 6.2 (`perf(benchmarks):`):** Upgrade `benchmarks/generate.mjs` from 2-line stubs to realistic monorepo AST fixtures with planted precision/recall truth manifest.
3. **PR 6.3 (`perf(benchmarks):`):** Run full cold / warm / `--base` / RSS benchmark comparison and commit reproducible benchmark methodology + results artifact under `benchmarks/`.

---

## 5. Verification Gates

- Reproducible `node benchmarks/generate.mjs` -> `node scripts/check.mjs` -> `pnpm run bench` runs with zero nondeterminism across runs.
- Precision/recall assertions on planted `truth.json` pass cleanly at expected thresholds, with zero fail-open regressions in verification e2e suites.
- Required workspace commands:
  ```bash
  cargo build --release -p shrike-engine
  pnpm -r typecheck && pnpm run lint && pnpm test
  node scripts/check.mjs
  node scripts/check-determinism.mjs
  ```
