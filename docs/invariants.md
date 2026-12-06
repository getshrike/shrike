# Invariant catalog

Shrike's product claim is precise deletion: a symbol is reported only when the
graph proves it cannot be reached from an entry. That claim rests on invariants
that are mostly implicit in the code. This page writes them down, names where
each one is enforced, and records the evidence that it holds.

Evidence has four strengths:

| Strength | Meaning |
| --- | --- |
| **enforced** | Holds by construction at the named site; a change that violates it needs a code change there. |
| **property** | Generated inputs exercise the invariant across a family of graphs, files, or snapshots. |
| **bounded proof** | Every input in a finite, explicitly enumerated domain is checked. This is a proof only for that domain. |
| **regression** | A named case derived from a historical bug or a corpus fixture. |

There is no proof assistant in this repository. "Proved" below always means
*bounded proof*: the harness enumerates the whole domain, so the statement is
exhaustive for that model, not for all TypeScript programs.

Every row also carries an audit status:

| Status | Meaning |
| --- | --- |
| **proved** | The row has a generated-input property, bounded proof, corpus, state sequence, or metamorphic harness. |
| **counterexample-backed** | The row's evidence is a regression derived from a concrete failure; the failure is the counterexample that narrowed or fixed the statement. |
| **out of scope** | The statement is structural or integration-only and is named in Known gaps with the reason no input model exists yet. |

`scripts/check-invariants.mjs` parses every row, rejects an unclassified or
empty row, requires each family to number contiguously, requires every
`out of scope` row to be named in Known gaps, and requires every evidence token
to appear in non-doc source and every cited source path to exist, so a renamed
test or moved module cannot leave a stale citation. That is the enumeration
audit: adding a row without a status, skipping an id, or duplicating an id fails
the gate.

## Running the evidence

```bash
cargo test -p shrike-graph --test reachability_properties
cargo test -p shrike-graph --test corpus_properties
cargo test -p shrike-graph --test exhaustive_properties
cargo test -p shrike-graph --test snapshot_properties
cargo test -p shrike-delta --test properties
cargo test -p shrike-delta --test cascade_properties
cargo test -p shrike-plan --test batching_properties
cargo test -p shrike-clones -p shrike-health -p shrike-arch -p shrike-css -p shrike-security
cargo test -p shrike-engine --lib commit_analysis
cargo test -p shrike-syntax --test typescript_oracle
node scripts/check-parser-oracle.mjs   # regenerate with --write after a case change
pnpm --filter getshrike test           # UTF-8 span bridge, daemon client
pnpm --filter @shrike/receipts test    # receipt validation
pnpm --filter @shrike/coverage --filter @shrike/similar --filter @shrike/mutation --filter @shrike/surface --filter @shrike/type-aware test
pnpm --filter @shrike/reporters --filter @shrike/agent --filter @shrike/action --filter @shrike/ts-runtime test
pnpm --filter @shrike/plugins --filter @shrike/migrate test
node scripts/check-determinism.mjs     # byte-identical output across thread counts
node scripts/check-invariants.mjs      # rows classified, numbered, and every workspace member covered or excluded
node scripts/check-version-sync.mjs    # Cargo.lock matches the workspace version
node scripts/check-stdout.mjs          # stdout writes stay in the CLI and protocol entrypoints
node scripts/check-schemas.mjs         # protocol/schema conformance
node scripts/check.mjs                 # full repository gate
```

## Parser summary

| ID | Invariant | Enforced at | Status | Evidence |
| --- | --- | --- | --- | --- |
| S1 | On the finite oracle domain, Shrike's top-level declaration names, import sources/bindings, local exports, re-exports, and export-alls equal the TypeScript compiler's AST. The domain includes `using`/`await using`, import attributes, dotted namespaces, `declare global`, and a CommonJS `export =` (which declares no `default` binding). | `crates/shrike-syntax/src/parse`, `scripts/check-parser-oracle.mjs` | proved | bounded proof: 45 cases against TypeScript 5.9.3; `typescript_oracle` |

## Determinism and serialization

| ID | Invariant | Enforced at | Status | Evidence |
| --- | --- | --- | --- | --- |
| D1 | `snapshot_json(s)` is byte-identical to `serde_json::to_string(s)`, including field order and array chunking. | `crates/shrike-graph/src/snapshot.rs` | proved | property: `snapshot_json_matches_serde_and_roundtrips` |
| D2 | Deserializing the canonical bytes returns a snapshot equal to the original. | `snapshot.rs` + serde derives | proved | property: same harness |
| D3 | `graph_hash` is deterministic and covers graph shape (files, symbols, modules, entries, edges, SCCs, live/candidate sets, unknowns), not derived evidence (witnesses, proofs, unused files, diagnostics). Evidence joins call `rehash_snapshot`. | `snapshot.rs::graph_hash`, `rehash_snapshot` | proved | property: `rehash_is_deterministic`, `graph_hash_covers_graph_shape_but_not_derived_evidence` |
| D4 | Every emitted collection has a total, content-derived order: symbols by `(file, span.start, kind, key)`, edges by `(source, target, kind, file, span.start)` then deduped, entries by `(symbol, framework)`, SCC members and components sorted, `live` sorted. | `builder/mod.rs::finish`, `builder/edges.rs::finish_edges`, `builder/analysis.rs::sccs` | proved | bounded proof: `assert_ordering` inside `all_four_node_import_graphs_preserve_reachability_and_emitted_order` checks symbols, edges (including dedup), entries, SCC members and components, and `live` across all 512 four-node import graphs |
| D5 | The same tree analyzed twice produces byte-identical snapshots across thread counts. | rayon collections are order-preserving or re-sorted | proved | bounded proof: `scripts/check-determinism.mjs` compares 8 analyses × 5 fresh-cache runs at 1, 2, 4, and 8 threads, including a repeated 1-thread run |
| D6 | `normalize_relative` is idempotent, emits `/` separators, has no empty or `.` segment, keeps every `..` before any name, and never invents a parent. | `crates/shrike-core/src/config.rs::normalize_relative` | proved | bounded proof: `every_generated_path_normalizes_to_a_canonical_relative_path` over 9,324 paths |
| D7 | For a file path and symbol name that contain no `#`, `file_of_symbol_key(symbol_key(file, name))` returns exactly `file` and the key has exactly one separator. `#` is the key separator, so a path or string-literal export name containing it is outside the model (see the counterexample log). | `crates/shrike-core/src/ids.rs` | proved | bounded proof: `symbol_keys_recover_the_file_when_components_avoid_the_separator` (42 path/name pairs) |
| D8 | After semantics-preserving edits (one trailing newline per source file), a warm run that reuses per-file summaries produces bytes identical to a cold run of the mutated tree. The snapshot cache and summary cache cannot disagree about the current tree. | `crates/shrike-engine/src/analyze.rs` (summary cache, snapshot key) | proved | property: `corpus_semantics_preserving_edits_match_a_cold_analysis` (14 corpus cases sampled across every index range, each with every script and component file mutated: `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.vue`, `.svelte`, `.astro`, `.mdx`); regression: `warm_summary_cache_parses_only_changed_files_and_matches_cold` |

## Reachability

Let `L` be `snapshot.live`, `C` be `snapshot.candidates`, `S` the symbol
records, `E` the edge records, and `W` the witnesses.

| ID | Invariant | Enforced at | Status | Evidence |
| --- | --- | --- | --- | --- |
| R1 | `L ∩ C = ∅` and `L ∪ C ⊆ S`. No symbol is both deletable and reachable, and every classification names a real record. Reachability is closed under edges: if `s ∈ L` has an edge to `t`, then `t ∈ L`. The candidate set is exactly the unprotected non-live symbols, so a symbol cannot silently disappear from both sets. | `builder/mod.rs::finish` candidate filter; BFS in `reachability` | proved | property: `reachability_witnesses_are_complete_and_well_formed`, corpus harness (`expected_candidates`) |
| R2 | Every `s ∈ L` has a witness path that ends at `s`; every consecutive pair is an edge. The path starts at an entry unless `s` is a singleton widening root (see R6). | `builder/analysis.rs::reachability` parent links | proved | property + bounded proof (4-node model) + corpus |
| R3 | Every witness is shortest in edge count. | BFS parent assignment in `reachability` | proved | bounded proof: `all_four_node_import_graphs_preserve_reachability_and_emitted_order` compares path length to BFS distance for all 512 edge sets; corpus harness recomputes BFS distance from entries and widening roots and compares every witness length |
| R4 | Every `c ∈ C` has a proof record and no witness. | `finish` retains proofs by candidate set; BFS never assigns a witness to an unreached symbol | proved | property: `reachability_properties`, corpus harness |
| R5 | No entry, public-API, generated (unless included), unparsed, or `module`-kind symbol is a candidate. | candidate filter in `finish` | proved | enforced + corpus `protected` assertions + `expected_candidates` equality |
| R6 | An unknown widens exactly its declared scope and is never pruned: `repo` → every symbol, `package` → symbols in that package, `module` → exported symbols in that file, `file` → every symbol in that file. A widening root may have a singleton witness. | `builder/analysis.rs` scope match | proved | property: corpus `widening_roots` + `internal_only_requires_no_live_cross_file_use`; regression: `namespace_value_uses_record_a_witness_from_the_entry` |
| R7 | A file is unused exactly when it parsed, is not HTML/public-API/generated, contains no entry, has no cross-file incoming edge, and its module symbol is not live. | `types.rs::unused_files` | proved | enforced + corpus `unused_files`/`used_files` and exact `expected_unused_files` equality over every case |
| R8 | `internal_only ⊆ L`, and every reported export is exported, non-entry, non-generated, and not public API. An export is internal-only exactly when every cross-file use is dead or same-file; type-only and re-export edges propagate visibility. | `builder/analysis.rs::internal_only` | proved | property: `internal_only_requires_no_live_cross_file_use`; corpus harness recomputes the rule independently (`expected_internal_only`) and asserts set equality over every case |
| R9 | A namespace import used as a value (spread, array, alias, shorthand, call argument, return, destructure) links the use site to every known export of the target; only targets with no known exports widen. Every linked export is witnessed from a consumer entry, never as its own witness. A static member or a literal-computed member read resolves only the read export and leaves the rest candidates. | `builder/edges.rs::mark_namespace_value_uses`, `add_member_edges` | proved | bounded proof: `every_module_level_namespace_value_shape_reaches_every_export` (7 value shapes + 2 member shapes × 2 exports); regression: `namespace_value_uses_record_a_witness_from_the_entry` |
| R10 | Every protected symbol in the must-not-report corpus stays out of `candidates`. Semantics-preserving edits (one added trailing newline per text file, one leading `//` comment per script file) do not change any classification. Candidate proofs name only edges that exist. | corpus runner + harness | proved | property: `every_corpus_case_keeps_its_protected_symbols_out_of_candidates`, `trailing_newlines_do_not_change_corpus_classification`, `leading_comments_do_not_change_corpus_classification` |
| R11 | Every top-level binding declared in a `.vue`, `.svelte`, or `.astro` component script is live whenever the component module is live, because the unparsed template can read any binding, including every name in a destructuring pattern. | `builder/edges.rs::component declaration edges` | proved | regression: `component_script_declarations_stay_live_with_the_imported_component`; bounded proof: `every_component_script_destructuring_shape_keeps_its_bindings_live` (8 binding shapes: shorthand, rename, default, rest, nested, array, `let`, mixed) |
| R12 | A package script or `bin` target marks a file as an entry only when the token resolves to that file; a directory token such as `.`, `./`, or `src/..` never marks every file in the package, including in a nested workspace package. | `crates/shrike-resolve/src/config.rs::package_script_files` | proved | regression: `a_lint_target_directory_is_not_a_script_entry`; bounded proof: `directory_shaped_script_tokens_never_expand_to_package_files` (2 package depths × 5 spellings) |
| R13 | A Node `action.yml`/`action.yaml` `runs.main`/`pre`/`post` module is an entry. The exact analyzed path wins; otherwise one output prefix (`dist`, `build`, `out`, `bundle`, `lib`, `esm`, `cjs`) is stripped, the extension is dropped, and the first existing `src/`, `source/`, or package-root file across the module extensions is used. A Docker or composite action, a missing source, a manifest without `runs`, and `runs` without `using` create no entry. Unused exports of an entry remain candidates. | `builder/entries/precompute.rs::action_modules`, `action_node_entries`, `action_source_module` | proved | bounded proof: `action_bundle_shapes_map_to_exactly_their_source_entries` (22 manifest shapes; 19 mapped entries); regression: `github_action_bundle_maps_to_its_source_entry`; corpus `github-action-node` |
| R14 | A script module is an entry when a package script/`bin` token, a GitHub Actions workflow `run:` scalar, or a static script-extension string literal in a script that imports `child_process` names it. Literal resolution prefers the importer directory over the repository root, and is followed transitively only through script entries. Comments, template interpolation, wildcard/URL tokens, a non-`run` workflow key, and literals in modules without a `child_process` import create no entry. An entry protects its module symbol; its unused exports remain candidates. | `builder/entries/precompute.rs::workflow_script_modules`, `script_modules`, `resolve_script_reference` | proved | bounded proof: `workflow_runs_and_child_process_calls_are_script_entries` (11 executed references plus 6 non-entries across package scripts, workflow scalars, and child-process literals, including importer-relative/root precedence); corpus `ci-and-child-process` |

## Resolution

| ID | Invariant | Enforced at | Status | Evidence |
| --- | --- | --- | --- | --- |
| R15 | A source-shaped relative, root-relative, or workspace-package export target whose file exists in the repository view but is excluded from analysis is external: it produces no unresolved diagnostic and no edge. A target that does not exist remains unresolved, and a stylesheet, image, or JSON target remains an asset import. | `crates/shrike-resolve/src/resolver.rs::resolve_relative`, `resolve_root_relative`, `resolve_workspace_package`, `probe_with`, `excluded_target` | proved | bounded proof: `existing_unanalyzed_source_targets_are_external_in_every_import_form` (5 relative/root-relative forms × analyzed/excluded/missing, plus present/missing assets), `workspace_export_targets_resolve_to_source_or_external` (5 export shapes × 2 scopes × analyzed/excluded/missing); regression: `an_existing_generated_target_is_external_not_unresolved`, `a_workspace_package_target_in_generated_output_is_external` |
| R16 | An HTML document's root-relative module script starts at the site root that serves it. When the document is in a nested package, the script resolves against that package before the repository root, so `/src/main.ts` never binds to an unrelated file at the repository root. The package candidate wins when it exists; the repository root is used only when the package candidate is absent. A document at the repository root keeps the existing repository-root behavior. | `crates/shrike-resolve/src/resolver.rs::resolve_root_relative`, `is_html_document` | proved | bounded proof: `nested_html_root_relative_targets_prefer_the_owning_package` (2 package depths × 2 specifier forms × 4 target placements, plus root documents); regression: `a_nested_html_document_resolves_root_relative_scripts_in_its_package`, `a_nested_html_entry_resolves_against_its_own_package` |
| R17 | A static import with no runtime binding — `import type ...` or a named import whose every specifier is inline `type` — is erased before execution. An unresolved erased import stays in `ModuleRecord.unresolved` as evidence but produces no actionable unresolved-import warning; a mixed import with any value binding, an empty import list, and a side-effect import still warn. | `crates/shrike-graph/src/builder/imports.rs::collect_file_imports`, `import_is_type_only` | proved | bounded proof: `every_static_import_binding_shape_erases_only_its_type_bindings` (12 binding shapes, each with unresolved evidence); regression: `an_unresolved_type_only_import_is_not_an_actionable_warning` |
| R18 | An alias that comes only from an ancestor `tsconfig` resolves through the ancestor, while a nearest `tsconfig` with paths wins when its target exists. An `extends` chain inherits the root map and a nearest override wins; a nearest target that is missing falls back to the ancestor; runtime targets beat declaration siblings; no mapping anywhere leaves the specifier unresolved. | `crates/shrike-resolve/src/resolver.rs::resolve_tsconfig_alias`, `resolve_paths_in_tsconfig`, `probe` | proved | bounded proof: `ancestor_tsconfig_chains_resolve_runtime_or_unresolved` (9 chain/target cases) |
| R19 | Next.js conventions are scoped to the package root that declares `next`. Moving a route from the root `app/` to a nested package's `app/` keeps its entry status at the new path; the same app-shaped directory in a package without `next` is ordinary code and its page stays a candidate. | `builder/entries/detect.rs::package_uses_next`, `frameworks.rs::package_declares_next` | counterexample-backed | metamorphic regression: `moving_a_next_route_between_packages_moves_its_entry` |

## Discovery

| ID | Invariant | Enforced at | Status | Evidence |
| --- | --- | --- | --- | --- |
| F1 | A directory named after generated output is pruned at any depth, except a `coverage` directory that contains a package manifest: that is a workspace package, not a report, at any depth. The default ignore list does not pre-ignore `coverage`; a report is still pruned by the directory rule. Source discovery, manifest discovery, resolver configuration, host dependency evidence, and file watching apply the same output rule; the watcher additionally ignores the Rust `target` directory. | `crates/shrike-core/src/output.rs::is_output_directory`; `crates/shrike-graph/src/discovery.rs`; `crates/shrike-engine/src/manifests.rs`; `crates/shrike-resolve/src/config.rs`; `packages/cli/src/dependencies.ts`; `packages/cli/src/watch.ts` | proved | bounded proof: `every_output_directory_name_is_pruned_except_a_coverage_package` (10 names × 2 manifest states × root/nested, worktree and Git tree), `dependency evidence prunes every output directory except a coverage package` (10 names × 2 manifest states), `watch applies the output-directory rule at every depth` (10 names × 2 manifest states × nested paths, plus a nested report and host-only `target`); integration: `resolves_tsconfig_paths_from_a_coverage_package_in_worktree_and_tree`, `a coverage package is evidence but a coverage report is not`, `watch reports a coverage package but not a coverage report`, `discovers_bounded_sorted_manifests_and_skips_ignored_directories`, `path_based_discovery_matches_the_bounded_walk` |

## Orphan delta

| ID | Invariant | Enforced at | Status | Evidence |
| --- | --- | --- | --- | --- |
| Δ1 | Comparing a snapshot with itself yields no items, no files, and no cascade. | `crates/shrike-delta/src/compute.rs` | counterexample-backed | regression: `unchanged_graph_reports_nothing` |
| Δ2 | Removing the only live use reports the dependent with the base witness and the changing trigger. | `attribute.rs` | counterexample-backed | regression: `removing_the_only_use_reports_the_dependent` |
| Δ3 | Reverting the removal clears the claim; no stale newly-dead items survive. | `compute_delta` recomputes from both graphs | counterexample-backed | regression: `reverting_the_removal_does_not_keep_claiming_the_dependent` |
| Δ4 | Any comparability mismatch (config hash, resolver hash, protocol version, tool version) fails closed: `incomparable` is set and no deletion claims are emitted. | `attribute.rs::comparability` | counterexample-backed | regression: `incomparable_graphs_fail_closed` |
| Δ5 | Base/head metadata (ref, commit, dirty) never changes the item set; hashes are stable for equal reports. | `compute_delta` argument handling | proved | property: `report_metadata_never_changes_the_item_set` |
| Δ6 | Cascade closure adds only head candidates reachable backwards from the delta seeds. | `cascade.rs::cascade_closure` | proved | enforced + delta properties |

## Removal edits

| ID | Invariant | Enforced at | Status | Evidence |
| --- | --- | --- | --- | --- |
| E1 | For every non-empty subset of named import bindings, removing the selected bindings leaves a source that parses and whose remaining import locals are exactly the unselected bindings. This holds for type-only and value imports, with or without a default binding, across flat and multi-line clauses, with and without a comment between the default and the clause. Adjacent selections coalesce their shared separator. | `crates/shrike-engine/src/edits.rs::plan_file` merge of pure removals; `list_item_edit` | proved | bounded proof: `every_import_binding_subset_removal_keeps_the_remaining_import_valid` over 1,800 combinations |

## Plan batching

| ID | Invariant | Enforced at | Status | Evidence |
| --- | --- | --- | --- | --- |
| P1 | Batch ids are content-addressed: the same symbol set yields the same plan regardless of input order. | `crates/shrike-plan/src/build.rs` (sort before id minting) | proved | regression: `batch_ids_do_not_depend_on_input_order`; bounded proof: `every_subset_has_an_order_independent_plan` (256 subsets) |
| P2 | A dead declaration and its barrel specifier share a batch, so no batch leaves a dangling re-export. | `deletion_groups` + partition | proved | regression: `a_dead_declaration_and_its_barrel_specifier_share_a_batch`; bounded proof: `every_subset_keeps_declarations_with_their_barrel_specifiers` (256 subsets) |
| P3 | A file is counted once toward the file budget, and one barrel does not merge unrelated targets into one batch. | `build.rs` file accounting | counterexample-backed | regression: `repeated_files_do_not_consume_the_file_budget`, `one_barrel_does_not_merge_every_target_into_one_batch` |
| P4 | No entry, public-API, generated, or unknown-scoped symbol reaches a deletion plan. | candidate filter (R5) + plan consumes candidates only | proved | enforced by R5; covered by corpus |
| P5 | Every selected symbol appears in exactly one batch, and two symbols in one deletion group never split across batches. | `build.rs` partition over `deletion_groups` | proved | bounded proof: `every_subset_keeps_declarations_with_their_barrel_specifiers` (256 subsets) |
| P6 | A batch fits `max_symbols` and `max_files` unless it is exactly one indivisible deletion group that itself exceeds a cap. | `build.rs` flush-before-add loop | proved | bounded proof: `every_batch_fits_capacity_or_is_one_indivisible_group` (64 subsets, caps 2/1) |

## Analysis diagnostics

| ID | Invariant | Enforced at | Status | Evidence |
| --- | --- | --- | --- | --- |
| A1 | A local `export { name }` clause makes its declaration exported, but the clause itself is the export record. A declaration binds its own name in the export map, and counts as a Next.js data-function export, only when the declaration carries the `export` keyword or the clause exports that exact name; otherwise every plain function exported through a clause at the bottom of a file would be diagnosed as a duplicate export, and a declaration renamed by its clause could trigger a Pages Router conflict. | `crates/shrike-graph/src/builder/files.rs` declaration loop and `pages_router_export_span` use `directly_exported`; `crates/shrike-syntax/src/parse/refs.rs::mark_local_exports` still sets `exported` for liveness | proved | regression: `pages_router_data_and_runtime_conflicts_are_build_errors`; bounded proof: `local_and_direct_export_shapes_report_only_real_duplicates` (13 declaration/clause/re-export shapes); requo scan drops 201 false `duplicate_export` warnings |
| A2 | A `"use client"` page or layout reports exactly `metadata`, `generateMetadata`, `viewport`, `generateViewport`, and `revalidate`; a client route handler reports exactly `metadata`, `generateMetadata`, and `revalidate`. The same names are legal in server components, in `template`, `loading`, `error`, `not-found`, and non-route stems, and in every file of a package that does not declare `next`. Each rejection is an actionable error that names the build failure. | `crates/shrike-graph/src/builder/files.rs::detect_invalid_client_exports`, `NEXT_SERVER_ONLY_EXPORTS`, `NEXT_ROUTE_HANDLER_SERVER_ONLY_EXPORTS` | proved | bounded proof: `client_route_export_shapes_report_exactly_the_server_only_names` (8 roles × 2 directives × 12 exports × 2 packages = 384 files; 13 expected rejections) |

## Member diagnostics

| ID | Invariant | Enforced at | Status | Evidence |
| --- | --- | --- | --- | --- |
| M1 | A class-member warning credits a member read through any resolved instance binding, including a binding declared inside a function and read inside a nested callback. A binding name reused in different scopes credits every class bound under that name; the last declaration never shadows the others. An array pattern binds each element to the matching array-literal element, including nested arrays; a hole, spread, or shorter initializer leaves the element unbound. A form the collector cannot resolve (alias, parenthesized or non-null receiver, instance field, reassigned binding) abstains rather than reporting the read member. A local object never creates a graph edge, but it does remain visible to the local member analyzer. | `crates/shrike-syntax/src/parse/classes.rs::harvest_pattern`; `crates/shrike-graph/src/builder/class_members.rs::class_binding_keys`, `collect_class_refs` | proved | bounded proof: `every_receiver_form_credits_or_conservatively_abstains` (18 receiver forms, including direct/optional/computed/method reference/parameter/let/var/nested/destructured/prototype/array forms and the abstention forms), `every_reused_class_binding_name_keeps_its_own_credits` (1–4 reusing scopes × 2 declaration orders); regression: `credits_members_through_a_function_local_instance` |

## Opt-in analyses

These analyzers are independent of the reachability and deletion decision: they
read source and emit evidence, and the engine projects their records into
cleanup or diagnostics. Each states the projection it guarantees, so a change
cannot make a report disagree with its own records.

| ID | Invariant | Enforced at | Status | Evidence |
| --- | --- | --- | --- | --- |
| O1 | A duplication report is a canonical projection of the groups it emits: every group meets `minLines` and `minTokens`, obeys `maxGroups` and `maxInstances`, groups are ordered by `(lines desc, instances desc, id)`, instances are distinct and ordered, and `summary.groups`, `instances`, `duplicatedLines`, and `duplicatedBasisPoints` are exact arithmetic projections of those groups. | `crates/shrike-clones/src/group.rs::detect` | proved | property: `duplication_reports_are_canonical_projections` (64 generated corpora across strict/mild/weak, near on/off, both thresholds, and both caps) |
| O2 | Health `summary`, per-file aggregates, CRAP, and hotspot scores are exact projections of the emitted functions. Thresholds are strict (`>`), CRAP is `comp² × (1 − coverage)² + comp` in basis points with coverage clamped to 100%, and a function without coverage has no CRAP score. | `crates/shrike-health/src/metrics.rs::analyze` | proved | property: `health_reports_are_exact_projections` (48 generated programs with 96+ functions, 9 decision kinds, random coverage, churn, and thresholds) |
| O3 | Every architecture cycle is the file projection of the non-trivial symbol SCCs, merged only when two SCCs share the identical file set. `size`, `symbols`, and `packages` are exact projections, and `path` is a closed walk of real edges inside its own cycle. | `crates/shrike-arch/src/analyze.rs::analyze` | proved | property: `every_cycle_is_an_scc_projection` (all 512 directed three-symbol graphs, checked against an independent reachability SCC oracle) |
| O4 | With no dynamic usage, the unused-class set is exactly the defined classes minus static references. A class is deletable only in module scope or allowed global scope, never under advisory global scope or dynamic usage, and a removable class carries the exact whole-rule span. | `crates/shrike-css/src/scan.rs::analyze` | proved | property: `unused_classes_are_exactly_the_unreferenced_defined_set` (48 generated class sets across module, advisory-global, allowed-global, and dynamic modes) |
| O5 | Every security candidate is summary-consistent and canonically ordered, `sanitized` is equivalent to `confidence == "unknown"`, sink and source are known values, spans lie inside the file, a sanitizer marks a flow sanitized instead of dropping it, and an empty report carries exactly the no-findings diagnostic. | `crates/shrike-security/src/scan.rs::analyze` | proved | property: `candidates_are_summary_consistent_and_sanitizers_are_preserved` (10 sinks × 4 sources × 5 taint forms = 200 cases) |
| O6 | Coverage ingestion is a total projection of the snapshot and parsed input: one record per snapshot symbol in canonical file/symbol order, `summary` is the exact status partition, `files` is the sorted union of snapshot and coverage paths with exact symbol/covered counts, and `advisories` is exactly the uncovered ∩ live records. A missing coverage file yields `unknown`, never `uncovered`, and no coverage input can create a deletion candidate. | `packages/coverage/src/index.ts::analyzeCoverage` | proved | property: `coverage records, files, summary, and advisories are exact projections` (32 generated Istanbul/byte inputs), `every format is detected from the shape it parses` |
| O7 | A similarity report is exactly the pairs the structural model scores at or above the requested threshold: scores are the rounded cosine of the emitted vectors, pairs are distinct and key-ordered, the list is ordered by `(score desc, a, b)` and capped by `maxCandidates`, and the cap emits one `candidates-truncated` diagnostic. Non-function kinds and empty spans never enter the model, the input hash depends only on model and body text, and a cached run equals an uncached run. | `packages/similar/src/index.ts::analyzeSimilar` | proved | property: `at threshold zero every scored pair is reported in canonical order` (2–6 generated functions × 12 seeds), `thresholds, caps, and disclaimers are exact projections` (12 seeds × 5 thresholds × 3 caps), `maxCandidates truncates and records exactly one diagnostic`, `non-functions and empty spans never enter the model`, `input hash and candidates depend only on the structural bodies`, `a cached run matches an uncached run` |
| O8 | Mutation generation is a pure, bounded, canonical projection of source bytes: every mutant's `original` is exactly its span, no two mutants describe the same `(start, end, mutator)` edit, mutants are ordered by `(file, span.start, mutator)`, and `maxMutants` is a prefix of that order. Vendor paths, generated markers, public files, missing files, and files that execute at module load are skipped unless the corresponding opt-in is set. | `packages/mutation/src/index.ts::generateMutants`, `mutantsForSource`, `hasTopLevelSideEffect` | proved | property: `generated mutants describe exact, unique, canonical edits` (40 generated modules), `operator, boolean, optional-chain, and string mutants use the documented replacement`, `maxMutants is a prefix bound over the canonical order`, `vendor, generated, public, and side-effecting files are gated`, `module-load side effects are classified outside function bodies` |
| O9 | The env surface search is one-sided: every statically read declaration is suppressed, and any dynamic access withdraws the whole family for that source file with exactly one blocker. Candidates are ordered by `(file, key, kind)`, `summary` counts each family and the blockers, a disabled family contributes nothing, and the cache is keyed by every input file's bytes and invalidates on content change. | `packages/surface/src/index.ts::analyzeSurface`, `envAnalysis`; `script.ts::scriptText` | proved | property: `env candidates are exactly the statically unread declarations` (32 seeds × 5 static forms + 4 dynamic forms), `every env file contributes declarations with its own line numbers`, `families are opt-in and disabled families contribute nothing`, `surface cache round-trips and invalidates on content`; bounded proof: `every accepted script tag boundary extracts only the script body` |
| O10 | A type-aware report is total over its candidate list: exactly one record per input in canonical order, status is one of the three declared values, and `summary` is the exact status partition. Module and empty names use the fixed module reason, declaration files are confirmed live, and compiler errors, oversized programs, and invalid declaration offsets become `unknown`, never `confirmed-dead`. Cache reuse requires a matching program hash and corrupt entries are rebuilt. | `packages/type-aware/src/index.ts::analyzeTypeAware` | proved | property: `every candidate gets exactly one record in canonical order` (10 generated programs), `program limits and compiler errors turn every candidate unknown`, `cache reuse and corrupt-cache rebuild preserve the report`, `the program hash ignores the checkout directory` |
| O11 | Every reporter is a projection of one finding list: each candidate becomes exactly one finding with a stable fingerprint (the hex identity embedded in `cand:` or a content hash), canonical `(file, line, rule, message)` order, and warning level only for actionable confidence. SARIF, CodeClimate, GitLab, and GitHub renderers contain the same count, rule ids, messages, and fingerprints; GitHub annotation data and properties are escaped so one finding is one line. | `packages/reporters/src/findings.ts::reportFindings`, `renderReportFormat` | proved | property: `candidates project to one canonical finding each with stable fingerprints` (40 generated candidate sets), `all four formats preserve the same findings and fingerprints` (20 sets × 4 formats), `empty reports stay valid and empty in every format`, `grouped, dependency, and diagnostic fallbacks are all projected` |
| O12 | Hook installation is an idempotent, closed edit: installing twice changes nothing, unrelated settings survive, uninstall removes exactly the managed registration once, and invalid or non-object configuration is refused without writing. The OpenCode installer manages only its own plugin registration. | `packages/agent/src/hooks/claude.ts`, `cursor.ts`, `opencode.ts` | proved | property: `hook installers are idempotent, preserve unrelated entries, and uninstall exactly once`, `the OpenCode installer manages only its plugin registration and leaves other plugins`, `hook installers refuse invalid or non-object configuration without writing` |
| O13 | Action inputs resolve by exact precedence: CLI path configuration, project install versus PATH, a JavaScript launcher through `node`, a base ref from event/input/fallback, and a complete git identity only when the runner has none. Prune treats the CLI exit code as authoritative and never rewrites success or failure. | `packages/action/src/inputs.ts`, `cli.ts`, `prune.ts` | proved | property: `resolveCli follows configuration precedence for every launcher shape`, `resolveCli prefers a project install and falls back to PATH only when its launcher is absent`, `a configured JavaScript launcher runs through node without an executable bit`, `the base ref precedence is exact for every input combination`, `prune supplies a complete git identity exactly when the runner has none`, `runPrune treats the CLI exit code as authoritative across failure and success shapes` |
| O14 | The project TypeScript loader resolves the compiler from the analyzed project, keeps one module per root, loads it only on first property access, and names the project root when no compiler is available. Every supported package layout resolves from the analyzed project, including a hoisted compiler reached from a nested workspace root. | `packages/ts-runtime/src/index.ts::lazyTypeScript` | proved | bounded proof: `resolves the compiler from the analyzed project`, `keeps one module per analyzed root`, `loads the compiler only on first property access`, `an unavailable compiler names the project root`, `every supported TypeScript package layout resolves from the analyzed project`, `a nested workspace root resolves the hoisted compiler from the project tree` |
| O15 | Plugin validation is total and closed: `validatePluginManifest` returns a manifest exactly when every field satisfies its rule, normalizes only the accepted fields, and reports the offending path; unknown keys fail. `checkPlugin` never imports the entry, requires an in-root existing entry when capabilities are declared, and reports containment, read, and JSON failures. `loadPlugin` imports only after validation, gates each adapter by declared capability, sorts entry globs and reporter keys, and dedupes and sorts file types. | `packages/plugins/src/check.ts::validatePluginManifest`, `checkPlugin`; `load.ts::loadPlugin` | proved | property: `the validator accepts exactly its documented manifest shapes` (40 generated manifests plus 15 invalid mutations), `checkPlugin validates containment and never imports the entry` (5 manifest shapes plus unreadable and outside-root paths), `loadPlugin gates each adapter by capability and normalizes the result` (capability gating and invalid adapter shapes) |
| O16 | The migration JSONC reader accepts comments and trailing commas as its only extensions: stripping them reproduces exactly the JSON value, comment markers inside strings remain data, and other JavaScript literals fail. `renderConfig` emits a fixed key order and a parseable patch, and `diffConfig` hides only the common prefix and suffix while emitting the exact changed middle. | `packages/migrate/src/jsonc.ts::parseJsonc`; `generate.ts::renderConfig`, `diffConfig` | proved | property: `JSONC accepts comments and trailing commas without changing the value` (60 generated values), `comment markers inside strings are data, not syntax`, `comments, trailing commas, and JavaScript literals are the only boundary`, `renderConfig emits a fixed key order and a parseable patch` (24 patches), `diffConfig keeps exactly the changed middle` (40 line pairs) |

## Host, protocol, and receipts

| ID | Invariant | Enforced at | Status | Evidence |
| --- | --- | --- | --- | --- |
| H1 | Every UTF-8 code-point boundary round-trips through the byte/UTF-16 span bridge; no removal span splits a character. | `packages/cli` span bridge | proved | property: `every UTF-8 code-point boundary round-trips through the byte bridge` |
| H2 | Every published engine command's request and response envelope, and every result type that has a schema, validates against `schemas/` for the fixture matrix. | `crates/shrike-protocol/src/types.rs::COMMANDS`, `packages/protocol/src/index.ts::ENGINE_COMMANDS`, schema gate | proved | bounded proof: `scripts/validate-instances.mjs` validates 1,284 instances over 405 fixture snapshots and all 21 published commands, and fails when a published command has no validated request/response pair |
| H3 | A receipt is `verified` only with at least one check and an empty rejected set; a `revert-failed` receipt carries recovery data. | `packages/receipts/src/validate/receipt.ts` | proved | bounded proof: `the verified and revert-failed receipt clauses are exact for every outcome shape` (8 outcomes × 2 check counts × 2 rejected counts × 2 recovery states = 64); regression: published receipt fixtures |
| H4 | Stdout is a process contract: outside the CLI and the two protocol entrypoints, no package source references `process.stdout`, `console.log`, or `console.info`; libraries return values or write diagnostics to stderr. | package boundaries; `packages/lsp/src/server.ts`; `packages/testkit/src/fake-engine.ts` | proved | bounded proof: `stdout writes are confined to the CLI and the two protocol entrypoints`, `a new stdout write in any other library source fails with its location` (console.log, console.info, process.stdout across clean and nested sources); gate: `scripts/check-stdout.mjs` |
| H5 | A cache entry is valid only when the analysis version, summary format, parse profile, and content hash all match. The key commits to all four, the basename is not part of it, and the reader rejects a profile or content mismatch. Bumping `ANALYSIS_VERSION` invalidates every derived artifact. | `crates/shrike-engine/src/cache.rs` key construction | proved | bounded proof: `summary_cache_validity_is_exact_over_version_format_profile_and_content` (5 profiles × 2 hashes against an independent key oracle, plus version and format sensitivity), `a_summary_cache_serves_only_matching_profile_and_content` (hit, profile miss, content miss, path relocation); the cache directory embeds `v{ANALYSIS_VERSION}` |
| H6 | A whole-snapshot cache hit, including one for a historical commit, returns a snapshot byte-identical to a cold build and reports the same key. | `crates/shrike-engine/src/analyze.rs` cache check before hydration | proved | property: `snapshot_json` round-trip; regression: `commit_analysis_hits_the_whole_snapshot_cache` |
| H7 | The daemon client reassembles a newline-delimited response exactly across every byte boundary, including a split inside a UTF-8 character, buffers a large response once at its newline rather than once per chunk, and fails closed when the socket is missing or closes. | `packages/cli/src/engine.ts::SocketEngineClient` | proved | bounded proof: `a daemon response survives every byte split` (every offset of a UTF-8 envelope); budget: `a large daemon response is buffered once, not per chunk` (20 MiB); regression: `a missing daemon socket fails closed with a start hint` |
| H8 | A lean `analyze` (`includeGraph: false`) keeps every candidate key, exactly the candidate symbols and their files plus unused files, diagnostics, graph hash, and `snapshotKey`; it empties edges, witnesses, proofs, SCCs, the live set, modules, entries, and drops non-candidate symbols. A warm lean request serves the exact cold body from a separate analyze-lean sidecar and recovers from a damaged sidecar. A lean snapshot is never retransmitted inline: a missing cache handle triggers a full re-analysis, and a `snapshot_error` fails closed. | `crates/shrike-engine/src/dispatch.rs::write_response`, `analyze.rs` cache check, `packages/cli/src/session.ts::computeDelta` | proved | bounded proof: `lean_projection_is_exact_for_every_candidate_and_unused_file_shape` (4 candidate/unused shapes × all 20 fields, every bulk list forced non-empty), `lean_scan_keeps_report_evidence_and_drops_the_full_graph`; state sequence: `lean_scan_sidecar_serves_exact_body_and_recovers_from_corruption` (cold → warm → corrupt), `lean_analyze_keeps_candidate_evidence_and_recovers_from_corruption`, `a lean delta fails closed when its snapshot cache disappears` |
| H9 | An added-suppression warning can only match a newly dead symbol or file, so `delta` derives exactly one relevant-file list: the sorted, deduplicated union of newly dead symbol files and newly dead files. That list alone is passed to the base-source and suppression readers. | `packages/cli/src/delta-files.ts::deltaRelevantFiles`; `packages/cli/src/commands/basic.ts::deltaCommand` | proved | bounded proof: `the delta read scope is exactly the sorted union of newly dead symbols and files` (40 newly-dead shapes × 8 unused-file subsets), `the delta read scope collapses a file named by both lists`; regression: `delta warns when a change adds a suppression for a finding it introduces` |
| H10 | Unused-dependency ownership is a per-package partition: a module belongs to its nearest manifest directory, a declared dependency is unused exactly when no module in that package imports it, each name appears at most once, and shuffling modules or files cannot change a report byte. | `packages/cli/src/dependencies.ts::analyzeDependencies` | proved | property: 96 generated workspaces in `packages/cli/test/dependencies.properties.test.mjs` |
| H11 | A batch is `verified` only when every considered check is `pass` or `improvement`. A required `known-failure`, `skipped`, `flaky`, `timeout`, `error`, `fail`, or `new-failure` check never verifies; advisory checks never downgrade an otherwise verified batch. | `packages/verifier/src/classify.ts::classifyCheck`, `batchOutcome` | proved | bounded proof: `the outcome lattice never verifies an unproven check` (the full status × flaky × signature × baseline × required input domain, all 9 classifications reachable, and every classification pair) |
| H12 | Every published release surface carries one version: the root, `packages/*`, and `packages/platform/*` manifests, `SHRIKE_VERSION`, the Cargo workspace version, every `shrike-*` workspace dependency pin, and every `shrike-*` entry in `Cargo.lock`, regardless of field order. Third-party pins, unrelated fields, and private app manifests are unchanged; a second run is byte-identical; an invalid version writes nothing. | `scripts/set-version.mjs`, `scripts/check-version-sync.mjs` | proved | bounded proof: `every release shape updates workspace versions and is idempotent` (2 layouts × 3 transitions including a prerelease and a same-version run, every manifest/pin/field, second-run bytes, both pin orders), `invalid release versions are rejected without touching files` (5 invalid forms), `version sync accepts exactly the lock shapes that match the workspace` (2 shapes), `version sync rejects a stale crate and ignores third-party versions`, `version sync reads only the workspace package section`; integration: `scripts/check-package.mjs` |
| H13 | Build evidence dispatch: absent or unreadable evidence never sends the graph to `augment-build`; required evidence fails closed before the engine when the source is absent or the build failed, and after the join when the status is not `full` or `partial`; readable evidence joins exactly once; the snapshot is patched only for `full` or `partial`. | `packages/cli/src/session.ts::attachBuildEvidence`, `crates/shrike-evidence/src::join_build` | proved | bounded proof: `build evidence dispatch is exact for every state` (7 evidence states × 3 requiredness sources × 6 join statuses) |
| H14 | An object pattern initialized from a whole env or config container reads exactly its static keys; a computed key or rest binding blocks retirement; comments, strings, regexes, JSX text, and type positions never create a read. | `crates/shrike-flags/src/scan.rs::FactCollector::visit_variable_declaration` | proved | bounded proof: `every_object_destructuring_shape_reads_only_its_static_keys` (6 shapes), `a_dynamic_or_rest_destructuring_key_blocks_retirement` (2 forms), `only_executable_positions_can_create_a_flag_read` (8 inert × 4 live) |

## Counterexample log

An invariant that survived testing is only interesting if failures are
recorded. This log keeps the cases that falsified a statement.

| Counterexample | Statement it falsified | Outcome |
| --- | --- | --- |
| `namespace-value-dependency` | The first corpus run required every witness to start at an entry; `src/lib.ts#Unused` had a singleton witness even though the use site (`app/page.tsx#all`) was known. | Product fix: namespace value reads now emit reference edges from the use site to every known export (`9513323`). The witness starts at the entry and passes through the use site. |
| `eval-dynamic-code` | The same original statement failed for a file-scope `eval`: a widened module symbol legitimately has a singleton witness because the unknown, not an edge, is its root. | Invariant refined, not a product bug: R2 now allows singleton witnesses for widening roots (R6). |
| `astro-destructured-props` | R11 claimed every component script binding stays live, but a destructuring pattern linked only its first name; `const { title, count } = Astro.props` left `title` reportable. | Product fix: link every binding in `declaration.names` (`edfafaf`); the corpus now protects all destructured props. |
| `stdout-protocol-entrypoints` | H4 claimed only the CLI writes stdout, but `packages/lsp/src/server.ts` defaults to `process.stdout` for JSON-RPC and `packages/testkit/src/fake-engine.ts` writes engine envelopes there. | Invariant refined, not a product bug: stdout is allowed only for the CLI and the two protocol entrypoints; `scripts/check-stdout.mjs` now bounds every other library source. |
| `eslint-current-directory` | R12 claimed a package script names executed files, but `"lint": "eslint ."` normalized to the package directory and marked every file under it as a script entry. | Product fix: a token that normalizes back to the package directory names a directory, not a file (`4e9d805`). |
| Corpus trailing-newline mutation | If classification depended on file length or a trailing newline, a semantics-preserving edit would change the report. | No counterexample found across 326 cases. |
| Corpus leading-comment mutation | If classification depended on the first line's byte offset or on comments being absent, adding a comment would change the report. | No counterexample found across 326 cases. |
| Oxc import-clause comment | Parser fidelity assumed every valid TypeScript module parses. TypeScript 5.9 accepts `import impl, // note\n { dead } from "./impl";`, but Oxc 0.90 reports `Unexpected token`. | Fail-closed: the module is unparsed and its symbols are protected from deletion. Recorded as a parser-fidelity gap; the fix belongs upstream or in a span-preserving preprocessing step. |
| Adjacent import bindings | E1 assumed removing any selected named bindings yields a parseable import. Selecting two adjacent bindings produced overlapping edits (`a.ts: overlapping edits`); after coalescing, a run that started at the first binding left an orphaned separator (`{ , live }`). | Product fix: coalesce touching pure removals and, when the run starts at the first item, consume the trailing separator (`plan_file`). The 1,800-case property now passes for all subsets. |
| LSP message reader | M1 claimed every resolved instance binding credits a member read, but `packages/lsp/src/rpc.ts#MessageReader.push` was reported unused. `const reader` was declared inside `startLspServer` and read inside an `input.on("data", ...)` callback; the collector dropped every member access whose object was not module-scope, so the local binding never reached the analyzer. | Product fix: the raw `members` list now keeps local-object reads, while `module_members` stays module-scope only. The self-scan false positive disappears and `ANALYSIS_VERSION` moves to 111. |
| Local export clause | A1 assumed a declaration is bound in the export map only once, but `mark_local_exports` sets `exported` for `function Accordion() {}; export { Accordion }`, so the declaration loop inserted `Accordion` and the clause inserted it again. Requo's shadcn-style components produced 201 `duplicate_export` warnings for a legal pattern. The same flag made `function getStaticProps() {}; export { getStaticProps as loader }` look like a Next.js data export. | Product fix: the declaration loop and `pages_router_export_span` key off `directly_exported`; a local clause remains the export record. `ANALYSIS_VERSION` moves to 112. |
| Coverage package | F1 assumed a directory named `coverage` is always a report, but `@shrike/coverage` is a workspace package. Its two source files were absent from Shrike's own scan and `scripts/check-cleanup-fixtures.mjs` imported a file the analysis could not see, producing a false `unresolved_dynamic_import`. | Product fix: output pruning asks whether a `coverage` directory contains a package manifest; manifests and generated reports still stay out. `ANALYSIS_VERSION` moves to 113. |
| Generated import | R15 assumed every relative import without an analyzed target is unresolved, but `packages/cli/bin/shrike.mjs` imports `../dist/main.js`: the file exists and is excluded as build output. | Product fix: a relative target that exists but is not analyzed is external, so the false `unresolved_dynamic_import` disappears. `ANALYSIS_VERSION` moves to 114. |
| Nested HTML root-relative import | Resolution assumed every `/src/...` import starts at the repository root, but three self-scan fixtures (`differential-glob`, `overload-dispatch-two-sided`, `vite-html-entry-1`) serve `/src/main.ts` from their own Vite root. The repository-root lookup missed the file and reported unresolved imports. | Product fix: an HTML document resolves root-relative scripts against the nearest package manifest first and falls back to the repository root. `ANALYSIS_VERSION` moves to 115. |
| React Router generated types | Diagnostics treated every unresolved static import as actionable, but React Router v7 routes import only `./+types/*`; those types are generated by `react-router typegen`, and the imports are erased at runtime. A fresh checkout produced two false warnings. | Product fix: an unresolved `import type` stays recorded as unresolved evidence without an actionable diagnostic; unresolved value imports are unchanged. `ANALYSIS_VERSION` moves to 116. |
| Workspace build export | R15 covered relative and root-relative imports, but a workspace package whose `exports` points at an existing `dist/index.js` fell through to `workspace package entry not found`, even though the file exists and is excluded build output. | Product fix: the workspace-package fallback checks the excluded target before reporting unresolved. `ANALYSIS_VERSION` moves to 117. |
| Greedy plan packing | "The plan is minimal in batch count." Four indivisible groups of 3, 3, 2, and 2 symbols with `maxSymbols: 5` admit a two-batch partition, but the file-order greedy packer emits three. | Invariant refined, not a product bug: the plan promises coverage, non-splitting, and capacity except for one indivisible group, not a minimal batch count. Pinned by `file_order_packing_is_not_minimal`. |
| Symbol key separator | "A symbol key always recovers its file." A file named `src/a#b.ts` produces `src/a#b.ts#x`, and `file_of_symbol_key` returns `src/a` because `#` is the separator. A string-literal export named `a#b` creates the same ambiguity in the other direction. | Known encoding limit, not a corpus failure: D7 proves the no-`#` domain. Escaping would change the wire key format, so it is documented rather than implemented. |
| Script literal over-approximation | R14 described an executed child-process *path*, but the lexer-light scan follows every static script-extension literal in a `child_process`-importing script, including an import specifier. `import { helper } from "./helper.mjs"` marks `scripts/helper.mjs#__module__` as an entry even though nothing spawns it. | Safe over-approximation: only the module symbol is protected; the helper's unused export stays a candidate. Pinned in the R14 model (`expected_with_import`, `untaken`). |
| Reused class binding name | M1 assumed a file has one class per binding name. Two functions that both declare `const item = new A()` and `const item = new B()` overwrite each other in the name-keyed binding map, so `A.used` was reported unused even though its own scope reads it. | Product fix: `class_binding_keys` groups every class per binding name and `collect_class_refs` credits each group member. `ANALYSIS_VERSION` moves to 118. |
| Inline type specifier | R17 treated only declaration-level `import type` as erased. `import { type Route } from "./+types/route"` is equally erased by TypeScript, but it produced an actionable unresolved-import warning. | Product fix: an import whose every binding is type-only is erased for diagnostic purposes while keeping unresolved evidence; mixed, empty, and side-effect imports still warn (`1757dc8`). `ANALYSIS_VERSION` moves to 119. |
| Array-destructured instance | M1 claimed a resolved instance binding credits reads, but `const [widget] = [new Widget()]` harvested no binding: the array pattern only looked for a whole-array `new`/type annotation, so `widget.push` was reported unused alongside a genuinely dead member. | Product fix: match each array-pattern element to its array-literal element, including nested arrays; holes, spreads, and short initializers stay unbound and the other unresolved forms abstain (`1ffff33`). `ANALYSIS_VERSION` moves to 120. |
| Root coverage package | F1 claimed the `coverage` manifest exception at any depth, but the default ignore list still contained the root-anchored `coverage/**`: a root-level coverage package was invisible while the same package under `packages/` was analyzed. The output-directory model failed only at the root depth. | Product fix: remove the redundant default ignore; directory pruning still removes reports at any depth. The CLI default and config schema drop it too (`425aeae`). `ANALYSIS_VERSION` moves to 121. |
| Watch output list | F1 claimed file watching applies the same output rule, but `out/` and `.vercel/` were missing from the watcher set, so a change discovery never reads woke an analysis pass. | Product fix: mirror the engine list at every depth; the watcher additionally keeps the host-only Rust `target` directory (`b2ccb16`). |
| Reordered Cargo pin | H12 assumed every `shrike-*` workspace pin travels with the release version, but the setter matched `version` only as the first table field. A valid table with `path` before `version` stayed at the old release; the release model failed only for that ordering. | Product fix: replace the version field wherever it appears in a `shrike-*` table (`f4c7f4f`). |

## Known gaps

These are not claimed as proved. They are the next places to look for a
counterexample.

- **Parser fidelity.** S1 compares 45 syntax families with TypeScript 5.9.3,
  but it is not a full-fidelity claim. In particular, Oxc 0.90 rejects a line
  comment between a default import and its named clause (see the
  counterexample log), and type-checking semantics remain outside the oracle.
- **Resolver completeness.** Package export maps have a bounded model (five
  shapes, two scopes, analyzed/excluded/missing targets) and ancestor tsconfig
  chains have a bounded model (nine chain/target cases). Dynamic patterns are
  still covered by fixtures and the corpus, not by an exhaustive model.
- **Host/engine equivalence.** Schema validation and the lean-snapshot splice
  are tested, but the host is not proved to decode every engine response into
  the same in-memory graph the engine holds.
- **Plan packing.** Coverage, non-splitting, capacity-except-indivisible, and
  order independence are bounded-proved (P1, P2, P5, P6). Batch count is not
  minimal: four indivisible groups of 3, 3, 2, and 2 symbols with
  `maxSymbols: 5` admit a two-batch partition, but the file-order greedy packer
  emits three (see the counterexample log). Minimal bin packing is NP-hard and
  is not a product requirement.
- **Script references.** R14's model covers the three entry channels and
  importer-relative/root resolution, but the child-process scan is lexer-light:
  a script-extension literal anywhere in a `child_process`-importing script is
  followed, including an import specifier (module symbol only). An AST-narrowed
  scan would need literal spans in the summary format.
- **Cross-platform paths.** Ordering assumes byte-wise path comparison on the
  host filesystem; case-folding filesystems are covered by convention, not by a
  property.
- **Symbol key separator.** Keys round-trip for paths and names without `#`
  (D7), but `#` in either component is ambiguous. No escaping or rejection is
  implemented.
- **Schema coverage is matrix-bounded.** H2 covers every published engine
  command envelope and every result schema over the fixture corpus. It does not
  validate arbitrary third-party JSON, and result types without a published
  schema are envelope-checked only.
- **No cataloged invariant is out of scope.** Every row above is proved by a
  property, bounded proof, corpus, or state sequence, or is counterexample-backed
  by a recorded regression. An `out of scope` row is still permitted, but the
  audit forces it to be named in this section with a reason.
- **Opt-in analysis semantics.** O1–O16 prove report/record projections,
  canonical order, bounded generation, idempotent installer edits, input
  precedence, loader resolution, JSONC boundaries, and deletability gates, not the semantic
  precision of clone grouping, complexity scoring, architecture zone matching,
  class-usage scanning, source-to-sink taint, coverage-to-symbol attribution,
  similarity recall, mutation adequacy, surface reference coverage, or
  type-aware reference resolution. Those remain fixture- and corpus-covered.
- **Catalog completeness is member-level.** The audit proves every workspace
  member is named by a row or listed in Coverage exclusions, and every row is
  classified. It cannot prove that every implicit invariant inside a covered
  member is stated; the counterexample log and new regression cases are how
  those gaps surface.

## Coverage exclusions

`scripts/check-invariants.mjs` enumerates every workspace member from
`Cargo.toml` and `pnpm-workspace.yaml`. A member is covered when an invariant
row names its path. Otherwise it must be listed here with the reason it needs
no cataloged invariant. A new crate or package fails the audit until one of
those two things happens; a stale, empty, or contradictory exclusion also
fails.

| Member | Reason |
| --- | --- |
| `packages/platform/*` | Native binary packaging metadata; no runtime analysis code. |
| `apps/*` | Documentation and marketing site; not shipped analysis code. |

## Changing an invariant

When a change touches one of these rows:

1. Update the enforcement site and the harness in the same PR.
2. If snapshot bytes change, bump `ANALYSIS_VERSION` in
   `crates/shrike-engine/src/cache.rs` and update the schema/fixtures.
3. If you add a field, decide whether it is graph shape (D3) or derived
   evidence; add it to the canonical serializer, the graph hash, or neither.
4. If a harness finds a counterexample, add it to the corpus or to the
   counterexample log before fixing it.
