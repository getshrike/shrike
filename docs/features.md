# Features

Shrike is the cleanup layer for AI-built TypeScript apps. It measures the dead
weight left behind by agent changes and PRs, then removes what the engine proves
is orphaned and runs your checks before and after. It is not a linter:
detection tools stop at "this looks unused"; Shrike takes responsibility for the
risky part — deleting the code and proving the project still builds. This page
is the catalogue of what that means in practice. See
[how-it-works.md](how-it-works.md) for the algorithms.

The headline metric is **dead weight %**: removable source lines divided by
analyzed non-generated source lines. Dependencies are reported separately.
`clean --deps` removes only prod/dev dependencies that no analyzed module,
script, config, or binary references, and only after the project checks pass;
peer, optional, bundled, workspace, and referenced dependencies stay protected.
Removal requires a detected package manager and regenerates the lockfile with
that manager; a repository with neither a lockfile nor a `packageManager` field
is refused. `clean --move-deps` changes only the manifest section: a runtime
dependency referenced only by tests, stories, fixtures, or tooling moves to
`devDependencies`, and a dev dependency imported by production code moves to
`dependencies`. Runtime imports and runtime re-exports (`export ... from` and
`export * from`) in live modules count as production evidence; type-only
re-exports never promote a package to production, and re-exports from dead
modules do not keep a dependency alive. The package stays installed, the
lockfile is regenerated, and peer, optional, bundled, workspace, and ambiguous
declarations never move.

## The five pillars

| Pillar | What you get | Where it lives |
| --- | --- | --- |
| **Whole-graph PR orphan delta** | Code that became dead anywhere in the repo because of a change — including files the PR never touched | `shrike-delta`, `shrike-graph` |
| **Verified deletion batches** | Independent batches applied in a worktree, checked against a baseline, bisected and reverted on failure | `shrike-engine` (`cleanLoop`/`verifyBatch`), `packages/cli` fallback |
| **Portable receipt** | Content-addressed JSON proof: graph hashes, witnesses, patches, checks, outcome | `schemas/receipt.schema.json`, `packages/receipts` |
| **Build-graph evidence** | Optional Next.js build evidence that suppresses false positives and reports route/byte impact | `shrike-evidence`, `packages/cli` |
| **Rust speed and determinism** | 10,000-file graphs in seconds; identical input produces byte-identical JSON | `crates/`, deterministic snapshots |

The wedge is not "we find dead code". It is: *Shrike finds what this PR
orphaned, deletes it in verified batches, and gives you a receipt that proves
the app still builds.*

## What it reports

### Deletion candidates

- Unreferenced exported symbols (functions, classes, variables, types, enums,
  namespaces).
- Dead named re-export aliases, **including aliases whose target declaration is
  also dead**. The patch removes the alias specifier, so live siblings in
  `export { live, dead }` survive.
- Whole unused files: a parsed, non-public, non-generated file with no entry, no
  incoming edge to any symbol, and a dead module symbol.
- Pure module-level locals whose initializer is pure and whose only
  references are trivial top-level reads (for example a `void` mention);
  side-effectful or callback-captured bindings stay live.
- Cascaded closures: a component and its exclusive helper are removed together,
  not left as dangling imports.

A symbol that is an entry, an unparsed file, public API, generated, or reachable
through an `unknown` edge is **blocked**, never deleted. Blocked items are
reported with a reason.

### Advisory diagnostics

Diagnostics are warnings, never deletion candidates. Each diagnostic declares its
own `category` and `actionable` flag at the point where it is created; the CLI
groups by those fields and never re-derives them from a code string or message.
Categories used by the CLI:

| Category | Examples |
| --- | --- |
| `boundary` | `invalid_client_exports`, `invalid_server_exports`, `misplaced_directives`, `mixed_client_server_barrels`, `client_server_leaks` |
| `routing` | `route_conflicts`, `pages_router_conflicts`, `pages_router_exports`, `segment_conflicts` |
| `react` / `next` | `unused_component_props`, `absent_component_props`, `unused_page_data_keys` |
| `types` | `unused_enum_member`, `unused_class_member`, `unused_namespace_member`, `duplicate_export` |
| `build-evidence` | evidence completeness and status problems |
| `parse` / `unresolved-import` / `asset-import` | parse failures and unresolved or non-code imports |
| `imports` | opt-in `inconsistent_import_path` (same local target imported through multiple spellings when a clear configured alias exists) |
| `advisory` | opt-in informational probes from `analysis.heuristics`; see [heuristics.md](heuristics.md) |
| `other` | hygiene advisories such as `whitespace_filename` (a path segment padded with whitespace) |

`absent_component_props` fires once per (component, prop), only when every
known render site omits the prop and the component defines no default for it
(a destructured default such as `flag = false`); defaulted props are safe to
omit everywhere and are not reported by default. Configure
`componentProps.extensionProps` (exact names, one wildcard such as `aria-*`, or
`Component:prop`) to exempt intentional extension props such as `className`.
Set `componentProps.defaultedAdvisory: true` to surface never-supplied
defaulted optional props as the separate advisory
`defaulted_component_prop_unused`; it never creates a deletion candidate.

### Opt-in advisory analyses

`analysis.imports.enabled` turns on the host-side import-path consistency
diagnostic (`inconsistent_import_path`). For each resolved local module
target, Shrike groups live imports and re-exports by specifier and reports a
non-canonical spelling only when the same target is reached through more than
one spelling and a unique canonical alias exists. Canonical selection prefers
`components.json` aliases, then a unique wildcard `tsconfig.json`/`jsconfig.json`
`paths` entry, then a unique exact mapping; ambiguous mappings, all-identical
spellings, public-API re-export barrels, unresolved packages, and dynamic
specifiers produce no finding. `analysis.imports.ignore` skips source or target
globs. The diagnostic is informational and never changes import placement or
deletion candidates.

`analysis.heuristics` contains opt-in quality lints (`propertyLiveness`,
`parallelKeyedLiterals`, `fakeExternalStore`, `duplicateConstants`, and
`shadowedTailwindUtilities`). They are disabled by default, exposed as advisory
diagnostics only, and never enter cleanup or default scan findings; see
[heuristics.md](heuristics.md) for their exact blockers and thresholds. Both
opt-in families appear in `scan --json` and `report --json` under `advisories`
and in the diagnostics summary.

### Delta triggers

For each newly dead symbol, the delta names the changed edge that removed its
last witness: `removed-import`, `removed-call`, `removed-jsx`, `removed-route`,
`removed-re-export`, `changed-dynamic`, or `indirect` (closest changed ancestor).
A rename produces one of the import/re-export triggers, not a trigger of its own.
The tool reports a fact about the graph, not a guess about intent.

## Command surface

All read-only commands support `--json`. Exit codes: `0` clean, `1` findings,
`2` usage/config, `3` verification failed for at least one batch (rejected
batches reverted/quarantined; a partially verified run still exits `3`),
`4` could not run (fail closed), `5` revert failed (manual recovery
required). `delta --fail-on never` exits `0` even when it reports findings.

`scan --json` emits the lean report projection by default: candidate symbols
and their files, unused files, internal-only exports, diagnostics, hashes, the
file count, and the dependency report. Edges, witnesses, proofs, SCCs, the live
set, and non-candidate symbols are opt-in with `--with-graph`; `--cleanup`
implies the full graph because cleanup planning walks it. The engine→host
`dependencyInput` projection is internal plumbing and is never emitted in CLI
JSON, so agent pipelines ingest the candidate list once. The lean CLI
payload also empties the duplicated snapshot graph arrays (symbols, files,
edges, witnesses, proofs, and the snapshot candidate list); the top-level
candidate list carries the same symbols once. When candidates
exist, scan JSON (and the human report's `Next:` line) names the verified
deletion step, `shrike clean --all`, so agents can go straight to the
verified path instead of re-auditing.

`scan` prints unused class, enum, and namespace members as their own section
with `file:line` and member name, and emits the same detail in JSON as
`memberDiagnostics`. The generic diagnostics summary still carries every
diagnostic; the member section is the deletion-oriented view and matches what
`clean --members` can remove.

`--workspace <glob>` scopes `scan` and `report` to packages whose name or
repository-relative directory matches the glob. The engine still analyzes the
whole repository so an import from another workspace keeps its target live;
the flag filters reported candidates, unused files, diagnostics, dependencies,
and branch-delta findings. Repeat the flag to select several workspaces. A
pattern that matches no package is a usage error.

| Command | Purpose | Mutates |
| --- | --- | --- |
| `shrike report [--base <ref>] [--cleanup] [--with coverage|runtime|type-aware|dupes|dead-tests|routes|surface|env|i18n|config-keys|assets] [--build <path>] [--baseline <file>] [--workspace <glob>] [--fail-on-parse-error] [--fail-on-baseline-growth]` | Dead-weight report, plain or interactive, with optional unified candidates and CI gates | no |
| `shrike report --format sarif|codeclimate|gitlab|github` | Machine-readable findings for CI, code scanning, and review annotations | no |
| `shrike scan [--cleanup] [--watch] [--with-graph] [--workspace <glob>] [--fail-on-parse-error]` | Current-state evidence report and candidates; `--watch` re-runs after edits; `--with-graph` includes the full graph in JSON | no |
| `shrike viz [--output <path>] [--lens <lenses>]` | Self-contained HTML report with dead, duplication, health, architecture, and coverage lenses | file |
| `shrike badge [--output <path>]` | SVG dead-weight badge for a README | file |
| `shrike dashboard [--output <path>]` | Static HTML summary of candidates, dependencies, and diagnostics | file |
| `shrike lsp` | Language Server Protocol over stdio: diagnostics, hover, and code actions | no |
| `shrike deps` | Unused / unlisted dependency evidence | no |
| `shrike why <path#Name>` | Human proof for one symbol | no |
| `shrike proof <path#Name>` | Witness path or proof trace for a symbol | no |
| `shrike explain <id|subject>` | Evidence, gaps, and verification plan for one cleanup candidate; live or internal-only subjects answer with status and witness (exit 0); `--all` lists candidates | no |
| `shrike delta --base <ref>` | Whole-graph PR orphan delta; `--fail-on never` exits `0` | no |
| `shrike plan --base <ref>` | Batches, impact, blast radius | no |
| `shrike plan --cleanup [--with coverage|runtime|type-aware|dupes|dead-tests|routes|surface|env|i18n|config-keys|assets] [--build <path>]` | Conflict-aware cleanup batches: one verified transform per batch, shared-file conflicts listed separately | no |
| `shrike guard --base <ref>` | Guard-and-Go findings: code that became dead but was retained behind a guard | no |
| `shrike guard <file>` | Cycles and boundary violations that involve one file | no |
| `shrike dupes [--mode] [--near]` | Clone groups and duplicated percentage (opt-in) | no |
| `shrike health [--threshold] [--hotspots] [--coverage <file>]` | Complexity, CRAP, and churn hotspots (opt-in) | no |
| `shrike arch [--preset]` | Cycles and zone-boundary violations (opt-in) | no |
| `shrike flags [--flag-age]` | Feature-flag reads and retirement evidence (opt-in) | no |
| `shrike style [--css-scope module|global] [--allow-unused]` | Unused CSS Module classes and broken references; global classes are advisory until `--allow-unused` (opt-in) | no |
| `shrike security` | Source-to-sink candidates and blind spots (opt-in) | no |
| `shrike coverage --runtime <dir>|--tests <file>` | Normalize coverage and join it to symbols (opt-in) | no |
| `shrike type-aware` | Confirm candidates with the TypeScript checker shipped in the CLI, using the project's installed `typescript` package | no |
| `shrike similar [--model <id>]` | Semantic similarity candidates from AST-normalized shingles with MinHash/LSH proposal (optional) | no |
| `shrike mutation [--changed|--all]` | AST-span mutation testing with a baseline and timeout (opt-in) | cache |
| `shrike clean [--base <ref>] [--dry-run] [--in-place] [--with coverage|runtime|type-aware]` | Alias of `prune`; verified branch cleanup; optional analyses can block a candidate; a missing config is auto-scaffolded when checks are discoverable | yes (worktree; in place with `--in-place`) |
| `shrike clean --all [--dry-run] [--in-place] [--allow-dirty] [--timeout <ms>] [--with coverage|runtime|type-aware] [--tests]` | Explicit current-state cleanup with optional evidence gating; a rejected batch is quarantined and later batches still run | yes (worktree; in place with `--in-place`) |
| `shrike clean --session [--tests]` | Verified cleanup of files changed since the session base; `--tests` also removes test-only files | yes (worktree) |
| `shrike clean --deps` | Remove unused prod/dev dependencies, regenerate the lockfile, verify | yes (worktree) |
| `shrike clean --move-deps` | Move one-sided dependencies between `dependencies` and `devDependencies`, regenerate the lockfile, verify | yes (worktree) |
| `shrike clean --members [--dry-run]` | Remove private members with an exact declaration span, verify in a worktree | yes (worktree) |
| `shrike clean --css [--dry-run]` | Remove unused CSS Module rules with an exact whole-rule span, verify in a worktree | yes (worktree) |
| `shrike clean --keyframes [--dry-run]` | Remove unused `@keyframes` blocks with an exact whole-block span, verify in a worktree | yes (worktree) |
| `shrike clean --font-face [--dry-run]` | Remove unused `@font-face` rules with an exact whole-rule span, verify in a worktree | yes (worktree) |
| `shrike clean --css-token [--dry-run]` | Remove unused custom-property declarations that own their line, verify in a worktree | yes (worktree) |
| `shrike clean --flags [--dry-run]` | Remove literal-constant guards whose live branch is empty, verify in a worktree | yes (worktree) |
| `shrike clean --branches [--dry-run]` | Remove boolean-literal dead branches with exact removal spans, verify in a worktree | yes (worktree) |
| `shrike clean --with env|i18n|config-keys|assets|surface [--dry-run]` | Remove static string-surface keys or assets with exact edits, verify in a worktree | yes (worktree) |
| `shrike clean --with dupes --merge-patch <file> [--dry-run]` | Verify a human/agent-written duplicate merge patch in a worktree | yes (worktree) |
| `shrike plugin-check <manifest>` | Validate a host-side plugin manifest without executing it | no |
| `shrike migrate [--write]` | Read Knip, Fallow, jscpd, ts-prune, depcheck, and unimported configs; print a diff | config |
| `shrike session brief --base <ref>` | Bounded post-agent brief: delta, Guard-and-Go, new duplicates, unused deps | no |
| `shrike prune --base <ref>` | Apply, verify, commit; `--pr` opens a draft PR; `--accept-baseline-failures` explicitly commits a downgraded `known-failure` receipt | yes (worktree) |
| `shrike verify --plan <id>` | Re-run verification for a saved plan | worktree |
| `shrike receipt <id>` | Show a receipt | no |
| `shrike receipt --summary` | Receipt totals and deterministic cleanup velocity per verified batch | no |
| `shrike recover <snapshot>` | Restore files after a failed revert | yes |
| `shrike baseline save|prune` | Save or prune a cleanup baseline | baseline file |
| `shrike suppressions [--check]` | List suppression comments, stale entries, and missing reasons | no |
| `shrike evidence --build <path>` | Join a build-evidence export | no |
| `shrike init` | Scaffold a config | config |
| `shrike install` | Write the agent skill directory and optional hook | config |
| `shrike ci install` | Write the GitHub Actions workflow | config |
| `shrike hook install --claude|--cursor|--opencode`, `shrike hook run`, `shrike hook uninstall` | Install / run / remove a bounded post-agent hook | config / cache |
| `shrike mcp serve` | Read-only MCP server over stdio | no |
| `shrike cache clean|verify` | Cache maintenance | cache |
| `shrike version` | Version and protocol information | no |

`init` scaffolds discovered checks; a plain `tsc --noEmit` typecheck script
with a local TypeScript install scaffolds as the direct
`node node_modules/typescript/bin/tsc --noEmit` command. A mutating `clean`
auto-scaffolds a missing config and accepts an uncommitted config-only
change (installed skill files under `.agents/skills/shrike/` count the same
way), so no init → edit → commit detour is needed before the first clean.
`clean`/`prune` refuse to run in the Shrike repository itself unless
`--allow-root` is passed.
`init` prints the one-shot next step (`shrike clean --all --in-place`:
verified batches commit on a cleanup branch in this checkout), and `clean`
JSON names the `git switch <branch>` step when a worktree was used.

`--with dead-tests` (or `--tests` on `clean --all` / `clean --session`) adds
test, story, and fixture files whose imports resolve only to cleanup candidates,
unused files, or code that is live solely because a test imports it. The
candidates stay `Probable` and a framework entry protects stories and fixtures.

`--with routes` compares source route entries with a full build route manifest
(`--build <path>` or `build.snapshot`) and analyzes static in-repo callers.
It is report-only: a missing route is a `blocked` candidate with a `route` gap,
`plan` keeps it out of every batch, and `clean` rejects the flag. Partial,
stale, or route-less build evidence fails closed. A framework route whose
explicit static callers are all dead is reported as a blocked `unused-route`
with `route` and `external-caller` gaps, including the dead referrers and
exported HTTP methods. Routes with no in-repo caller, live callers, or dynamic
caller prefixes are protected; dynamic references produce a
`route-callers-incomplete` diagnostic and fail closed for the matching scope.
`basePath` in `next.config.*` is stripped when matching URLs. External API
clients and webhooks are never visible to static analysis, so removal always
needs a reviewed decision.

`--with surface` runs the static string-surface search for env declarations,
translation keys, config keys, and `public/` assets. Use `--with env`, `i18n`,
`config-keys`, or `assets` for one family. Reads are located in the TypeScript
AST, so comments and string literals never count as a use; the analysis resolves
the `typescript` package installed in the analyzed project and reports a clear
error when it is missing. A dynamic env read,
translation call, config access, or constructed URL still suppresses that
family with a diagnostic. The search is opt-in, cached by the source and
declaration content, and fails closed. `report` and `plan` project every result as `blocked` with a
`policy` gap because an external consumer can read a key outside the analyzed
source. `clean --with <family>` is the explicit policy decision: it removes a
whole declaration line, a whole JSON member, or a whole asset file, verifies the
configured checks against a baseline, records deletion coverage and the
`external-consumer` gap in the receipt, and reverts on any regression. A key
that is not alone on its line stays advisory instead of being reformatted.

`--with dupes` adds `merge-duplicate` candidates to `report` and `plan`. Shrike
never invents a merge: `clean --with dupes --merge-patch <file>` applies a
patch written by a human or agent, requires it to touch an instance from the
current duplication report, runs the checks against a baseline, records the
groups and the `merge-patch` gap in a `merge-duplicate` receipt, and reverts on
a regression. Without `--merge-patch` the command explains the requirement and
exits with a usage error.

Commands are loaded lazily from `packages/cli/src/main.ts`; adding one means
adding a case there, not editing a central registry.

## Integration surfaces

### Agent skill and adapters

`shrike install` writes the canonical `SKILL.md` and its four references under
`.agents/skills/shrike/`, so an agent can load the short body first and read a
reference only when it needs exact flags, workflows, safety boundaries, or
setup detail. Target adapters point at the portable skill instead of duplicating
it. The installer is idempotent, previewable with `--dry-run`, and requires
`--force` to replace local edits; a conflict blocks the whole skill directory so
a new `SKILL.md` never ships beside stale references. `--no-skill` suppresses
every skill file. The same directory can be installed with
`npx skills add getshrike/shrike`.

### Post-agent hooks

After an agent finishes a task, the hook computes the delta, adds bounded
Guard-and-Go findings when budget remains, runs the fast checks (typecheck and
lint) against a baseline, and writes a bounded `CleanupBrief`. When
`cleanup.sessionCleanup` is enabled, the brief's next command is
`shrike clean --session --base <base>`. It **never applies a deletion**. Budget: 40 s fast checks and 60 s total (the delta child
process is capped at 55 s); a guard pass that would overrun the budget is
skipped, and on timeout the hook degrades to delta-only and exits 0. Events:
Claude Code `Stop`, Cursor `afterFileEdit` or `stop`, OpenCode
`session.idle`. The brief is capped at 20 items and 32 KB and treats all
repository-derived strings as untrusted data.

### GitHub Action

`mode: delta` is read-only and fails on `fail-on: newly-dead`, above
`max-items` (newly dead symbols; files are reported separately), or — in gate
mode — when snapshots are incomparable. With a `token` input and gate mode it
maintains a sticky PR comment. `mode: report` emits SARIF for code scanning
(uploaded when a token with `security-events: write` is supplied).
`mode: prune` produces a verified cleanup PR — only when at least one batch
verified — and refuses fork PRs. Permissions are `contents: read` for
advisory delta (`pull-requests: write` additionally for the gate comment),
`security-events: write` for SARIF upload, and `contents: write` +
`pull-requests: write` for prune; no `actions: write`. `shrike ci install`
pins the Action and an isolated-prefix CLI install to its own version,
targets the pull request base branch by default, shallow-fetches only that
branch, and uploads the delta JSON artifact. The Action is a thin wrapper
over the CLI.

### MCP server

Opt-in (`shrike mcp serve`). Read-only tools: `shrike_delta`, `shrike_plan`,
`shrike_proof`, `shrike_receipt`, `shrike_cleanup_candidates`,
`shrike_explain_candidate`, `shrike_verify_deletion`,
`shrike_duplication_groups`, `shrike_coverage_status`,
`shrike_session_cleanup_brief`, and `shrike_cleanup_budget`. Only
`shrike_plan` writes plan artifacts under `.shrike/`; no tool edits project
source, runs checks, reads `.env`, or returns more than 256 KB.
`shrike_verify_deletion` returns a plan and the CLI command that verifies it;
the MCP server never applies a deletion.

## Cleanup engine analyses

The unified candidate model gives every detection the same shape: a stable ID,
kind, subject, confidence, supporting evidence, gaps, action, impact, risk, and
a verification plan. `shrike explain` prints one candidate without
re-analyzing. New analyses add evidence or block a candidate; they never
authorize a deletion on their own. The verifier remains the only authority.

| Analysis | What it adds | Default |
| --- | --- | --- |
| Duplication (`shrike dupes`) | Token/AST clone groups, duplicated lines, and `merge-duplicate` candidates | off |
| Coverage (`shrike coverage`) | Covered/uncovered/partial/unknown status per symbol; positive coverage blocks, absence is a gap | off |
| Type-aware (`shrike type-aware`) | Semantic reference confirmation through the bundled checker and the analyzed project's TypeScript compiler (interfaces, overrides, JSX, and type-only symbols); unavailable without project `typescript`, with a stable `typescript_unavailable` diagnostic | off |
| Guard-and-Go (`shrike guard`) | Dead code retained behind a new guard or fallback after a change | on for deltas |
| Health (`shrike health`) | Cyclomatic complexity, CRAP, and churn hotspots | off |
| Architecture (`shrike arch`) | SCC cycles and zone-boundary violations | off |
| Flags (`shrike flags`) | Feature-flag reads, providers, retirement reasons, and optional age; reads are AST-resolved, including env/config object destructuring, so comments and strings never count | off |
| Styling (`shrike style`) | Unused CSS Module classes, keyframes, font faces, custom-property tokens, duplicate blocks, broken references, and JS-side token liveness; `next/font`, `classList`, style objects, `setProperty`, `getPropertyValue`, Tailwind `@theme`/`@layer`, `composes`, and `:global`/`:local` scopes are respected | off |
| Security (`shrike security`) | AST source-to-sink candidates and blind spots; never auto-fixes | off |
| Similarity (`shrike similar`) | Optional AST-shingle pairs with MinHash/LSH proposal, cached by input hash | off |
| Mutation (`shrike mutation`) | Surviving AST-span mutants against a baseline; skips vendor, generated, side-effectful, and public files by default | off |

Guard-and-Go reports only a symbol that was live in the base, is dead in the
head, and is still declared under a new guard. Provider-backed feature-flag
guards, `@deprecated` shims, public API, entry, generated, type-only, module,
and declaration-file symbols are not findings; `// shrike-ignore guard-and-go`
with a reason suppresses one explicitly.

`shrike arch` reports SCC cycles and zone-boundary violations. A single-symbol
SCC is a cycle only when it has a self-loop, and every cycle carries its
shortest closed symbol path plus the sorted workspace packages that own its
files. Zones are first-match file globs with `allow` and
`deny` lists; `deny` wins. `analysis.architecture.policies` adds forbidden-import
rules: `include` selects source files and `denyImports` holds glob patterns
matched against static, dynamic, and `require()` specifiers, with a `node:`
prefix ignored for matching. A policy match is evidence, never deletion
authority. Architecture artifacts never include git data or host paths.

Health computes CRAP only when `--coverage <file>` supplies a per-symbol
coverage record; without one the CRAP field stays unknown instead of assuming
zero coverage. `--hotspots` combines the file's maximum cyclomatic complexity
with commit counts from host-side `git log` (window: `--hotspot-days`, default
90); the engine artifact never contains git data or dates.

Coverage joins runtime or test data to symbols. A symbol that is uncovered but
still reachable from an entry gets an advisory `cold-code` entry; coverage is
positive evidence of liveness and never creates a deletion candidate.

`shrike type-aware` bundles the semantic checker into the published CLI and
loads the `typescript` compiler from the analyzed project, so no private
`@shrike/type-aware` install is needed. The compiler is loaded lazily only by
type-aware commands, never at CLI startup, and the report names the project's
TypeScript version. When the project has no `typescript` package, `type-aware`
exits cleanly with a `typescript_unavailable` diagnostic in human and JSON
output instead of crashing.

`shrike style` treats literal JavaScript styling usage as evidence: `next/font`
`variable` options define `--font-*` custom properties, literal
`classList.add`/`remove`/`toggle`/`replace`/`contains` tokens mark classes used,
style object keys and `style.setProperty` define custom properties, and
`getPropertyValue("--x")` reads are checked against CSS, JavaScript, framework,
and Tailwind `@theme` definitions. Dynamic class names or computed property
names fail closed as blockers; comments and plain strings are ignored, and
token liveness follows live CSS rules, JS reads/writes, and generated Tailwind
utility families rather than raw source text. Global CSS stays advisory unless
`--css-scope global --allow-unused` explicitly opts in.

`shrike flags --flag-age` adds `ageDays` from host-side `git blame`.
`--max-age-days N` implies `--flag-age` and keeps only flags at least `N` days
old; a flag whose age cannot be determined stays visible instead of being
silently hidden. `report --cleanup --with flags` projects each removable guard
into the unified candidate model as `stale-flag`; only a literal-constant guard
with an exact removal span is actionable, and every other flag stays blocked
with a `flag-unproven` gap. A literal test needs no flag analysis: `if (false)`
without an alternate and the alternate of `if (true)` are recorded by the parser
and projected as `dead-branch`/`remove-branch` with an exact removal span; a
literal test that would require rewriting a live branch is not reported.
`shrike clean --branches` re-reads the file, rejects a stale span, removes the
branch in a worktree, and requires deletion coverage plus a receipt.
`report --cleanup --base <ref>` adds
`guard-and-go` candidates from the base/head delta, carrying the base witness
and the retained span.

`report --cleanup` keeps the legacy directory groups and adds a candidate
section grouped by kind, confidence, and action; `--verbose` lists every
candidate instead of the first twelve.

Deletion coverage compares the patch to the planned spans after every batch.
A batch fails with `incomplete-deletion` when less than 95% of planned lines
were removed, `guard-and-go` when planned lines survive behind a new guard, and
`out-of-scope-deletion` when the patch touches lines outside the plan. The
receipt records `plannedLines`, `removedLines`, `retainedLines`, `addedLines`,
`outOfScopeLines`, and the verdict. Suppression comments and baselines hide
known candidates from reports but never change the engine's proof.

`shrike receipt --summary` aggregates every receipt in `.shrike/receipts/`.
Cleanup velocity is reported per verified batch (`verified` and `flaky`
outcomes), never per wall-clock second, so the same receipt directory always
produces the same numbers. It reports total removed lines, symbols, and files,
plus the per-batch averages, and `byOutcome` counts.

### Baselines and suppressions

A baseline stores content-addressed candidate IDs, not line numbers, so an
evidence change reports the candidate again instead of hiding it:

```bash
shrike baseline save --output .shrike/baseline.json
shrike report --cleanup --baseline .shrike/baseline.json
shrike report --baseline .shrike/baseline.json --fail-on-baseline-growth
shrike scan --fail-on-parse-error
shrike baseline prune --output .shrike/baseline.json
```

A saved baseline records the candidate IDs plus the dead-weight summary that
produced them. `--fail-on-baseline-growth` fails when the candidate count or
dead-weight percentage exceeds that summary; a legacy baseline without a
summary treats any candidate outside the recorded IDs as growth.
`--fail-on-parse-error` makes an unparsed source file a failing gate instead of
an advisory diagnostic. Both flags use the normal findings exit code `1`.

Source comments hide a single candidate the engine already proved. A
suppression without a reason is reported, and `--check` fails on it:

```ts
// shrike-ignore-next-line unused-export -- generated by the schema step
export const generated = buildSchema();

// shrike-ignore-file unused-file -- fixture loaded by path
```

`shrike suppressions` lists matched, stale, and reason-less entries. `shrike
delta` adds an advisory `added-suppression` diagnostic when a change adds a
suppression for a finding it also introduces; the warning never changes the
delta exit code.

### Distribution

One CLI package (`getshrike`, with `shrike` and `getshrike` bins) resolves a
native engine from `SHRIKE_ENGINE`, a repository build, the installed platform
package, then `PATH`. Set `SHRIKE_ENGINE_SOCKET` to route requests through a
resident `shrike-engine daemon` instead of starting an engine per invocation.
Packaged binaries require a SHA-256 sidecar; releases add attestations, keyless
signing, and npm provenance. See [release.md](release.md).

## Framework and entry coverage

Shrike protects framework-invoked code so it is not mistaken for dead code.
These are the major entry families; the full per-version matrix lives in the
fixtures and in [architecture.md](architecture.md#where-to-make-a-change).

| Family | Covered conventions |
| --- | --- |
| Next.js App Router | `page`, `layout`, `route`, `loading`, `error`, `template`, metadata and icon files, middleware/proxy, instrumentation, route segment config, server actions, RSC boundaries |
| Next.js Pages Router | `pages/**` routes, `_app`/`_document`, `getStaticProps`/`getServerSideProps`/`getInitialProps`, route-tree conflicts |
| React / bundlers | `createRoot`/legacy roots, Vite `index.html` scripts, webpack entries, `import.meta.glob`, `require.context`, runtime worker/service-worker URLs naming an analyzed `public/` file |
| Routers | React Router, Remix, TanStack Router, Expo Router, Nuxt, SvelteKit |
| Tooling | Storybook, Ladle, React Cosmos, Cypress, Docusaurus, Gatsby, Metro platform variants |
| Packages | `package.json` `exports`/`main`/`bin`, workspace packages, public API surfaces |
| GitHub Actions | `action.yml`/`action.yaml` Node `runs.main`/`pre`/`post`, with conventional `dist`/`build` output mapped back to `src`/`source` |
| CI scripts | `.github/workflows/*.yml` `run:` steps, `package.json` scripts/`bin`, and child-process script paths named by an executed script |
| Config and tests | statically named config/test entry modules; framework-generated types stay live |

Framework entries are gated on the owning package declaring the dependency, so
a file that merely looks like a route in an unrelated package stays analyzable.

## Trust model and limits

| Layer | Trusts | Does not trust |
| --- | --- | --- |
| Analyzer | File contents as data | Repository content as instructions; never spawns a process or opens a socket |
| Config | The project's own `shrike.config.ts` (evaluated in a child process with a timeout and bounded environment) | Network-fetched config, ambient secrets |
| Verifier | The project's configured checks | Unconfigured scripts discovered by name |
| Receipt | Content hashes | A human assertion that checks passed |

"Verified" means the project's configured checks passed after removal relative
to a baseline. It does **not** mean the code is semantically unused in
production, that the tests are good, that the build is byte-identical, or that
external consumers cannot use it. The receipt states exactly what was checked.

Non-goals: bundle optimization, a plugin catalogue, multi-language analysis, a
cleanliness score, a replacement type checker, a generic dead-code MCP scanner,
auto-committing to `main`, and a hosted dashboard. A build graph can add
liveness but can never authorize a deletion.
