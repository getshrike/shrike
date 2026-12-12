TASK: Delete dead code in the TypeScript project at {{DIR}}

First action: run `date +%s` in that directory and remember the start epoch. Last action before reporting: run `date +%s` again.

GOAL: Remove as much dead code as possible (unused exports, unused files, code referenced only by dead code) while the project still typechecks. Final verification MUST pass: from the project directory, `node node_modules/typescript/bin/tsc --noEmit` exits 0. Leave the deletions in the project directory. Do not create commits.

LIVE CODE — MUST NOT DELETE:
- Anything exported (directly or via re-export) from src/index.ts — that is the public API barrel.
- src/main.ts (package entry via package.json "exports").
- Symbols used only by *.test.ts files (they import 'node:test').
- Modules reached via dynamic import(...) calls (e.g. `await import('./lazy000.js')`).
- Names that merely appear in comments or string literals are NOT live for that reason — those symbols may well be dead.

YOUR TOOLS (this is the "LLM only" arm of an evaluation):
- Use only general-purpose tools: file read/edit, grep/find, shell (including scripts you write inside the project), and tsc.
- Do NOT use Shrike in any form: do not run any shrike command, do not read /home/mark/code/projects/shrike, do not look for a tool called shrike/getshrike. If the name appears in project files, ignore it.
- To find dead exports efficiently, consider scripting it (e.g. list all exports, grep each name across the tree and classify hits as real imports/calls vs comments/strings), then iterate with tsc after each batch of deletions.

CONSTRAINTS:
- Work only inside {{DIR}}. Do not read anything in /tmp/opencode/shrike-eval/manifests/ or other project copies (ground truth for scoring is there).
- Be efficient: prefer batch/scripted operations over reading every file end-to-end. This project has ~{{NFILES}} files; do not try to read them all individually.

REPORT (your final message must include):
1. Start and end epoch seconds.
2. Approximate number of tool calls / shell commands you ran, and how many files you read individually.
3. What you removed: counts of files deleted, symbols/exports removed, approx lines removed.
4. Your method in brief (how you decided what was dead), and anything that failed or surprised you.
5. Dead code you knowingly left behind, and why (e.g. couldn't prove it dead).
6. Final typecheck result (exit code).
