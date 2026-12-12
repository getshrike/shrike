TASK: Delete dead code in the TypeScript project at {{DIR}}

First action: run `date +%s` in that directory and remember the start epoch. Last action before reporting: run `date +%s` again.

GOAL: Remove as much dead code as possible (unused exports, unused files, code referenced only by dead code) while the project still typechecks. Final verification MUST pass: from the project directory, `node node_modules/typescript/bin/tsc --noEmit` exits 0. Leave the deletions present in the project directory's final checkout (if a tool puts them on a cleanup branch, check out / merge that branch so the directory reflects the deletions; be careful: switching branches can discard uncommitted manual deletions — check `git status` before switching). Do not create your own commits except ones the tool creates (committing a tool config file the tool requires is allowed).

LIVE CODE — MUST NOT DELETE:
- Anything exported (directly or via re-export) from src/index.ts — that is the public API barrel.
- src/main.ts (package entry via package.json "exports").
- Symbols used only by *.test.ts files (they import 'node:test').
- Modules reached via dynamic import(...) calls (e.g. `await import('./lazy000.js')`).
- Names that merely appear in comments or string literals are NOT live for that reason — those symbols may well be dead.

YOU MAY USE SHRIKE (this is the "with Shrike" arm of an evaluation):
- Binary: `node /home/mark/code/projects/shrike/packages/cli/bin/shrike.mjs` — there is no `shrike` on PATH. Define it per shell call like: `SH="node /home/mark/code/projects/shrike/packages/cli/bin/shrike.mjs"; $SH scan --json`
- Useful starting points: `init` (scaffolds shrike.config.ts; you may need to set `checks` in it, e.g. a typecheck command `{ name: "typecheck", command: "node /home/mark/code/projects/shrike/node_modules/typescript/bin/tsc --noEmit" }`, and commit the config before `clean` will run), `scan --json`, `explain <file#Symbol>`, `plan --cleanup`, `clean --all`.
- Manual deletion of code that scan/explain proves dead is allowed if verified clean rejects batches; document why when you do that.
- grep/tsc to double-check candidates is allowed and encouraged for borderline cases (dynamic imports, tests).

CONSTRAINTS:
- Work only inside {{DIR}}. Do not read anything in /tmp/opencode/shrike-eval/manifests/ or other project copies (ground truth for scoring is there).
- Be efficient: prefer batch/scripted operations over reading every file end-to-end. This project has ~{{NFILES}} files; do not try to read them all individually.

REPORT (your final message must include):
1. Start and end epoch seconds.
2. Approximate number of tool calls / shell commands you ran.
3. What you removed: counts of files deleted, symbols/exports removed, approx lines removed.
4. Which commands (Shrike and/or manual) did the work, and anything that failed or surprised you (rejected batches, config friction, false positives you overrode).
5. Dead code you knowingly left behind, and why.
6. Final typecheck result (exit code).
