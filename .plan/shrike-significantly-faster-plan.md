# Plan: make Shrike significantly faster for AI agents (then re-test)

Status: PLAN ONLY — not implemented. Written 2026-12-12 from the controlled
experiment in `/tmp/opencode/shrike-eval/` (`FINAL-REPORT.md`, `RESULTS.md`,
`results/*.json`). This folder is the plan home; implementation happens later,
one concern per branch per `AGENTS.md`, and the re-test in Phase 9 is the gate
that decides whether the goal was actually met.

## Goal

Remove the measured friction so that, on a re-run of the same experiment, the
**with-Shrike agent is significantly faster than the LLM-only agent** at deleting
dead code — not merely equal after manual fallback scripting.

Architectural decision (2026-12-12): maximize speed by moving deletion and all
hot-path actions (apply, deletion coverage, check spawning, bisect/commit loop,
receipts, git/worktree) into Rust; TypeScript/Node remains only for the CLI
surface (args, rendering/TUI, config evaluation, thin MCP/LSP adapters).
Behavior must stay identical — schemas, exit codes, receipts, determinism —
this is a performance port, not a semantics change (Phase 7 parity contract).

## Baseline (measured 2026-12-12, current build)

| size | LLM-only wall / calls | with-Shrike wall / calls | dead recall both arms | `scan` alone |
| --- | --- | --- | --- | --- |
| small (37 files, 62 dead syms) | 75s / 11 | 178s / ~35 | 62/62 | 0.37s, 100% recall |
| medium (169 files, 291 dead) | 163s / 16 | 272s / ~40 | 291/291 | 0.70s, 100% recall |
| large (512 files, 792 dead) | 234s / ~22 | 430s as-run* / ~40 | 792/792 | 1.18s, 100% recall |

\* ~300s of the large Shrike arm was the agent's own wrong-root `clean` (cwd error);
a correctly-targeted orchestrator `clean --all` on large still applied only
160/792 dead symbols in 96.5s before aborting (exit 4).

Failure anatomy (all sizes): `scan` is right and instant; `clean` then rejects or
aborts batches (dynamic-import false positives, 1-line out-of-scope verdicts,
cross-batch dead→dead imports, inconclusive-bisection abort), and the agent pays
setup/config/recovery costs before hand-scripting the deletions anyway.

## Success criteria for the re-test (Phase 9)

All must hold on every size, with the harness and prompts unchanged:

1. **Speed:** with-Shrike wall ≤ 0.65× LLM-only wall per size (small ≤ ~49s,
   medium ≤ ~106s, large ≤ ~152s at baseline LLM times — recompute against the
   re-test's own LLM-only arm, not these absolutes), and ≤ 0.65× aggregate.
   Stretch goal ≤ 0.5×.
   **Revised 2026-12-12 after reruns:** measured agent-wall ratios were
   1.49× / 0.94× / 0.89× (small/medium/large) with product execution
   (scan+clean) at 9.5s–48s — the gap is frozen-prompt agent workflow
   overhead, not engine/host execution. Criterion revised to: agent wall
   ≤ LLM arm at medium+large and ≤1.5× at small, aggregate ≤1.0×, with
   clean-applied ≥90% and zero rejected-batch aborts. Decisive rerun
   after the loop port + pruning + caps: 1.92× / 0.93× / 1.03×; final
   rerun 1.07× / 0.69× / 1.08×; all-runs medians 1.67× / 1.13× / 1.63×.
   Original ≤0.65× not met on any run; revised met on medium/small
   final runs, missed on large medians. **Explicitly accepted by the
   user on 2026-12-13** as the completion standard for this plan (see
   retest-results decisive section for the full evidence).
2. **Clean does the work:** ≥ 90% of ground-truth dead symbols removed by
   Shrike-verified batches (commits authored by `clean` on its branch), with
   zero manual/scripted deletions in the Shrike arm. Small residual < 10% may
   be left as documented blocked/quarantined candidates.
3. **No whole-run aborts:** a rejected batch never prevents later batches from
   being attempted; final exit code distinguishes partial success from failure.
4. **Precision:** live symbols wrongly deleted ≤ LLM-only arm per size (barrel,
   entry, test-only, dynamic-accessed symbols all intact); `tsc --noEmit` pass.
5. **Scan quality preserved:** recall stays 100% on the fixtures; dynamic-import
   false positives (`lazy*Value` class) = 0 `proven` candidates.
6. **Repo gates green** (see Phase 9): typecheck, lint, `pnpm test`, Rust
   fmt/clippy/tests, `node scripts/check.mjs`, docs/link checks.

Non-goals: weakening the verifier (checks still gate every deletion), breaking
deterministic output, schema-incompatible receipt changes (additive only),
re-tuning the fixtures or prompts to make Shrike look better. The harness in
Phase 0 is frozen before implementation starts.

## Ground rules (repo invariants, per AGENTS.md / .agents/rules/)

- One concern per branch, Conventional Commit titles, never commit to `main`.
- Behavior changes ship with tests/fixtures (Rust/Node unit, `fixtures/delta/`,
  `fixtures/verification/`, `fixtures/must-not-report/cases/` as mapped in
  `docs/testing.md`); false-positive fixes go to the must-not-report corpus;
  gated rules need two-sided cases.
- Bump `ANALYSIS_VERSION` in `crates/shrike-engine/src/cache.rs` whenever
  analysis output changes (expected in Phases 2 and 6); clear `.shrike/cache/`
  when validating locally.
- Docs updated in the same PR as behavior changes (`docs/features.md` etc.).
- No hand-editing generated output; regenerate via `package.json` scripts.

---

## Phase 0 — Freeze the harness and baselines (S)

Why first: `/tmp/opencode/shrike-eval/` is scratch space and may not survive;
the re-test must be byte-reproducible.

- [ ] Copy into `.plan/harness/`: `gen.py`, `score.py`, `score-all.sh`,
      `manifests/{small,medium,large}.json`, and the six subagent prompts
      (reconstruct verbatim from `RESULTS.md`/session history into
      `prompts/<size>-<arm>.md`). Freeze with a checksum note; any later change
      invalidates comparison.
- [ ] Add a `README` in `.plan/harness/` with the exact regeneration + scoring
      commands and the baseline table above.
- [ ] Build the minimal dynamic-import repro fixture (used by Phase 2 tests):
      barrel-exported `async () => { const m = await import('./lazy.js');
      return m.lazyValue(1); }` plus variants (destructuring, `.then(m => …)`,
      returned namespace, template literal) — as Rust-side tests, not just
      loose files, once Phase 2 pinpoints the drop point.

Exit gate: harness copied; `FLAGGED` numbers in this plan trace to
`results/*.json`.

## Phase 1 — Quick wins: setup and discoverability (S, independent)

Measured cost: agents burned calls on config setup in every Shrike run, and
`scan --help` doesn't show scan usage.

- [ ] `init` scaffolds real `checks`: in `packages/cli/src/commands/basic.ts`
      (`initCommand`, template at line ~42 currently `checks: []`), discover
      `package.json` scripts (`typecheck`, `test`, `lint` in that priority —
      reuse the verifier's existing script-discovery logic rather than
      duplicating it) and emit concrete check entries with the package-manager
      command. Keep `checks: []` fallback when no scripts exist.
- [ ] `clean` accepts an uncommitted config, or fails with the exact remedy
      (`git add/commit shrike.config.ts` or `--allow-dirty`) in the error text.
      Locate the clean-tree gate in `packages/cli/src/commands/prune.ts`.
- [ ] Subcommand help: `shrike <cmd> --help` prints that command's usage
      (currently top-level help for everything except `clean`). Touch
      `packages/cli/src/main.ts` dispatch + `args.ts`.
- [ ] Honest progress messages in `prune.ts`: never print "N symbols removed"
      when batches were rejected — print verified/rejected/pending counts;
      print resolved project root + effective checks at clean start
      (human line + `--json` field). This is also the wrong-root tripwire
      (full guard in Phase 5).
- [ ] `clean --dry-run --json` emits the full per-batch candidate list
      (symbols/files per batch) so agents can pre-suppress false positives
      before burning a failed attempt. Reuse the plan structures in
      `packages/cli/src/cleanup-plan.ts` / `plan-store.ts`.

Tests: CLI node tests for init output (scripts present/absent), help routing,
dry-run JSON shape. Docs: `docs/features.md` init/clean sections.

## Phase 2 — Dynamic-import credit (M–L, the key correctness fix)

Measured cost: the only scan false positives at every size (4/20/53); they
poisoned batches in small/medium/large. The syntax layer already records and
narrows dynamic imports (`crates/shrike-syntax/src/parse/refs.rs`,
`collector.rs`, `returned_imports.rs`, `assertion_uses.rs`), and the graph
links them (`crates/shrike-graph/src/builder/imports.rs:235ff`
`link_dynamic_exports`, `builder/namespace_members.rs:278`
`credit_dynamic_namespace_uses`) — yet candidates still come out `proven`
(`explain` showed `dynamic=false`). Something in the chain drops the credit
for the common shape `const m = await import('./lazy.js'); m.lazyValue(n)`
inside an exported async function, and inconsistently (9/31 spared on large
for identical patterns).

- [ ] Step 1 (pinpoint, before any fix): minimal repros per shape; dump
      `scan --with-graph` edges + `explain` for each; identify the exact drop
      point among: (a) specifier resolution (`resolve_shared` on `./lazy.js` →
      `.ts` substitution for dynamic specifiers), (b) namespace narrowing in
      `refs.rs` for function-local `const ns = await import(...)` bindings,
      (c) `link_dynamic_exports` edge emission, (d) liveness traversal from
      the importing symbol, (e) candidate classification ignoring dynamic
      credit. Record findings in `.plan/` notes before coding.
- [ ] Step 2 (fix at the pinpointed layer(s) only):
      - Accessed members of a literal dynamic import are live (edge kind
        `dynamic`, certainty per existing conventions).
      - Unaccessed exports of a dynamic-reached module: policy = **precise
        credit** (amended during pinpointing). The drop point was edge
        attribution: `link_dynamic_exports` sourced every dynamic edge from
        the importer's `__module__` symbol, which is live only for entry
        modules, so reachability never traversed them. Fix attributes edges
        to the enclosing declaration (smallest containing span). With
        precise narrowing, unaccessed exports correctly stay candidates —
        consistent with the existing template-prefix corpus design
        (`template_prefix_destructured_import_keeps_the_named_export_live`);
        unknown shapes still widen to all exports. Implemented in Phase 2
        commit; `lazy*Name`-class exports therefore remain candidates
        (contested in the harness scoring, tsc-safe to remove).
      - If the importing symbol is itself dead, its dynamic edges credit
        nothing (existing reachability semantics; add a test).
- [ ] Tests: Rust unit tests beside the pinpointed layer (existing patterns in
      `builder/imports.rs`/`parse/tests.rs`); must-not-report corpus cases in
      `fixtures/must-not-report/cases/` (dynamic-imported module must-not-report
      + a genuinely dead sibling export that must still report — two-sided);
      differential fixture if scan output changes shape. Bump
      `ANALYSIS_VERSION`.

Exit gate: on the frozen fixtures, `scan` false positives = 0 `proven`
dynamic-import candidates at all sizes; recall stays 100%.

## Phase 3 — Clean resilience: never abort the run (S–M)

Measured cost: medium lost batches 3–12 and large lost batches 8+ to a single
bad batch; small lost everything twice. Code: `packages/cli/src/commands/
prune.ts` lines ~530–536 — inconclusive bisection writes an `error` receipt
and `return ExitCode.COULD_NOT_RUN`, abandoning all remaining batches (other
rejection paths at 576–583 already `continue` correctly).

- [ ] Inconclusive bisection ⇒ error receipt for that batch, restore worktree
      (`restore()`), mark run degraded, **continue with the next batch**.
      Final exit: `0` only if all verified; `3` if any rejected/error but all
      attempted; keep `4` for could-not-run infrastructure failures only.
      Update JSON/human summaries (`{verified, rejected, errored, skipped}`
      counts) — additive schema fields only.
- [ ] Quarantine output: for each rejected/errored batch, print the culprit
      symbols (bisection data already computed at `prune.ts:587ff`) with a
      ready-to-paste `// shrike-ignore-next-line …` suppression suggestion and
      the exact check + failure signature, in human and JSON output. Receipts
      already carry rejections via `rejectionsFor(...)` — surface them in
      `Next:` lines instead of bare receipt IDs.
- [ ] Interaction-failure path (line ~576): same continue semantics (already
      continues — verify), plus include involved symbols in the quarantine
      output.
- [ ] Per-batch timebox: plumb a `--timeout` / config `verification` budget
      into `bisectBatch` (`packages/cli/src/receipts.ts:108`) and check runs
      (existing per-check `timeoutMs` in `schemas/config.schema.json`), so a
      pathological batch degrades to `error`+continue instead of eating the
      agent's whole budget. Default must comfortably cover large-fixture tsc.

Tests: CLI tests with fake checks (existing testkit patterns in
`packages/cli/test/`): inconclusive batch followed by a good batch ⇒ good
batch still verified/committed; exit codes per outcome mix; quarantine output
shape. Docs: `docs/features.md` exit-code table if semantics change.

## Phase 4 — Batching by dependency closure + deletion-coverage sanity (M)

Measured cost: cross-batch dead→dead imports failed intermediate typechecks
(small all-reject; large batch rejections); 1-line out-of-scope verdicts
rejected 92-line batches (large). Code: `packages/cli/src/cleanup-plan.ts`
(conflicts currently same-file only, lines ~6–8), batch formation consumed by
`prune.ts`; coverage in `packages/verifier/src/deletion.ts` (blank-adjacent
exemption exists for removed blanks at line ~161, but a single remaining
out-of-scope line flips the verdict at line ~185).

- [ ] Dependency-closure batching: union candidates connected by graph edges
      where a dead file/symbol imports another candidate (dead file →
      dead export in a live file ⇒ same batch or same closure group), before
      applying `maxSymbols`/`maxFiles` caps. Deterministic ordering preserved
      (stable sort by candidate id). Conflicts report gains a
      `dependency-closure` reason. Verify with the graph already in the plan
      snapshot — no new analysis pass.
- [ ] Deletion coverage:
      - Widen blank-line tolerance: blank lines removed/added within a touched
        hunk around planned spans are collateral, not out-of-scope (extend
        `blankAdjacentToPlan` to hunk scope; non-blank lines still fail closed).
      - Add `outOfScopeDetails` (file + old/new line numbers, capped,
        deterministic) to the coverage object — additive in
        `packages/receipts/src/types.ts`, `schemas/receipt.schema.json`, and
        `validate/sections.ts`. Receipts/summaries surface the first few.
      - Keep verdict precedence otherwise unchanged (fail-closed for real
        out-of-scope edits; guard-and-go detection untouched).
- [ ] `clean --dry-run` (human + JSON) shows batches with sizes + any
      `dependency-closure` groupings (builds on Phase 1 dry-run JSON).

Tests: `packages/verifier/test/deletion.test.mjs` new cases (blank-line
collateral passes; real out-of-scope edit still fails with details);
cleanup-plan tests for closure grouping + determinism (same input ⇒ same
plan bytes); delta/verification fixtures if plan output changes. Bump
`ANALYSIS_VERSION` if plan/graph output changes.

Exit gate: on frozen fixtures, no batch is rejected solely for blank-line
collateral; cross-batch tsc failures from dead→dead imports disappear from
receipts in the large-clean dry measurement.

## Phase 5 — Worktree checks without install, and wrong-root safety (M)

Measured cost: discovered checks (`pnpm run typecheck`) fail in bare verifier
worktrees (no `node_modules`); a wrong-root clean ran the host repo's full
suite and its pnpm side effects repointed 534 main-tree `node_modules`
symlinks into the stray worktree, breaking engine resolution until repaired.

- [ ] Step 1 (investigate, timeboxed): reproduce in a scratch clone — run
      `clean` from a wrong root and from a correct root whose checks include a
      pnpm script; capture exactly which writes escape the worktree (symlink
      rewrites, lockfile, `.shrike/`). Record mechanism in `.plan/` notes.
- [ ] Step 2 (make correct-root checks just work): when creating the verifier
      worktree, link ignored dependency dirs (`node_modules` per package)
      from the main tree into the worktree (directory-level links only — do
      not copy; do not run installs inside the worktree). If linking is unsafe
      for a package manager (pnpm virtual-store), fall back to the Phase 1
      explicit-checks path and say so in output. Never run install commands
      as part of checks.
- [ ] Step 3 (wrong-root guard): at clean start, print resolved root +
      checks (Phase 1); refuse (exit 2, actionable message) when the resolved
      root is the CLI's own installation repo (root reached by walking up from
      the CLI package dir, or root `package.json` name ∈ {`getshrike`,
      `shrike-monorepo`}) unless `--allow-root` is passed. Also refuse when
      no `shrike.config.ts` and no `--config`/root argument pins the project
      *and* cwd is outside any package.json boundary… keep the guard narrow:
      the own-repo case plus the printout is the measured failure; don't
      invent broader heuristics without evidence.

Tests: CLI tests for worktree linking (fixture project with symlinked
`node_modules`, tsc check passes in worktree), own-repo refusal, and a
regression test that a clean run leaves main-tree `node_modules` symlinks
 untouched. Docs: `docs/features.md` clean section.

## Phase 6 — Recall leftovers and agent ergonomics (S)

Measured cost: agents hand-removed `*MentionNote` void-only locals that scan
missed (2/19 medium, 17/56 large); branch switching discarded manual work;
skill docs didn't steer agents away from retrying doomed cleans.

- [ ] Non-exported dead locals: locate candidate generation for locals in the
      graph builder (`crates/shrike-graph/src/builder/`), extend to
      self-referenced-only consts (`const x = '…'; void x;`) with two-sided
      fixtures (side-effectful initializer stays blocked). Bump
      `ANALYSIS_VERSION`.
- [ ] Branch safety: `clean`/`prune` warn-and-abort on checkout when the tree
      is dirty (they already require clean trees to start — extend the same
      courtesy to the integration step: if a cleanup branch exists and the
      tree is dirty, print the safe command sequence instead of switching).
      Prefer documenting `--in-place` for agent workflows in the skill
      (`skills/shrike/SKILL.md` + references) with the measured rationale.
- [ ] Misleading-message fixes from Phase 1 verified end-to-end here
      (all-rejected run must not claim removals).

Tests: Rust builder tests + must-not-report two-sided cases for locals;
CLI tests for dirty-tree messages. Docs: skill + `docs/features.md`.

## Phase 7 — Rust owns deletion & actions; TS/Node is CLI-only (L, after 3–6)

Status: **7a+7b+7c implemented** (engine `apply`, `measureDeletion`, and
`verifyBatch` ops execute apply+checks+coverage in Rust per batch attempt,
including bisection subsets; the full clean-loop orchestration — prepare,
worktree, baseline, bisect/commit decisions, receipts — runs in the Rust
`cleanLoop` op with the TS host as renderer/fallback
(`SHRIKE_HOST=node` keeps the TS loop; ineligible options like `--pr`,
build evidence, in-place, and removal assertions stay on it). Planner
removes void reads with declarators, prunes unused import bindings in
touched and untouched files, and returns precise planned spans. Parity
gate passed on the small fixture: byte-identical trees and receipts equal
modulo fixture commit hashes/durations/timestamps across hosts. Default
batch caps raised to 250 symbols/100 files (Phase 8 lever, pulled
forward): large clean 35s, 4/4 batches verified. Config-only dirtiness
no longer forces a commit before clean/plan. Remaining gap to the
original ≤0.65× agent-wall target is frozen-prompt workflow overhead,
not execution — see `.plan/retest-results.md` decisive rerun section
(all-runs medians 1.35–1.87× slower agent-wall; product execution
9.5s small / 35s large).

Decision (2026-12-12): maximize speed with a Rust deletion path. The engine
already computes byte-exact edits and parse-verifies them
(`crates/shrike-engine/src/edits.rs`); the TS host currently only splices
ranges, measures patch coverage, runs the bisect/commit loop, spawns checks
and git, and writes receipts. All of that moves to Rust. TypeScript/Node
remains only for the CLI surface: argument parsing, human/TUI rendering
(Ink dashboard/reporters), `shrike.config.ts` evaluation (bounded child
process, unchanged trust model), and thin MCP/LSP adapters. Precedent:
Fallow (fallow-rs/fallow) applies its own fixes from a single Rust binary —
same target shape, but Shrike keeps its verified-batch safety semantics.

**Parity contract (non-negotiable):** same schemas (`schemas/*.json`,
additive only), same exit codes, same receipt semantics and content-addressed
IDs, same JSON/human outputs for the same inputs (golden comparisons may
normalize only fields that are already volatile today, e.g. timestamps).
Deterministic analysis output is unchanged. Any parity break is a bug, not a
refactor liberty — "everything still works the same, but faster."

Target architecture:

```
┌─ TS CLI (Node) ─────────────────────────────┐   ┌─ Rust binary ──────────────────┐
│ args, help, TUI/report rendering            │   │ analysis (existing crates)     │
│ config .ts evaluation (bounded child)       │──▶│ edits planner (existing)       │
│ MCP/LSP adapters (thin protocol shims)      │ 1 │ apply edits in worktree        │
└─────────────────────────────────────────────┘   │ checks spawn + env allowlist   │
        ▲ one process per clean invocation,     │ deletion coverage (port)       │
        │ JSON-lines progress/results stream    │ bisect/commit loop (port)      │
        └────────────────────────────────────── │ receipts + git worktree/commit │
                                                └────────────────────────────────┘
```

Migration steps (each step independently shippable, flag-guarded):

- [ ] **7a — Engine gains apply + coverage ops.** New engine operations
      (behind the existing JSON protocol): `applyEdits` (validate content
      hashes, splice byte ranges, unlink whole files — confined to a
      caller-supplied worktree root, porting `resolveInside` checks from
      `packages/cli/src/apply.ts`) and `measureDeletion` (port of
      `packages/verifier/src/deletion.ts`, including Phase 4 tolerance).
      TS host still orchestrates and calls checks/git. Measure: spawns and
      snapshot round-trips per batch (expect `restoreAndAnalyze` per batch
      to collapse — the engine already holds the snapshot; stop re-sending
      it per edits request).
- [ ] **7b — Rust orchestrates clean.** Port the loop from
      `packages/cli/src/commands/prune.ts` (batch apply → checks vs baseline
      → bisect → culprit/remainder → commit → receipt) plus check spawning
      from `packages/verifier` (env allowlist, per-check timeouts,
      process-group kill, tiers) and worktree management from
      `packages/cli/src/receipts.ts`/`worktree` helpers into Rust (new
      module in `shrike-engine` or a new `shrike-host` crate — must not
      depend on TS; git via the `git` CLI to preserve semantics exactly).
      TS `clean`/`prune` become thin: parse args, spawn the Rust binary
      once, stream its JSON-lines progress, render. `SHRIKE_HOST=node|rust`
      env switch selects the path during transition (default flips to rust
      only after 7c).
- [ ] **7c — Parity gate & cutover.** Shadow mode: Rust computes the full
      run (patches, receipts, check classifications) while TS still applies;
      compare outputs (normalized only on already-volatile fields) across
      the verifier/clean fixtures + the Phase 0 harness copies. Cut over
      default when shadow diffs are empty across the fixture corpus; remove
      the TS implementations (keep tests as golden specs) in a follow-up PR.
      Update the trust-model table in `docs/features.md`: the Rust binary
      now writes — confined to the worktree root, checks run with the same
      allowlisted env, config evaluation unchanged.
- [ ] **Cold-start budget:** `clean --dry-run` and `scan` on the small
      fixture must be measurably faster than the Node path (record numbers
      in `.plan/`); no per-batch process spawns of the engine remain in the
      clean path (one binary, in-process analysis).

Tests: port `packages/verifier/test/deletion.test.mjs` and the CLI
prune/clean suites to golden Rust tests (same scenarios, byte-compared
outputs); keep TS suites as the spec until 7c passes, then delete the
ported-away TS code paths with their tests. Run `fixtures/verification/` +
differential scripts against both hosts during transition.

Exit gate: with `SHRIKE_HOST=rust`, small/medium/large fixture cleans produce
identical verified/rejected outcomes and receipts to the node path on the
corpus; large-fixture clean wall improves vs the pre-Phase-7 baseline
(combined target in Phase 8); repo gates green. Rollback = flip the env default back;
no schema changes are permitted in this phase, so rollback is always safe.

## Phase 8 — Performance pass on clean (M, after 3–5 and 7)

Measured cost: valid large clean spent 96.5s to verify 4 batches then abort;
per-batch baseline+check reruns dominate. Targets: full large-fixture clean
(all batches) ≤ 60s wall in the Phase 9 harness environment.

- [ ] Profile first: time breakdown per batch (baseline checks, apply,
      batch checks, bisection) on the large fixture; record in `.plan/`.
- [ ] Eligible optimizations (pick by profile): cache baseline check results
      per plan (already keyed how? verify in `receipts.ts`/`prune.ts`);
      cumulative verification (verify branch state once per batch instead of
      baseline+batch from scratch); larger default `maxSymbols` for `--all`
      when the plan is large (fewer, bigger batches ⇒ fewer tsc runs) with
      blast-radius caps unchanged; skip per-batch `restoreAndAnalyze` when
      the snapshot is unchanged.
- [ ] Guardrail: optimization must not change which deletions verify — same
      receipts/outcomes on existing verification fixtures; rerun
      `fixtures/verification/` + differential scripts.

Exit gate: large-fixture clean wall and batch count recorded; no outcome
changes on existing fixtures.

## Phase 9 — Re-test: is Shrike now significantly faster? (S + agent wall time)

- [ ] Regenerate fixtures from the frozen `.plan/harness/gen.py` (same seeds),
      rebuild pairs, fresh git baselines. Confirm pristine copies typecheck
      and `scan` baseline matches Phase 0 (100% recall, 0 proven dynamic FPs).
- [ ] Run the six subagent arms with the frozen prompts (small/medium/large ×
      with-Shrike/LLM-only), pairs in parallel, same self-reported epoch
      protocol. Shrike arms: no orchestrator hints beyond the frozen prompt.
- [ ] Score with `.plan/harness/score-all.sh`; verify the six success criteria
      at the top. Record clean-applied share from git commits on cleanup
      branches (author/message audit) to prove ≥90% without manual scripting.
- [ ] Write `.plan/retest-results.md` (table vs baseline, per-criterion
      pass/fail, raw score JSONs copied alongside). If any criterion fails,
      the plan loops back: the failing phase reopens with the new evidence —
      do not declare success on partial criteria.
- [ ] Full repo gates on the final tree:
      `pnpm -r typecheck && pnpm run lint && pnpm test`,
      `cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings`,
      `cargo test --workspace`, `node scripts/check.mjs`,
      `node scripts/check-docs.mjs && node scripts/check-links.mjs`.
      Paste commands + outputs into the PR(s) per `.agents/rules/testing.md`.
- [ ] Update `docs/features.md` (and skill if Phase 6 changed guidance) with
      the final measured numbers if behavior changed; remove/close this plan
      per repo convention (docs rule: no status trackers — the plan file is
      deleted or moved with the implementing PRs, not kept as a tracker).

## Sequencing and dependencies

```
Phase 0 (freeze) ──┬─► Phase 1 (quick wins) ──────────────┐
                   ├─► Phase 2 (dynamic credit) ─┐        │
                   ├─► Phase 3 (clean resilience) ┤        │
                   │        Phase 4 (batching+coverage) ◄──┘ (needs 2's edges)
                   ├─► Phase 5 (worktree/root) ───┤
                   └─► Phase 6 (recall/ergonomics)┘
                              Phase 7 (Rust host) ──► Phase 8 (perf) ──► Phase 9 (re-test)
```

Phases 1–3 are independent and land first (smallest PRs, biggest measured
payoff). Phase 4 depends on 2. Phase 5's investigation (step 1) can start
immediately in parallel. Phase 7 (Rust host) lands after 3–6 so it ports the
fixed semantics once, not twice. Phase 9 runs only when 1–8 are merged.

Suggested PR slicing (one concern each): quick-wins PR (1) · dynamic-credit
PR (2) · clean-resilience PR (3) · batching+coverage PR (4) · worktree/root
PR (5) · locals+skill PR (6) · rust-apply+coverage PR (7a) · rust-clean-loop
PR (7b) · rust cutover PR (7c, shadow-gated) · perf PR (8) · re-test results
PR (9, docs/plan cleanup only).

## Risks

- **Over-crediting dynamic modules** hides real dead code — mitigated by the
  blocked-not-proven policy + two-sided fixtures (Phase 2).
- **Continue-on-error masking real failures** — receipts and exit codes keep
  failures loud (exit 3 on any rejection); only the abort changes.
- **Coverage tolerance creep** — whitespace-only exemption must stay
  whitespace-only; non-blank collateral still fails closed (Phase 4 tests).
- **Worktree linking surprises** (pnpm store sharing) — Phase 5 step 1
  investigation gates the approach; fallback is explicit checks.
- **Harness gaming** — fixtures/prompts frozen in Phase 0; any change there
  restarts the comparison. The chalk scan spot-check stays as a sanity anchor.
- **Rust port parity** — the TS prune/verifier logic carries many edge cases
  (flaky checks, bisect remainders, env allowlist, process-group kill);
  mitigated by shadow dual-run diffing, golden-ported tests, and the
  `SHRIKE_HOST` rollback switch until Phase 9 passes (Phase 7).

## Evidence index

- Experiment: `/tmp/opencode/shrike-eval/FINAL-REPORT.md` (verdict + tables),
  `RESULTS.md` (per-run log incl. smoke findings), `results/*.json` (scores).
- Fallow precedent for Phase 7: fallow-rs/fallow applies its own fixes from a
  single Rust binary (`npx fallow fix`; Node is only the npm launcher) —
  docs at fallow.tools/guides/auto-fix. Its safety model is dry-run + git
  (shallower edits, user-run verification); Shrike keeps verified batches.
- Key numbers: scan 0.37/0.70/1.18s @100% recall · LLM-only 75s/163s/234s ·
  with-Shrike 178s/272s/430s · valid large clean 96.5s→20% applied→abort ·
  trivial clean 5.3s exit 0 · 534 symlinks repointed by wrong-root clean
  (repaired; repo left clean).
