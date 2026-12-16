import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { commentOnPullRequest } from "./comment.ts";
import { resolveCli } from "./cli.ts";
import { writeOutput, writeSummary } from "./inputs.ts";

export async function runDelta(
  root: string,
  base: string,
  maxItems: number,
  failOn: string,
  token: string,
): Promise<number> {
  const jsonPath = join(root, ".shrike", "action-delta.json");
  mkdirSync(dirname(jsonPath), { recursive: true });
  const cli = resolveCli(root);
  const result = spawnSync(
    cli.command,
    [...cli.args, "delta", "--base", base, "--json", "--allow-dirty", "--fail-on", "never"],
    { cwd: root, encoding: "utf8" },
  );
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (result.error) process.stderr.write(`shrike: failed to run ${cli.command}: ${result.error.message}\n`);
  if (stderr.trim()) process.stderr.write(stderr);

  let summary = "## Shrike orphan delta\n\n";
  let count = 0;
  let fileCount = 0;
  let delta: {
    newlyDead?: { symbol: string; file: string; estimatedLines: number }[];
    newlyDeadFiles?: string[];
    incomparable?: { reason?: string } | null;
  };
  try {
    delta = JSON.parse(stdout) as typeof delta;
  } catch {
    summary += `Delta did not produce JSON (exit ${String(result.status)}).\n`;
    rmSync(jsonPath, { force: true });
    writeSummary(summary);
    writeOutput("count", "0");
    writeOutput("files", "0");
    writeOutput("delta-path", "");
    return result.status !== null && result.status > 1 ? result.status : 4;
  }

  // `count` is newly dead symbols. Files are reported separately — counting
  // both made one orphaned symbol in one orphaned file read as 2 items.
  count = delta.newlyDead?.length ?? 0;
  fileCount = delta.newlyDeadFiles?.length ?? 0;
  if (delta.incomparable) {
    const reason = delta.incomparable.reason ?? "snapshots are not comparable";
    summary += `**Incomparable snapshots** — no deletion claim made (${reason}).\n`;
    process.stderr.write(`::warning title=Shrike delta incomparable::${reason}\n`);
  } else if (count === 0) summary += "No newly dead code.\n";
  else {
    summary += `**${count}** newly dead symbol(s)`;
    summary += fileCount > 0 ? ` in ${fileCount} newly dead file(s).\n` : ".\n";
    summary += `\n| Symbol | File | Lines |\n|---|---|---|\n`;
    for (const item of delta.newlyDead ?? []) {
      summary += `| \`${item.symbol}\` | \`${item.file}\` | ${item.estimatedLines} |\n`;
    }
    for (const file of delta.newlyDeadFiles ?? []) summary += `| (file) | \`${file}\` | — |\n`;
  }

  // Replace the artifact on every run; appending would corrupt the JSON on a
  // rerun. A failed invocation removes any stale artifact rather than exposing
  // an old delta as current evidence.
  if (stdout.trim()) writeFileSync(jsonPath, stdout);
  else rmSync(jsonPath, { force: true });
  writeSummary(summary);
  writeOutput("count", String(count));
  writeOutput("files", String(fileCount));
  if (existsSync(jsonPath)) writeOutput("delta-path", jsonPath);
  if (result.status !== null && result.status > 1) return result.status;

  // Stick the findings on the PR only in gate mode, when the workflow has
  // opted into the write permission and supplied a token. Best-effort.
  if (failOn === "newly-dead" && token) {
    await commentOnPullRequest(token, summary);
  }

  // Incomparable means "unknown", not "clean". Gate mode must not render a
  // green check for a comparison that never happened.
  if (delta.incomparable && failOn === "newly-dead") return 1;
  if (maxItems > 0 && count > maxItems) return 1;
  if (failOn === "newly-dead" && count > 0) return 1;
  return 0;
}
