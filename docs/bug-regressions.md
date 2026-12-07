# Historical bug regressions

Every behavioral bug fix should leave a case behind. This page maps the
repository's `fix:` history to the evidence that still protects it, so a future
change can see which invariant a fix established and which test would fail if it
regressed.

Three evidence classes appear below:

- **property** — a generated or corpus-wide harness exercises a family of
  inputs; the fix is one point in that family.
- **regression** — a named test reproduces the original failure.
- **integration** — an end-to-end or packaging script checks the behavior.

The corpus property harness is described in [invariants.md](invariants.md). It
runs every `fixtures/must-not-report` case and asserts that protected symbols
stay out of `candidates`, so a corpus row below is coverage by a property, not
just one fixture.

## Analysis and graph

| Fix | Behavior it established | Evidence | Class |
| --- | --- | --- | --- |
| `01f51fe` / `2f78689` namespace-widened liveness | A namespace import used as a value keeps every target export live. | Corpus `namespace-*` (14 cases); `namespace_imports_keep_every_used_member_live` | property |
| `42638dc` / `6e0f521` icon alt metadata | Next.js image metadata routes protect `alt`, `size`, `contentType`, and the generator exports. | Corpus `next-image-metadata`, `next-image-two-sided` | property |
| `2a8610c` internalOnly reachability | An internal-only export stays live; a dead cross-file importer does not credit it. | `internal_only_requires_no_live_cross_file_use`; corpus `internal-only-*` | property |
| `4d62472` unreferenced scripts | Package script entry points are protected even when no source imports them. | Corpus `unreferenced-scripts` | property |
| `309c9fb` CI and child-process scripts | A script named by a GitHub Actions `run:` step or by an executed script's child-process call is an entry; an unreferenced script stays reportable. | `workflow_runs_and_child_process_calls_are_script_entries`; corpus `ci-and-child-process` | regression |
| `c257ed6` / `50145d1` GitHub Action entries | A Node `action.yml` `runs.main`/`pre`/`post` bundle maps back to its source entry, and the entry schema accepts the action framework and kind. | `github_action_bundle_maps_to_its_source_entry`, `github_action_direct_source_entry_is_live`; corpus `github-action-node` | regression |
| `edfafaf` destructured component bindings | Every name in a component script destructuring pattern stays live with the imported component, not just the first. | `destructured_component_script_bindings_stay_live_with_the_component`, `component_script_declarations_stay_live_with_the_imported_component`; corpus Astro cases | regression |
| `4e9d805` script target `.` | A package script pointed at the current directory does not mark every file in the package as a script entry. | `a_script_pointed_at_the_current_directory_is_not_a_glob`, `a_lint_target_directory_is_not_a_script_entry` | regression |
| `5a077f4` docsite directories and static HTML | Documentation roots are scanned; standalone HTML is not treated as a module. | Corpus `docusaurus-docs`; corpus trailing-newline property | property |
| `be8532c` imported uses and enum reads | A named/default import is credited by the declaration that references it; a qualified enum member read credits the enum. | `removing_the_only_reference...`, `enum_member_reads_keep_the_enum_live`, corpus enum/import cases | property |
| `e5ebc89` Astro and Nuxt route components | Parsed `.astro`/`.vue` route components and their imported helpers stay live. | Corpus `astro-*`, `nuxt-*` | property |
| `9513323` namespace value witness | A known namespace value links the use site to every export; `why` shows the entry path instead of a self-witness. | `namespace_value_uses_record_a_witness_from_the_entry` | regression |
| `f40bf0c` local class-member reads | A member read through a function-local instance binding, including inside a nested callback, credits the class member. | `credits_members_through_a_function_local_instance` | regression |
| `bcbca6e` direct versus local exports | A separate `export { name }` clause is the export record; a plain declaration it exports is not a duplicate, and a declaration renamed by the clause is not a Next.js data export. | `reports_only_a_real_duplicate_not_a_local_export_clause`, `pages_router_data_and_runtime_conflicts_are_build_errors` | regression |
| `2105c5e` / `6e122fc` declarator spans | A single declarator is removed without deleting its siblings or the whole statement, including when comments sit beside the comma. | `crates/shrike-syntax/src/parse/tests.rs`; `every_single_declarator_removal_preserves_its_live_siblings` (216 generated cases); plan/evidence span tests, CLI removal-plan tests | property |
| `756f758` commented import clause | Removing every named import beside a live default binding keeps the import valid when a comment sits between the comma and the brace. | `removing_every_named_import_skips_a_comment_before_the_clause` | regression |
| `f96f7a6` package export targets | A package's own `exports` map resolves to real source targets. | `crates/shrike-resolve/src/tests.rs` export-map cases | regression |
| `433a481` ancestor tsconfig paths | Path aliases fall back to ancestor `tsconfig` files and prefer runtime files over declarations. | `crates/shrike-resolve/src/tests.rs`, `crates/shrike-graph/tests/monorepo_resolution.rs` | regression |
| `b5e2a4b` root resolution and dynamic imports | Root package imports and function-body dynamic imports resolve without widening the whole repo. | Corpus `dynamic-import-*` (18 cases), `then-dynamic-import`, `const-namespace-dynamic-import`; resolver tests | property |
| `1279b9d` next dependency gate | Next.js conventions apply only when `next` is a dependency. | Corpus non-Next cases; fixture manifests declare no `next` | property |
| `68381dd` cache config scope | `"use cache"` conventions are scoped to pages and layouts, not every file. | Corpus `use-cache` (20 cases) | property |
| `d27ddff` framework exports per file type | Route export rules depend on the file's role (`page`, `layout`, `route`, client boundary). | Corpus `next-pages`, `next-config`, `monorepo-client-boundary` | property |
| `84ea4ae` root-only conventions | Root-only Next.js files are recognized only at the app root. | Corpus route-group/monorepo cases | property |
| `1a68ae0` invalid client export errors | The invalid client-export diagnostic is scoped to client components. | `packages/cli/test/diagnostics.test.mjs` | regression |
| `beb9c36` route conventions per package | Route conventions are scoped to each package root in a monorepo. | Corpus `monorepo-client-boundary` (20 cases) | property |
| `ce4e076` plan grouping | A dead declaration and its barrel specifier share one batch. | `a_dead_declaration_and_its_barrel_specifier_share_a_batch`; `every_subset_keeps_declarations_with_their_barrel_specifiers` (256 subsets) | bounded proof |
| `3b3f762` cascaded deletion | Removing a caller cascades through the whole dependency chain, and the batch verifies. | `every_chain_length_cascades_the_whole_chain` (lengths 1–12); `scripts/e2e-prune.mjs` cascade scenario | property + integration |
| `bb976ed` surface script close | A component `<script>` closes correctly when trailing content follows the end tag. | `packages/surface/test/script.test.mjs` | regression |
| `69f42bf`, `d06a3d2` AST analyzers | Security, flags, CSS, mutation, similar, and surface analyzers parse syntax instead of matching text. | `crates/shrike-{security,flags,css}/src/tests.rs`, `packages/{mutation,similar,surface}/test` | regression |
| `b298ca6` dependency bucketing | Dependency ownership is bucketed linearly and uses real package names, including scoped and `.bin` links. | `packages/cli/test/dependencies.test.mjs` (scoped package, `.bin`, mixed case, URLs) | regression |
| `8a774a5` verifier fail-closed | An unverified check cannot produce a `verified` outcome; worktree dependencies are linked for checks. | `packages/verifier/test/classify.test.mjs`, `test-impact.test.mjs`, `packages/cli/test/git.test.mjs` | regression |

## Host, CLI, and protocol

| Fix | Behavior it established | Evidence | Class |
| --- | --- | --- | --- |
| `7246415` UTF-8 spans | Byte offsets are converted to host UTF-16 offsets without slicing a code point. | `every UTF-8 code-point boundary round-trips through the byte bridge`; `packages/protocol/test/offsets.test.mjs` | property |
| `f9e248a` project TypeScript | The CLI loads TypeScript from the analyzed project, not its own install. | `packages/ts-runtime/test/runtime.test.mjs` | regression |
| `71c9b89` agent hooks | Installed hooks invoke `getshrike`. | `packages/cli/test/install.test.mjs` | regression |
| `345d582` packaged MCP | The packaged MCP resolves the bundled CLI. | `packages/cli/test/contracts.test.mjs`, `command-contract.test.mjs` | regression |
| `8848da9` action local CLI | A project-local `getshrike` resolves without a `package.json` export. | `packages/action/test/action.test.mjs` | regression |
| `7860a2d` JS launcher | `SHRIKE_CLI` JavaScript launchers run through `node` without an executable bit. | `packages/action/test/action.test.mjs` | regression |
| `e8c4d5a` action git identity | Prune commits supply a git identity in CI. | `packages/action/test/action.test.mjs` prune scenario | regression |
| `2e876b4` PR base branch | The pull request targets the branch name, not `origin/main`. | `packages/action/test/action.test.mjs` fork/base scenarios | regression |
| `ffdff09` PR failure | Prune fails when `--pr` cannot open the pull request. | `packages/action/test/action.test.mjs` | regression |
| `46fc6c6` absent build evidence | Build augmentation is skipped when no evidence file exists instead of analyzing again. | `packages/cli/test/build-evidence-absent.test.mjs` | regression |
| `4218a6c` daemon response buffering | A socket response is buffered once at its newline, not once per chunk. | `a large daemon response is buffered once, not per chunk` | regression |

## Release, CI, and site

| Fix | Behavior it established | Evidence | Class |
| --- | --- | --- | --- |
| `903ea42` idempotent version setter | Re-running the version setter is safe and updates workspace pins. | `scripts/test/set-version.test.mjs` | regression |
| `2292486` / `289fa17` version pins | Workspace crates and platform packages share the release version. | `scripts/test/set-version.test.mjs`; `scripts/check-package.mjs` | regression |
| `bff62f8` Windows package | The Windows platform package publishes as `getshrike-windows-x64`. | `scripts/release-manifest.mjs`, `scripts/stage-platform.mjs` | integration |
| `7c5fd43` lockfile sync | `Cargo.lock` follows the workspace version. | release script + CI | integration |
| `2a33ada` dependency pins | The version setter updates workspace dependency pins only. | `scripts/test/set-version.test.mjs` | regression |
| `657dc93` / `f040801` npm propagation | Release smoke waits for npm propagation. | `.github/workflows` release job | integration |
| `4453e5f` CodeQL | Alerts were cleared without changing analysis behavior. | corpus + full gates (no behavior delta) | n/a |
| `99a3f05`, `37de47d` site CTA | Mobile CTA backdrop sizing. | visual check (no automated assertion) | n/a |
| `e04d621` README tagline | Documentation copy. | `node scripts/check-docs.mjs` | n/a |
| `7d43647` fixture schema caches | Generated `.shrike/cache` directories are skipped by the fixture schema check. | `scripts/check-schemas.mjs` | integration |

## Gaps and next upgrades

These fixes are protected by named regressions rather than a generated family.
They are candidates for the next property upgrade:

- **Resolver export maps** (`f96f7a6`, `433a481`): generate random
  `package.json` `exports`/`imports` maps and ancestor `tsconfig` chains, then
  assert resolution is total or explicitly external.
- **Dependency buckets** (`b298ca6`): generate manifests with nested
  workspaces, scoped names, and `.bin` links, and assert analysis is invariant
  under file order.
- **Next.js scoping** (`1279b9d`–`beb9c36`): the corpus covers false positives;
  add a metamorphic case that moving a route between the app root and a nested
  package flips the expected entry set.

When one of these becomes a property, move its row to the property class and
record the harness in [invariants.md](invariants.md).
