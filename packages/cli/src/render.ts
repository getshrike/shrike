import { formatCount, writeHuman } from "./output.ts";
import { COMMAND_SPECS } from "./commands/spec.ts";
import { VERSION } from "./version.ts";
import type { DeltaReport, Plan } from "./cli-types.ts";

export function renderDelta(delta: DeltaReport): void {
  if (delta.incomparable) {
    writeHuman("Shrike: snapshots are incomparable; refusing to report a delta.");
    writeHuman(JSON.stringify(delta.incomparable, null, 2));
    return;
  }
  writeHuman(`Shrike delta: ${formatCount(delta.newlyDead.length, "newly dead symbol")} in ${formatCount(delta.newlyDeadFiles.length, "file")}`);
  for (const item of delta.newlyDead) {
    writeHuman(`  ${item.symbol}  -${item.estimatedLines} lines  [${item.file}]`);
  }
  for (const file of delta.newlyDeadFiles) writeHuman(`  ${file}  (file)`);
  writeHuman(`Cascade: ${delta.cascade.symbols} symbols, ${delta.cascade.files} files, ${delta.cascade.lines} lines`);
}

export function renderPlan(plan: Plan): void {
  writeHuman(`Plan ${plan.id}: ${plan.totals.symbols} symbols, ${plan.totals.files} files, ${plan.totals.lines} lines`);
  for (const batch of plan.batches) {
    writeHuman(`  ${batch.id}: ${batch.symbols.length} symbols, ${batch.files.length} files, ${batch.lines} lines`);
  }
  if (plan.blocked.length > 0) writeHuman(`Blocked: ${formatCount(plan.blocked.length, "item")}`);
}

export function printHelp(): void {
  writeHuman(`shrike ${VERSION} — the cleanup layer for AI-built TypeScript apps

Usage: shrike <command> [options]

Commands:
${COMMAND_SPECS.map(([name, summary]) => `  ${name.padEnd(18)} ${summary}`).join("\n")}

All read-only commands support --json. Exit codes: 0 clean, 1 findings,
2 usage, 3 verification failed, 4 could not run, 5 revert failed.`);
}

export function printCleanupHelp(): void {
  writeHuman(`shrike clean — verified dead-code cleanup

Usage:
  shrike clean [--base <ref>] [--build <path>] [--dry-run] [--json]
               [--in-place] [--allow-dirty] [--pr] [--tier <tier>]
  shrike clean --all [--dry-run] [--json] [--in-place] [--allow-dirty]
  shrike clean --deps [--dry-run] [--json] [--tier fast|standard|full]
                    [--build <path>] [--pr] [--tier <tier>]
  shrike clean --move-deps [--dry-run] [--json] [--tier fast|standard|full]
  shrike clean --members [--dry-run] [--json] [--tier <tier>]
  shrike clean --css [--dry-run] [--json] [--tier <tier>]
  shrike clean --flags [--dry-run] [--json] [--tier <tier>]
  shrike clean --with flags [--dry-run] [--json] [--tier <tier>]
  shrike clean --with env|i18n|config-keys|assets|surface [--dry-run] [--json]
  shrike clean --with dupes --merge-patch <file> [--dry-run] [--json]

Without --all, clean resolves a branch base and removes code that this branch
orphaned. With --all, clean plans every removable file and symbol in the
current tree. Both paths run project checks before and after, commit each
verified batch, and write a receipt. --all cannot be combined with --base.
--members, --css, --flags, --deps, --move-deps, and --with are current-state
actions; they require exact evidence and always verify in a worktree. Run one
action per invocation; each action has its own verifier path and receipt.
Global CSS and non-literal flags stay advisory. --with dupes verifies a merge
patch written by a human or agent; Shrike never invents a duplicate merge.

Exit codes: 0 clean, 1 findings (--dry-run), 2 usage,
3 verification failed, 4 could not run, 5 revert failed.`);
}

export function printInstallHelp(): void {
  writeHuman(`shrike install — agent skill and hook setup

Usage:
  shrike install [--dry-run] [--force] [--json]
                 [--target <target>]...
                 [--no-skill] [--no-hook] [--no-scripts] [--scripts]
                 [--claude] [--cursor] [--opencode]

Targets: agents, claude, cursor, opencode, codex, gemini, copilot.
With no target, Shrike detects repository markers and otherwise installs the
portable skill at .agents/skills/shrike/SKILL.md. The installer never runs
analysis, project scripts, or network requests.`);
}

export function printCiHelp(): void {
  writeHuman(`shrike ci install — GitHub Actions setup

Usage:
  shrike ci install [--gate] [--dry-run] [--force] [--json]
                    [--path <workflow-path>] [--base <ref>] [--max-items <n>]

Writes .github/workflows/shrike.yml. The default is advisory (fail-on: never)
with contents: read. --gate makes newly dead code blocking and adds
pull-requests: write for the PR comment. It never prunes or uses secrets.`);
}
