import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";

import { resolveCli } from "./cli.ts";
import { headRef, repositoryName, writeOutput, writeSummary } from "./inputs.ts";

/** Upload SARIF to the code-scanning API when a token is available. */
async function uploadSarif(token: string, sarifJson: string): Promise<boolean> {
  const repository = repositoryName();
  const commitSha = process.env.GITHUB_SHA ?? "";
  if (!repository || !commitSha) return false;
  try {
    const response = await fetch(`https://api.github.com/repos/${repository}/code-scanning/sarifs`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
      },
      body: JSON.stringify({
        commit_sha: commitSha,
        ref: headRef(),
        sarif: gzipSync(Buffer.from(sarifJson, "utf8")).toString("base64"),
      }),
    });
    if (response.status < 200 || response.status >= 300) {
      process.stderr.write(`shrike: SARIF upload failed (HTTP ${response.status})\n`);
      return false;
    }
    return true;
  } catch (error) {
    process.stderr.write(
      `shrike: SARIF upload failed (${error instanceof Error ? error.message : String(error)})\n`,
    );
    return false;
  }
}

/**
 * Report mode: run the CLI's SARIF report over the checked-out tree so
 * findings land in the Security tab and PR annotations. Read-only aside from
 * the optional code-scanning upload (needs `security-events: write`).
 */
export async function runReport(
  root: string,
  base: string,
  configuredBase: string,
  failOn: string,
  token: string,
): Promise<number> {
  const sarifPath = join(root, ".shrike", "report.sarif");
  mkdirSync(dirname(sarifPath), { recursive: true });
  const cli = resolveCli(root);
  const args = [...cli.args, "report", "--format", "sarif"];
  if (configuredBase) args.push("--base", base);
  const result = spawnSync(cli.command, args, { cwd: root, encoding: "utf8" });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (result.error) process.stderr.write(`shrike: failed to run ${cli.command}: ${result.error.message}\n`);
  if (stderr.trim()) process.stderr.write(stderr);

  let count = 0;
  try {
    const sarif = JSON.parse(stdout) as { runs?: { results?: unknown[] }[] };
    count = sarif.runs?.[0]?.results?.length ?? 0;
  } catch {
    writeSummary(`## Shrike report\n\nReport did not produce SARIF (exit ${String(result.status)}).\n`);
    rmSync(sarifPath, { force: true });
    writeOutput("count", "0");
    writeOutput("sarif-path", "");
    return result.status !== null && result.status > 1 ? result.status : 4;
  }

  writeFileSync(sarifPath, stdout);
  const uploaded = token ? await uploadSarif(token, stdout) : false;
  writeSummary(
    `## Shrike report\n\n**${count}** finding(s) in SARIF report` +
      `${uploaded ? " (uploaded to code scanning)" : ""}. Artifact: \`.shrike/report.sarif\`.\n`,
  );
  writeOutput("count", String(count));
  if (existsSync(sarifPath)) writeOutput("sarif-path", sarifPath);
  if (result.status !== null && result.status > 1) return result.status;
  if (failOn === "newly-dead" && count > 0) return 1;
  return 0;
}
