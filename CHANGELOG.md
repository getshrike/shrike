# Changelog

All notable changes to Shrike are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.10.0] — 2026-12-23

The trust release. A review on real repositories found live code that Shrike
reported, cached answers that were out of date, and one deletion that `clean`
counted as verified although no check could judge it. Each is fixed, and two new
gates look for the same kinds of error without hand-written answers.

Findings change in both directions. Without `node_modules`, cal.com goes from
2,797 to 1,676 before the two stricter rules under Changed. The first run
rebuilds the cache.

### Fixed

- Script bindings with a pure initializer in `.vue`, `.svelte`, and `.astro`
  files are no longer reported while the component is live. 1.9.0 and 1.9.1
  reported them: hoppscotch goes from 1,433 findings to 744.
- A tsconfig whose `extends` base is not installed keeps its own `paths`, so
  aliased modules stay live in commit analysis and uninstalled checkouts.
- Nuxt components, composables, and utilities used by name are live.
- Packages without a `name`, or with a repeated one, keep their entries.
- `export const db = require("./db")` keeps every export of the target.
- Dynamic imports, globs, workers, and `require` calls belong to the declaration
  that contains them, not to the first one in the file.
- Editing a workflow, `action.yml`, `app.json`, `vercel.json`, a package
  manifest, or an inherited tsconfig no longer returns the old cached answer.
- `clean` leaves unused files that only have side effects in place and names
  them, instead of deleting them as `0 symbols verified`. JSON output lists them
  in `heldFiles`.
- A string such as "Do not edit" no longer hides a file as generated.

### Added

- `dynamicTargets` in the config states which modules a runtime `import(name)`
  loads. The `unbounded_access_hides_candidates` diagnostic says how many
  symbols each such access keeps alive.
- `clean` and its PR body say when only typecheck or lint ran, so nothing built
  or ran the project.
- For contributors: a gate that harmless changes leave the findings unchanged,
  paired benchmarks against the latest release, and a nightly job that builds
  and tests real projects after `clean`.

### Changed

- More dead code is found: unused names behind an `export *` barrel, and code
  that a partly known runtime path such as `path.join(__dirname, "jobs", name)`
  used to keep alive.
- mimalloc is the allocator. In paired runs on Vite, Excalidraw, and cal.com,
  cold analysis is 18 to 22% faster and analysis after one edit 16 to 25%
  faster. Asking again about an unchanged repository costs 5 to 17 ms more, and
  peak memory rises by up to 25%.
- After one edit, files with dynamic imports are read from the cache again: 1
  file is parsed instead of 192 on cal.com.
- A commit that was analyzed before is answered without reading its files.
- `.shrike/cache` removes old entries instead of growing without limit.

## [1.9.1] — 2026-12-16

The CI-correctness release. A real-developer evaluation of Shrike in
GitHub Actions (fixture plus small/medium/large real repos) found the
gate path silently broken; every finding is fixed and retested live.

### Fixed

- Action inputs: `fail-on` and `max-items` are honored on real runners
  (hyphenated env names), so gate mode actually gates; incomparable
  snapshots fail closed in gate mode instead of reporting clean.
- `shrike ci install` emits a workflow that runs verbatim: pinned
  Action/CLI versions, isolated-prefix CLI install, pull-request base
  by default, shallow fetch of only that branch, delta artifact upload.
  Releases maintain the moving `v1` tag; the release workflow triggers
  only on semver tags.
- Delta reporting: `count` is newly dead symbols with files reported
  separately; gate mode posts a sticky PR comment; new `mode: report`
  emits SARIF for code scanning.
- Prune mode: `token` input reaches the CLI as `GH_TOKEN`; a cleanup PR
  opens only when at least one batch verified; PR labels are created
  when missing; `init` scaffolds a direct `tsc` command that runs on
  stock CI runners.
- Scan: `#private` class members are no longer universally reported
  unused (`this.#field` reads are credited).
- `report --format … --base …` is accepted in branch scope.
- Cleanup commit messages singularize counts (`remove 1 dead symbol`).

## [1.9.0] — 2026-12-13

The faster-clean release. The verified deletion loop (apply, checks,
deletion coverage, batching, commits, receipts) now runs in the Rust
engine, so an agent deletes dead code with one deterministic command
instead of re-deriving reachability itself. In paired agent reruns at
small/medium/large sizes, the skill-routed Shrike arm was 0.36x the
wall time and 0.18x the processed tokens of an LLM-only arm at
identical deletion quality (100% ground-truth recall, typecheck green).

### Added

- Engine operations `apply`, `measureDeletion`, `verifyBatch`, and the
  full `cleanLoop` orchestration (prepare, worktree, baseline, batches,
  bisect, commits, receipts), with the TypeScript loop as fallback.
- Quarantine semantics for clean: an unbisectable or regressing batch is
  reverted with its culprit symbols named, later batches still run, and
  the exit code distinguishes partial success from failure.
  `--timeout` bounds bisection.
- `explain` answers live and internal-only symbols with their status
  and witness path (exit 0) instead of a usage error.
- The shipped agent skill routes by intent: explicit deletion goes
  straight to verified clean (one-shot `clean --all --in-place` for
  scratch/evaluation trees), while read-only commands are reserved for
  questions, reviews, previews, and quarantine diagnosis.

### Changed

- Lean `scan --json` payloads are much smaller: the duplicated snapshot
  graph and the internal `dependencyInput` projection are no longer
  emitted (large-fixture lean scan 523KB → 146KB); `--with-graph`
  still returns the full snapshot.
- `init` scaffolds discovered checks, preferring a direct local
  `node node_modules/typescript/bin/tsc --noEmit` for a plain
  `tsc --noEmit` script; a mutating `clean` auto-scaffolds a missing
  config and accepts config-only (and installed-skill) dirtiness.
- Default cleanup batch caps raised to 250 symbols / 100 files, and
  importer/importee candidates are grouped into one deletion closure.
- Unused import bindings are pruned during planning, including in
  files clean does not otherwise touch.

### Fixed

- Dynamic-import edges are attributed to the enclosing declaration, so
  a live loader credits exactly the members it accesses; accessed lazy
  members are no longer reported dead.
- Deletion coverage is hunk-aware: import rewrites and blank lines
  inside a planned-removal hunk are collateral, while remaining
  out-of-scope lines are named in receipts instead of failing the
  whole verdict.
- A refused clean (for example, no discoverable checks) leaves the
  working tree untouched: no config is scaffolded before the refusal.
- Clean refuses to run in the Shrike repository itself unless
  `--allow-root` is passed.

## [1.8.0] — 2026-12-12

An accuracy release driven by two field reports (Requo and PhilFacilities
dead-code cleanups, now recorded under `docs/`). String-referenced assets,
type-only witnesses, template-prefix dynamic imports, and decorator-framework
classes no longer read as dead code, and the dependency advisories that were
failing the required `rust`/`node` checks are cleared.

### Added

- Field-evidence reports: the Requo findings and accuracy improvements, and
  the PhilFacilities findings and accuracy audit, linked from the docs index.
- A `whitespace_filename` hygiene diagnostic for path segments padded with
  whitespace.

### Fixed

- A service worker or worker registered by root-relative URL
  (`register("/sw.js")`) now resolves to the analyzed `public/` file instead
  of being reported unused.
- A type-only import referenced by a dead declaration in a live module now
  keeps its barrel alias and target live; deleting them would break that
  file's typecheck.
- Destructured and namespace-read template-prefix dynamic imports are
  narrowed to their named exports in every matched module, like literals.
- The lexical resolver fallback applies every TypeScript extension-alias row
  (`.jsx` to `.tsx`, `.cjs` to `.cts`, not just `.js`/`.mjs`).
- `absent_component_prop` no longer fires for props with a destructuring
  default.
- Decorated classes abstain from deletion candidates, since framework
  machinery instantiates them without a static reference.
- `includeGenerated` now actually treats generated symbols as candidates
  when set; the predicate was inverted and the opt-in was a no-op.
- Dependency advisories: gix stack updated past the `heapless` advisory
  (faster-hex 2.1), serde family updated past the 2026 RustSec advisories,
  and `css-what` overridden to the patched 8.1 line for the site toolchain.

## [1.7.0] — 2026-12-07

A speed, accuracy, and verification release. The engine now serves repeated
requests from a resident Unix-socket daemon, analysis uses deterministic fast
maps and parallel hashing, and the remaining catalog invariants are backed by
bounded proofs. Accuracy fixes cover script entries, editing edge cases,
coverage packages, and resolved bindings; the recorded benchmark clears the
100× warm-delta target.

### Added

- A resident engine daemon and CLI routing over one Unix socket, with a
  deterministic warm-delta benchmark and a 100× gate.
- Cached verified analysis sidecars and lean delta snapshots, documented with
  the cache-reuse contract.
- A catalog of implicit invariants with executable evidence, a TypeScript
  parser oracle, and property suites for graph, delta, plan, protocol, host,
  release, receipts, CLI, site, and gate behavior.
- An accuracy ledger mapping every historical fix commit to its regression
  evidence, plus audits that reject manual or unaccounted evidence classes.

### Changed

- Analyzer internals use deterministic fast maps and parallel hashing; ordering
  remains byte-identical across thread counts.
- Child-process script entry scanning parses the AST and follows runtime string
  literals only; import/export specifiers, dynamic imports, bare `require()`
  sources, TypeScript type positions, and ambient module names no longer create
  false entries.
- Release version synchronization checks the workspace package section and
  accepts `shrike-*` pins regardless of Cargo table field order.
- Static keys in environment/config destructuring are reported as flags; the
  GitHub Action base-ref precedence is shared in one helper.

### Fixed

- Preserve comments and commas when editing list clauses and default imports.
- Credit every class binding that shares a local name, member reads through
  local instances, and array-destructured initializers.
- Keep imported helper symbols live through their use site, erase inline
  type-only imports from actionable warnings, and stop treating unresolved
  type-only imports as warnings.
- Analyze a coverage package at the repository root, apply output-directory
  rules while watching, and treat excluded workspace build targets as external.
- Bound script tokens shaped like directories and script/child-process targets,
  require a tag-name boundary for surface matches, and keep build evidence from
  augmenting unrelated scans.
- Stop daemon response buffering per chunk and tolerate a peer closing a split
  harness connection.

### Removed

- The generated corpus `expected.json` projection, an unused hook command, and
  a protocol alias.
- Host-specific absolute paths from recorded benchmark artifacts and eval notes.

## [1.6.0] — 2026-12-06

A site release. The header Features menu now leads to six dedicated feature
pages, the landing page overview is split into focused components, and the site
has a blog with three articles. No analysis or protocol behavior changed.

### Added

- Six prerendered feature pages for orphan delta, scan, verified cleanup,
  receipts, CI gates, and the agent toolkit, linked from the header menu, mobile
  navigation, footer, and `llms.txt`.
- A build-time blog collection with a post index, three static articles, and
  `Article` structured data and Open Graph metadata for each post.
- A shared terminal sample component used by the menu previews and feature
  pages.

### Changed

- The landing overview is now `ShrikeOverview` → `ShrikeIntro` and
  `FeaturePreview`, followed by a detailed `HowItWorks` section; the older
  `FeatureScroll`, `DeadCodeGuide`, and `HowItWorksOrb` components are gone.
- The CTA backdrop `sizes` hint follows the displayed width at wide viewports,
  so the wave image is not stretched from a small candidate.
- Repository copyright notices use one holder, Mark Louie Alvarez.

### Removed

- Unused illustration assets and the superseded design-partner notes.

## [1.5.1] — 2026-12-03

A documentation and CI fix release. No analysis behavior changed.

### Changed

- Simplified the README tagline.
- Clarified the documented batch id, VitePress coverage, `--workspace`, and the
  report and scan gates.
- Removed Python from the repository's Code Quality language configuration after
  the benchmark harness migration left no Python sources.

## [1.5.0] — 2026-12-03

The accuracy-and-speed release: resolution follows ancestor workspace tsconfigs and
prefers runtime sources over declaration companions, dynamic unknowns are scoped to
their owning package, and the engine ships a lean `scan` projection. Cold and warm
runs are several times faster with a fraction of the peak memory, and the benchmark
suite now scores precision, recall, determinism, and peak RSS against planted ground
truth.

### Added

- Ancestor `tsconfig` `paths` fallback across workspace configs, with runtime source
  resolution ahead of `.d.ts` companions and direct `package.json` exports targets.
- Scoped dynamic unknowns: URL schemes and asset paths no longer widen the whole
  repository, and a package-ownership regression test guards the two-package case.
- A lean default `scan` projection; `--with-graph` opts back into edges, witnesses,
  proofs, SCCs, live flags, and non-candidate symbols.
- `--workspace` scoping for `scan`, `report`, `delta`, and dependency analysis.
- Unused member diagnostics, `duplicate_export`, `--fail-on-parse-error`, and
  `--fail-on-baseline-growth` in scan and CI output.
- `.vitepress` and `.docusaurus` discovery, karma plugin autoloading, mixed-case
  package names, and static HTML excluded from unused-file findings.
- A rebuilt benchmark harness (`engine`, `run`, `report`, `verify`) with a
  methodology, committed results, and a nightly engine lane.
- An expanded agent setup skill and modular how-it-works site scripts.

### Changed

- Engine NDJSON is framed from `Buffer` chunks, entry symbols are indexed, member
  alias maps and unknown widening are shared, and delta runs in linear time with
  raw JSON payloads.
- Summary shards are packed into one file and snapshots are cached as postcard
  binaries; configs and manifests are discovered in the existing source walk.
- Dependency analysis buckets inputs in one pass and caches the pnpm index.
- Opt-in analyzer crates share AST key helpers and report constants.
- Command dispatch is built from one registry, and agent, receipts, testkit, and
  verifier helpers are flattened.

### Fixed

- False positives on `vite`, `fastify`, `preact`, and `zod`: repo-scoped unknowns
  marked every symbol live, `.browser.js` exports were reported unused, and JS
  modules resolved to sibling declaration files.
- Parse-error and baseline-growth CI gates no longer allow unverified batches.

### Performance

- Measured on the same host with seed 42 and a 1,000-file corpus: `corpus` cold
  `1.148s -> 0.425s`, warm `0.526s -> 0.238s`; `vite` cold `7.101s -> 1.282s`,
  warm `4.571s -> 0.612s`, peak RSS `306 MB -> 91.6 MB`.
- 10k-file `delta`: `10.323s -> 0.363s` median. Lean `scan --json` on `vite`:
  `7.4 MB -> 397 KB`. Labeled corpus accuracy: `16/17 -> 17/17`.

## [1.4.0] — 2026-12-01

The semantic-accuracy release: verification now fails closed on real TypeScript
semantics, module resolution follows the project's own configuration, warm and
`--base` runs reuse content-addressed caches and one persistent engine, and
deletion edits are planned from AST byte spans instead of text heuristics.

### Added

- A persistent `shrike-engine serve` process shared by every command in a CLI
  session and by LSP refreshes, with serialized NDJSON requests carrying `req_`
  ids; idle engines exit on stdin EOF.
- A content-addressed per-file summary cache and pure-Rust Git object database
  reads, so `--base` analysis reads the base commit directly instead of adding
  a worktree.
- `oxc_resolver`-backed module resolution covering tsconfig `extends` and
  `references`, package `exports` and `imports`, conditional and wildcard
  specifiers, and `.mts`/`.cts`/`.jsx` source mapping.
- Single-pass `oxc_semantic` scoping with symbol-level import attribution, and
  parsing for `.vue`, `.svelte`, `.astro`, `.d.mts`, and `.d.cts` files.
- AST-planned byte-exact deletion edits for imports, re-exports, declarators,
  branches, CSS rules, JSON keys, and environment entries, applied from the end
  of each file so earlier spans stay valid.
- Ground-truth fixtures for shadowing, monorepo resolution, and SFC liveness,
  plus a generated monorepo with planted dead code, live traps, and a delta.
  Benchmark runs are now scored for precision, recall, determinism, and peak
  RSS, and the truth manifest is checked by `scripts/check.mjs`.
- Privacy and changelog pages, a rebuilt mobile navigation panel, and an
  agent-setup entry point on the landing site.

### Changed

- Opt-in analyzers for flags, security, CSS, mutation, similarity, and string
  surfaces read ASTs instead of regex and brace heuristics; TypeScript is
  loaded lazily from the analyzed project.
- Receipts record the added `skipped` check outcome. A skipped required check
  or a baseline-matching failure is `unverified`/`known-failure` and can never
  produce a verified batch.
- Isolated verification worktrees link the main checkout's installed
  dependencies, so project tools and checks run with the modules they expect.
- `shrike --base` shares one engine process across its requests and reads base
  sources without `git worktree`.
- Config include defaults and tsconfig discovery are documented as implemented;
  the analyses guide states the TypeScript requirement.

### Fixed

- Parsed Astro pages and Nuxt `.vue` route components were reported unused.
- Class, overload, and nested-`this` scoping errors, and imports attributed to
  `#__module__` instead of the consuming symbol.
- UTF-8 byte versus UTF-16 offset mismatches, and spans that merged multiple
  declarators during deletion.
- Multi-line and multibyte deletion edits no longer widen past the planned
  span, and component script extraction accepts trailing end-tag content such
  as `</script >`, attributes, and newlines.

## [1.3.0] — 2026-11-30

The harden-and-polish release: a refreshed landing page, clearer agent guidance,
and security and release-tooling fixes. No analysis behavior or schema changed.

### Added

- Shrike logo and favicon for the Mintlify docs site.
- A redesigned landing page built from shared, variant-driven components, with
  deterministic terminal playback, a site design system, and contributor docs
  in `apps/site/AGENTS.md` and `apps/site/DESIGN.md`.
- A regression test that keeps release workspace dependency pins in sync with
  the version setter.

### Changed

- Repository agent guidance moved from `.agent/` to `.agents/`, with matching
  `opencode.jsonc`, docs, and gate updates.
- The full CI matrix now runs on every push and pull request so required checks
  are always present.
- The landing site points documentation links at `docs.getshrike.dev`.
- `Cargo.lock` and the workspace dependency pins now follow the release version
  in the same change as `Cargo.toml`.

### Fixed

- CodeQL findings: ReDoS patterns, option-injection through caller-supplied git
  refs, and incomplete `$schema` URL validation, without changing analysis
  results.
- The 1.2.0 exit-code reference and cleanup-actions guide now describe the
  actual command exit codes.
- Local Playwright CLI captures are ignored instead of showing up in `git status`.

## [1.2.0] — 2026-11-29

The cleanup-engine release: one candidate model for every finding, verified
deletion actions, and opt-in structural analyses for JavaScript/TypeScript
projects.

### Added

- A unified cleanup candidate model with content-addressed IDs, evidence, gaps,
  impact, risk, and verification plans; cleanup-report and receipt schema 1.1.
- Opt-in analyses: duplication, health, architecture, flags, styling, security,
  coverage, type-aware confirmation, similarity, and mutation.
- Verified cleanup actions for dependencies, members, CSS, flags, dead branches,
  string surfaces, and reviewed duplicate merges, with deletion coverage and
  revert-on-failure receipts.
- Guard-and-Go detection, session cleanup briefs, baselines, suppressions,
  bounded MCP tools, LSP code actions, viz, plugin validation, config migration,
  reporters, badge/dashboard, and a cleanup benchmark.
- Contributor conventions in docs/code-patterns.md.

### Changed

- report/scan/plan accept --cleanup and --with; scan supports --watch.
- Receipts carry deletion coverage, evidence, gaps, and removal assertions.
- Workspace crate versions, protocol constants, and manifests are updated together.

### Fixed

- Deterministic code-point ordering and root-relative content hashes.
- No wall-clock durations in mutation artifacts or persisted baselines.
- Similarity cache reads are validated; dead-branch spans are rechecked before edits.

## [1.1.0] — 2026-11-27

The agent-first cleanup release: dead-weight reporting, verified `clean` and
current-state cleanup, an installable agent skill, CI installation, and a public
site with consumer docs.

### Added

- `shrike report`: a deterministic dead-weight report for the current tree or
  a branch delta, with a schema-valid `--json` form and a plain renderer for
  CI, pipes, and agent sessions.
- An interactive, read-only report view loaded lazily from `dist/tui.js`; it
  never loads for JSON, CI, non-TTY, agent sessions, or terminals smaller than
  40 columns by 10 rows, and the plain report is the fallback.
- `shrike clean` as the public name for the verified branch cleanup workflow,
  with `prune` kept as an alias, and `shrike why` as the human proof view over
  the existing `proof` data.
- `shrike clean --all`: explicit current-state cleanup through the same
  worktree, baseline, checks, bisection, revert, and receipt pipeline, with
  whole-file removal and a dry-run plan.
- `shrike install`: a portable agent skill directory with `SKILL.md` and four
  references, target adapters, managed blocks, optional hooks, and opt-in
  package scripts, with dry-run, idempotency, path safety, all-or-nothing
  conflict handling, and `--json` output.
- `shrike ci install`: an advisory-by-default GitHub Actions workflow with
  `contents: read`; `--gate` makes newly dead code blocking and adds
  `pull-requests: write`.
- `schemas/cleanup-report.schema.json`, report fixtures, and the report, TUI,
  current-state, install, and CI-install test suites.
- Docs for the report, report format, current-state cleanup, branch cleanup,
  exit codes, agent installation, and CI installation.

### Changed

- The README, root docs, CLI help, package description, and Mintlify pages now
  lead with the agent-first cleanup story and the dead-weight metric.

### Fixed

- Deletion planning keeps a file's selected declarations and their same-file
  users together, attaches every dead re-export specifier to its declaration,
  and no longer counts the same file twice against the batch file cap. A live
  barrel cannot point at a symbol removed in an earlier batch, and a type
  cannot outlive its same-file users. These are the Requo `batch_14` and
  `MessageComplexity` failures.
- The cleanup applier no longer removes the declaration that follows a
  removable symbol when the engine's exclusive byte span reaches past the
  symbol's inclusive `endLine`. It uses the reported line span and translates
  UTF-8 byte offsets before slicing source text, so non-ASCII files are edited
  safely too.
- A local `export { Name }` specifier is removed together with its declaration,
  and deleting the only specifier of a re-export statement removes the whole
  statement, so cleanup does not leave a dangling export or an empty
  `export { }` that fails typecheck. An import specifier that names a deleted
  symbol is removed from a file that is retained for its side effects, so the
  retained module does not fail typecheck on a missing export.
- The cleanup applier re-analyzes the restored tree before each batch. A file
  that contributes symbols to more than one batch (a barrel, or a declaration
  file linked by re-export edges) is edited with current spans instead of
  plan-time offsets, which is what rejected Requo `batch_16` with
  `invalid span for lib/ai/index.ts#QualityGateEvent`.
- The lazy TUI bundle now provides a Node `require` shim, so Ink's dependencies
  can load Node builtins at render time instead of falling back to the plain
  report.

## [1.0.1] — 2026-11-23

### Fixed

- The Action supplies the GitHub Actions bot git identity when the runner has
  none, so prune can commit its verified batch.
- `prune --pr` exits 4 with `gh`'s error when the pull request cannot be opened,
  instead of reporting success with no PR.

## [1.0.0] — 2026-11-23

The first Shrike release line, published to npm and GitHub. External launch
gates and release steps are recorded in [`docs/release.md`](docs/release.md).

### Added

- Whole-graph PR orphan delta: two snapshots, stable symbol IDs, witness paths,
  and attribution of code that became dead anywhere in the repository.
- Verified deletion batches: SCC-first cascade closure, deterministic batch
  partitioning, blast-radius caps, worktree apply, baseline/after checks,
  failure bisection, culprit revert, and per-batch commits.
- Content-addressed portable receipts with graph hashes, patches, check records,
  build evidence, policy, outcome, and rejected sets, plus Markdown PR rendering.
- Rust engine and TypeScript host with a versioned JSON protocol; `scan`,
  `delta`, `plan`, `proof`, `prune`, `hook`, `mcp`, `cache`, `recover`,
  and `version` commands.
- Next.js App Router and Pages Router depth: route entries, framework export
  surfaces, route-tree conflicts, segment configuration, server actions, RSC
  boundaries, and build-graph evidence.
- Advisory diagnostics for unused component props, absent optional props, enum
  members, class members, namespace members, Pages Router data keys, misplaced
  RSC directives, mixed client/server barrels, and client/server leak cones.
- Claude Code, Cursor, and OpenCode post-agent hooks with a 60-second fast path,
  baseline reuse, advisory check statuses, and a bounded `CleanupBrief`.
- GitHub Action with read-only `delta` and write-scoped `prune` modes,
  `fail-on: newly-dead`, artifact replacement/removal, fork refusal, and a
  committed bundle at `packages/action/dist/main.cjs`.
- Read-only MCP server exposing four tools over stdio.
- npm release path: unscoped `getshrike` package with `shrike` and `getshrike`
  bins, five `getshrike-*` platform packages, SHA-256 sidecars, a clean-machine
  install test, and a fail-closed launcher.
- Release workflow: five native targets, GitHub build-provenance attestations,
  `SHA256SUMS`, keyless Sigstore signing, GitHub release, npm provenance, and a
  registry smoke test.
- 315-case must-not-report corpus, 14 delta fixtures, 11 build-graph fixtures,
  5 prune e2e scenarios, and differential fixtures for knip and glob behavior.
- Paired competitor benchmark harness with 12 fixtures, cold/warm medians,
  finding-count validation, and PID-validated RSS sampling.

### Changed

- `findEngine()` now resolves `SHRIKE_ENGINE`, a repository
  `target/{release,debug}` build, the installed platform package, then `PATH`.
  Packaged binaries require and verify a `.sha256` sidecar.
- The GitHub Action resolves a project-local `getshrike` install, honors
  `SHRIKE_CLI`, and falls back to `shrike` on `PATH` instead of assuming a global
  binary.
- The published CLI is bundled with esbuild and has no runtime dependencies on
  the private `@shrike/*` workspace packages.
- GitHub Actions in CI, nightly, and release workflows are pinned by commit SHA.

### Fixed

- `prune --pr` strips a configured remote from the analyzed base ref before
  calling `gh pr create`, so the default `origin/main` opens a pull request
  against `main` instead of failing. It also checks the remote for an existing
  cleanup branch instead of trusting a stale remote-tracking ref.
- The GitHub Action resolves a project-local `getshrike` through its main entry
  when the installed package does not export `./package.json`.
- The release version setter is idempotent, so publishing the version already
  present in the source tree succeeds instead of failing the release.

### Security

- Keyless Sigstore signing for `SHA256SUMS`, npm provenance, GitHub
  attestations, and per-binary SHA-256 sidecars.
- No `postinstall` download of an unverified binary.
- Config and project checks run with allowlisted environments; receipts and logs
  redact repository roots, home directories, tokens, and declared secrets.
- Fork pull requests cannot run `prune` with a write token.

### Documentation

- README install path, package names, status, and repository map updated for the
  `getshrike` release.
- Launcher resolution order, tarball gates, supply-chain controls, and the
  `getshrike` naming decision are documented in
  [`docs/development.md`](docs/development.md) and
  [`docs/release.md`](docs/release.md).
- Competitor performance and accuracy reports for 2026-11-23.

### Known limitations

- No independent audit or labeled real-repository precision set exists yet.
- Receipt signing, reproducible release builds, and telemetry remain post-1.0.
- The Windows arm64 target and a standalone single-binary distribution are
  post-1.0; `win32-x64` is the only Windows platform package.

[1.2.0]: https://github.com/getshrike/shrike/releases/tag/v1.2.0
[1.1.0]: https://github.com/getshrike/shrike/releases/tag/v1.1.0
[1.0.1]: https://github.com/getshrike/shrike/releases/tag/v1.0.1
[1.0.0]: https://github.com/getshrike/shrike/releases/tag/v1.0.0
