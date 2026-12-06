# Codebase size and the deletion floor

The goal "delete half the codebase without breaking anything" is measured here
so the decision is explicit rather than guessed. Counts are newline counts over
tracked files (`git ls-files`), excluding binary assets and lockfiles, taken on
2026-12-06.

## Current size

| Area | Lines |
| --- | ---: |
| Rust production (`crates/*/src`, no tests) | 52,865 |
| TypeScript production (`packages/*/src`) | 30,394 |
| Benchmark observations (`benchmarks/results/*.json`) | 29,617 |
| Fixtures (`fixtures/`) | 17,638 |
| TypeScript tests (`packages/*/test`) | 12,577 |
| Rust tests (`crates/*/tests`, `src/tests`) | 12,163 |
| Site source (`apps/site`, no binary assets) | 10,583 |
| Lockfiles and changelog | 8,899 |
| Schemas | 6,817 |
| Scripts | 6,619 |
| Benchmark harness | 2,545 |
| Product docs (`apps/docs`) | 2,298 |
| Development docs (`docs/`) | 1,957 |
| Skills, CI, evals, agent rules, other | 3,556 |
| **Total** | **198,528** |

Half of the current tree is **99,264 lines**.

## Why half is not reachable without a product cut

Keeping only production code, schemas, and scripts — deleting every test,
fixture, benchmark observation, doc, site, skill, CI file, and lockfile — still
leaves about **109,800 lines**, which is already more than half. The only way to
reach half is to remove user-facing production code as well.

The largest single safe deletion found so far is the generated corpus
projection: `fixtures/must-not-report/expected.json` was a pure projection of
`manifest.json`, checked only against itself. It was removed in
`refactor(corpus): drop the generated expected.json projection` (**−4,715
lines**), and `scripts/check-corpus.mjs` now validates the manifest directly.

The remaining large blocks are not dead code:

- **Benchmark observations (29.6k).** Raw run data with labels and accuracy
  records. `benchmarks/results/README.md` commits them so a reader can rescore
  tools without rerunning the harness. Removing them loses provenance, not
  duplication.
- **Fixtures (17.6k).** The must-not-report corpus, delta, build-graph, and
  verification cases are the regression proof. Removing them makes the analysis
  unverifiable.
- **Tests (24.7k).** Same argument; the product claim is evidence-backed
  deletion.
- **Site and docs (12.9k).** Market-facing pages and the product manual.
- **Production code (83.3k).** This is the analyzer, engine, CLI, LSP, verifier,
  reporters, and integrations. Deleting half of it means deleting features.

## What is safely removable next

These are genuine candidates that do not remove a user-facing capability, but
none is large enough to approach half:

| Candidate | Lines | Trade-off |
| --- | ---: | --- |
| Move raw benchmark observations to a release artifact | 29,617 | Loses in-repo rescore data; docs must point at a fetch step. |
| Collapse the brand preview gallery (`apps/site/public/brand/index.html`, README) | ~900 | The assets stay; only the standalone preview page goes. |
| Derive corpus categories from case paths instead of manifest strings | ~0 | Categories are already concise; not worth the churn. |
| Remove redundant fixture `expected.json` files after auditing each gate | unknown | Each is a contract; only pure projections are safe. |

Every candidate above is a deletion or a move of an existing artifact. None
requires a new abstraction, a compatibility shim, or a changed module boundary.
If a block can only be removed by redistributing its responsibilities, it is not
counted as safe reduction.

## Decision required

To pursue a literal 50% reduction, the product owner must choose which
capability to remove. The realistic options are:

1. **Drop an analysis family** (for example duplication, health, styling,
   flags, architecture, or coverage) including its schemas, CLI command,
   reporters, fixtures, and docs. Each family is roughly 3–8k lines.
2. **Drop an integration surface** (LSP, MCP, GitHub Action, dashboard, viz,
   badge, migrate, plugin checks). Each is roughly 1–4k lines.
3. **Drop the site or product docs** (about 12.9k lines) while keeping the
   published site elsewhere.
4. **Accept a smaller target**, such as deleting every pure projection and
   generated duplicate (the 4.7k batch above is the first).

Without one of those decisions, the honest floor is the current production
tree plus its verification evidence. The rest of the repository is already
lean: there are no vendored dependencies, no generated bundles beyond a 205-line
Action shim, and no duplicate implementations between the engine and host.
