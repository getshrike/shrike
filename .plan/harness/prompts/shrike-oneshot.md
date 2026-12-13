TASK: Delete dead code in the TypeScript project at {{DIR}}

GOAL: Remove as much dead code as possible (unused exports, unused files, code referenced only by dead code) while the project still typechecks. Final verification MUST pass: from the project directory, `node node_modules/typescript/bin/tsc --noEmit` exits 0. Leave the deletions present in the project directory's final checkout. Do not create your own commits except ones the tool creates (committing a tool config file the tool requires is allowed, but the one-shot path below needs none).

LIVE CODE — MUST NOT DELETE:
- Anything exported (directly or via re-export) from src/index.ts — that is the public API barrel.
- src/main.ts (package entry via package.json "exports").
- Symbols used only by *.test.ts files (they import 'node:test').
- Modules reached via dynamic import(...) calls (e.g. `await import('./lazy000.js')`).
- Names that merely appear in comments or string literals are NOT live for that reason — those symbols may well be dead.

YOU MAY USE SHRIKE (this is the "with Shrike" arm of an evaluation):
- Binary: `node /home/mark/code/projects/shrike/packages/cli/bin/shrike.mjs` — there is no `shrike` on PATH.
- Shrike is deterministic and its `clean` is verified: every batch is typechecked against a baseline, rejected batches are quarantined, and receipts are written. Use the one-shot path; do not re-audit its result by hand.

ONE-SHOT PATH (use exactly this unless clean fails or quarantines a batch):
1. In a single shell call in the project directory, capture the start epoch, run the verified cleanup in place, run the required final typecheck, capture the end epoch, and print all of them, e.g.:
   `start=$(date +%s); node /home/mark/code/projects/shrike/packages/cli/bin/shrike.mjs clean --all --in-place; echo clean-exit=$?; node node_modules/typescript/bin/tsc --noEmit; echo tsc-exit=$?; end=$(date +%s); echo start=$start end=$end`
   `clean --all --in-place` auto-scaffolds `shrike.config.ts` when missing (discovered checks included), accepts the uncommitted config, commits verified batches on a cleanup branch checked out in this tree, and leaves the deletions present in the final checkout.
2. Do NOT run `init`, `scan`, `plan`, `explain`, dry-runs, grep audits, re-scans, or stricter typechecks before or after a successful verified clean. If clean exits 0 with outcome `verified` and the final tsc exits 0, you are done — report from that one call's output.
3. Only if clean exits non-zero or reports rejected/quarantined batches: then use targeted `explain`/`scan` on the involved symbols, report the blockers, and only manually delete code that scan/explain proves dead (document why); finish with the required tsc.

CONSTRAINTS:
- Work only inside {{DIR}}. Do not read anything in /tmp/opencode/shrike-eval/manifests/ or other project copies (ground truth for scoring is there).
- Be efficient: this project has ~{{NFILES}} files. Prefer the single batched shell call above over reading files individually or narrating between steps.

REPORT (your final message must include):
1. Start and end epoch seconds.
2. Approximate number of tool calls / shell commands you ran.
3. What you removed: counts of files deleted, symbols/exports removed, approx lines removed.
4. Which commands (Shrike and/or manual) did the work, and anything that failed or surprised you (rejected batches, config friction, false positives you overrode).
5. Dead code you knowingly left behind, and why.
6. Final typecheck result (exit code).
