# Historical bug regressions

Every behavioral bug fix should leave a case behind. This page maps the
repository's `fix:` history to the evidence that still protects it, so a future
change can see which invariant a fix established and which test would fail if it
regressed.

Four evidence classes appear below:

- **property** — a generated or corpus-wide harness exercises a family of
  inputs; the fix is one point in that family.
- **regression** — a named test reproduces the original failure.
- **bounded proof** — a finite input model (a matrix, truth table, or state
  sequence) checks every case in the domain the fix claims to cover.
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
| `5c3bf1c` / `7f70b1e` type-only import credit | A referenced type-only import (`import type`, inline `type`) is credited from its importing module, so a barrel type alias named by a dead declaration in a live file stays live; a value import referenced only by dead code gets no module credit (R8). | `type_only_import_from_a_dead_declaration_keeps_the_alias_live`; corpus `type-only-dead-consumer` | regression |
| `4d62472` unreferenced scripts | Package script entry points are protected even when no source imports them. | Corpus `unreferenced-scripts` | property |
| `cb8d9a2` / `d0f322f` service-worker URL | A root-relative runtime worker URL naming an analyzed `public/` file (`register("/sw.js")`) is a worker edge to that file; scheme/protocol-relative/glob URLs and URLs naming no analyzed file create no edge and widen nothing (R20). | `service_worker_registered_by_url_keeps_the_public_file_live`; corpus `service-worker-register` | regression |
| `906daab` / `9fce23f` template-prefix dynamic imports | A destructured or namespace-read template-prefix dynamic import (`await import(\`./mod-${name}\`)`) is narrowed to its named exports in every prefix-matched module, exactly like the literal form; widening shapes (rest, bare returned member, side-effect only) stay widened. | `template_prefix_destructured_import_keeps_the_named_export_live`; bounded proof: `every_template_prefix_dynamic_shape_links_its_named_exports` (5 shapes × 2 matched modules); corpus `dynamic-template-destructure` | bounded proof |
| `309c9fb` / `fa91c71` / `1c61947` CI and child-process scripts | A script named by a GitHub Actions `run:` step or by a runtime child-process literal in an entry script is an entry, resolved importer-relative before the repository root; import/export specifiers, dynamic imports, bare `require` sources, type positions, comments, interpolation, and non-script modules create no entry. | `workflow_runs_and_child_process_calls_are_script_entries` (13 executed references plus 14 non-entries); corpus `ci-and-child-process` | bounded proof |
| `c257ed6` / `50145d1` GitHub Action entries | A Node `action.yml`/`action.yaml` `runs.main`/`pre`/`post` bundle maps back to its source entry across the output-prefix and source-directory rules; Docker/composite and incomplete manifests create nothing. The entry schema accepts the action framework and kind. | `action_bundle_shapes_map_to_exactly_their_source_entries` (22 manifest shapes); `github_action_bundle_maps_to_its_source_entry`; corpus `github-action-node` | bounded proof |
| `edfafaf` destructured component bindings | Every name in a component script destructuring pattern stays live with the imported component, not just the first. | `every_component_script_destructuring_shape_keeps_its_bindings_live` (8 shapes); `component_script_declarations_stay_live_with_the_imported_component`; corpus Astro cases | property |
| `4e9d805` script target `.` | A package script pointed at the current directory does not mark every file in the package as a script entry. | `directory_shaped_script_tokens_never_expand_to_package_files` (2 package depths × 5 spellings); `a_lint_target_directory_is_not_a_script_entry` | bounded proof |
| `5a077f4` docsite directories and static HTML | Documentation roots are scanned; standalone HTML is not treated as a module. | Corpus `docusaurus-docs`; corpus trailing-newline property | property |
| `be8532c` / `f6adf1f` imported uses and enum reads | A named/default import is credited by the declaration that references it; a qualified enum member read credits the enum. | `removing_the_only_reference...`, `enum_member_reads_keep_the_enum_live`, corpus enum/import cases | property |
| `e5ebc89` / `9cae70f` Astro and Nuxt route components | Parsed `.astro`/`.vue` route components and their imported helpers stay live. | Corpus `astro-*`, `nuxt-*` | property |
| `9513323` namespace value witness | A known namespace value links the use site to every export; `why` shows the entry path instead of a self-witness. Member reads stay precise. | `every_module_level_namespace_value_shape_reaches_every_export` (7 value shapes + 2 member shapes × 2 exports); `namespace_value_uses_record_a_witness_from_the_entry` | bounded proof |
| `f3cb2ee` / `e82eca3` decorated classes | A decorated class abstains from deletion candidates because framework machinery (DI containers, NestJS/Angular conventions) instantiates it without a static reference; a plain unused class in the same file stays a candidate (R5). The corpus property harness recomputes the exclusion from source. | `decorated_classes_are_not_deletion_candidates`; corpus `decorated-class` | regression |
| `f40bf0c` local class-member reads | A member read through a function-local instance binding, including inside a nested callback, credits the class member; unresolved receiver forms abstain rather than report the read. | `every_receiver_form_credits_or_conservatively_abstains` (18 forms); M1 | bounded proof |
| `5a55d7b` reused class binding names | Two scopes that reuse a local name for different classes both keep their member credits; the last declaration does not hide the first class. | `every_reused_class_binding_name_keeps_its_own_credits` (1–4 reusing scopes × 2 declaration orders); counterexample log | bounded proof |
| `1ffff33` array-destructured instances | `const [widget] = [new Widget()]` binds each pattern element to its array-literal element, so a member read through the binding is credited; holes and spreads stay unbound. | `every_receiver_form_credits_or_conservatively_abstains` (array, second element, nested array); M1; counterexample log | bounded proof |
| `bcbca6e` direct versus local exports | A separate `export { name }` clause is the export record; a plain declaration it exports is not a duplicate, and a declaration renamed by the clause is not a Next.js data export. | `local_and_direct_export_shapes_report_only_real_duplicates` (13 shapes); `pages_router_data_and_runtime_conflicts_are_build_errors` | property |
| `2105c5e` / `6e122fc` declarator spans | A single declarator is removed without deleting its siblings or the whole statement, including when comments sit beside the comma. | `crates/shrike-syntax/src/parse/tests.rs`; `every_single_declarator_removal_preserves_its_live_siblings` (216 generated cases); plan/evidence span tests, CLI removal-plan tests | property |
| `756f758` commented import clause | Removing every named import beside a live default binding keeps the import valid when a comment sits between the comma and the brace. | `every_import_binding_subset_removal_keeps_the_remaining_import_valid` (1,800 combinations, including a block comment between the default and the clause); `removing_every_named_import_skips_a_comment_before_the_clause` | bounded proof |
| `f96f7a6` package export targets | A package's own `exports` map resolves to real source targets. | `workspace_export_targets_resolve_to_source_or_external` (5 map shapes × 2 scopes × analyzed/excluded/missing) | bounded proof |
| `101104a` / `9e46bad` lexical extension aliases | The lexical fallback (root-relative, tsconfig-alias, workspace probing) applies the same `EXTENSION_ALIAS` table as the oxc path for every row (`.js`, `.jsx`, `.mjs`, `.cjs`) instead of only `.js`/`.mjs` (R16). | `lexical_fallback_resolves_every_extension_alias`; corpus `root-relative-extension-alias` | property |
| `433a481` ancestor tsconfig paths | Path aliases fall back to ancestor `tsconfig` files and prefer runtime files over declarations. | `ancestor_tsconfig_chains_resolve_runtime_or_unresolved` (9 chain/target cases); `crates/shrike-graph/tests/monorepo_resolution.rs` | bounded proof |
| `16368bb` / `9843b17` candidate filter syntax repair | Stack-rebase repair of the candidate filter (decorated-class abstention and `includeGenerated` predicates composed, R5). | `decorated_classes_are_not_deletion_candidates`; `include_generated_treats_generated_symbols_as_candidates` | regression |
| `9c672c8` includeGenerated filter | The candidate filter excluded generated symbols unconditionally and then applied an inverted `include_generated` predicate, so the documented opt-in was a no-op (fail-closed). Generated symbols are now candidates only when `includeGenerated` is set, with no-witness proofs (R5). | `include_generated_treats_generated_symbols_as_candidates` | regression |
| `6b98215` existing excluded target | A source-shaped import whose target exists but is excluded from analysis is external, not unresolved; missing targets stay unresolved and assets stay asset imports. | `existing_unanalyzed_source_targets_are_external_in_every_import_form` (5 forms × 3 states + assets); R15 | bounded proof |
| `0021585` / `88a7ba8` whitespace filenames | A path segment with leading/trailing whitespace (for example a stray `" announce-life.mjs"`) is reported as a non-actionable `whitespace_filename` hygiene diagnostic instead of only surfacing as unused-file noise. | `reports_whitespace_padded_path_segments` | regression |
| `254ac03` nested HTML entry | A root-relative script in a nested HTML document resolves against that document's package before the repository root; the repository root is only a fallback when the package candidate is absent. | `nested_html_root_relative_targets_prefer_the_owning_package` (2 depths × 2 forms × 4 placements); R16 | bounded proof |
| `57c9d26` generated type imports | An unresolved `import type` is kept as evidence but produces no actionable warning; inline type specifiers, mixed imports, empty imports, and side-effect imports follow the same erasure rule. | `every_static_import_binding_shape_erases_only_its_type_bindings` (12 binding shapes); R17 | bounded proof |
| `1757dc8` inline type specifiers | `import { type X }` erases like `import type { X }`: no actionable warning, evidence retained. Mixed, empty, and side-effect imports still warn. | `every_static_import_binding_shape_erases_only_its_type_bindings` (12 shapes); R17; counterexample log | bounded proof |
| `6adf4ad` / `bf1a66d` absent prop defaults | `absent_component_prop` no longer fires for a prop with a component-defined (destructuring) default: it is safe to omit at every render site. Typed-props body fallbacks are not harvested as defaults and remain reported (follow-up). | `reports_typed_optional_prop_but_not_a_defaulted_one` | regression |
| `10ad274` workspace build export | A workspace package export pointing at an existing excluded build file is external, not "entry not found". | `a_workspace_package_target_in_generated_output_is_external`; `workspace_export_targets_resolve_to_source_or_external` | bounded proof |
| `49c7d3b` adjacent import bindings | Selecting adjacent named bindings coalesces their shared separator, so the remaining import still parses. | `every_import_binding_subset_removal_keeps_the_remaining_import_valid` (1,800 combinations) | bounded proof |
| `21b1622` / `cdc9abd` / `1e4f22c` / `425aeae` / `b2ccb16` coverage package and watcher | A directory named `coverage` that contains a package manifest is a workspace package at any depth, including the repository root: its files are analyzed, counted as dependency evidence, and watched; a generated coverage report is still ignored. The watcher uses the same output-directory list as discovery, including `out/` and `.vercel/`, plus the host-only Rust `target/`. | `every_output_directory_name_is_pruned_except_a_coverage_package` (10 names × 2 manifest states × root/nested × worktree/tree); `dependency evidence prunes every output directory except a coverage package`; `watch applies the output-directory rule at every depth` (10 names × 2 manifest states, plus a nested report and host-only `target`); F1 | bounded proof |
| `b5e2a4b` root resolution and dynamic imports | Root package imports and function-body dynamic imports resolve without widening the whole repo. | Corpus `dynamic-import-*` (18 cases), `then-dynamic-import`, `const-namespace-dynamic-import`; resolver tests | property |
| `1279b9d` next dependency gate | Next.js conventions apply only when `next` is a dependency. | `moving_a_next_route_between_packages_moves_its_entry`; corpus non-Next cases; fixture manifests declare no `next` | property |
| `68381dd` cache config scope | `"use cache"` conventions are scoped to pages and layouts, not every file. | Corpus `use-cache` (20 cases) | property |
| `d27ddff` framework exports per file type | Route export rules depend on the file's role (`page`, `layout`, `route`, client boundary). | Corpus `next-pages`, `next-config`, `monorepo-client-boundary` | property |
| `84ea4ae` root-only conventions | Root-only Next.js files are recognized only at the app root. | Corpus route-group/monorepo cases | property |
| `1a68ae0` invalid client export errors | The invalid client-export diagnostic is scoped to client route roles and Next.js packages. | `client_route_export_shapes_report_exactly_the_server_only_names` (8 roles × 2 directives × 12 exports × 2 packages = 384 files); `packages/cli/test/diagnostics.test.mjs` | bounded proof |
| `beb9c36` route conventions per package | Route conventions are scoped to each package root in a monorepo. | `moving_a_next_route_between_packages_moves_its_entry`; corpus `monorepo-client-boundary` (20 cases) | property |
| `ce4e076` / `edbbaf0` plan grouping | A dead declaration and its barrel specifier share one batch. | `a_dead_declaration_and_its_barrel_specifier_share_a_batch`; `every_subset_keeps_declarations_with_their_barrel_specifiers` (256 subsets) | bounded proof |
| `3b3f762` cascaded deletion | Removing a caller cascades through the whole dependency chain, and the batch verifies. | `every_chain_length_cascades_the_whole_chain` (lengths 1–12); `scripts/e2e-prune.mjs` cascade scenario | property + integration |
| `bb976ed` / `ad0456e` surface script close | A component `<script>` closes correctly when trailing content follows the end tag, with whitespace or attributes between the tag name and `>`. A longer tag name such as `<script-x>` is a different tag and never opens or closes the script. | `every accepted script tag boundary extracts only the script body` (6 openings × 7 closings); `a partial tag name never opens or closes a component script` (6 partial names); `packages/surface/test/script.test.mjs` | bounded proof |
| `69f42bf`, `d06a3d2` / `d059d7a`, `00b7f95` AST analyzers | Security, flags, CSS, mutation, similar, and surface analyzers parse syntax instead of matching text. Inert comments, strings, regexes, JSX text, type arguments, and generic angle brackets create no finding; executable positions still do. | `only_executable_positions_can_seed_a_candidate` (8 inert × 5 live), `only_executable_positions_can_create_a_flag_read` (8 inert × 4 live), `every_statement_at_rule_ends_before_the_next_rule` (6 at-rules), `semicolons_inside_values_never_split_a_declaration` (5 values); `inert syntax never contributes an operator or boundary mutant` (7 positions); `the structural embedding ignores comments, whitespace, names, and literal text` (4 equivalents × 4 structural); `every inert syntax position keeps the AST-backed families unused` (5 positions × 3 families) | bounded proof |
| `331cd8f` flags destructuring | A static key in an env or config object pattern is a read; a computed key or rest binding blocks retirement; inert syntax creates no read. | `every_object_destructuring_shape_reads_only_its_static_keys` (6 shapes), `a_dynamic_or_rest_destructuring_key_blocks_retirement` (2 forms), `only_executable_positions_can_create_a_flag_read` (8 inert × 4 live); [accuracy probe](../benchmarks/results/2026-12-07-flags.md) | bounded proof |
| `b298ca6` dependency bucketing | Dependency ownership is bucketed linearly and uses real package names, including scoped and `.bin` links. | `packages/cli/test/dependencies.test.mjs` (scoped package, `.bin`, mixed case, URLs); `dependencies.properties.test.mjs` (96 generated workspaces, order invariance) | property |
| `8a774a5` verifier fail-closed | An unverified check cannot produce a `verified` outcome; worktree dependencies are linked for checks. | `the outcome lattice never verifies an unproven check` (full input domain, 9 classifications, every pair); H11; `test-impact.test.mjs`, `packages/cli/test/git.test.mjs` | bounded proof |

| `5bcdc6b`/`39a68a2` dynamic import attribution | Dynamic import edges are sourced from the enclosing declaration, not the importer's module symbol, so a live loader credits the members it accesses and a dead loader credits nothing; precise narrowing leaves unaccessed exports as candidates. | `literal_dynamic_import_from_live_loader_credits_named_member`; `literal_dynamic_import_from_dead_loader_credits_nothing`; corpus `dynamic-import-20` | regression |
| `19e26c7`/`f0c5f5c` deletion coverage collateral | Import rewrites and blank lines inside a hunk that removes a planned line are collateral, not out-of-scope; remaining out-of-scope lines are named in the receipt coverage. Non-planned hunks still fail closed. | `import rewrite inside a planned-removal hunk is collateral`; `import removal alone stays out-of-scope and names the line` (`packages/verifier/test/deletion.test.mjs`) | regression |
| `148866e`/`6720c4d` deletion closure grouping | Deletion groups link any edge whose endpoints are both selected, so a dead importer and its dead importee are removed in one batch instead of failing intermediate checks. | `dead_importer_and_importee_share_a_group` | regression |
| `6493d8e`/`15c31c7` whole-file planned spans | Whole-file planned spans count lines from the bytes actually removed, so a trailing newline does not invent a retained line. | `prune records build evidence in the receipt` (`packages/cli/test/build-evidence.test.mjs`) | regression |
| `7982373`/`8d8cafb`/`7cd7a95` rust clean loop | Clean-loop orchestration (prepare, worktree, baseline, batches, bisect, commits, receipts) runs in the engine with the TS loop as fallback; final trees are byte-identical and receipts equal modulo fixture commit hashes, durations, and timestamps. | Small-fixture parity comparison (identical trees, normalized receipts equal) | regression |

| `3b463e3` / `a1847e8` / `0fc8033` / `a3293cf` / `522b3d4` / `fdb6071` / `85f304f` / `6cc8004` squash-merged fix hashes | Squash merging a PR changes commit addresses; these are the same fixes already documented above. | `scripts/check-regressions.mjs` | bounded proof |

## Host, CLI, and protocol

| Fix | Behavior it established | Evidence | Class |
| --- | --- | --- | --- |
| `7246415` UTF-8 spans | Byte offsets are converted to host UTF-16 offsets without slicing a code point. | `every UTF-8 code-point boundary round-trips through the byte bridge`; `packages/protocol/test/offsets.test.mjs` | property |
| `71c9b89` / `6818dfb` agent hooks | Installed hooks invoke `getshrike`. Every target installs exactly one canonical entry per event, is byte-idempotent, preserves unrelated entries, and removes exactly its own entry; invalid or non-object config is never rewritten. | `packages/agent/test/hooks.property.test.mjs` (3 targets × 4 config shapes), `packages/cli/test/install.test.mjs` | bounded proof |
| `345d582` / `9cf9444` packaged MCP | The packaged MCP resolves the bundled CLI. The entry chooser returns the bundled `main.js` when it exists and the source entry otherwise, for every packaged/source layout. | `cliEntry selects exactly one existing packaged entry for every layout shape` (4 layouts × bundled/source); `packages/cli/test/contracts.test.mjs`, `command-contract.test.mjs` | bounded proof |
| `f9e248a` project TypeScript | The CLI loads TypeScript from the analyzed project, not its own install, including a hoisted workspace compiler. | `every supported TypeScript package layout resolves from the analyzed project` (5 manifest shapes); `a nested workspace root resolves the hoisted compiler from the project tree`; `packages/ts-runtime/test/runtime.test.mjs` | bounded proof |
| `8848da9` action local CLI | A project-local `getshrike` resolves without a `package.json` export. Project resolution is preferred for every package shape, with PATH only as the last fallback. | `resolveCli prefers a project install and falls back to PATH only when its launcher is absent` (3 export shapes); `packages/action/test/action.test.mjs` | bounded proof |
| `7860a2d` JS launcher | `SHRIKE_CLI` JavaScript launchers run through `node` without an executable bit; non-JavaScript overrides execute directly. | `resolveCli follows configuration precedence for every launcher shape` (4 JavaScript extensions, 2 direct commands); `a configured JavaScript launcher runs through node without an executable bit` | bounded proof |
| `e8c4d5a` action git identity | Prune commits supply a complete bot identity exactly when the runner has none; a partial or configured identity is left untouched and `process.env` is never mutated. | `prune supplies a complete git identity exactly when the runner has none` (no identity, repo config, complete/partial environment); `packages/action/test/action.test.mjs` prune scenario | bounded proof |
| `2e876b4` PR base branch | The pull request targets the branch name, not `origin/main`: exactly one configured remote prefix is stripped and branch names are never rewritten. | `pullRequestBase strips exactly one remote prefix from every branch shape` (3 remotes × 5 branches × 3 configurations); `pullRequestBase` unit cases; `scripts/e2e-prune.mjs` | bounded proof |
| `ffdff09` PR failure | Prune fails when `--pr` cannot open the pull request: the verified outcome is still reported, `gh` stderr is surfaced, and the exit code is 4. | `pr creation outcomes are exact at the gh boundary` (4 outcomes: stderr failure, silent failure, missing `gh`, success; real CLI, engine, git remote, and fake `gh`) | bounded proof |
| `46fc6c6` absent build evidence | Build augmentation is skipped when no evidence file exists instead of analyzing again; unreadable evidence is also skipped, required evidence fails closed, and only full or partial joins patch the snapshot. | `build evidence dispatch is exact for every state`; H13 | bounded proof |
| `4218a6c` daemon response buffering | A socket response is buffered once at its newline, not once per chunk, and reassembles across every byte split. | `a daemon response survives every byte split`; `a large daemon response is buffered once, not per chunk`; H7 | bounded proof |

## Release, CI, and site

| Fix | Behavior it established | Evidence | Class |
| --- | --- | --- | --- |
| `903ea42` idempotent version setter | Re-running the version setter is safe and updates workspace pins; a second run is byte-identical. | `every release shape updates workspace versions and is idempotent`; H12 | bounded proof |
| `2292486` / `289fa17` version pins | Workspace crates and platform packages share the release version. | `every release shape updates workspace versions and is idempotent` (platform layout); H12; `scripts/check-package.mjs` integration | bounded proof + integration |
| `bff62f8` Windows package | The Windows platform package publishes as `getshrike-windows-x64`, and the engine resolver, platform manifests, and release manifest all use the same five package names. | `every platform package, engine resolver, and release manifest agree` (5 keys × manifest os/cpu/name, manifest npm map) | bounded proof |
| `7c5fd43`, `0060994` lockfile sync | Every `shrike-*` package in `Cargo.lock` carries the workspace version; third-party entries are ignored. The version is read only from `[workspace.package]`, never from a later section. | `scripts/check-version-sync.mjs`; `version sync accepts exactly the lock shapes that match the workspace` (2 shapes), `version sync rejects a stale crate and ignores third-party versions`, `version sync reads only the workspace package section` | bounded proof |
| `2a33ada` dependency pins | The version setter updates workspace dependency pins only, in either field order, and leaves third-party pins alone. | `every release shape updates workspace versions and is idempotent` (both pin orders); H12 | bounded proof |
| `f4c7f4f` reordered Cargo pin | A `shrike-*` workspace dependency table updates its version regardless of whether `version` or `path` comes first. | `every release shape updates workspace versions and is idempotent`; H12; counterexample log | bounded proof |
| `657dc93` / `f040801` npm propagation | Release smoke waits for a published version to become visible, retries until it is, and fails closed after the last attempt or when npm cannot run. | `scripts/wait-for-npm.mjs`; `the wait succeeds on the first visible version`, `the wait retries until propagation completes`, `the wait fails closed after the last attempt and for a missing npm` | bounded proof |
| `4453e5f` CodeQL | Git ref arguments end option parsing before the caller ref, so an option-like branch cannot inject `--upload-pack`; ANSI normalization and declarator detection keep their prior decisions without backtracking. | `remoteRefArgs always places -- immediately before a caller ref` (4 subcommands × 5 flag sets × 8 refs), `an option-like ref cannot smuggle --upload-pack into ls-remote`; mutation and normalize regression cases | bounded proof |
| `99a3f05`, `37de47d` site CTA | The mobile CTA selects a 1496x1688 portrait crop below 640px and keeps the 3000x1008 landscape banner as the wide fallback. The check asserts the breakpoint, mobile-first source order, webp/jpeg order, sizes hint, and both asset aspect ratios. | `scripts/check-site-cta.mjs`; `the CTA serves a portrait crop below 640px with a wide fallback`, `a wide image in the mobile slot fails the aspect-ratio assertion`, `a missing mobile media breakpoint fails`, `a desktop source placed before the mobile sources fails` | bounded proof |
| `e04d621` README tagline | The README opens with one tagline sentence naming TypeScript and JavaScript, followed by one short positioning line. A second sentence, missing language, extra emphasis block, or overlong line fails. | `scripts/check-readme-tagline.mjs`; `the README tagline is one sentence naming both languages`, `the pre-fix two-sentence tagline fails`, `a tagline without JavaScript fails`, `an overlong one-sentence tagline fails` | bounded proof |
| `7d43647` / `b05670e` fixture schema caches | Generated `.shrike` cache directories are skipped at every depth by the fixture schema check, while a broken checked-in fixture still fails. | `generated fixture caches are skipped at every depth`, `a broken checked-in fixture still fails` (`scripts/test/check-schemas.test.mjs`) | bounded proof |

| `817659c`/`4cd2745` auto-scaffold refusal | A clean/prune run that refuses because no verification checks are discoverable leaves the working tree untouched: no scaffolded `shrike.config.ts` or `.gitignore` entry is written before the refusal. | `prune refuses to run when no checks are discoverable` asserts exit 4, no receipts, and an empty `git status --porcelain` (modulo `.shrike/`); `clean --all auto-scaffolds a missing config` pins the positive path | regression |

| `6998111`/`88ea89c` installed-skill dirtiness | A clean whose only extra dirtiness is the installed agent skill under `.agents/skills/shrike/` (plus the uncommitted config) runs verified instead of refusing a dirty tree; unrelated dirty source still refuses. | `clean --all accepts an uncommitted shrike config` plants `.agents/skills/shrike/SKILL.md` uncommitted and asserts `outcome: verified`; `prune refuses a dirty working tree before creating a worktree` pins the refusal for source dirtiness | regression |

## 1.8.0 fixes

| Fix | Behavior it established | Evidence | Class |
| --- | --- | --- | --- |
| `2eab6be` CLI version aliases and allow-dirty | `--version` and `-v` print the same report as `version`, and surface cleanup accepts `--allow-dirty` like other clean paths. | `packages/cli/test/version-surface-dirty.test.mjs` | regression |
| `97392a9` plan symbol totals | Plans, batches, human output, commit messages, and PR summaries count real symbols and exclude synthetic `#__module__` markers. | `packages/cli/test/current-state.test.mjs` | regression |
| `98f56a7` re-export self-edges and dependency evidence | Same-name re-exports reuse the local declaration without a self-edge; runtime re-export sources count as production dependency evidence while type-only re-exports do not. | `fixtures/architecture/self-export`; `packages/cli/test/dependencies.test.mjs` | regression |
| `de30efc` flags internal reads | A flag read inside its declaring module is not `defined-never-read`, and same-name declarations in different files stay distinct. | `fixtures/flags/internal`; `fixtures/flags/same-name` | regression |

## Coverage contract

Every behavior fix above has named evidence. Rows marked `property` or
`bounded proof` carry a finite model recorded in
[invariants.md](invariants.md); rows marked `regression` are pinned by a test
that failed before the fix; rows marked `integration` cross a process or
registry boundary.

`ffdff09` keeps the real git/gh process boundary and enumerates the finite
outcome set: a surfaced `gh` failure, a silent failure, a missing `gh`, and
success. That is a bounded proof, not an integration-only note.

There are no `n/a` rows. The mobile CTA fix is checked by
`scripts/check-site-cta.mjs`: it reads the rendered `<picture>` contract and the
JPEG frame headers, so a landscape crop in the mobile slot, a different
breakpoint, a desktop-first source order, or a stale `sizes` hint fails. The
README tagline fix is checked by `scripts/check-readme-tagline.mjs`: it parses
the opening block and enforces one sentence naming both languages, with a short
positioning line, without freezing the copy.

`scripts/check-regressions.mjs` rejects an `n/a` class, an empty evidence cell,
a manual-evidence phrase, or an unknown class, so a future fix cannot silently
reintroduce the gap these two rows had.

Matrix completeness is checked, not just claimed: `scripts/check-regressions.mjs`
reads `git log HEAD --grep='^fix'` and fails when a fix commit reachable from the
checked-out branch is absent from a matrix row (a prose mention is not enough;
cherry-picked duplicates are listed beside the fix they repeat). Scanning the
branch rather than every ref keeps the gate deterministic: an unrelated branch's
fix is checked when that branch runs or merges, not by this one. It runs as part
of `node scripts/check.mjs` and skips a shallow clone, where the full history is
not present. The 2026-12-07 audit across all local and remote refs found 82 fix
commits and 0 unaccounted hashes.
