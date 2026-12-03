# Code patterns and conventions

This is the contributor guide for writing code that already fits Shrike. It
answers "how is code in this repository written?" — not "where does a change
go?" (see [architecture.md](architecture.md)) or "what does the tool do?"
(see [features.md](features.md)).

The rules below are derived from the existing crates and packages, the
always-on rules in [`.agents/rules/`](../.agents/rules/), and the
[Rust API Guidelines](https://rust-lang.github.io/api-guidelines/) plus
[idiomatic Rust module and crate organization](https://softwarepatternslexicon.com/rust/idiomatic-rust-patterns/module-and-crate-organization-best-practices/).
When a new pattern conflicts with an existing file, match the existing file;
consistency is worth more than novelty.

## Two runtimes, one contract

`schemas/` is the source of truth for every JSON artifact. The Rust engine and
the TypeScript host communicate only through those schemas and newline-delimited
JSON. No Rust crate imports TypeScript, and no package imports Rust source.

A change to an artifact shape therefore moves in one PR:

1. update the schema in `schemas/`;
2. update `packages/protocol/src/index.ts` and the Rust serde types;
3. update fixtures and the expected JSON contracts;
4. bump `ANALYSIS_VERSION` in `crates/shrike-engine/src/cache.rs` when analysis
   output changes.

Never hand-edit generated output (`packages/action/dist/main.cjs`,
`packages/*/dist/`, platform `bin/`, `Cargo.lock` without a dependency change).
Regenerate it with the scripts in `package.json`.

## Rust patterns

### Crate boundaries and module tree

- One responsibility per crate. Dependency direction is documented in
  [architecture.md](architecture.md): analyzer crates read source and manifests;
  only `shrike-engine` owns the snapshot cache and protocol output.
- Analyzer crates are pure: no process spawns, no sockets, no clock or random
  input. Determinism is a correctness property, not a style preference.
- All runtime crates start with `#![forbid(unsafe_code)]`.
- `src/lib.rs` is a deliberate facade: private `mod` declarations plus `pub use`
  re-exports of the small public surface. Do not expose internal module paths as
  API. Use `pub(crate)` for shared internals and `pub(super)` for parent/child
  collaboration; neither is a default.
- Prefer `src/foo.rs` with submodules in `src/foo/` and keep one style per module
  tree. Name modules after responsibilities (`builder/entries`, `parse`,
  `summary`) rather than catch-alls such as `utils`, `helpers`, or `misc`.
- Keep binary entry points thin: the engine dispatches protocol commands and
  delegates analysis to crates; it does not implement analysis inline.
- Unit tests live in a `#[cfg(test)] mod tests` beside the code; fixture-level
  behaviour is covered by `fixtures/` and `scripts/`, not by tests that spawn
  the whole application from a unit test.

### Naming and API shape

Follow RFC 430 naming: `snake_case` for modules, functions, methods, variables,
and fields; `UpperCamelCase` for types and traits; `SCREAMING_SNAKE_CASE` for
constants; `kebab-case` for Cargo features. Acronyms in compound names count as
one word (`HttpServer`, not `HTTPServer`). Ad-hoc conversions use `as_`, `to_`,
and `into_` consistently, and standard conversions go through `From`, `AsRef`,
and `AsMut`.

Other guidelines that apply directly here:

- Public types derive `Debug` (and `Clone`/`PartialEq`/`Eq` where meaningful).
  Public constructors are static inherent methods and validate their input.
- Struct fields stay private when an invariant matters; newtypes give distinct
  concepts distinct types (for example a validated identifier versus a raw
  string).
- Mark pure accessors and infallible helpers `#[must_use]`; use `&[T]`/`&str`
  slices at boundaries instead of accepting collections by value when no
  ownership is needed.
- Constants that several crates must agree on (default report schema version,
  context token multiplier, timing environment variable, stable reason text)
  live in `shrike-core/src/lib.rs`. Static AST path helpers shared by analyzers
  live in `shrike-syntax/src/path_refs.rs`. Import them instead of redefining
  the literal or the helper in an analyzer crate.
- Iteration order is explicit and stable: sort or use a `BTreeMap`/`BTreeSet`
  when the output reaches JSON. No unordered sets in artifacts.
- Use a private supertrait to seal a public trait when downstream
  implementations would break invariants. Keep `#[non_exhaustive]` in mind for
  public enums that are expected to grow.

### Errors, serialization, and diagnostics

- Runtime errors use `ShrikeError` (`thiserror` in `core`/`protocol`), with
  `#[from]` for source errors. There is no `anyhow` dependency in the workspace.
- serde fields are renamed explicitly: JSON is `camelCase`, Rust is
  `snake_case`. Do not rely on implicit defaults that can drift from a schema;
  use `#[serde(default)]` only where the schema declares a default.
- Do not print diagnostics with `println!` outside the engine's output path.
  Use `tracing` for diagnostics and reserve stdout for protocol JSON.

## TypeScript patterns

- Strict TypeScript, ESM, Node 22+, package entry points only. Never import
  another package's `src/` path; import from the package name and its declared
  exports. Package dependency edges are acyclic.
- No `any` in public APIs. Validate unknown input at the boundary with the
  project's schema tooling and narrow it before use.
- `packages/protocol/src/index.ts` mirrors `schemas/`; keep both in sync in the
  same change and avoid index signatures except for an explicit `extensions`
  record. Opt-in analysis reports (`DuplicationReport`, `StyleReport`,
  `FlagsReport`, ...) live there too; command modules import them rather than
  declaring local copies.
- Only `packages/cli` writes to stdout. Commands return exit codes; libraries
  never call `process.exit`.
- Argument parsers live in `cli/src/args.ts` (`integerFlag`, `numberFlag`,
  ...). Action commands share `compareChecks`, `orderedChecks`,
  `rejectionsFor`, `deletionCoverageRejection`, `runCurrentStateAction`,
  `makeCurrentStateReceipt` (current-state actions) and `makeReceipt` (delta
  cleanup) from `cli/src/receipts.ts`; they do not rebuild the receipt envelope,
  baseline join, rejection envelope, or worktree/check/receipt sequence locally. `compareText` has one definition in
  `cli/src/report/format.ts`, re-exported through `receipts.ts`.
- Analysis selection (`--with`/`--tests`/`--routes`) is resolved once by
  `analysisSelection(args)` in `cleanup.ts`. Path containment helpers live in
  `cli/src/safe-path.ts`; recovery snapshot I/O lives in `recovery.ts`.
- Version constants (`SHRIKE_VERSION`, `PROTOCOL_VERSION`) live in
  `@shrike/protocol`; `scripts/set-version.mjs` updates them with the manifests.
  No component hardcodes a product version.
- One CLI command owns one action. Its module follows the existing action
  commands: parse and reject unknown flags, load config, check dirty state,
  use the shared `analyze`/`analyzePair` session helper, apply with the shared
  span/symbol helpers, run checks with explicit timeouts and the allowlisted
  environment, measure deletion coverage, write a receipt through
  `@shrike/receipts`, and revert on rejection. Action-specific code stays in the
  command module; shared machinery stays in `cli/src/` or `packages/verifier`.
- A new analysis lives in a host package when its inputs are JavaScript-
  ecosystem formats (coverage, type-aware, similar, mutation). It exposes a
  normalized evidence function and is projected into the unified candidate
  model; it does not invent deletion authority by itself.
- Output is deterministic: stable sort order, content-addressed IDs, no
  timestamps or host-specific paths in artifacts. Receipt timestamps are the
  single documented exception at the receipt boundary.
- **Never use `localeCompare` for analysis output.** Locale collation depends on
  the host ICU data, so the same input can serialize in a different order. Use
  the code-point comparator (`compareText` in `cli/src/receipts.ts`, or the
  identical `compareText` in `packages/surface/src/index.ts` for host packages)
  and sort explicitly before serializing. Use `BTreeMap`/`BTreeSet` when order is
  part of the data model rather than sorting at the end.
- Wall-clock time and random IDs never enter a schema'd analysis artifact.
  Duration belongs in logs or a non-artifact channel; if a field is genuinely
  required, it must be derived from content, not from the clock.

### Deliberate exceptions

These are not patterns to copy into new code, but they are existing, bounded
exceptions:

- `receipt.createdAt` is a timestamp at the portable receipt boundary. Local
  `.shrike/` baselines are cache state and may carry `capturedAt`/`durationMs`
  without entering a published artifact.
- `packages/testkit/src/fake-engine.ts` and `packages/action/src/main.ts` are
  executable entry points, so `process.exit` is appropriate there; libraries
  still must not exit.
- The `timed!` debug macro in `shrike-graph` writes timing to stderr only when
  explicitly enabled; protocol stdout stays pure JSON.
- The e2e scripts duplicate a small git/write/run setup from `e2e-prune.mjs`.
  Keep new gates consistent with that shape until a shared helper is introduced
  across all of them in one change.

## Repository infrastructure

- `scripts/check.mjs` is the single gate list. A new fixture gate, e2e gate, or
  determinism check is added there and mirrored in `.github/workflows/` and the
  verification section of [development.md](development.md).
- Every schema in `schemas/` has a stable `$id`, an explicit version, camelCase
  property names, and a matching type in `packages/protocol/src/index.ts`.
  `check-schemas.mjs` and `validate-instances.mjs` derive their schema list from
  the directory; never add a second hardcoded allowlist.
- Gate scripts spawn the engine through `scripts/lib/engine.mjs`; each gate keeps
  its own missing-engine skip policy. The CLI's debug build is what CI and
  `scripts/check.mjs` use.
- Schema'd analysis artifacts contain no wall-clock fields. Per-check timing
  stays in the in-memory receipt path; root-relative paths are hashed before
  content-addressed IDs are derived (see `type-aware`).
- Installed product skill trees under `.agents/skills/shrike/` are ignored; the
  canonical public skill source is `skills/shrike/`. Generated trees are
  excluded from the link gate.
- Fixture directories carry a `manifest.json`, and where the gate expects a
  contract also a generated `expected.json`. Regenerate with
  `node scripts/check-fixture-expected.mjs --write`; never hand-edit the
  expected file.
- Docs are organized by job in `docs/README.md`; a new page must be linked from
  that index and from `AGENTS.md` if it is part of the required doc set checked
  by `scripts/check-docs.mjs`.

## Tests and fixtures

- Behaviour changes ship with the smallest regression case that would have
  failed before: a Rust unit test, a Node unit test, a `fixtures/delta/`
  scenario, a `fixtures/verification/` scenario, a
  `fixtures/must-not-report/cases/` case, or a differential/e2e case. See
  [testing.md](testing.md) for the mapping and commands.
- False-positive fixes belong in the must-not-report corpus. Gated rules need a
  two-sided case: protected where the rule applies, reportable where it does not.
- Fixture `expected.json` contracts are regenerated, never hand-written:
  `node scripts/check-fixture-expected.mjs --write`.
- Gate results are reported as commands plus their output. "Tests pass" without
  output is not evidence.

## Checklist for a new crate or package

- [ ] Name and responsibility follow the table in [architecture.md](architecture.md); no catch-all module names.
- [ ] `Cargo.toml` uses workspace metadata and dependencies where available; no unnecessary new dependency.
- [ ] `lib.rs` exposes a small re-export facade; implementation modules are private.
- [ ] `#![forbid(unsafe_code)]`, `ShrikeError`, explicit serde renames, stable iteration order.
- [ ] No process spawn, socket, clock, or randomness in analyzer code; no `localeCompare` or wall-clock field in a schema'd artifact.
- [ ] Package `exports`/`tsconfig.json`/`tsconfig.build.json` match an existing host package; tests sit in `test/`.
- [ ] Schema, protocol types, fixtures, docs, and `ANALYSIS_VERSION` updated where applicable; new gates added to `scripts/check.mjs` and CI.
- [ ] `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `pnpm -r typecheck`, `pnpm run lint`, `pnpm test`, and `node scripts/check.mjs` run with output recorded.

## Deliberate exceptions

These were reviewed in the whole-repo audit and kept because changing them would
alter behavior or rewrite many gates at once. They are not patterns to copy into
new code.

- `clean --with dupes` and `clean --deps|--move-deps` share `runCurrentStateAction`
  through its file-scope coverage mode. Their apply step is a human-authored
  merge patch or a manifest rewrite; the post-apply lockfile check is returned
  through the async `afterApply` hook, so its `ComparedCheck` still reaches the
  receipt. Planning exact removal spans stays in `removal-plan.ts`.
- The e2e scripts duplicate a small git/write/run setup from `e2e-prune.mjs`.
  This matches the existing pattern; a shared helper would rewrite all gates at
  once.
- The `mod.rs` style is consistent across the Rust crates. Renaming every module
  root is churn without behavior or performance benefit; match the surrounding
  tree.
- The double cast in `commands/clean.ts` is necessary: widening
  `AnalysisPair.delta` breaks `plan`/`report` consumers that require the wire
  delta shape. The comment at the cast records the reason.
- `packages/verifier` keeps `capturedAt`/`durationMs` in memory for receipts, but
  `persistableBaseline` clears them before writing `.shrike/` baseline files.

## Further reading

- [Rust API Guidelines](https://rust-lang.github.io/api-guidelines/) — naming, interoperability, type safety, and future-proofing.
- [Rust module and crate organization](https://softwarepatternslexicon.com/rust/idiomatic-rust-patterns/module-and-crate-organization-best-practices/) — visibility, re-export facades, test placement, and common mistakes.
- [architecture.md](architecture.md) — crate dependency direction and where a change belongs.
- [testing.md](testing.md) — fixture layers and gate commands.
