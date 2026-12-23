# Testing, fixtures, and gates

## Test layers

| Layer | Command | What it covers |
| --- | --- | --- |
| Rust unit/integration | `cargo test --workspace` | Parsers, resolver, graph, delta, plan, engine |
| Parser oracle | `node scripts/check-parser-oracle.mjs`; `cargo test -p shrike-syntax --test typescript_oracle` | Declaration, import, and export summaries against the TypeScript compiler |
| Regression matrix | `node scripts/check-regressions.mjs` | Every historical `fix:` commit on the current branch is named in `docs/bug-regressions.md` by hash or exact subject (skips a shallow clone) |
| Node tests | `pnpm run test:node` | CLI contracts, verifier, receipts, agent, action |
| Both | `pnpm test` | Runs the two above in sequence |
| Fixture matrix | `node scripts/run-fixtures.mjs --engine` | Delta, verification, build, build-graph fixtures |
| Fixture contract | `node scripts/verify-fixtures.mjs` | Executes verification fixtures: verified, rejected, bisected, and recovery scenarios |
| Analysis fixtures | `node scripts/check-analysis-fixtures.mjs` | Health, architecture, flags, and styling rule fixtures |
| Fixture expected | `node scripts/check-fixture-expected.mjs` | Fixture manifests and deterministic `expected.json` contracts |
| Cleanup fixtures | `node scripts/check-cleanup-fixtures.mjs` | Unified candidates, misplaced dependencies, flag branches, Guard-and-Go, coverage joins, and string-surface search |
| Cleanup benchmark | `node scripts/check-cleanup-benchmark.mjs` | Deletion-task scoring, fixture coverage, and false-positive rate |
| Benchmark truth | `node scripts/check-benchmark-truth.mjs` | Planted dead/live symbols, traps, and delta agreement at 200 files |
| Duplication fixtures | `node scripts/check-duplication.mjs` | Lexer, normalization, grouping, and family fixtures |
| Determinism | `node scripts/check-determinism.mjs` | Byte-identical opt-in analyses across thread counts |
| Metamorphic | `node scripts/check-metamorphic.mjs` (add `--repo <directory>`) | A cache hit, the commit tree, a comment, CRLF, or a package name leaves the findings unchanged; needs no labels |
| End-to-end prune | `node scripts/e2e-prune.mjs` | Apply, verify, revert, receipt on real scenarios |
| End-to-end clean --all | `node scripts/e2e-clean-all.mjs` | Dry-run, current-state deletion, receipt, protected/live code |
| End-to-end deps | `node scripts/e2e-deps.mjs` | Unused-dependency removal, peer/bundled protection, lockfile regeneration, missing manager refusal |
| End-to-end move deps | `node scripts/e2e-move-deps.mjs` | One-sided prod/dev moves, peer/optional/bundled protection, lockfile regeneration, missing manager refusal |
| End-to-end members | `node scripts/e2e-members.mjs` | Member removal spans, verification, receipt, dynamic-access blocking |
| End-to-end CSS | `node scripts/e2e-css.mjs` | Whole-rule CSS Module removal, keyframes, font faces, custom-property tokens, verification, receipt |
| End-to-end flags | `node scripts/e2e-flags.mjs` | Literal-constant branch removal, verification, receipt |
| End-to-end surface | `node scripts/e2e-surface.mjs` | Env/i18n/config/asset removal, fail-closed dynamic access, rejected revert |
| End-to-end dupes merge | `node scripts/e2e-dupes-merge.mjs` | Human merge patch verification, unrelated patch rejection, rejected revert |
| End-to-end session | `node scripts/e2e-session.mjs` | Changed-file session cleanup and its receipt |
| Corpus | `node scripts/check-corpus.mjs`, `node scripts/corpus-runner.mjs` | Must-not-report false-positive corpus |
| Differential | `node scripts/differential.mjs` (add `--fixture fixtures/differential-glob`) | Agreement with knip and depcheck |
| Differential duplication | `node scripts/differential-dupes.mjs` | Agreed, Shrike-only, and jscpd-only file pairs |
| Public skill | `node scripts/check-skills.mjs` | Frontmatter, links, command allowlist, budgets, LF, and source/dist parity |
| Skill evals | `evals/skills/shrike/` | Manual trigger/safety matrix; the deterministic report/delta smoke test runs in `scripts/test-install.mjs` |
| Everything local | `node scripts/check.mjs` | Schemas, receipts, package, corpus, fixtures, e2e, skills |

CI (`.github/workflows/ci.yml`) adds `cargo fmt --check`, clippy with
`-D warnings`, `cargo audit`, `cargo deny check`, `cargo check --workspace` on
macOS and Windows, `pnpm audit --prod`, `pnpm -r typecheck`, locked installs,
clean-machine package installs, the `node scripts/check.mjs` gate suite (run
in the node job), the fixture contract gate
(`node scripts/verify-fixtures.mjs`), schema/fixture/corpus/e2e-prune gates,
and a byte-identical determinism check. Run the local equivalents before
opening a PR.

## Adding regression coverage

Choose the smallest layer that pins the behavior:

- **False positive (live code reported dead):** add a case under
  `fixtures/must-not-report/cases/<name>/` and register it in
  `fixtures/must-not-report/manifest.json`. Run
  `node scripts/corpus-runner.mjs` and `node scripts/check-corpus.mjs`. A case
  must assert both sides when the rule is gated (protected on one side,
  reportable on the other).
- **Delta or reachability behavior:** add a scenario under `fixtures/delta/`
  with its manifest and expected output, then run
  `node scripts/run-fixtures.mjs --engine`. The corpus expansion generator is
  `node scripts/generate-corpus-expansion.mjs` when a batch of protected cases
  needs to be added.
- **Verification behavior:** add a scenario under `fixtures/verification/` and
  run `node scripts/e2e-prune.mjs`; for current-state cleanup, also run
  `node scripts/e2e-clean-all.mjs`.
- **Opt-in analysis rule (health, architecture, flags, styling):** add a
  scenario under `fixtures/<analysis>/` and its expectation to that directory's
  `manifest.json`, regenerate `expected.json` with
  `node scripts/check-fixture-expected.mjs --write`, then run
  `node scripts/check-analysis-fixtures.mjs`.
- **Duplication rule:** add a scenario under `fixtures/duplication/` and its
  expectation to `fixtures/duplication/manifest.json`, then run
  `node scripts/check-duplication.mjs`.
- **Unified candidate, Guard-and-Go, coverage join, or string surface:** add a
  scenario under `fixtures/cleanup/`, `fixtures/guard/`, `fixtures/coverage/`,
  or `fixtures/surface/` and its expectation to that directory's `manifest.json`,
  then run `node scripts/check-cleanup-fixtures.mjs`.
- **Competitor disagreement:** add to `fixtures/differential/` (or the glob
  variant) and run `node scripts/differential.mjs`; for duplication, add to
  `fixtures/duplication-differential/` and run
  `node scripts/differential-dupes.mjs`.
- **Parser summary change:** add the syntax family to
  `scripts/check-parser-oracle.mjs`, regenerate
  `fixtures/parser-oracle/oracle.json` with `--write`, then run the Rust
  `typescript_oracle` test. The oracle is generated from TypeScript; do not
  hand-edit it.
- **Pure function or protocol bug:** a Rust `#[test]` or a `*.test.mjs` beside
  the package source is enough.
- **Public skill behavior:** edit `skills/shrike/`, then run
  `node scripts/check-skills.mjs` and the install tests. A new shipped skill
  needs a malformed-case in the validator self-test and an eval entry.

Rules of thumb:

1. Every bug fix gets a regression case that fails before the fix.
2. Bump `ANALYSIS_VERSION` in `crates/shrike-engine/src/cache.rs` when analysis
   output changes, then clear `.shrike/cache/` locally.
3. Keep fixtures deterministic and self-contained; no network at test time.
4. A schema change requires updated fixtures plus `node scripts/check-schemas.mjs`
   (also available as `pnpm run check:schemas`) and
   `node scripts/validate-instances.mjs`. The first checks that schema files and
   fixture JSON parse; the second validates real engine output, the default
   config, receipts, and the cleanup-report fixtures under `fixtures/report/`
   against the cleanup-report schema, and includes a negative self-test. Both
   run in `node scripts/check.mjs` and in the `fixtures` CI job.

## Determinism

Identical input must produce byte-identical JSON across runs and thread counts.
CI pins the default path with two `analyze` calls on the same fixture,
normalized only by their request `id`, and `diff`s the results.
`node scripts/check-determinism.mjs` extends that gate to `dupes`, `health`,
`arch`, `flags`, `style`, `security`, and the unified `cleanup` projection: each
runs twice with `RAYON_NUM_THREADS=1` and `=4` in fresh caches and must match
byte for byte. Do not introduce timestamps, random IDs, iteration order over
hash maps, or absolute host paths into artifacts.

## Performance and accuracy

The benchmark suite was rebuilt around independent ground truth. Details and
research basis are in [`benchmarks/METHODOLOGY.md`](../benchmarks/METHODOLOGY.md);
the protocol in one page is [`benchmarks/README.md`](../benchmarks/README.md).

```bash
cargo build --release -p shrike-engine
pnpm run build:cli
pnpm bench                                  # paired accuracy + speed, all tools
pnpm bench:report                           # JSON -> markdown
pnpm bench:verify                           # determinism + scoring gate
node benchmarks/engine.mjs --files 10000 --runs 7
```

`benchmarks/lib/generate.mjs` writes a deterministic TypeScript monorepo and an
independent `truth.json`: planted dead symbols/files, live symbols reached from
declared entries, and a planted one-file delta. It also writes a zero-control
corpus with no dead items. `benchmarks/run.mjs` runs Shrike, Fallow, Knip,
ts-prune, ts-unused-exports, and depcheck over the same inputs, rotates tool
order in every paired round, separates cold from warm cache lanes, validates
exit codes and parseable output, and reports precision/recall/F1 alongside
median, p95, peak RSS, and bootstrap intervals. Narrow tools are reported as
context, not as full-scan wins.

`benchmarks/engine.mjs` measures the raw engine on the same corpus: cold/warm
`analyze`, byte-identical snapshots, truth recall, and the planted delta.
Budgets: 1,000 files ≤ 1.5 s cold / ≤ 400 ms warm; 10,000 files ≤ 6 s cold /
≤ 600 MB peak RSS; a 1,000-file warm delta ≤ 1 s. Absolute times are
machine-specific — report the machine and commit with any measurement, and
never treat a local number as a CI gate.

`benchmarks/paired.mjs` compares engine builds on a real repository. Runners
drift by more than most changes are worth, so each round runs every build back to
back in a rotating order and compares within the round. The first build also runs
against itself; a difference smaller than that one is noise. It reports the cold,
unchanged, one-file-edit, and same-commit lanes, plus how many files the edit
reparsed. Nightly compares each commit with the latest release on pinned
repositories and runs `check-metamorphic.mjs` on them.

`benchmarks/oracle.mjs` tests deletions without labels. On a disposable checkout
it runs `clean` with only the checks named by `--check`, then runs the `--truth`
commands on the result. A broken build or test is a false positive or a deletion
that the weaker checks could not judge. Nightly does this on pinned repositories.

The resident-daemon benchmark isolates the engine request from host work:

```bash
cargo build --release -p shrike-engine
node benchmarks/daemon.mjs --files 10000 --runs 30
```

It exits non-zero unless the warm delta median beats the 100x target, the
planted symbol is present, and repeated calls return identical JSON. Measured
runs on 2026-12-06 recorded 0.47-0.60 ms medians against a 362.5 ms baseline
(600-770x). That number is the protocol round trip. A warm CLI `delta` over
10,000 files measured about 0.76 s after the lean analyze projection and
suppression scoping replaced the two full snapshot bodies; it still pays Node
startup, Git metadata, two analyses, and source reads.

`pnpm bench:verify` checks generator determinism, label invariants, scoring on
hand-computed examples, and result shape. It runs in `node scripts/check.mjs`.
Committed observations, including machine metadata and tool versions, live in
`benchmarks/results/`.
