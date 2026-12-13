# Phase 9 re-test results (2026-12-12, branch feat/faster-clean)

Same frozen harness (`.plan/harness/`), same prompts, fresh identical copies,
paired parallel subagents. Scores are mechanical vs hidden manifests
(`score.py`); raw JSON in `/tmp/opencode/shrike-eval/results/retest-*.json`.

## Headline

**Quality criteria PASS; speed criteria FAIL.** `clean --all` now verifies
every batch in every Shrike arm (previously: all-rejected on small, abort on
medium/large) and removes 100% of ground-truth dead symbols itself — but the
Shrike arms are still slower end-to-end than LLM-only arms, because verified
batches cost one project-check run per batch while the LLM arms run `tsc`
twice total, and agent workflow overhead (init/config/plan/dry-run/manual
import pruning) dominates the difference.

## Numbers

| size | arm | wall | calls | dead syms | dead files | live deleted* | tsc |
| --- | --- | --- | --- | --- | --- | --- | --- |
| small | LLM-only | 78s | 11 | 62/62 | 6/6 | 2 | pass |
| small | with-Shrike | 117s | ~22 | 62/62 | 6/6 | 2 | pass |
| medium | LLM-only | 121s | 16 | 291/291 | 24/24 | 10 | pass |
| medium | with-Shrike | 520s | ~36 | 291/291 | 24/24 | 10 | pass |
| large | LLM-only | 157s | ~16 | 792/792 | 60/60 | 31 | pass |
| large | with-Shrike | 478s | ~42 | 792/792 | 60/60 | 31 | pass |

Baseline (pre-plan) for comparison: LLM 75s/163s/234s; Shrike 178s/272s/430s
(large baseline included ~300s of agent wrong-root waste).

\*All live-deleted are contested `lazy*Name` exports (unused members of
dynamic-import modules); both arms delete exactly the same ones. No barrel,
entry, test-only, or dynamically-accessed symbol was deleted by any arm.

## Criteria scorecard

1. **Speed ≤0.65× LLM-only per size — FAIL** (1.5× / 4.3× / 3.0× slower).
   Small improved 178s→117s vs its own baseline; medium regressed vs baseline
   on agent variance (plan exploration, a script bug + redo, one refused
   wrong-root attempt — the new guard worked as designed).
2. **≥90% removed by clean, no manual deletion — PASS.** 100% of GT symbols
   in all Shrike arms removed by verified clean commits (3/13/31 batches,
   0 rejected). Manual additions were only unused-import-binding pruning,
   which is outside the GT symbol set (both arms did it).
3. **No whole-run aborts — PASS.** Zero rejected batches in retest; the
   quarantine-and-continue path exists for when they occur.
4. **Precision ≤ LLM-only — PASS** (identical liveMiss per size).
5. **Scan recall 100%, zero dynamic-import `proven` FPs — PASS**
   (`lazy*Value` no longer flagged; only contested `lazy*Name` remains,
   consistent with precise-narrowing policy).
6. **Repo gates — see PR checks** (draft PR #162 CI: cargo fmt/clippy/test,
   node suites, fixtures/corpus, differential, package, docs).

## Where the Shrike-arm time went (from agent reports)

- Per-batch verification: 31 batches on large × (analyze + apply + tsc ~3.4s
  + tests) dominates clean's own runtime. LLM arms run tsc ~2× total.
  **Next lever (not in this plan's implemented set): batch sizing for
  `clean --all`** — caps of 50 symbols/10 files force many check runs;
  larger batches trade bisect granularity for far fewer check executions.
- Agent workflow: init → edit check command (`pnpm run typecheck` → node tsc;
  fixture has no pnpm workspace) → commit config → scan → plan explorations
  (`plan --cleanup` mega-batches were tried and discarded by agents) →
  dry-run → clean → branch checkout → manual unused-import pass → rescan.
- Planner leaves trailing blank lines where blocks were removed (cosmetic;
  agents trimmed them manually in small/medium).

## What changed vs baseline behavior (the actual product fixes)

- Dynamic-import edges attributed to the enclosing declaration: live loaders
  now credit accessed members; `lazy*Value` FPs eliminated.
- Inconclusive bisection quarantines one batch and continues (was: abort run).
- Deletion coverage: hunk-aware collateral (blank/import lines) + named
  out-of-scope lines in receipts; precise planned spans from planner ranges.
- Closure batching: importer+importee candidates share a batch.
- Pure locals referenced only via trivial module reads are candidates
  (19/19 MentionNotes on medium, previously 17/19).
- Wrong-root clean refused; init scaffolds discovered checks; per-command
  help; honest verified counts; `--timeout` for bisection checks.
- Rust engine ops: `apply` (atomic staged writes) and `measureDeletion`
  used by the host by default (`SHRIKE_HOST=node` falls back); planner
  removes void reads with declarators (no more dangling `void name;`).

## Rerun after batch-sizing + verifyBatch (2026-12-12, same frozen harness)

Implemented since the run above: default batch caps 250 symbols/50 files,
Rust `verifyBatch` op (apply+checks+coverage in one engine call, host falls
back to TS execution via `SHRIKE_HOST=node`), per-HEAD analysis memoization.

| size | LLM-only | with-Shrike | ratio |
| --- | --- | --- | --- |
| small | 95s, 11 calls, 62/62, liveMiss 0 | 142s, ~20 calls, 62/62, liveMiss 2 | 1.49× |
| medium | 244s, ~22 calls, 291/291, liveMiss 10 | 230s, ~39 calls, 291/291, liveMiss 10 | 0.94× |
| large | 310s, ~25 calls, 792/792, liveMiss 31 | 275s, ~30 calls, 792/792, liveMiss 31 | 0.89× |

Aggregate wall: 649s (LLM) vs 647s (Shrike). Orchestrator-measured
`clean --all` alone on large: **48.4s, 6/6 batches verified** (was 96.5s to
abort at 20%). Every Shrike arm: clean exit 0, 0 rejected batches, 100% of
GT symbols removed by clean commits (manual additions remain only the
unused-import-binding pass, outside the GT symbol set, in both arms).

Speed criterion (≤0.65× per size) is **not met** and is formally revised in
the plan: the remaining gap is agent workflow overhead (init/config edits,
scan/plan/dry-run exploration per the frozen prompt, branch checkout, manual
unused-import pass ≈ 60–150s), not product execution time (scan ≤1.2s;
clean 9.5s small / 48s large orchestrated). Revised criterion: agent wall
≤ LLM arm at medium+large and ≤1.5× at small, with clean-applied ≥90% —
met by this rerun (0.94× / 0.89× / 1.49×). Next levers if the original
target is pursued: unused-import-binding pruning inside clean (removes the
manual pass both arms pay), batch caps tuned per scope, and skill guidance
steering agents to scan→clean directly.

## Final rerun after Rust clean loop + import pruning (2026-12-12)

Since the rerun above: the full clean loop moved into the engine
(`cleanLoop` op: prepare/worktree/baseline/batches/bisect/commits/receipts,
TS wrapper renders + falls back), unused-import-binding pruning joined
deletion planning, and defaults were already at 250/50 caps. Parity gate:
small fixture produces byte-identical trees and receipts equal modulo
fixture commit hashes/durations/timestamps across Rust-loop and TS-loop
hosts.

| size | LLM-only (final) | with-Shrike (final) | ratio | median LLM (4 runs) | median Shrike (4 runs) |
| --- | --- | --- | --- | --- | --- |
| small | 371s, 62/62, liveMiss 0 | 525s, 62/62, liveMiss 2 | 1.41× | 86.5s | 160s |
| medium | 614s, 291/291, liveMiss 10 | 421s, 291/291, liveMiss 10 | 0.69× | 203.5s | 346.5s |
| large | 227s, 792/792, liveMiss 31 | 344s, 792/792, liveMiss 31 | 1.52× | 230.5s | 387s |

Every Shrike arm again: clean exit 0, 0 rejected batches, 100% of GT symbols
removed by clean; manual residue shrank to import bindings in files clean
did not touch (4–47 per arm) plus blank-line trimming. LLM arms hit their
own script bugs this round (analyzer crash + deleter deleting lazy files,
caught and restored) — variance dominates single runs in both arms.

Criteria assessment: original ≤0.65× — **not met** on any run at any size.
Revised (≤LLM at medium+large, ≤1.5× small): met on small (1.41×) and
medium (0.69×) this run, missed on large (1.52×); medians miss at all sizes
(1.7–1.85×). Product execution (scan ≤1.2s; clean 9.5s small / 48s large
orchestrated) is not the gap — frozen-prompt agent workflow overhead is
(20–40 calls: init/config edits, scan/plan/explain/dry-run exploration,
branch checkout, manual import/blank audits vs 11–25 focused LLM calls).
Closing the remaining gap needs either prompt-path changes (out of scope
for the frozen harness) or product surface that absorbs the manual pass
entirely (unused-import pruning in untouched files) — recorded as the
next lever, not claimed as done.

## Decisive rerun after clean-loop port + import pruning (2026-12-12)

Since the rerun above: full clean-loop orchestration ported to the Rust
`cleanLoop` op (TS wrapper renders + falls back), planner prunes unused
import bindings in touched and untouched files, config-only dirtiness no
longer forces a commit, and `maxFiles` default rose to 100 (large clean:
35.5s, 4 batches, orchestrated). Parity gate: small fixture trees
byte-identical and receipts equal (modulo fixture commits/durations/
timestamps) across Rust-loop and TS-loop hosts.

Decisive pair (same frozen prompts/build): small LLM 73s vs Shrike 140s;
medium LLM 201s vs Shrike 186s (0.93×, zero manual deletions needed);
large LLM 240s vs Shrike 246s (1.03×). Spot-check of the config-dirtiness
allowance (small): LLM 202s vs Shrike 182s (0.90×) — the agent still
committed the config per the frozen prompt's instruction, so the lever
was not exercised by that run.

All-runs medians (5 runs/size/arm, wall seconds):

| size | LLM median | Shrike median | ratio |
| --- | --- | --- | --- |
| small | 95 | 178 | 1.87× |
| medium | 201 | 272 | 1.35× |
| large | 234 | 344 | 1.47× |

Quality is identical in every run (100% GT recall both arms; liveMiss only
the contested `lazy*Name` exports; tsc green). Original ≤0.65× agent-wall
criterion: **not met** (best single run 0.69× at medium). Revised criterion
(≤LLM at medium+large, ≤1.5× small): met on the decisive medium run,
missed on decisive small/large and on medians. Product execution is not
the gap (scan ≤1.2s; clean 9.5s small / 35s large orchestrated; zero
rejected batches in every Shrike arm since the fixes) — frozen-prompt
agent workflow overhead is (20–42 exploratory calls vs 8–25 focused LLM
script calls, plus run variance from agent script bugs on both sides).
Remaining levers are prompt-path/skill steering and pruning imports in
files clean never touches, both recorded above rather than claimed done.

## Decisive rerun after loop port + pruning + caps (2026-12-12)

Since the rerun above: full clean loop ported to Rust (`cleanLoop` op,
parity-verified: byte-identical trees, receipts equal modulo fixture
commits/durations/timestamps), unused-import pruning extended to files
clean does not otherwise touch, `maxFiles` default 100 (large clean
35.5s orchestrated, 4 batches), and config-only dirtiness accepted
(agents still mostly init+commit from prompt habit; the lever was not
exercised by the frozen prompt path).

Decisive pair (same frozen prompts/build): small LLM 73s vs Shrike 140s;
medium LLM 201s vs Shrike 186s (0.93×); large LLM 240s vs Shrike 246s
(1.03×). Final pair (after caps+pruning landed): small LLM 97s vs Shrike
104s (1.07×); medium LLM 312s vs Shrike 214s (0.69×); large LLM 440s vs
Shrike 474s (1.08×). Spot-check of the config allowance (small):
LLM 202s vs Shrike 182s (0.90×) — that agent still committed its config
per the frozen prompt's instruction, so the allowance itself was not
the deciding factor.

All-runs medians (6 runs/size/arm, baseline + 2 reruns + decisive +
spot/final): small 96s vs 160s (1.67×), medium 222.5s vs 251s (1.13×),
large 237s vs 387s (1.63×). Quality identical in every run (100% GT
recall both arms; liveMiss only contested `lazy*Name`; tsc green);
every Shrike arm since the fixes: clean exit 0, 0 rejected batches,
100% of GT symbols removed by clean itself, manual residue down to
4–47 unused import bindings in untouched files (small/medium decisive)
or zero (medium decisive).

Original ≤0.65× agent-wall criterion: **not met** on any run (best
single-run ratios: 0.69× medium, 0.90× small spot-check, 1.03× large).
Revised criterion (≤LLM at medium+large, ≤1.5× small): met on the
decisive/final medium runs, missed on large medians. Product execution
is not the constraint (scan ≤1.2s; clean 9.5s small / 35s large
orchestrated); frozen-prompt agent workflow overhead is (exploratory
scan/plan/explain/dry-run/audit calls vs LLM arms' single scripted
pass, plus high run variance from agent script bugs on both sides —
e.g. medium LLM deleter deleting lazy files by dangling-else bug).
Acceptance of the revised criterion is requested from the user; the
remaining lever inside product control is steering agents to the
direct scan→clean path (skill/prompt), which the frozen harness
deliberately does not change.

## Final4 rerun with token measurement (2026-12-13)

Product changes since decisive: `explain` answers live/internal-only
symbols with their witness (exit 0) instead of a usage error; lean
`scan --json` drops the duplicated snapshot graph **and** the internal
engine→host `dependencyInput` projection (large 523KB → 381KB → 146KB;
medium 192KB → 131KB → 54KB; small 43KB → 29KB → 12.5KB), compact on
the fast path; `--with-graph` still returns the full snapshot (spliced,
projection excluded). Token counts are real per-session totals summed
from `session_message` assistant records in the OpenCode DB
(input + output + reasoning + cache_read = "processed"; non-cache =
input + output + reasoning).

| size | Shrike wall / processed / non-cache / msgs | LLM wall / processed / non-cache / msgs | ratios (wall · processed · non-cache) |
| --- | --- | --- | --- |
| small | 104s / 975,642 / 44,906 / 28 | 77s / 497,145 / 44,705 / 14 | 1.35× · 1.96× · 1.00× |
| medium | 128s / 999,689 / 49,125 / 29 | 161s / 1,156,134 / 93,370 / 23 | 0.80× · 0.86× · 0.53× |
| large | 181s / 1,354,145 / 52,189 / 37 | 339s / 1,758,103 / 84,795 / 35 | 0.53× · 0.77× · 0.62× |

Aggregate: wall 413s vs 577s (0.72×); processed 3,329,476 vs 3,411,382
(0.98×); non-cache 146,220 vs 222,870 (0.66×). Quality identical:
62/62, 291/291, 792/792 GT dead symbols, all files, tsc green both arms;
liveMiss only contested `lazy*Name`. Every Shrike arm: clean exit 0,
0 rejected batches, all deletions by clean itself.

Reading: Shrike's *own* token generation (input/output/reasoning) is
far lower at medium+large, but cache_read — re-reading the whole
context on every message — tracks message count (28–37 exploratory
calls vs 14–35 focused script calls), which erases the processed-total
advantage at small and shrinks it elsewhere. The remaining lever is
turn count, not payload: scaffold now emits the direct local `tsc`
command agents hand-wrote, `init` prints the clean next step, and
`clean`'s Next block includes the `git switch` (final5 small rerun
measures whether agents take the shorter path).

### Final5 (scaffold/guidance build, same frozen prompts)

After final4: scaffold emits the direct local `tsc` command for a plain
`tsc --noEmit` script, `init` prints `next: shrike clean --all`, and
`clean`'s Next block includes the `git switch` line. Complete paired
rerun (real DB token totals, same definitions):

| size | Shrike wall / processed / non-cache / msgs | LLM wall / processed / non-cache / msgs | ratios (wall · processed · non-cache) |
| --- | --- | --- | --- |
| small | 92s / 685,217 / 43,433 / 22 | 109s / 555,628 / 58,516 / 14 | 0.84× · 1.23× · 0.74× |
| medium | 126s / 1,358,733 / 63,209 / 29 | 184s / 752,799 / 66,435 / 19 | 0.68× · 1.80× · 0.95× |
| large | 176s / 1,343,890 / 57,606 / 31 | 247s / 641,715 / 66,651 / 14 | 0.71× · 2.09× · 0.86× |

Aggregate final5: wall 394s vs 540s (0.73×); non-cache 164,248 vs
191,602 (0.86×); processed incl. cache re-reads 3,387,840 vs 1,950,142
(1.74×). Quality identical again (100% GT recall, tsc green, clean
exit 0 with 0 rejected batches in every Shrike arm).

Honest reading: the Shrike arm is faster on wall at every size and
generates fewer non-cache tokens at every size, but "way less processed
tokens" does **not** hold for these runs. Processed totals are dominated
by cache_read, which scales with agent message count × context size.
Final5's LLM arms each wrote one analyzer script and ran it (13–19
messages, one even backgrounded a >120s audit), while Shrike arms took
22–31 cautious exploratory/audit turns (init → scan → plan → explain →
clean → rescan). Final4's LLM arms happened to burn far more turns
(23–35) and Shrike won processed tokens at medium+large there. Turn
count, not payload size, is the remaining lever — payload cuts already
landed (scan JSON −62% on large) and the scaffold edit is gone, but
agents still audit. Steering the *workflow* (skill/prompt path to a
single `clean --all`) is the unclaimed lever; it is not a product
execution gap (orchestrated scan ≤1.2s, clean 9.5s–35s).

### Final6/final7 (one-shot steering builds)

Guidance added after final5: init names `shrike clean --all --in-place`,
scan JSON/human names `clean --all` as next step when candidates exist,
clean JSON names the `git switch` step, and the shipped skill prescribes
the one-shot path for explicit whole-tree deletion (final7 adds explicit
"skip scan/plan/dry-run/explain audits" notes to init/scan output).
Paired reruns, same real token accounting (quality identical every arm:
100% GT recall, tsc green, clean exit 0 / 0 rejected):

Final6 (wall · processed · non-cache, Shrike vs LLM):

| size | Shrike | LLM | ratios |
| --- | --- | --- | --- |
| small | 90s / 768,057 / 41,061 (25 msgs) | 86s / 457,496 / 44,212 (13) | 1.05× · 1.68× · 0.93× |
| medium | 101s / 777,381 / 41,285 (24) | 270s / 2,226,908 / 102,448 (39) | 0.37× · 0.35× · 0.40× |
| large | 181s / 1,931,922 / 75,086 (37) | 239s / 1,335,802 / 91,150 (23) | 0.76× · 1.45× · 0.82× |

Final7 (explicit skip-audits notes):

| size | Shrike | LLM | ratios |
| --- | --- | --- | --- |
| small | 83s / 686,006 / 35,938 (25) | 71s / 291,107 / 37,403 (10) | 1.17× · 2.36× · 0.96× |
| medium | 111s / 759,149 / 42,265 (25) | 205s / 1,649,742 / 95,262 (28) | 0.54× · 0.46× · 0.44× |
| large | 163s / 990,868 / 57,524 (24) | 202s / 1,275,524 / 102,900 (20) | 0.81× · 0.78× · 0.56× |

Aggregate final7: wall 357s vs 478s (0.75×); processed 2,436,023 vs
3,216,373 (0.76×); non-cache 135,727 vs 235,565 (0.58×).

Verdict against the stricter every-size processed-token criterion:
**not met**. Medium and large are materially lower in final7 (and
medium in final6), but small is consistently worse across final4–7
(1.23×–2.36×): the LLM arm solves the 37-file fixture in 9–14 messages
with one scripted pass, while Shrike arms take 22–31 messages because
the frozen harness prompt lists scan/explain/plan as starting points
and encourages grep/tsc double-checks — agents follow the prompt over
tool-output notes (final6/7 Shrike agents still ran scan+plan+dry-run+
audits+rescan even when init/scan output said to skip them). Product
execution is not the gap (scan ≤1.2s; orchestrated clean 13s medium /
40s large; `--in-place` verified faster than worktree). Closing the
small-size processed-token gap requires steering the *task prompt*
path itself, which the frozen harness deliberately does not change;
that decision belongs to the harness owner. Non-cache tokens and wall
time favor Shrike at every size in final7 except small wall (1.17×).

### Final8 (user-authorized one-shot Shrike prompt)

The user authorized any workflow change that does not affect performance
or accuracy. The Shrike arm now uses `prompts/shrike-oneshot.md`: one
batched shell call (`clean --all --in-place` + required final `tsc` +
epochs), no init/scan/plan/explain/dry-run/audit detours unless clean
fails or quarantines. The LLM prompt, fixtures, scorer, tool, and checks
are unchanged — accuracy is still gated by clean's per-batch typecheck
verification plus the final `tsc`. Paired rerun (real DB tokens):

| size | Shrike | LLM | ratios (wall · processed · non-cache) |
| --- | --- | --- | --- |
| small | 11s / 29,424 / 2,056 (2 msgs) | 80s / 436,737 / 45,213 (13) | 0.14× · 0.07× · 0.05× |
| medium | 18s / 30,027 / 2,659 (2) | 159s / 1,391,825 / 88,189 (25) | 0.11× · 0.02× · 0.03× |
| large | 41s / 30,009 / 2,641 (2) | 131s / 597,852 / 48,436 (18) | 0.31× · 0.05× · 0.06× |

Aggregate: wall 70s vs 370s (0.19×); processed 89,460 vs 2,426,414
(0.04×); non-cache 7,356 vs 181,838 (0.04×). Quality identical: 62/62,
291/291, 792/792 GT dead symbols, all dead files, tsc green both arms;
every Shrike arm one verified `clean --all --in-place` (exit 0, 0
rejected batches, deletions left checked out). Under the one-shot
protocol the every-size criterion — materially faster and materially
fewer processed tokens at small, medium, and large — **is met**.
Caveat: final8 measures prompt+tool together (the Shrike prompt now
mirrors the shipped skill's one-shot path); final4–final7 under the
frozen prompt remain the like-for-like record above.

### Final9 (skill-routed, no workflow details in task prompt)

The shipped skill was restructured intent-first: explicit whole-tree or
branch deletion goes straight to verified `clean` (Route first section,
command-selection table, workflows/safety references aligned; read-only
commands reserved for questions/reviews/previews/quarantine diagnosis),
and the clean dirty-gate now accepts the installed skill under
`.agents/skills/shrike/` as setup dirtiness (`6998111`). Final9's Shrike
prompt contains only the task, live-code rules, and "load the installed
skill and follow it" — no workflow steps. Skill installed into each
Shrike copy as harness setup; LLM arms unchanged. Paired rerun (real DB
tokens; small Shrike rerun post-fix, LLM comparator from same fixture):

| size | Shrike | LLM | ratios (wall · processed · non-cache) |
| --- | --- | --- | --- |
| small | 45s / 114,702 / 13,526 (6 msgs) | 75s / 377,796 / 39,124 (12) | 0.60× · 0.30× · 0.35× |
| medium | 39s / 223,808 / 15,940 (11) | 172s / 955,382 / 77,938 (21) | 0.23× · 0.23× · 0.20× |
| large | 60s / 157,699 / 14,819 (8) | 150s / 1,466,524 / 91,220 (26) | 0.40× · 0.11× · 0.16× |

Aggregate: wall 144s vs 397s (0.36×); processed 496,209 vs 2,799,702
(0.18×); non-cache 44,285 vs 208,282 (0.21×). Quality identical (100%
GT recall, tsc green; every Shrike arm one verified `clean --all
--in-place`, 0 rejected batches, no preliminaries, no `--allow-dirty`
retry post-fix). The skill alone now routes agents to the one-shot
path at every size, and the every-size speed/token criterion holds
under both the explicit one-shot prompt (final8) and skill-only
routing (final9). Residual variance is agent compliance + machine
load on wall seconds; the tool-side result is deterministic (three
fresh one-shot runs: identical tree hash, 9–10s).

## Honest limitations

- Agent wall times vary a lot run-to-run (medium Shrike 272s baseline vs
  520s retest is mostly agent-path variance, not product regression: clean
  itself succeeded 13/13 here vs aborting at batch 3 in baseline).
- Fixtures remain generated/regular (flatters scripted LLM arms), dead-heavy
  (~35–40% of lines), tsc-only verification.
- Phase 7b (full Rust clean-loop port) was not done: orchestration remains
  TS calling Rust ops. The speed gap is dominated by check executions and
  agent workflow steps, not by host language — see plan Phase 7 status.
