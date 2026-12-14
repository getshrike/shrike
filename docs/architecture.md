# Architecture and change map

## Two runtimes, one contract

```text
schemas ──► crates (Rust engine) ──► engine binary
   │                                     │
   └────────► packages (TypeScript host) ◄┘
                      │
                      ▼
        fixtures / benchmarks / scripts / skills / .github
```

- `schemas/` is the contract: eighteen JSON Schema 2020-12 files for the
  protocol, graph snapshot, delta, deletion plan, byte edits, receipt, config,
  cleanup report, and the opt-in analyses. Changing one is a protocol change;
  update both runtimes in the same PR.
- Rust crates never depend on TypeScript packages. The host talks to the engine
  over newline-delimited JSON, never by linking it.
- Fixtures and benchmarks are consumers of the engine/host, not libraries.

For the conventions used inside those crates and packages — module visibility,
naming, errors, serialization, and command shape — see
[code-patterns.md](code-patterns.md).

## Pipeline

```text
project + config
  → parse (oxc, Rust) → semantic summaries → module resolution
  → graph + framework entries → reachability with witnesses
  → base snapshot + head snapshot → orphan delta
  → SCC condensation + cascade closure → bounded deletion batches
  → apply batch in a worktree → baseline checks → after checks → compare
  → pass: keep + receipt / fail: bisect, revert culprit, retry remainder
  → draft PR + portable receipt
```

Each arrow is a phase with its own invariants; the full phase-by-phase algorithm,
data model, and a worked example are in [how-it-works.md](how-it-works.md).

## Rust crates (`crates/`)

| Crate | Responsibility |
| --- | --- |
| `shrike-core` | IDs, spans, diagnostics, hashing, config, unified cleanup candidates and evidence, shared engine constants; no other Shrike dependency |
| `shrike-protocol` | Request/response types and JSON codec |
| `shrike-syntax` | Parsing and file summaries (oxc); framework/dynamic import collection; shared static AST path helpers |
| `shrike-resolve` | Path, tsconfig, workspace, and barrel resolution |
| `shrike-graph` | Graph build, framework entries, reachability, liveness, diagnostics |
| `shrike-delta` | Base/head comparison, changed-edge attribution, cascade closure, Guard-and-Go |
| `shrike-plan` | Conflict detection, batch partition, blast radius, impact |
| `shrike-evidence` | Optional build-evidence join (routes, bytes, verdicts, fallbacks) |
| `shrike-clones` | Deterministic JS/TS tokenizer and clone-group detection |
| `shrike-health` | Complexity, CRAP, and hotspot metrics |
| `shrike-arch` | SCC cycles and zone-boundary policy |
| `shrike-css` | CSS/styling reference search and unused-class evidence |
| `shrike-flags` | Feature-flag reads, providers, and retirement reasons |
| `shrike-security` | Source-to-sink patterns and blind spots |
| `shrike-engine` | Binary: dispatch, snapshot and per-file summary caches, stdout JSON, and the clean-loop ops (`edits`, `apply`, `measureDeletion`, `verifyBatch`, `cleanLoop`) |

Actual crate dependencies: `protocol → core`, `syntax → core`, `resolve → core`,
`graph → {core, syntax, resolve}`, `delta → {core, graph}`, `plan → {core, graph,
delta}`, `evidence → {core, graph, syntax}`, `clones → {core, syntax}`,
`health → {core, graph}`, `arch → {core, graph}`, `css → {core, syntax}`,
`flags → {core, syntax}`, `security → {core, syntax}`, `engine → all runtime
crates`. `shrike-graph` and `shrike-resolve` read manifests/configs
(package.json, next.config, cypress config, ...) during analysis; the engine
owns the snapshot cache and protocol output. No crate spawns project processes
or opens sockets.

## TypeScript packages (`packages/`)

| Package | Responsibility |
| --- | --- |
| `cli` | Public command surface, config loading, engine spawn, output, exit codes |
| `verifier` | Fallback-loop support: baselines, worktrees, check execution, compare, bisect, revert (the plain worktree clean loop runs in the engine) |
| `receipts` | Write, validate, hash, and render receipts; does not run checks |
| `agent` | Hooks, MCP server, agent brief; calls the CLI, never analyzes |
| `action` | Thin GitHub Action wrapper; no business logic |
| `testkit` | Dev-only fixture/assertion helpers; never published |
| `protocol` | Private, shared TypeScript types for the wire protocol and JSON artifacts; mirrors `schemas/` |
| `coverage` | Optional Istanbul/V8 coverage import and symbol join |
| `type-aware` | Optional TypeScript checker confirmation |
| `similar` | Optional semantic similarity: TypeScript AST shingles, MinHash/LSH proposal, exact cosine, content-addressed cache |
| `mutation` | Optional TypeScript AST-span mutation runner with a baseline and timeouts |
| `platform/*` | Metadata and staged native binaries for each target |

ESM, Node 22+, strict TypeScript. The published CLI is a bundle with no runtime
`@shrike/*` dependencies: `scripts/build-cli.mjs` inlines `verifier`, `receipts`,
`agent`, and `testkit` from workspace devDependencies; the Action bundle is
built separately by `scripts/build-action.mjs`. The same build copies the
canonical public skill from `skills/` to `packages/cli/dist/skills/`; the
installer loads that copy and fails closed when it is missing. The CLI also
ships a lazily loaded `dist/tui.js` for the interactive report;
`scripts/build-cli.mjs` produces it and `check-package.mjs` checks it. Keep
those packages free of undeclared cross-imports, and regenerate the bundles
after changes.

## Where to make a change

| Change | Start here |
| --- | --- |
| New framework entry or protected export | `shrike-graph/src/builder/entries/` (`detect.rs` per-file rules, `precompute.rs` package facts) |
| Framework config parsing / shared config helper | `shrike-graph/src/config/` (`mod.rs` holds the shared helpers) |
| Wire-protocol or artifact type (TS) | `packages/protocol/src/index.ts` and the matching schema in `schemas/` |
| Parser or dynamic-import behavior | `shrike-syntax/src/parse/` |
| Resolution rule | `shrike-resolve/src/` |
| Delta attribution or cascade | `shrike-delta/src/` |
| New diagnostic | parser summary → graph builder → `shrike-core` `DiagnosticCategory` (category and actionable set at the producer) → schema → `cli/src/diagnostics.ts` grouping |
| Unified candidate, evidence, or confidence | `crates/shrike-core/src/cleanup.rs` → `crates/shrike-engine/src/cleanup.rs` |
| Clone, health, architecture, CSS, flag, or security analysis | matching `crates/shrike-*` crate and `crates/shrike-engine/src/optin.rs` |
| Coverage, type-aware, similar, or mutation behavior | matching `packages/*` package and `packages/cli/src/commands/` |
| New CLI command or flag | `packages/cli/src/commands/spec.ts` (name, help, arity, engine mapping, lazy handler) → `args.ts` / `render.ts` / `main.ts` (+ schema if JSON shape changes) |
| Verifier check/baseline behavior | `packages/verifier/src/` |
| Clean-loop orchestration (engine) | `crates/shrike-engine/src/cleanloop.rs` (+ `verify.rs`, `edits.rs`, `coverage.rs`); TS fallback in `packages/cli/src/commands/prune.ts` |
| Receipt field | `schemas/receipt.schema.json`, `packages/receipts` |
| New fixture or gate | [testing.md](testing.md) |

A change that alters analysis output must bump `ANALYSIS_VERSION` in
`crates/shrike-engine/src/cache.rs` so snapshots invalidate. A schema change
must update the schema, both runtimes, and fixtures in the same PR.

## Verification and receipts

The verifier stores baseline → apply → check → compare → revert-or-keep in the
receipt. Worktree mode is the default; `--in-place` is explicit. Checks are
typecheck/lint/test/build tiers read from project scripts or `shrike.config.ts`.
Comparison is against the baseline: known failures do not block, new failures,
timeouts, and regressions do. For the plain worktree flow the engine executes
this loop (`cleanLoop` op); richer flows use the host loop over the same
engine ops. A failed batch is bisected and reverted; a batch that cannot be
bisected to a culprit is quarantined and later batches still run. A failed
revert exits 5 with a recovery snapshot.

Never weaken this contract to make a deletion pass. Build evidence can add
liveness but can never authorize a deletion.
