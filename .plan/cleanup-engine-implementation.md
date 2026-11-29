# Shrike Cleanup Engine — Detailed Implementation Plan

Status: draft for implementation
Scope: JavaScript and TypeScript repositories only
Goal: make Shrike the best tool for finding, proving, removing, verifying, and
preventing unnecessary code in the agentic-development era

---

## 0. How to read this plan

This is an implementation plan for the existing Shrike repository, not a
greenfield design. Every feature is mapped to an existing crate, package,
schema, command, or gate. The plan is ordered by dependency: the unified
candidate model comes first because every later analysis emits into it; the
expensive analyses come later and are opt-in.

The plan has three delivery tiers:

- **P0** — required for the deletion thesis. These features make Shrike able to
  find and remove the code that agents actually leave behind.
- **P1** — high-value cleanup breadth. These features make the candidate pool
  larger and the evidence stronger, but they are not required for the first
  useful release.
- **P2** — product surface. These features improve adoption and workflow but do
  not change what Shrike can prove.

A feature is in scope if it helps one of these seven stages:

```
Detect → Prove → Decide → Transform → Verify → Prevent → Measure
```

A feature is out of scope if it only produces a score or a warning and never
feeds a cleanup decision.

---

## 1. Thesis

Agents add code far more readily than they remove it. The research is unusually
consistent:

| Finding | Source |
| --- | --- |
| Leading models leave **28.3%–34.8%** of required deletions in place even on tasks they solve; they find the right file >92% of the time but cut the exact line <52% | CanItDelete, arXiv:2607.28887 |
| **29.0% of passing patches** keep the doomed code and wrap it in a guard or fallback ("Guard-and-Go") | CanItDelete |
| Adding deletion-sensitive tests drops four frontier models from **63.2%** to **41.9%** resolution | CanItDelete |
| Even given exact spans, the best model reaches only **80.5%**; others over-delete or edit out of scope | CanItDelete |
| Repository-level cleanup: the best model resolves only **23%** of tasks; deletion coverage drops **28–37 pp** when cleanup is not explicitly requested | RepoClean, arXiv:2611.30350 |
| Edits that remove or update code older than 12 months fell **74%** after 2023; error-masking constructs rose **47%** | GitClear, cited in CanItDelete |
| Across **302,600 AI-authored changes**, **22.7%** of introduced issues still survive at the latest revision | Debt Behind the AI Boom, arXiv:2603.28592 |
| Refactoring one 17,155-line file cut an agent's input tokens **83%** for the same change | Martin Fowler / exploring-gen-ai |

The product implication is direct:

> Shrike is the deletion engine for agent-built code: it finds unnecessary code,
> proves it is unnecessary, removes or merges it in verified batches, and
> prevents agents from putting it back.

This is why the tagline "not a linter" should not constrain the roadmap. A
linter stops at "this looks unused." Shrike must go from detection to a verified
diff. Any analysis that improves detection, proof, removal, verification,
prevention, or measurement belongs in the product.

---

## 2. Current Shrike architecture (ground truth)

### 2.1 Two runtimes, one contract

```
schemas ──► crates (Rust engine) ──► engine binary
   │                                     │
   └────────► packages (TypeScript host) ◄┘
                      │
                      ▼
       fixtures / benchmarks / scripts / skills / .github
```

- `schemas/` holds seven JSON Schema 2020-12 files: protocol, graph snapshot,
  delta, deletion plan, receipt, config, cleanup report.
- Rust crates never depend on TypeScript. The host talks to the engine over
  newline-delimited JSON.
- The engine owns the snapshot cache and protocol output. Analyzer crates read
  source and manifests; they never spawn processes or open sockets.
- The host owns checks, worktrees, receipts, PR creation, MCP, and hooks.

### 2.2 Crates

| Crate | Responsibility | New work in this plan |
| --- | --- | --- |
| `shrike-core` | IDs, spans, diagnostics, hashing, config | Shared evidence/candidate types, suppression metadata |
| `shrike-protocol` | Request/response types and JSON codec | New commands and payloads |
| `shrike-syntax` | Parsing and file summaries (oxc) | Suppression comments, flag/guard patterns, optional health summaries |
| `shrike-resolve` | Path, tsconfig, workspace, barrel resolution | No change |
| `shrike-graph` | Graph build, entries, reachability, diagnostics | No default-path change; new candidate projections |
| `shrike-delta` | Base/head comparison, changed-edge attribution, cascade | Guard-and-Go detection |
| `shrike-plan` | Conflict detection, batch partition, blast radius, impact | New action types, merge batches, deletion coverage |
| `shrike-evidence` | Build-evidence join | Extend to coverage and test evidence |
| `shrike-engine` | Binary, cache, protocol output | New command dispatch, optional analysis cache |
| **`shrike-clones`** (new) | Token/AST clone detection | P0 |
| **`shrike-health`** (new) | Complexity, hotspots, refactoring targets | P1 |
| **`shrike-arch`** (new) | Cycles and boundary policy | P1 |
| **`shrike-css`** (new) | CSS/styling and asset references | P1 |
| **`shrike-flags`** (new) | Feature-flag discovery and retirement | P1 |
| **`shrike-coverage`** (new) | Coverage import and join | P0/P1 |

Dependency direction stays acyclic:

```
core
├── protocol
├── syntax
├── resolve
├── graph ──► {core, syntax, resolve}
├── delta ──► {core, graph}
├── plan  ──► {core, graph, delta}
├── evidence ──► {core, graph, syntax}
├── clones ──► {core, syntax}
├── health ──► {core, syntax}
├── arch   ──► {core, graph}
├── css    ──► {core, syntax}
├── flags  ──► {core, syntax}
├── coverage ──► {core, graph}
└── engine ──► all runtime crates
```

### 2.3 Packages

| Package | Responsibility | New work in this plan |
| --- | --- | --- |
| `cli` | Command surface, config, engine spawn, output, exit codes | New commands, evidence fusion, reporters |
| `verifier` | Baselines, worktrees, apply, checks, compare, bisect, revert | Deletion coverage, removal assertions, test impact, mutation runner |
| `receipts` | Write, validate, hash, render receipts | Evidence, coverage, impact, deletion coverage |
| `agent` | Hooks, MCP server, agent brief | Session cleanup, Guard-and-Go brief, new MCP tools |
| `action` | Thin GitHub Action wrapper | New outputs and annotations |
| `testkit` | Dev-only fixture helpers | New fixture assertions |
| `protocol` | Shared TypeScript types | Mirror new schemas |
| **`type-aware`** (new, optional) | TypeScript checker confirmation | P0 |
| **`coverage`** (new) | Istanbul/V8/OTel import and join | P0/P1 |
| **`mutation`** (new, optional) | Mutation testing runner | P1 |
| **`similar`** (new, optional) | Local embedding similarity | P1 |
| **`lsp`** (new, P2) | Language server | P2 |

The published CLI bundle must stay free of runtime `@shrike/*` dependencies.
Optional packages are dynamically imported and report `*_unavailable` when not
installed. They must not be added to the CLI's static import graph.

### 2.4 Current analysis output

`GraphSnapshot` currently contains:

```
schemaVersion, protocolVersion, toolVersion, configHash, resolverHash,
files, symbols, modules, entries, edges, sccs, live, candidates,
unusedFiles, internalOnly, witnesses, proofs, unknowns, diagnostics,
graphHash
```

`candidates` is a list of symbol keys. `unusedFiles` is a list of file paths.
Class, enum, and namespace members are advisory diagnostics, not candidates.
Dependencies are advisory and never auto-removed.

`ANALYSIS_VERSION` is `"85"` in `crates/shrike-engine/src/cache.rs`. Any change
to serialized analysis output requires a bump.

### 2.5 Current commands

Engine commands: `ping`, `version`, `analyze`, `scan`, `delta`, `plan`, `proof`,
`join-build`, `augment-build`.

CLI commands include: `report`, `init`, `scan`, `deps`, `delta`, `plan`,
`clean`/`prune`, `verify`, `why`, `hook`, `install`, `mcp`, `ci`.

### 2.6 Current performance budgets

From `docs/testing.md`:

- 1,000 files: ≤ 1.5 s cold, ≤ 400 ms warm.
- 10,000 files: ≤ 6 s cold, ≤ 600 MB peak RSS.
- 1,000-file warm delta: ≤ 1 s.

These budgets apply to the default path. New analyses must not move them.

---

## 3. Design rules for every feature

These rules are non-negotiable. A feature that violates one is not ready.

### 3.1 Default path unchanged

`analyze`, `scan`, `delta`, `plan`, and `clean` must not run a new analysis
unless the user opted in. New analyses are separate commands or explicit flags.
The default path must produce byte-identical output to today's path except for
the intentional schema additions.

### 3.2 Fail closed

An unknown edge widens liveness. A dynamic access, computed property, reflection
pattern, unresolved import, parse failure, or framework component body makes a
candidate blocked, not deletable. New analyses may add evidence, but only the
existing reachability proof plus verification can authorize deletion.

### 3.3 Evidence is a list, not a boolean

Never collapse evidence into one score. Every candidate carries:

- what supports it,
- what contradicts it,
- what could not be checked,
- how complete each signal is.

A candidate with no runtime coverage is not "safe"; it is "uncovered, with a
gap." The gap is part of the report.

### 3.4 New analyses cannot create deletion authority

- Type-aware analysis can suppress a candidate or add evidence. It cannot create
  one.
- Runtime coverage can raise confidence when code ran. Absence of coverage is a
  gap, not proof.
- Duplication can propose a merge. It cannot delete live code.
- CSS, flags, security, and health findings are advisory unless they pass the
  same proof pipeline as today's candidates.
- Build evidence can add liveness but can never authorize deletion.

### 3.5 Determinism

- Stable sort order for every collection.
- `BTreeMap`/`BTreeSet` for anything that reaches output.
- No timestamps, random IDs, absolute host paths, locale-dependent formatting,
  or hash-map iteration in artifacts.
- Content-addressed fingerprints for clone groups, candidates, and coverage
  inputs.
- Two runs on the same input produce byte-identical JSON.

### 3.6 Performance isolation

- New analyses are opt-in and separately cached.
- A new analysis cache key includes `ANALYSIS_VERSION`, the analysis name, the
  analysis options hash, and the input graph hash.
- Expensive work never runs inside `analyze` or `scan`.
- Optional packages are dynamically imported; they are not in the CLI bundle.
- Every new analysis has a benchmark with a stated budget.

### 3.7 One concern per PR

Each feature below is sliced into PR-sized steps. A PR adds one analysis, one
schema, one command, and its fixtures. Do not mix a new analysis with a
refactor of the graph builder.

---

## 4. Target execution model

### 4.1 Layers

```
Layer 0  Base graph (always on, cached)
         parse → summaries → resolve → graph → reachability → candidates

Layer 1  Cheap graph projections (always on, derived, no extra I/O)
         unused files, internal-only exports, dependency evidence, cycles

Layer 2  Opt-in analyses (separate command or config flag, separately cached)
         duplication, health, architecture policy, styling, flags,
         runtime coverage, type-aware confirmation, security

Layer 3  Host verification (never in engine)
         worktree apply, checks, test impact, mutation, receipts, PR
```

### 4.2 Command behavior

| Command | Runs Layer 0 | Runs Layer 2 | Runs Layer 3 |
| --- | --- | --- | --- |
| `shrike scan` | yes | no | no |
| `shrike report` | yes | only with `--with <analysis>` | no |
| `shrike delta` | yes (base + head) | no | no |
| `shrike plan` | yes | only with `--with <analysis>` | no |
| `shrike clean` | yes | only with `--with <analysis>` | yes |
| `shrike dupes` | yes | duplication | no |
| `shrike health` | yes | health | no |
| `shrike arch` | yes | architecture | no |
| `shrike flags` | yes | flags | no |
| `shrike style` | yes | styling | no |
| `shrike coverage` | yes | coverage join | no |
| `shrike verify` | no | no | yes |
| `shrike mutation` | yes | no | yes |

### 4.3 Cache layout

```
.shrike/cache/
  manifest.json
  snapshots/<snapshot-key>.json
  analyses/
    dupes/<options-hash>-<graph-hash>.json
    health/<options-hash>-<graph-hash>.json
    arch/<options-hash>-<graph-hash>.json
    flags/<options-hash>-<graph-hash>.json
    style/<options-hash>-<graph-hash>.json
    coverage/<input-hash>-<graph-hash>.json
  tokens/<lexer-version>-<content-hash>.bin   (optional, later)
```

Analysis caches are disposable. A missing or invalid cache recomputes; it never
changes the answer.

---

## 5. Unified cleanup model (P0-1)

This is the foundation. Without it, every new analysis becomes a bolt-on with
its own output shape and its own confidence rules.

### 5.1 Why the current model is insufficient

Today a candidate is a symbol key or a file path. That cannot express:

- a dependency with no import site,
- a class member used only through an interface,
- a duplicate block that should be merged rather than deleted,
- a feature flag whose branch is dead,
- a CSS class with no template reference,
- a candidate that is statically dead but runtime-hot,
- a candidate with an explicit evidence gap.

### 5.2 Core types

Add to `shrike-core` (new module `cleanup.rs`):

```rust
pub enum CleanupKind {
    UnusedExport,
    UnusedFile,
    UnusedDependency,
    UnusedMember,
    UnusedCss,
    UnusedAsset,
    UnusedRoute,
    DeadTest,
    StaleFlag,
    DeadBranch,
    GuardAndGo,
    DuplicateCode,
    PublicApiReduction,
}

pub enum Confidence {
    Proven,    // reachability proof + complete evidence + verification plan
    Strong,    // reachability proof + most evidence, gaps listed
    Probable,  // one strong signal, material gaps
    Blocked,   // unknown edge or policy prevents deletion
}

pub enum EvidenceStatus {
    Supports,
    Contradicts,
    Unknown,
}

pub struct Evidence {
    pub kind: String,          // "reachability", "type-check", "runtime", ...
    pub status: EvidenceStatus,
    pub source: String,        // "engine", "tsc", "v8", "build", "tests", ...
    pub coverage: String,      // "complete", "partial", "unavailable"
    pub detail: String,        // human-readable, deterministic
}

pub struct EvidenceGap {
    pub kind: String,          // "dynamic-import", "computed-access", ...
    pub reason: String,
    pub remediation: String,   // what the user can provide to close it
}

pub struct Impact {
    pub lines: u32,
    pub bytes: u64,
    pub symbols: u32,
    pub files: u32,
    pub dependencies: u32,
    pub context_tokens: u64,   // estimated, deterministic
    pub bundle_bytes: Option<u64>,
    pub routes: u32,
}

pub struct Risk {
    pub public_api: bool,
    pub runtime_hot: bool,
    pub test_coverage: String, // "covered", "uncovered", "unknown"
    pub churn: Option<u32>,    // commit count, no timestamps
    pub dynamic: bool,
}

pub struct VerificationPlan {
    pub checks: Vec<String>,
    pub tests: Vec<String>,       // selected test files, deterministic order
    pub removal_assertion: bool,
    pub require_evidence: Vec<String>,
    pub bisect: bool,
}

pub struct CleanupCandidate {
    pub id: String,               // content-addressed
    pub kind: CleanupKind,
    pub subject: String,          // symbol key, file path, package name, ...
    pub confidence: Confidence,
    pub evidence: Vec<Evidence>,
    pub gaps: Vec<EvidenceGap>,
    pub action: String,           // "delete-symbol", "merge-duplicate", ...
    pub impact: Impact,
    pub risk: Risk,
    pub verification: VerificationPlan,
}
```

`id` is `blake3(kind + subject + action + sorted evidence kinds)`. It is stable
across runs and machines.

### 5.3 Where the model lives

- `shrike-core::cleanup` holds the types, because both the engine and host need
  them.
- The engine emits `CleanupCandidate` only for kinds it can prove from the
  graph: unused export, unused file, unused member (when promoted), dead branch,
  guard-and-go, duplicate code (when the clone analysis runs).
- The host adds evidence and actions it owns: dependencies, type-check, runtime
  coverage, tests, CSS, flags, security.
- `packages/protocol/src/index.ts` mirrors the types. `schemas/cleanup-report`
  gains a `candidates` array.

### 5.4 Relationship to the existing cleanup report

The current `cleanup-report.schema.json` is a projection of the snapshot or
delta. Keep that behavior. Add an optional `candidates` array and an optional
`evidenceSummary` object. Existing fields remain. This is a minor version bump
(`1.0` → `1.1`) because the additions are optional. When every consumer reads
the new fields, make them required in `2.0`.

Do not replace `groups` and `protected`. They are already used by the TUI,
report renderer, and fixtures. The new model is additive.

### 5.5 CLI projection

```
shrike scan --json                 # current behavior, plus candidates when --cleanup
shrike report --cleanup            # human report grouped by kind and confidence
shrike explain <candidate-id>      # evidence, gaps, action, verification plan
shrike plan --cleanup              # batches by action, conflict-aware
```

`shrike explain` is important: it is how an agent or reviewer sees why a
candidate is safe, what is missing, and what will run after deletion.

### 5.6 Tests

- Rust unit tests for ID stability, ordering, and confidence rules.
- A fixture that emits one candidate of each kind and asserts the JSON shape.
- A must-not-report case where a dynamic access forces `Blocked`.
- A determinism test that runs the projection twice and compares bytes.
- A schema instance test under `fixtures/report/`.

### 5.7 Acceptance criteria

- Every existing candidate still appears with the same subject and reason.
- `shrike report --cleanup` groups by kind, confidence, and action.
- `shrike explain` prints evidence and gaps for a candidate.
- No default-path timing regression (bench before/after).
- `ANALYSIS_VERSION` bumped once for the snapshot addition.

---

## 6. P0-2: Duplication detection

This is the highest-value new analysis. It directly answers "where is the same
code repeated?" and it is the natural second action after deletion: merge.

### 6.1 Scope

- JavaScript and TypeScript only: `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`.
- Skip `.d.ts`, generated files, minified files, and files over 1 MB.
- Skip files with `parseStatus != ok`.
- Component files (`.vue`, `.svelte`, `.astro`) are excluded from token clones
  until their template/script parsing is complete. Reporting a clone inside a
  body Shrike cannot parse would be a false positive.
- CSS duplication is a separate styling feature (P1-4), not part of this crate.

### 6.2 Crate

New crate `crates/shrike-clones`:

```
src/lib.rs        public API
src/lexer.rs      deterministic JS/TS lexer
src/tokens.rs     token normalization and fingerprints
src/index.rs      rolling-hash index and match extension
src/group.rs      clone groups, families, filtering
src/types.rs      serializable records
src/tests.rs
```

Dependencies: `shrike-core`, `shrike-syntax` (for spans and file metadata),
`blake3`, `rayon` (already in the workspace), `serde`.

No process spawns, no network, no source text in the serialized output.

### 6.3 Lexer

The lexer must handle the full JS/TS lexical grammar:

- identifiers, keywords, numeric/string/template literals,
- regex literals (context-sensitive),
- comments (skipped, but line count preserved),
- JSX text and tags,
- TypeScript type syntax tokens,
- optional chaining, nullish coalescing, decorators, private names.

Implementation options, in order:

1. If the pinned `oxc_parser` exposes a stable lexer API, use it and wrap it in a
   deterministic token stream. Verify the API against the pinned version before
   committing to it.
2. Otherwise, implement `lexer.rs` against the ECMAScript lexical grammar and
   validate it with a corpus of real files. The lexer is the only new
   language-specific code; it must have a fuzz/property test that asserts no
   panic and stable token spans.

The lexer emits:

```rust
pub struct Token {
    pub kind: TokenKind,
    pub text: String,   // normalized
    pub span: Span,
}
```

Normalization:

- Type-1 (`strict`): exact identifier and literal text.
- Type-2 (`mild`): identifiers → `$ID`, literals → `$LIT`, strings keep length
  class? No: replace with `$STR`; numeric with `$NUM`; template chunks with
  `$TMPL`. Keep punctuation and keywords.
- Type-3 (`weak`): Type-2 tokens plus a similarity threshold over candidate
  windows.

Comments and whitespace are not tokens. Semicolons are kept only if present;
ASI is not reconstructed. This is deterministic and language-agnostic enough for
clones.

### 6.4 Algorithm

Phase A — tokenize:

- Read files in parallel with `rayon`.
- Tokenize each file into a `Vec<Token>`.
- Store only in memory; do not serialize token streams in the first version.
- Optional token cache later: `.shrike/cache/tokens/<lexer-version>-<content-hash>.bin`.

Phase B — index:

- For each file, slide a window of `min_tokens` (default 50).
- Compute a rolling polynomial hash over token kinds + normalized text.
- Insert `(hash, file, start_token)` into a `BTreeMap<u64, Vec<Occurrence>>`.
- A hash collision is resolved by comparing the token slice; never trust the
  hash alone.

Phase C — extend:

- For each bucket with ≥2 occurrences, extend the match token-by-token while
  tokens are equal and spans remain in the same file.
- Keep maximal matches; drop matches fully contained in a longer match.
- Enforce `min_lines` (default 5) and `min_tokens` (default 50).
- Enforce a per-group instance cap (default 50) and a global group cap
  (default 1,000) to bound output.

Phase D — group:

- A clone group is a set of instances with the same normalized token sequence.
- Group ID: `dup:<blake3(first 16 hex of normalized tokens)>`.
- Sort instances by `(file, start byte)`.
- Sort groups by `(-lines, -instances, fingerprint)`.
- A clone family groups clone groups that share ≥2 files or overlap in spans.
  Family ID: `fam:<blake3(sorted group ids)>`.

Phase E — filter:

- Drop groups where every instance is in generated or unparsed code.
- Drop groups where every instance is inside a single symbol and the symbol is
  already a deletion candidate; the deletion subsumes the clone.
- Keep groups that cross files or cross symbols.

### 6.5 Complexity and budgets

- Tokenization: O(total tokens), parallel.
- Index: O(total tokens) expected, O(n²) worst case on highly repetitive input;
  cap the bucket size and total matches.
- Memory: token stream ~24–40 bytes/token; 10M tokens ≈ 240–400 MB, which is too
  high for the 600 MB RSS budget if run alongside the graph. Mitigations:
  - Run duplication as a separate command, after the graph snapshot is written
    and the snapshot memory is dropped.
  - Stream files in batches of 512; keep only hashes and spans for completed
    batches.
  - Store token text as interned `u32` IDs per batch; drop the batch after
    indexing.
  - Target: 10,000 files, 10M tokens, ≤ 6 s and ≤ 600 MB for `shrike dupes` on
    the benchmark machine. If the target is missed, add the token cache and/or
    reduce the default window.

### 6.6 Output schema

New `schemas/duplication.schema.json`:

```json
{
  "schemaVersion": "1.0",
  "graphHash": "blake3:...",
  "options": {
    "mode": "mild",
    "minLines": 5,
    "minTokens": 50,
    "near": false
  },
  "summary": {
    "files": 0,
    "tokens": 0,
    "groups": 0,
    "instances": 0,
    "duplicatedLines": 0,
    "duplicatedPercent": 0
  },
  "cloneGroups": [
    {
      "id": "dup:...",
      "lines": 17,
      "tokens": 120,
      "instances": [
        { "file": "src/a.ts", "startLine": 3, "endLine": 19, "start": 0, "end": 0 }
      ],
      "family": "fam:..."
    }
  ],
  "diagnostics": []
}
```

`duplicatedPercent` is basis points to avoid floats in output? Use an integer
`duplicatedBasisPoints` like the cleanup report. Prefer integers everywhere.

### 6.7 Candidate projection

For each clone group:

- If one instance is dead and the others are live: emit `DuplicateCode` with
  action `delete-dead-instance`. Confidence follows the dead instance's proof.
- If all instances are live: emit `DuplicateCode` with action
  `merge-duplicate`. Confidence is at most `Probable`; verification is required.
- If the group is inside one file and one symbol: emit `extract-helper`.
- If the group is a clone family with ≥3 groups between the same files: emit one
  `merge-duplicate` candidate for the family, not three.

The candidate's `impact.lines` is the removable line count, not the total clone
size. For a merge, it is the smaller instance's line count (the lines that
disappear after extraction), with a note that the shared helper adds lines back.

### 6.8 CLI

```
shrike dupes [--mode strict|mild|weak] [--near] [--min-lines N] [--min-tokens N]
             [--json] [--fail-on <basis-points>] [--baseline <file>]
```

- Human output: clone groups, instances, family, duplicated percent.
- `--json` emits the schema.
- `--fail-on` exits non-zero when duplication exceeds the threshold.
- `--baseline` filters groups already accepted.

### 6.9 Tests and fixtures

- `fixtures/duplication/` with:
  - exact copy (Type-1),
  - renamed copy (Type-2),
  - near copy with one changed line (Type-3, `--near`),
  - JSX copy,
  - template literal copy,
  - regex-vs-division ambiguity,
  - clone family across three files,
  - single-file clone that is subsumed by a dead symbol,
  - generated file excluded,
  - unparsed component excluded.
- Must-not-report cases:
  - two short similar functions below `min_tokens`,
  - common boilerplate that is intentionally repeated,
  - a clone where one instance is in a public API (merge candidate, not
    deletion),
  - a file with a parse error (excluded, diagnostic only).
- Determinism: run twice, compare bytes.
- Benchmark: `node benchmarks/harness.mjs --analysis dupes --files 10000`.

### 6.10 Acceptance criteria

- `shrike dupes` finds the Type-1/2 fixtures and not the must-not-report cases.
- `--near` finds the Type-3 fixture with no new false positives in the corpus.
- Output is byte-identical across two runs and across `--threads 1` vs default.
- Default `analyze` timing is unchanged.
- `shrike dupes` meets its own budget on the benchmark.

---

## 7. P0-3: Expand deletion actions

Shrike can delete exports and files. To minimize code, it must remove the other
things agents leave behind.

### 7.1 Dependencies

Current state: `packages/cli/src/dependencies.ts` computes unused and unlisted
dependencies as advisory evidence. It never removes them.

Plan:

1. Promote dependency candidates into the unified model with
   `kind: UnusedDependency`, `action: remove-dependency`.
2. Extend `shrike clean` with `--deps`. The verifier:
   - edits `package.json` (and workspace package manifests),
   - runs the project's package manager in lockfile-only mode,
   - runs the configured checks,
   - reverts on failure.
3. Never remove when any of these hold:
   - the package is a `peerDependency` or `optionalDependency`,
   - it appears in `bundledDependencies`/`bundleDependencies`,
   - it is referenced by `bin`, `exports`, `types`, `main`, `module`, `browser`,
     `scripts`, or a config file Shrike can see,
   - it is a workspace package,
   - it is in `publicApi` or `ignoreDependencies`,
   - a dynamic import, string reference, or unresolved edge could reach it,
   - the package manager is not detected.
4. Misplaced dependencies (dev vs prod) are a separate action
   `move-dependency`; do not mix it with removal.
5. Lockfile changes are never hand-edited. The verifier runs the package
   manager; the resulting lockfile is part of the diff and the receipt.

Tests:

- `fixtures/verification/` case that removes one unused dependency and keeps a
  peer dependency.
- A must-not-report case with a dependency used only in a config file.
- A must-not-report case with a dependency used only in a dynamic import.
- A fake package manager in the test harness to assert the command and timeout.

### 7.2 Class, enum, and namespace members

Current state: advisory diagnostics only.

Plan:

1. Keep them advisory by default.
2. Promote a member to `UnusedMember` only when:
   - the container is not exported and not used outside its file, or
   - the member is `private`/`#private` and the container's escapes are known,
   - there is no computed access (`obj[key]`), spread, `Object.keys`,
     `for...in`, `JSON.stringify`, decorator, or reflection on the container,
   - there is no `eval`/`new Function` in the file,
   - type-aware confirmation says the member is not part of an interface or
     override.
3. Enum members: account for reverse mapping (`Enum[value]`), `const enum`
   inlining, and string enums. If the enum escapes, block.
4. Namespace members: block on dynamic access or `export *`.
5. Action: `remove-member`. The verifier applies the member removal and runs
   typecheck first, then tests.

Tests:

- Fixture with a private unused member (candidate).
- Fixture with an exported class member used through an interface (blocked).
- Fixture with `obj[key]` (blocked).
- Fixture with an enum reverse mapping (blocked).
- Fixture with a namespace `export *` (blocked).

### 7.3 CSS and assets

This is P1-4 in analysis terms, but the action belongs here so the model is
complete.

- `remove-css-class`, `remove-css-token`, `remove-keyframes`, `remove-font-face`,
  `remove-asset`.
- Only CSS Modules and scoped styles are deletion candidates by default.
- Global CSS classes are advisory: external HTML, CMS content, and runtime code
  can use them.
- Assets in `public/` are advisory: URLs can be external.
- Dynamic class names (`styles[name]`, `clsx(cond && x)`, template literals)
  block the candidate.
- The verifier runs the build and any visual/route checks configured by the
  project. Shrike does not invent a screenshot diff.

### 7.4 Feature-flag branches

- `remove-flag-branch` after a flag is proven retired.
- The flag analysis (P1-3) produces the evidence; the action removes the dead
  branch and the flag read.
- Never remove the provider SDK call unless the provider is fully removed and
  the build passes.
- The verifier runs tests that cover both branches before removal and the
  remaining branch after removal.

### 7.5 Assets, i18n, env, and config keys

Phase 2 of the action work. The same reference-search model:

- i18n keys: only when translation files and call sites are static; dynamic keys
  block.
- env vars: only when all reads are static and there is no `process.env` spread
  or dynamic access.
- config keys: only when the config schema and all readers are known.
- Each action is opt-in; none is part of default `clean`.

### 7.6 Routes, pages, and endpoints

A route is an entry, so it is never a dead-code candidate. Removing a route is a
product decision. Plan:

- Report `unreferenced-route` only with build evidence and explicit
  `--routes`.
- Never auto-delete a route.
- The action is `remove-route`, and the verifier requires a build plus a route
  manifest diff.

### 7.7 Tests, fixtures, stories, and snapshots

- A test that imports only deleted code becomes a candidate after the deletion
  cascade.
- A test that protects live behavior is never a candidate.
- Stories and fixtures are candidates only when their component/consumer is
  dead and the framework entry does not protect them.
- Action: `remove-test`, `remove-story`, `remove-fixture`.
- The verifier runs the remaining tests; it does not delete a test that is the
  only coverage for a live symbol.

### 7.8 Acceptance criteria

- Each new action has a schema, a CLI flag, a verifier path, and a fixture.
- No action is enabled by default except the existing export/file deletion.
- Every action fails closed on an unknown edge.
- Receipts record the action, the exact spans, and the check results.

---

## 8. P0-4: Test coverage and deletion-sensitive verification

Shrike's verifier is its moat. The research says ordinary tests often do not
check removal. The verifier must prove the deletion actually happened and did
not leave a guarded copy.

### 8.1 Test coverage mapping

New optional package `packages/coverage`:

- Inputs: Istanbul `coverage-final.json`, V8 coverage directories, and a
  normalized JSON format.
- Map coverage file paths to repository-relative POSIX paths.
- Map function/line ranges to `SymbolRecord.span`.
- Output per candidate: `covered`, `uncovered`, `partial`, `unknown`.
- No timestamps in the artifact. A run is identified by the input hash and a
  run count, not a date.

CLI:

```
shrike coverage --tests ./coverage
shrike report --with coverage
```

Accuracy:

- Positive coverage is evidence of liveness. It can block a deletion or lower
  confidence.
- Absence of coverage is a gap. It never authorizes deletion by itself.
- A file with no coverage record is `unknown`, not `uncovered`.

### 8.2 Test impact selection

Given a candidate, select:

1. Test files that import the candidate file or a reverse dependency.
2. Test files that import a symbol in the candidate's SCC.
3. The project's configured smoke test set.
4. Fall back to the full suite when selection is incomplete.

The selection is deterministic and recorded in the verification plan. The
verifier runs the selected set first; if any fail, it does not proceed to the
full suite.

### 8.3 Deletion coverage

After applying a batch, the verifier compares the diff to the planned spans:

- `plannedLines`: lines the plan says will be removed.
- `removedLines`: lines actually removed.
- `retainedLines`: planned lines still present.
- `addedLines`: new lines in the same hunk.

Rules:

- If `removedLines / plannedLines < 0.95`, the batch fails with
  `incomplete-deletion`.
- If planned lines remain but are wrapped in a new guard/fallback/try-catch, the
  batch fails with `guard-and-go`.
- If the diff removes lines outside the planned spans, the batch fails with
  `out-of-scope-deletion`.
- The receipt records all four counts and the exact spans.

This is the strongest defense against the measured failure mode: an agent that
"passes" by keeping the code.

### 8.4 Removal assertion

Optional generated check for high-risk deletions:

- A small script asserts that the symbol/file/export is absent after the change.
- It runs only in the after state.
- It is stored in the receipt, not committed to the project.
- It fails if the code remains, including under a guard.

This is not a replacement for tests. It is a proof that the deletion was
complete.

### 8.5 Receipt additions

Extend `schemas/receipt.schema.json`:

```json
{
  "deletionCoverage": {
    "plannedLines": 0,
    "removedLines": 0,
    "retainedLines": 0,
    "addedLines": 0,
    "outOfScopeLines": 0,
    "verdict": "complete"
  },
  "evidence": [
    { "kind": "runtime", "status": "supports", "coverage": "complete" }
  ],
  "gaps": [
    { "kind": "dynamic-import", "reason": "..." }
  ]
}
```

The receipt is content-addressed. New fields are additive; bump the receipt
schema minor version.

### 8.6 Tests

- Fixture where a check passes but the deletion is incomplete → verifier fails.
- Fixture where a check passes but the code is retained under a guard → fails
  with `guard-and-go`.
- Fixture where an out-of-scope line is removed → fails.
- Fixture where coverage is absent → candidate is `unknown`, not deleted.
- Fixture where coverage is positive → candidate is blocked.

### 8.7 Acceptance criteria

- `shrike verify` reports deletion coverage for every batch.
- Incomplete and guarded deletions fail closed.
- Test selection is deterministic and recorded.
- No default-path timing change.

---

## 9. P0-5: Runtime coverage

Runtime coverage is the strongest positive evidence that code is used. It is
also the easiest evidence to misread. Treat it as a signal, never as authority.

### 9.1 Inputs

- V8: `NODE_V8_COVERAGE=<dir>` output.
- Istanbul: `coverage-final.json`.
- OpenTelemetry: a normalized JSON export with function names and hit counts.
- A project can also provide a simple `{ "files": { "src/a.ts": { "functions": [...] } } }`
  format.

### 9.2 Package

`packages/coverage` (TypeScript), because the formats are JavaScript-ecosystem
formats and the host already owns file I/O. The engine does not parse coverage.

The package:

1. Reads the input.
2. Normalizes paths.
3. Joins to the snapshot's symbols by file and span.
4. Emits a deterministic `coverage.json` with `inputHash`, `records`, `summary`.

### 9.3 Join rules

- A symbol is `covered` if any covered range overlaps its declaration span.
- A symbol is `uncovered` if the file has coverage data and no range overlaps.
- A symbol is `unknown` if the file has no coverage data, the format is
  unsupported, or the source map is missing.
- A file-level record is `covered` if any function in it is covered.
- Never infer coverage from a bundle or a build manifest. That is build
  evidence, not runtime evidence.

### 9.4 Confidence integration

| Static proof | Runtime | Result |
| --- | --- | --- |
| dead | uncovered | `Strong` (not `Proven`; coverage can be incomplete) |
| dead | covered | `Blocked` (runtime says live) |
| dead | unknown | `Probable` with gap |
| live | uncovered | not a candidate; report `cold-code` advisory |
| live | covered | not a candidate |

`Proven` requires the existing reachability proof plus complete evidence and a
successful verification plan. Runtime coverage alone never reaches `Proven`.

### 9.5 CLI

```
shrike coverage --runtime ./coverage --json
shrike report --with runtime
shrike plan --with runtime
```

### 9.6 Tests

- V8 fixture with one covered and one uncovered function.
- Istanbul fixture with partial coverage.
- Missing source map → `unknown`.
- Covered dead candidate → `Blocked`.
- Uncovered live candidate → advisory only.
- Determinism: same input hash, same output bytes.

### 9.7 Acceptance criteria

- Coverage never creates a candidate.
- Covered candidates are blocked.
- Unknown is distinguishable from uncovered.
- No timestamps in the artifact.

---

## 10. P0-6: Type-aware confirmation

Shrike is syntactic. It fails closed on unknown edges, but it still cannot see
interface contracts, overrides, declaration merging, or package consumers. The
TypeScript checker can confirm or refute a candidate.

### 10.1 Package

New optional package `packages/type-aware`:

- Depends on `typescript` (peer or optional).
- Not bundled into the CLI.
- CLI dynamically imports it; if missing, reports `type_aware_unavailable` and
  continues without it.

Why optional: adding `typescript` to the CLI bundle would increase install size
and startup time for every user, including those who never use the feature.

### 10.2 Inputs

- The repository's `tsconfig.json` (or the configured path).
- The candidate list from the snapshot.
- The source files.

### 10.3 Checks

For each candidate:

- Is the symbol referenced by any type in the program?
- Is it a member of an interface or a class that implements an interface?
- Is it an override?
- Is it exported through a package `exports` map or a declaration file?
- Is it merged with another declaration?
- Is it used in a type-only position that the graph treats as a type edge?

Output:

```json
{
  "candidate": "src/a.ts#foo",
  "status": "confirmed-dead | confirmed-live | unknown",
  "reason": "no type reference",
  "tsVersion": "5.x",
  "programHash": "blake3:..."
}
```

### 10.4 Rules

- `confirmed-live` blocks deletion.
- `confirmed-dead` raises confidence but does not authorize deletion by itself.
- `unknown` (compiler error, missing config, timeout) keeps the candidate at its
  previous confidence and adds a gap.
- Never use the checker to create a candidate.

### 10.5 Performance

- Build the program once per run, not per candidate.
- Use an incremental program and a timeout (default 60 s).
- Cache by `graphHash + tsconfig hash + TypeScript version`.
- Run only on candidates, never on the whole repository.
- If the program is larger than a configured cap, report `unknown` rather than
  spending unbounded time.

### 10.6 Tests

- Interface implementation fixture: candidate blocked.
- Override fixture: blocked.
- Type-only reference fixture: blocked.
- Truly unused export: confirmed dead.
- Compiler error: unknown, not dead.
- Missing package: `type_aware_unavailable`, exit code unchanged.

### 10.7 Acceptance criteria

- Type-aware never creates a candidate.
- A missing optional package does not fail the command.
- The default path does not load TypeScript.
- The cache key includes the TypeScript version.

---

## 11. P0-7: Guard-and-Go detection and agent session cleanup

This is the agent-native differentiator. The research measured the exact
failure: an agent keeps the code and wraps it in a guard. No mainstream tool
detects it.

### 11.1 Guard-and-Go detection

Where: `crates/shrike-delta/src/guard.rs` (new module), using base and head
snapshots plus the changed-edge attribution that already exists.

Signals:

1. A symbol or block was live in the base and is dead in the head.
2. Its declaration is still present in the head.
3. The head adds a conditional, early return, `try/catch`, `??`, `||`, or
   fallback on the path that used to reference it.
4. The head removes the last live reference in the same hunk.
5. The declaration's span is unchanged or only wrapped.

Report:

```json
{
  "code": "guard_and_go",
  "severity": "warning",
  "file": "src/a.ts",
  "span": { ... },
  "details": {
    "symbol": "src/a.ts#oldPath",
    "baseWitness": "entry -> ... -> oldPath",
    "headGuard": "if (false) { ... }",
    "retainedLines": 12
  }
}
```

False-positive controls:

- Require the symbol to be dead by reachability in the head.
- Require the guard to be on the path that used to reference it.
- Do not flag legitimate error handling, feature flags, deprecation shims, or
  public API compatibility wrappers.
- Allow `// shrike-ignore guard-and-go` with a reason.
- Only run on a delta, not on a single snapshot.

Action: `remove-guarded-code`. The verifier requires deletion coverage and a
removal assertion.

### 11.2 Agent session cleanup

Where: `packages/agent` and `packages/cli`.

Current behavior: the post-agent hook computes a delta after the agent stops.
Extend:

1. Capture a session base commit/ref before the agent starts (the hook already
   knows the base).
2. After the agent stops, run `shrike delta --base <session-base>`.
3. Filter to code added or modified during the session (changed files plus the
   whole-graph orphan delta).
4. Emit a bounded `SessionCleanupBrief`:
   - newly dead symbols/files,
   - duplicate blocks introduced,
   - new dependencies with no use,
   - Guard-and-Go findings,
   - exact spans to delete,
   - the verification command.
5. `shrike clean --session` runs the normal verified pipeline on that brief.
6. The brief is content-addressed by the session base and head; no timestamps.

Attribution:

- Use commit trailers if present (`Co-authored-by`, agent name).
- Otherwise attribute to the session, not to a model.
- Never invent an author or model. Unknown attribution is `unknown`.

### 11.3 CLI and MCP

```
shrike guard --base <ref>          # Guard-and-Go findings
shrike clean --session             # verified cleanup of the session delta
```

MCP tools:

- `cleanup_candidates` (bounded, with spans),
- `explain_candidate`,
- `verify_deletion`,
- `session_cleanup_brief`.

The MCP output is capped and read-only, as today.

### 11.4 Tests

- Delta fixture: base live, head dead, code retained under `if (false)` →
  `guard_and_go`.
- Delta fixture: base live, head dead, code deleted → no finding.
- Delta fixture: legitimate feature flag → no finding.
- Session fixture: agent adds an unused export and a duplicate block → brief
  contains both with spans.
- Suppression fixture: `// shrike-ignore guard-and-go` hides the finding.

### 11.5 Acceptance criteria

- Guard-and-Go is reported only on a delta.
- The finding includes the base witness and the retained span.
- Session cleanup uses the existing verified pipeline.
- No timestamps or model names are invented.

---

## 12. P1-1: Complexity and health

Complexity is not dead code, but it is a cleanup target and a risk signal for
deletion. It is cheap to compute from the AST, and it makes the report useful
for "what should I simplify?" without turning Shrike into a dashboard.

### 12.1 Crate

`crates/shrike-health`:

- cyclomatic complexity,
- cognitive complexity,
- function length, parameter count, nesting depth,
- file function count and lines,
- optional CRAP score when coverage is available,
- optional maintainability index later.

### 12.2 Algorithm

Walk the AST once per file, only when `shrike health` runs:

- Cyclomatic: 1 + `if`, `else if`, `for`, `while`, `do`, `case`, `catch`, `&&`,
  `||`, `??`, ternary, optional catch binding? Keep the rule table documented
  and tested.
- Cognitive: increments for nesting and breaks in linear flow; follows the
  published Sonar rules; document the exact table.
- CRAP: `comp² * (1 - coverage)² + comp`; coverage is per function; if unknown,
  omit.
- Hotspots: `complexity × churn`, where churn is the number of commits touching
  the file in a configurable window. Churn is host-side (`git log`), not engine.
  No timestamps in the artifact; use commit count and a relative rank.

### 12.3 Output

`schemas/health.schema.json`:

```json
{
  "schemaVersion": "1.0",
  "graphHash": "blake3:...",
  "functions": [
    {
      "symbol": "src/a.ts#f",
      "cyclomatic": 23,
      "cognitive": 32,
      "lines": 39,
      "params": 4,
      "nesting": 3,
      "crap": 552.0
    }
  ],
  "files": [],
  "hotspots": [],
  "summary": { "functions": 0, "highComplexity": 0 }
}
```

Floats are a determinism risk. Use integer basis points for CRAP and scores, or
serialize floats with a fixed format. Prefer integers.

### 12.4 CLI

```
shrike health [--threshold 20] [--crap-threshold 30] [--hotspots] [--json]
```

### 12.5 Accuracy and performance

- Complexity is a fact about the AST; it is not a deletion candidate.
- A high-complexity function is a refactor target, not dead code.
- Run only on request; do not add metrics to the base snapshot.
- O(AST) per file; target ≤ 15% of parse time for `shrike health`.

### 12.6 Tests

- One function per construct with a known complexity.
- Nested function test.
- JSX branch test.
- CRAP with coverage and without.
- Determinism: sorted by `(-cyclomatic, symbol)`.

---

## 13. P1-2: Architecture cycles and boundaries

### 13.1 Cycles

`shrike-arch` reads `GraphSnapshot.sccs`:

- A cycle is an SCC with more than one symbol or a self-loop.
- Group by file and by package.
- Report the shortest cycle path (reuse the existing witness/path machinery).
- Sort by `(-size, first file)`.

No new graph work is required; the SCC pass already exists.

### 13.2 Boundaries

Config:

```ts
interface ZoneRule {
  name: string;
  include: string[];
  allow: string[];   // zone names this zone may import
  deny: string[];    // explicit denies win
}
```

Presets:

- `layered`: `ui -> features -> services -> data -> core`.
- `hexagonal`: `adapters -> application -> domain`; domain imports nothing.
- `feature-sliced`: slices may import shared, not each other.
- `deep-modules`: public entry only; no deep imports.

The check is an edge-zone join:

1. Map each file to a zone (first matching rule wins; deterministic order).
2. For each edge, if the target zone is not allowed, emit a violation.
3. Policy rules: forbidden imports/calls by pattern (e.g., `child_process` in
   client code, `server-only` in client).
4. Report the edge, source zone, target zone, and the rule.

### 13.3 Output and CLI

`schemas/architecture.schema.json`:

```json
{
  "schemaVersion": "1.0",
  "graphHash": "blake3:...",
  "cycles": [],
  "violations": [],
  "summary": { "cycles": 0, "violations": 0 }
}
```

```
shrike arch [--zones <config>] [--json]
shrike guard <file>    # pre-change check: would this file create a cycle/violation?
```

### 13.4 Accuracy

- Cycles are facts.
- Boundary violations are policy, not dead code.
- A violation never authorizes deletion.
- Unknown zones are reported, not guessed.

### 13.5 Tests

- Two-file cycle, three-file cycle, self-loop.
- Zone allow/deny, first-match order.
- Unknown zone diagnostic.
- `guard` on a file that would create a cycle.
- Determinism: sorted by `(source, target, rule)`.

---

## 14. P1-3: Feature flags

### 14.1 Crate

`crates/shrike-flags`:

- Detect flag reads from:
  - `process.env.X`, `import.meta.env.X`, `Deno.env.get("X")`,
  - LaunchDarkly `variation`, `boolVariation`, `stringVariation`,
  - GrowthBook `useFeature`, `getFeatureValue`,
  - Unleash, Flagsmith, PostHog, Split, custom config objects,
  - constant booleans and config keys.
- Record every read site with a span.
- Record the declaration/definition when visible.
- Classify state: `on`, `off`, `unknown`.

### 14.2 Retirement reasons

- `single-read-site`: one read, and the flag is not public.
- `test-only`: all reads are in test files.
- `literal-constant`: the flag is a constant `true`/`false`.
- `identical-branches`: both branches are identical.
- `empty-branch`: one branch is empty.
- `guards-dead-code`: the flag guards code that is already dead.
- `defined-never-read`: a declaration with no read.

Each reason has a confidence cap. `defined-never-read` is `Strong` only if the
flag is not exported and no dynamic access exists.

### 14.3 Age

Age is host-side (`git blame`), opt-in with `--flag-age`. The engine artifact
contains no dates. The host adds `ageDays` to the report, not to the engine
snapshot. If git history is unavailable, `ageDays` is `null`.

### 14.4 Output and CLI

`schemas/flags.schema.json`:

```json
{
  "schemaVersion": "1.0",
  "graphHash": "blake3:...",
  "flags": [
    {
      "name": "NEW_CHECKOUT",
      "provider": "env",
      "state": "off",
      "readSites": [{ "file": "src/a.ts", "span": {} }],
      "retirement": ["single-read-site", "literal-constant"]
    }
  ],
  "summary": { "flags": 0, "retirable": 0 }
}
```

```
shrike flags [--flag-age] [--max-age-days 180] [--json]
```

### 14.5 Accuracy

- Dynamic access (`flags[name]`) widens; no retirement.
- Unknown provider: report the read, no retirement reason.
- Never remove the provider SDK automatically.
- A flag that guards dead code is a Guard-and-Go signal, not a deletion
  authorization.

### 14.6 Tests

- Env flag with one read → retirable.
- SDK flag with two reads → not retirable.
- Constant false flag → literal-constant.
- Identical branches → identical-branches.
- Dynamic access → blocked.
- Test-only flag → test-only.
- Age with a fake git history.

---

## 15. P1-4: Styling and CSS

### 15.1 Crate

`crates/shrike-css`:

- Parse CSS, SCSS, CSS Modules.
- Extract classes, `@keyframes`, `@font-face`, custom properties, `url()`
  references.
- Detect duplicate declaration blocks.
- Detect broken references (class used but not defined; keyframe referenced but
  not defined; `var()` with no definition).
- Selector complexity (specificity, nesting depth).

Use a small, deterministic CSS parser. `lightningcss` is a candidate, but its
transforms must not run; only the parser/AST. If its AST is unstable across
versions, pin it and add a version to the analysis cache key.

### 15.2 Reference search

- React/JSX: `className="a b"`, `className={styles.a}`, `clsx`, `cn`, template
  literals with static parts.
- CSS Modules: `import styles from "./x.module.css"`; `styles.a` is a use;
  `styles[name]` is dynamic and blocks.
- Vue/Svelte/Astro: Shrike currently does not parse component bodies. Do not
  report unused classes in those files; emit `styling_unparsed_component` and
  fail closed.
- Global CSS: advisory only by default. A class may be used by external HTML,
  a CMS, or runtime code. Require `--css-scope global --allow-unused` to report.
- `public/` assets: advisory only.

### 15.3 Output and CLI

`schemas/styling.schema.json`:

```json
{
  "schemaVersion": "1.0",
  "graphHash": "blake3:...",
  "unusedClasses": [],
  "duplicateBlocks": [],
  "brokenReferences": [],
  "summary": { "classes": 0, "unused": 0, "duplicates": 0 }
}
```

```
shrike style [--css-scope module|global] [--json]
```

### 15.4 Accuracy

- Only CSS Modules and scoped styles are deletion candidates by default.
- Dynamic class names block.
- Unparsed component bodies block.
- Global CSS and `public/` assets are advisory.
- Duplicate blocks are merge candidates, not deletions.

### 15.5 Tests

- CSS Module with one used and one unused class.
- `styles[name]` → blocked.
- Global class → advisory.
- Duplicate block → merge candidate.
- Broken keyframe reference → diagnostic.
- Unparsed Vue component → diagnostic, no candidate.

---

## 16. P1-5: Semantic similar code

### 16.1 Why opt-in and host-side

Semantic similarity needs a model. A model is non-deterministic across versions,
large, and slow. It must never enter the engine or the default path.

### 16.2 Package

`packages/similar`:

- Uses a pinned local embedding model (or a user-provided command).
- Embeds function bodies from `SymbolRecord` spans.
- Cosine similarity, threshold (default 0.85).
- Clusters by similarity; outputs candidates with a score and a disclaimer.
- Caches embeddings by `contentHash + modelVersion`.

### 16.3 Output

`schemas/similar.schema.json`:

```json
{
  "schemaVersion": "1.0",
  "model": "pinned-id",
  "candidates": [
    {
      "a": "src/a.ts#f",
      "b": "src/b.ts#g",
      "score": 0.91,
      "disclaimer": "candidate, not proof; review both functions"
    }
  ]
}
```

### 16.4 Rules

- A score is not a probability and not proof.
- Never auto-merge.
- The verifier can run a merge only after a human/agent writes the merge patch.
- The engine never runs the model.

### 16.5 Tests

- Two semantically similar functions → candidate.
- Two unrelated functions → no candidate.
- Same input → same output (model pinned, deterministic sort).
- Missing model → `similar_unavailable`, exit code unchanged.

---

## 17. P1-6: Mutation testing

### 17.1 Package

`packages/mutation`:

- Mutators: boolean flip, comparison flip, arithmetic operator, return value,
  remove call, optional chain, string literal, boundary (`>=`/`>`).
- Target: changed code by default; `--all` explicit.
- Run the project's test command per mutant, with a timeout.
- Baseline run first; skip if the baseline fails.
- Parallel workers; each worker uses a copy of the worktree or a temp checkout.
- Report killed, survived, no-coverage, timeout.

### 17.2 Safety

- Only run on a clean worktree.
- Allowlisted environment, same as the verifier.
- No network.
- Skip generated/vendor files.
- Skip side-effectful files unless `--unsafe`.
- Never mutate a public API without `--include-public`.

### 17.3 Output and CLI

`schemas/mutation.schema.json`:

```json
{
  "schemaVersion": "1.0",
  "target": "src/a.ts",
  "mutants": [
    { "span": {}, "mutator": "comparison", "status": "survived" }
  ],
  "summary": { "killed": 0, "survived": 0, "scoreBasisPoints": 0 }
}
```

```
shrike mutation [--changed] [--all] [--json]
```

### 17.4 Rules

- A surviving mutant is evidence of weak tests, not dead code.
- Mutation results can raise the verification tier for a deletion; they never
  authorize deletion.
- Not part of `report`, `health`, or `clean` by default.

### 17.5 Tests

- One mutant per operator with a known test.
- Surviving mutant fixture.
- Baseline failure → no mutation run.
- Timeout → `timeout`, not `survived`.
- Determinism: sorted by `(file, span, mutator)`.

---

## 18. P1-7: Security candidates

Security is adjacent to cleanup: dead code that is also dangerous is still
worth removing. But taint analysis is a separate product. Keep it as candidates,
opt-in, and never auto-fix.

### 18.1 Crate

`crates/shrike-security`:

- Source → sink pattern matching with a limited sanitizer model.
- Sources: `req.query`, `req.body`, `req.params`, `process.argv`, `process.env`,
  `window.location`, `document.location`, `postMessage`, cookies, headers.
- Sinks: `child_process.exec/spawn`, `eval`, `new Function`, `innerHTML`,
  `dangerouslySetInnerHTML`, `document.write`, `fetch` URL, SQL string
  concatenation, `fs` paths.
- Sanitizers: validation libraries, `parseInt`, `encodeURIComponent`,
  `escapeHtml`, parameterized queries, `path.resolve` + prefix check (partial).
- Client/server secret leaks: reuse the existing `client_server_leaks`
  diagnostics and extend them to env var names.

### 18.2 Output and CLI

`schemas/security.schema.json`:

```json
{
  "schemaVersion": "1.0",
  "graphHash": "blake3:...",
  "candidates": [
    {
      "source": "req.query.cmd",
      "sink": "exec",
      "path": ["src/a.ts#handler", "src/a.ts#run"],
      "sanitized": false,
      "confidence": "probable"
    }
  ],
  "blindSpots": []
}
```

```
shrike security [--json]
```

### 18.3 Rules

- Candidates only. Never delete or rewrite.
- Report blind spots (dynamic sinks, unknown sanitizers).
- A security candidate can raise the priority of a dead-code candidate, not
  create one.
- No network, no code execution.

---

## 19. P1-8: Baselines and suppressions

These are adoption features. Without them, a repository with existing findings
cannot turn on the gate.

### 19.1 Baselines

- `shrike baseline save --output .shrike/baseline.json`
- `shrike report --baseline .shrike/baseline.json`
- `shrike baseline prune` removes entries that no longer match.
- Baseline entries are content-addressed candidate IDs, not line numbers.
- A baseline never hides a new candidate; it only hides a known one.
- Baseline files are deterministic and committed.

### 19.2 Suppressions

- `// shrike-ignore-next-line <kind> -- <reason>`
- `// shrike-ignore-file <kind> -- <reason>`
- Parse comments in `shrike-syntax`; attach to the summary; the engine filters
  candidates.
- `shrike suppressions` lists suppressions with no matching finding (stale).
- `shrike suppressions --check` fails on a new suppression without a reason.
- The PR diff rule `added-suppression` warns when a change adds a suppression
  for a finding it also introduces.

### 19.3 Rules

- A suppression cannot hide an unknown edge; it can only hide a candidate that
  the engine already proved.
- A suppression without a reason is a warning, not a silent pass.
- Baselines and suppressions are host-side filters; the engine still emits the
  candidate, so `explain` can show it.

### 19.4 Tests

- Baseline save/load/prune round trip.
- Suppression next-line and file.
- Stale suppression detection.
- Added-suppression diff rule.
- Determinism: baseline bytes stable.

---

## 20. P2: Product surface

These do not change what Shrike can prove. They are sequenced after the
deletion loop is strong.

### 20.1 LSP and VS Code

- New `packages/lsp` with `textDocument/publishDiagnostics`, code actions for
  deletion, and `shrike explain` hover.
- Uses `shrike scan --json` and `shrike explain`; no new analysis.
- Watch mode: `shrike scan --watch` with a debounce; reuse the snapshot cache.
- VS Code extension is a thin client.

### 20.2 Visualization

- `shrike viz` writes a self-contained HTML file from JSON.
- Lenses: dead code, duplication, health, architecture, coverage.
- No engine changes.

### 20.3 Plugin API

- Host-side only: config adapters for entries, file types, and reporters.
- No arbitrary code in the engine.
- A plugin manifest with a name, version, and capabilities.
- `shrike plugin-check` validates a plugin without running it.

### 20.4 Migration

- `shrike migrate` reads Knip, Fallow, jscpd, ts-prune, depcheck, and unimported
  configs and writes `shrike.config.ts`.
- Never silently changes behavior; print a diff and require `--write`.

### 20.5 Reporters

- SARIF 2.1.0, CodeClimate, GitLab Code Quality, GitHub annotations.
- All are projections of the same candidate model.
- No new analysis.

### 20.6 Badge and dashboard

- A badge is generated in CI from the report; it is not an analysis artifact.
- A dashboard is a static HTML page; no server.

### 20.7 Cleanup benchmark

- A separate `benchmarks/cleanup/` suite of real JS/TS repositories and
  deletion tasks.
- Metrics: deletion coverage, regression rate, false-positive rate, runtime.
- Compare Shrike, Knip, Fallow, jscpd, and coding agents.
- This is a research artifact, not a shipped command.

---

## 21. Schema and protocol changes

### 21.1 New schemas

| Schema | Purpose | Version |
| --- | --- | --- |
| `duplication.schema.json` | Clone groups and families | 1.0 |
| `health.schema.json` | Complexity and hotspots | 1.0 |
| `architecture.schema.json` | Cycles and boundary violations | 1.0 |
| `styling.schema.json` | CSS findings | 1.0 |
| `flags.schema.json` | Flag reads and retirement | 1.0 |
| `coverage.schema.json` | Coverage records | 1.0 |
| `similar.schema.json` | Semantic candidates | 1.0 |
| `mutation.schema.json` | Mutation results | 1.0 |
| `security.schema.json` | Security candidates | 1.0 |

Each schema has:

- `schemaVersion` (const),
- `graphHash` (except mutation/similar, which may use an input hash),
- deterministic arrays with documented sort order,
- `diagnostics` where applicable,
- `additionalProperties: false`.

### 21.2 Changed schemas

- `cleanup-report.schema.json`: add optional `candidates`, `evidenceSummary`,
  `gaps`, `actions`. Bump to `1.1`.
- `receipt.schema.json`: add `deletionCoverage`, `evidence`, `gaps`. Bump to
  `1.1`.
- `config.schema.json`: add `analysis`, `cleanup`, `suppressions`,
  `baselines`. Bump to `1.1`.
- `graph-snapshot.schema.json`: only if a field is added to the base snapshot.
  Prefer not to. If added, bump `SNAPSHOT_SCHEMA_VERSION` and
  `ANALYSIS_VERSION`.
- `protocol.schema.json`: add new command payloads. Additive; bump
  `PROTOCOL_VERSION` only for a breaking envelope change.

### 21.3 Protocol commands

Add to `COMMANDS` in `crates/shrike-protocol/src/types.rs`:

```
dupes, health, arch, flags, style, coverage, security
```

Host-side only (no engine command): `type-aware`, `similar`, `mutation`,
`baseline`, `suppressions`, `guard`, `session`.

Each engine command:

- takes a `root`, `config`, and analysis options,
- returns a typed result plus diagnostics,
- never mutates the repository,
- is deterministic.

### 21.4 Version bumps

| Change | `ANALYSIS_VERSION` | `SNAPSHOT_SCHEMA_VERSION` | `PROTOCOL_VERSION` |
| --- | --- | --- | --- |
| New cleanup candidate projection in snapshot | yes | no | no |
| New optional analysis command | no | no | no |
| New field in `GraphSnapshot` | yes | yes | no |
| New command in `COMMANDS` | no | no | no |
| Breaking request/response shape | no | no | yes |
| Receipt/cleanup-report/config schema | no | no | no (artifact version) |

The rule from `docs/architecture.md` still applies: a changed graph-hash
fixture without a version bump in the same PR is a blocker.

---

## 22. Config changes

Add to `ShrikeConfig` in `packages/cli/src/config.ts`:

```ts
export interface AnalysisConfig {
  duplication: {
    enabled: boolean;
    mode: "strict" | "mild" | "weak";
    near: boolean;
    minLines: number;
    minTokens: number;
    maxGroups: number;
  };
  health: {
    enabled: boolean;
    complexityThreshold: number;
    crapThreshold: number;
    hotspots: boolean;
  };
  architecture: {
    enabled: boolean;
    preset: "layered" | "hexagonal" | "feature-sliced" | "deep-modules" | null;
    zones: ZoneRule[];
  };
  styling: {
    enabled: boolean;
    scope: "module" | "global";
  };
  flags: {
    enabled: boolean;
    providers: string[];
    maxAgeDays: number | null;
  };
  coverage: {
    runtime: string | null;
    tests: string | null;
  };
  typeAware: {
    enabled: boolean;
    tsconfig: string | null;
    timeoutMs: number;
  };
}

export interface CleanupConfig {
  includeKinds: string[];       // empty means all supported
  excludeKinds: string[];
  confidenceThreshold: "proven" | "strong" | "probable";
  requireRemovalAssertion: boolean;
  guardAndGo: boolean;
  sessionCleanup: boolean;
  contextCost: boolean;
}

export interface SuppressionConfig {
  enabled: boolean;
  requireReason: boolean;
  baseline: string | null;
}
```

Defaults:

- All `enabled` flags are `false` except `cleanup.guardAndGo` (true on delta)
  and `suppression.enabled` (true).
- `duplication`: `mild`, `near: false`, `minLines: 5`, `minTokens: 50`,
  `maxGroups: 1000`.
- `health`: `complexityThreshold: 20`, `crapThreshold: 30`.
- `typeAware`: `timeoutMs: 60000`.
- `cleanup.confidenceThreshold: "strong"`.

The config schema is updated in the same PR. `DEFAULT_CONFIG` must match the
schema exactly; `scripts/check-schemas.mjs` and `validate-instances.mjs` catch
drift.

---

## 23. CLI and MCP surface

### 23.1 CLI

```
shrike report [--cleanup] [--with dupes,health,coverage,...] [--baseline FILE]
shrike scan [--cleanup]
shrike dupes [options]
shrike health [options]
shrike arch [options]
shrike flags [options]
shrike style [options]
shrike coverage --runtime DIR | --tests FILE
shrike similar [--model ID]
shrike mutation [--changed|--all]
shrike security
shrike guard --base REF
shrike explain <candidate-id>
shrike baseline save|prune
shrike suppressions [--check]
shrike clean --session
shrike clean --deps --members --css --flags
```

Every command supports `--json`, writes only to stdout via `cli`, returns an
exit code, and never calls `process.exit` in a library.

### 23.2 MCP

Add bounded, read-only tools:

- `cleanup_candidates` — filtered, capped, with spans and confidence.
- `explain_candidate` — evidence and gaps.
- `verify_deletion` — runs the verifier on a candidate set.
- `duplication_groups` — clone groups and families.
- `coverage_status` — per-candidate coverage.
- `session_cleanup_brief` — the post-agent brief.
- `cleanup_budget` — current dead weight, duplication, new deps.

Output caps and the read-only contract stay as today. The MCP server never
deletes; it returns a plan the agent can execute through the CLI.

### 23.3 Agent hook

The post-agent hook:

1. Reads the session base.
2. Runs `shrike delta --base <session-base> --json`.
3. Adds `shrike guard --base <session-base>`.
4. Emits a bounded brief with exact spans.
5. Optionally runs `shrike clean --session` only when the user configured it.

The hook has a hard time budget and fails open (returns the brief) rather than
blocking the agent.

---

## 24. Performance safeguards

### 24.1 Default path

- No new I/O in `analyze`, `scan`, `delta`, `plan`, or `clean` unless the
  analysis is requested.
- No new crate is linked into the engine's hot path unless it is called.
- Optional packages are dynamically imported.
- The snapshot JSON stays the same size unless a field is intentionally added.

### 24.2 Budgets

| Path | Budget |
| --- | --- |
| 1,000 files cold | ≤ 1.5 s (unchanged) |
| 1,000 files warm | ≤ 400 ms (unchanged) |
| 10,000 files cold | ≤ 6 s, ≤ 600 MB (unchanged) |
| 1,000-file warm delta | ≤ 1 s (unchanged) |
| `shrike dupes` 10,000 files | ≤ 6 s, ≤ 600 MB (target) |
| `shrike health` 10,000 files | ≤ 15% over parse time |
| `shrike arch` 10,000 files | ≤ 200 ms |
| `shrike style` 10,000 files | ≤ 1 s |
| `shrike flags` 10,000 files | ≤ 10% over parse time |
| `shrike coverage` join | ≤ 500 ms for 1M records |

If a budget is missed, the feature ships behind a flag and the plan is updated
with the measured number. Do not silently raise the default budget.

### 24.3 Memory

- Stream clone detection in batches; do not hold all token streams at once.
- Drop the AST after each file; only summaries survive.
- Cap analysis output (`maxGroups`, `maxCandidates`, `maxRecords`).
- Use `BTreeMap`/`BTreeSet`; avoid duplicating large strings.
- Coverage records store spans and counts, not source text.

### 24.4 Parallelism

- `rayon` for per-file work.
- Deterministic merge after parallel work: collect into `BTreeMap`, then sort.
- Never let thread count change output.
- The determinism gate runs with `--threads 1` and default.

### 24.5 Benchmarks

Extend `benchmarks/harness.mjs`:

```
node benchmarks/harness.mjs --files 10000 --runs 7
node benchmarks/harness.mjs --files 10000 --analysis dupes
node benchmarks/harness.mjs --files 10000 --analysis health
node benchmarks/harness.mjs --files 10000 --analysis arch
```

Report the machine and commit with every number. Benchmarks are not CI gates;
they are evidence in the PR.

---

## 25. Accuracy safeguards

### 25.1 Fail-closed matrix

| Situation | Result |
| --- | --- |
| Parse error | no candidate; diagnostic |
| Unresolved import | widen liveness; no candidate on that path |
| Dynamic import with unknown specifier | widen liveness |
| Computed member access | block member candidate |
| `eval`/`new Function` | block all candidates in the file |
| Decorator/reflection | block member candidate |
| Framework component body unparsed | block CSS/class candidate |
| Public API / declaration file | never a deletion candidate |
| Generated file | excluded by default |
| TypeScript compiler error | `unknown`, not dead |
| Coverage missing | `unknown`, not uncovered |
| Flag provider unknown | no retirement reason |
| CSS class dynamic | block class candidate |
| Route file | entry, never a deletion candidate |

### 25.2 Evidence fusion

Confidence is computed from evidence, not from a single detector:

```
Proven   = reachability proof
         + no contradicting evidence
         + complete evidence for the candidate kind
         + verification plan available
Strong   = reachability proof
         + no contradicting evidence
         + at most one material gap
Probable = one strong signal, or reachability proof with material gaps
Blocked  = any unknown edge, public API, runtime coverage, or policy
```

The exact matrix per kind is documented in `shrike-core::cleanup` and tested.

### 25.3 Contradictions

A contradiction always wins:

- runtime coverage says the code ran,
- type-check says a type references it,
- build evidence says the route/chunk exists,
- a test imports it,
- a public API exports it,
- a dynamic access can reach it.

### 25.4 False-positive corpus

Every new detector adds cases to
`fixtures/must-not-report/cases/<name>/` and the manifest. A gated rule needs a
two-sided case: protected where the rule applies, reportable where it does not.

### 25.5 Differential testing

Where a competitor has a stable output, add a differential fixture:

- duplication vs jscpd,
- unused exports/dependencies vs Knip,
- cycles vs madge/dependency-cruiser (if available offline).

Differential tests use committed expected outputs; no network at test time.
Disagreements are documented, not automatically "fixed" to match.

---

## 26. Testing and gates

### 26.1 Layers

| Layer | Command | New coverage |
| --- | --- | --- |
| Rust unit | `cargo test --workspace` | New crates and modules |
| Node unit | `pnpm run test:node` | CLI, verifier, coverage, mutation, similar |
| Fixtures | `node scripts/run-fixtures.mjs --engine` | New fixture directories |
| Fixture contract | `node scripts/verify-fixtures.mjs` | Manifests and expected outputs |
| Corpus | `node scripts/check-corpus.mjs` | Must-not-report cases |
| Differential | `node scripts/differential.mjs` | Dupes/exports/deps |
| E2E prune | `node scripts/e2e-prune.mjs` | New actions |
| E2E clean-all | `node scripts/e2e-clean-all.mjs` | New actions |
| Schemas | `node scripts/check-schemas.mjs` | New schemas |
| Instances | `node scripts/validate-instances.mjs` | New artifacts |
| Docs | `node scripts/check-docs.mjs` | New pages |
| Links | `node scripts/check-links.mjs` | New links |
| Full | `node scripts/check.mjs` | Everything above |

### 26.2 Fixtures to add

```
fixtures/duplication/
fixtures/health/
fixtures/architecture/
fixtures/styling/
fixtures/flags/
fixtures/coverage/
fixtures/guard/
fixtures/cleanup/
fixtures/must-not-report/cases/<new cases>/
```

Each fixture has:

- `manifest.json` with the command, options, and expected output,
- input files,
- `expected.json` (deterministic),
- a README with the rule and the false-positive control.

### 26.3 Determinism gate

Extend the existing CI determinism check:

- Run each new analysis twice on the same fixture.
- Compare bytes.
- Run with `--threads 1` and default; compare bytes.
- Fail on any timestamp, absolute path, or unordered array.

### 26.4 Performance gate

- The default-path benchmark is compared before/after in the PR.
- A regression over 10% fails review, not CI (machine variance).
- New analysis benchmarks are reported, not gated, until stable.

### 26.5 Release gates

Before a release:

```bash
pnpm install
cargo build --release -p shrike-engine
pnpm -r typecheck
pnpm run lint
pnpm test
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
node scripts/check.mjs
node scripts/check-docs.mjs
node scripts/check-links.mjs
```

The PR records the commands and their output, not a claim of success.

---

## 27. Phased delivery

Each phase is one or more PRs. A phase is done when its acceptance criteria and
gates pass.

### Phase 0 — Foundations (1–2 PRs)

- `shrike-core::cleanup` types.
- `cleanup-report` 1.1 with optional `candidates`.
- `packages/protocol` mirror.
- `shrike explain` skeleton.
- Config `analysis`/`cleanup`/`suppressions` blocks with defaults off.
- Fixtures for the model.
- `ANALYSIS_VERSION` bump if the snapshot changes.

Gate: `cargo test`, `pnpm test`, `check-schemas`, `validate-instances`,
determinism, default benchmark unchanged.

### Phase 1 — Duplication (2–3 PRs)

- `shrike-clones` lexer + index + groups.
- `shrike dupes` command + schema.
- Candidate projection (`merge-duplicate`, `delete-dead-instance`).
- Fixtures and corpus.
- Benchmark.

Gate: Type-1/2 fixtures pass, `--near` Type-3 passes, must-not-report passes,
determinism passes, default path unchanged.

### Phase 2 — Dependencies and members (2 PRs)

- Dependency candidates + `clean --deps`.
- Member promotion + `clean --members`.
- Verifier paths and fixtures.

Gate: peer/optional/dynamic cases protected; lockfile only via package manager;
receipts record the action.

### Phase 3 — Coverage and deletion-sensitive verification (2–3 PRs)

- `packages/coverage` import/join.
- Test impact selection.
- Deletion coverage and removal assertion.
- Receipt 1.1.

Gate: incomplete/guarded deletions fail; coverage never creates a candidate;
determinism passes.

### Phase 4 — Type-aware confirmation (1–2 PRs)

- `packages/type-aware` optional.
- CLI integration and cache.
- Fixtures for interface/override/type-only/error.

Gate: missing package is graceful; confirmed-live blocks; confirmed-dead does
not authorize alone; default path does not load TypeScript.

### Phase 5 — Guard-and-Go and session cleanup (2 PRs)

- `shrike-delta::guard`.
- `shrike guard`.
- Session brief and `clean --session`.

Gate: guard fixture reports; legitimate guard does not; session brief is
bounded; suppression works.

### Phase 6 — Health (1–2 PRs)

- `shrike-health` metrics.
- `shrike health` command and schema.
- Hotspots (host-side churn).

Gate: metric fixtures pass; determinism passes; opt-in only.

### Phase 7 — Architecture (1–2 PRs)

- `shrike-arch` cycles from SCC.
- Zone rules and presets.
- `shrike arch`, `shrike guard <file>`.

Gate: cycle/violation fixtures pass; unknown zone diagnostic; no new graph work.

### Phase 8 — Flags (1–2 PRs)

- `shrike-flags` providers and retirement reasons.
- `shrike flags`.
- Optional age.

Gate: provider fixtures pass; dynamic access blocks; no dates in engine output.

### Phase 9 — Styling (2 PRs)

- `shrike-css` parser and reference search.
- `shrike style`.
- CSS Module candidates, global advisory.

Gate: CSS Module fixture passes; dynamic class blocks; unparsed component
blocks; duplicate block merge candidate.

### Phase 10 — Semantic similar code (1–2 PRs)

- `packages/similar`.
- Pinned model and cache.
- `shrike similar`.

Gate: candidate fixture passes; missing model graceful; no engine dependency.

### Phase 11 — Mutation (2 PRs)

- `packages/mutation`.
- Mutators, runner, schema.
- `shrike mutation`.

Gate: operator fixtures pass; baseline failure stops; timeout distinct; clean
worktree only.

### Phase 12 — Security (2 PRs)

- `shrike-security` source/sink patterns.
- `shrike security`.
- Blind spots.

Gate: candidate fixture passes; sanitizer fixture does not; no auto-fix.

### Phase 13 — Baselines and suppressions (1–2 PRs)

- Baseline save/load/prune.
- Suppression comments and stale detection.
- Added-suppression diff rule.

Gate: round trip passes; stale detection; reason required.

### Phase 14 — P2 surface (as needed)

- LSP/VS Code/watch.
- Visualization.
- Plugin API.
- Migration.
- SARIF/CodeClimate/GitLab.
- Badge/dashboard.
- Cleanup benchmark.

Each P2 item is its own PR and must not change the engine's analysis output.

---

## 28. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| Duplication is too slow on large repos | Separate command, batched streaming, token cap, benchmark, optional token cache |
| Clone detection produces noisy groups | Min lines/tokens, maximal-match filtering, family grouping, baseline, must-not-report corpus |
| CSS analysis is noisy | CSS Modules only by default, dynamic classes block, global CSS advisory, unparsed components block |
| Type-aware slows the CLI | Optional package, dynamic import, candidate-only, timeout, cache |
| Runtime coverage is misread as proof | Absence is `unknown`, positive coverage blocks, never `Proven` alone |
| Guard-and-Go false positives | Require base witness + head guard + dead reachability; suppression; two-sided fixtures |
| New schemas fragment the contract | Shared `shrike-core::cleanup` types, one candidate model, schema validation gate |
| Optional packages creep into the CLI bundle | `scripts/check-package.mjs` + dynamic import + no static dependency |
| Performance regression | Default path unchanged, opt-in analyses, benchmarks in every PR, 10% review threshold |
| Determinism regression | BTree collections, content hashes, two-run byte comparison, thread-count test |
| Scope creep into a linter | Every feature must feed Detect/Prove/Decide/Transform/Verify/Prevent/Measure; scores alone are out |
| False confidence in LLM/semantic results | Semantic is host-side, opt-in, scored as a candidate, never auto-merged |
| Security false positives | Candidates only, blind spots, no auto-fix, review required |
| Baseline hides new findings | Baseline keys are content-addressed; new candidates never match; stale prune |
| Suppression hides unknown edges | Suppression filters only proven candidates; unknown edges still widen liveness |

---

## 29. Non-goals

- No Python, Java, Go, Rust, or multi-language analysis. Shrike is JS/TS.
- No general-purpose linter. A style rule that does not feed cleanup is out.
- No hosted dashboard or account system.
- No LLM in the engine. The analyzer stays deterministic.
- No auto-merge of semantic similar code.
- No auto-deletion from runtime coverage alone.
- No auto-deletion of public API, routes, or global CSS.
- No plugin code execution inside the engine.
- No score-only features. A health score must lead to a refactor or deletion
  action.
- No copying Fallow's full surface. Breadth is only useful if it strengthens the
  deletion loop.

---

## 30. Acceptance criteria for the whole plan

Shrike can claim the deletion-engine position when all of these are true:

1. **Detect** — a JS/TS repository can be scanned for unused exports, files,
   dependencies, members, CSS, flags, duplicates, dead branches, and
   Guard-and-Go in one tool, with each finding mapped to the unified candidate
   model.
2. **Prove** — every candidate shows evidence, contradictions, gaps, and a
   confidence level. Unknown edges block deletion.
3. **Decide** — candidates are grouped by action, confidence, impact, and risk;
   `shrike plan` produces conflict-aware batches.
4. **Transform** — exports, files, dependencies, members, CSS, flags, and
   duplicates have verified actions. Duplicates are merged only through the
   verifier.
5. **Verify** — every batch runs baseline → apply → checks → compare → bisect →
   revert-or-keep; deletion coverage catches incomplete and guarded deletions;
   receipts record evidence and gaps.
6. **Prevent** — the PR delta gate, post-agent hook, session cleanup, and
   Guard-and-Go detection stop agents from re-adding dead code.
7. **Measure** — dead weight, deletion coverage, duplication, context cost, and
   cleanup velocity are reported from the same artifacts.

Performance: the default path stays within the existing budgets. Accuracy: the
must-not-report corpus grows with every detector and no new analysis can
authorize a deletion on its own.

---

## 31. First PR sequence

If implementation starts tomorrow, the order is:

1. `feat(core): add cleanup candidate and evidence model`
2. `feat(schema): add cleanup candidates to the cleanup report`
3. `feat(cli): add shrike explain`
4. `feat(clones): add deterministic JS/TS tokenizer`
5. `feat(clones): add clone group detection`
6. `feat(cli): add shrike dupes`
7. `test(fixtures): add duplication fixtures and corpus cases`
8. `feat(plan): add merge-duplicate action`
9. `feat(verifier): add deletion coverage`
10. `feat(delta): add Guard-and-Go detection`

Each PR is independently reviewable, has one concern, and ships with its
fixtures and gate output. Do not start a later PR before the earlier one lands;
the model and the verifier are dependencies for everything else.

---

## 32. Summary

Shrike already has the hardest part: a deterministic reachability graph, a
fail-closed proof model, and a verifier that applies, checks, bisects, and
reverts. The gap is breadth of detection and depth of evidence.

This plan closes the gap without turning Shrike into a linter or a dashboard:

- **P0** adds the unified candidate model, duplication, expanded deletion
  actions, test/runtime coverage, type-aware confirmation, and Guard-and-Go.
- **P1** adds health, architecture, flags, styling, semantic similarity,
  mutation, security, and baselines.
- **P2** adds the editor, visualization, plugin, migration, reporter, and
  benchmark surface.

Every feature is opt-in, separately cached, deterministically ordered, and
unable to authorize deletion on its own. The default path stays fast. The
verifier stays the authority. The result is a tool that can say, with evidence:
this code is unnecessary, here is the proof, here is the exact diff, and here is
the receipt that the application still works.
