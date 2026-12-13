# Frozen re-test harness (Phase 0 of the faster plan)

Frozen 2026-12-12. Do not edit fixtures, prompts, or scorer after this commit;
any change invalidates comparison with the baseline. Originals lived in
`/tmp/opencode/shrike-eval/`; this copy is the durable one.

Baseline (2026-12-12, pre-plan build `shrike 1.7.0`):

| size | files / LOC / dead syms | LLM-only | with-Shrike | `scan --json` |
| --- | --- | --- | --- | --- |
| small | 37 / 579 / 62 | 75s, 11 calls, 62/62 | 178s, ~35 calls, 62/62 | 0.37s, 100% recall |
| medium | 169 / 2,817 / 291 | 163s, 16 calls, 291/291 | 272s, ~40 calls, 291/291 | 0.70s, 100% recall |
| large | 512 / 8,390 / 792 | 234s, ~22 calls, 792/792 | 430s as-run*, 792/792 | 1.18s, 100% recall |

\* includes ~300s of agent wrong-root clean; valid large clean alone:
96.5s → 160/792 applied → abort (exit 4).

## Regenerate fixtures (identical seeds)

```bash
python3 .plan/harness/gen.py /tmp/opencode/shrike-eval/projects
# gen.py also (re)creates *-shrike / *-llm copies after the Phase-9 runner
# duplicates them; see score-all.sh usage. Ground truth must be moved out of
# agent copies into manifests/ before agents run (never inside agent dirs).
```

## Run an arm

Substitute `{{DIR}}`, `{{SIZE}}`, `{{NFILES}}` (small 37, medium 170, large 510)
in `prompts/shrike.md` or `prompts/llm.md`, give to a fresh general subagent
with that exact text. Pairs run in parallel. Agents self-report
start/end `date +%s` epochs and tool-call counts.

## Score a finished copy

```bash
/tmp/opencode/shrike-eval/score-all.sh <size>-<arm>   # or .plan/harness/score-all.sh
# score.py <project> <manifest>: dead recall, dead files, live symbols
# missing, traps broken, tsc pass — mechanical, vs manifests/<size>.json
```

Live-symbol misses in the baseline are all contested `lazy*Name` exports
(unused members of dynamic-import modules); see the plan's Results notes.

## Amendment (2026-12-13, user-authorized): one-shot Shrike prompt

`prompts/shrike-oneshot.md` is the post-final7 Shrike-arm prompt: it uses
the shipped skill's one-shot path (`clean --all --in-place`, auto-scaffolded
config, verified batches left checked out) and forbids scan/plan/explain/
dry-run/audit detours unless clean fails or quarantines. The frozen
`prompts/shrike.md` and the LLM-only prompt are unchanged; baseline and
final4–final7 comparisons remain under the frozen prompt. The one-shot
prompt does not change the tool, its checks, or scoring — accuracy is
still gated by clean's per-batch verification plus the final `tsc`.
