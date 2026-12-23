#!/usr/bin/env node
/**
 * Delete what Shrike calls dead, then see whether the project still works.
 *
 * `clean` keeps a deletion when the project's own checks pass. This gives it
 * only the weak checks, then runs the strong ones on the result. A failure is
 * either a false positive or a deletion the weak checks could not judge, and
 * nobody has to label anything to find it.
 *
 *   node benchmarks/oracle.mjs --repo <disposable checkout, installed> \
 *     --check typecheck="pnpm run typecheck" \
 *     --truth build="pnpm run build" --truth test="pnpm exec vitest run"
 *
 * It commits to the checkout and leaves it on the cleaned state.
 * Exit 0: every truth command still passes, or nothing was dead. 1: one broke. 3: it could not judge.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const ROOT = resolve(import.meta.dirname, "..");
const { values: flags } = parseArgs({
  options: {
    repo: { type: "string" },
    check: { type: "string", multiple: true },
    truth: { type: "string", multiple: true },
  },
});
if (!flags.repo || !flags.check?.length || !flags.truth?.length) {
  console.error("usage: oracle.mjs --repo <directory> --check <name>=<command> --truth <name>=<command>");
  process.exit(2);
}
const repo = resolve(flags.repo);
const command = (value) => {
  const at = value.indexOf("=");
  return { name: value.slice(0, at), command: value.slice(at + 1) };
};
const checks = flags.check.map(command);
const truths = flags.truth.map(command);

const git = (...args) => execFileSync("git", [
  "-C", repo, "-c", "user.name=oracle", "-c", "user.email=oracle@example.invalid", "-c", "commit.gpgsign=false", ...args,
], { encoding: "utf8", maxBuffer: 2 ** 28 });

function passes({ name, command: line }) {
  const result = spawnSync(line, { cwd: repo, shell: true, encoding: "utf8", maxBuffer: 2 ** 28, env: { ...process.env, CI: "1" } });
  console.error(`${result.status === 0 ? "pass" : "FAIL"} ${name}`);
  if (result.status !== 0) console.error(`${result.stdout}\n${result.stderr}`.trim().split("\n").slice(-60).join("\n"));
  return result.status === 0;
}

function finish(status, report) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(status);
}

const broken = truths.filter((truth) => !passes(truth)).map((truth) => truth.name);
if (broken.length > 0) finish(3, { outcome: "baseline-fails", broken });
// A build may rewrite tracked files; the comparison starts from the commit.
git("checkout", "--", ".");

const config = ["ts", "js", "mjs", "json"].map((extension) => join(repo, `shrike.config.${extension}`));
if (config.some((path) => existsSync(path))) finish(3, { outcome: "has-its-own-config" });
writeFileSync(config[3], `${JSON.stringify({ checks }, null, 2)}\n`);
git("add", "-f", "shrike.config.json");
git("commit", "-q", "--no-verify", "-m", "oracle: weak checks only");

const clean = spawnSync(process.execPath, [
  join(ROOT, "packages", "cli", "bin", "shrike.mjs"), "clean", "--all", "--json",
], { cwd: repo, encoding: "utf8", maxBuffer: 2 ** 28 });
let output;
try {
  output = JSON.parse(clean.stdout);
} catch {
  console.error(clean.stderr);
  finish(3, { outcome: "clean-failed", exitCode: clean.status });
}
// A rejected deletion is evidence too: a check that fails names a symbol that
// was not dead, or an edit that was not complete.
const rejected = (output.receipts ?? [])
  .flatMap((path) => JSON.parse(readFileSync(resolve(repo, path), "utf8")).rejected ?? []);

if (!output.branch || !output.verifiedSymbols) {
  console.error(clean.stderr);
  finish(output.outcome === "clean" ? 0 : 3, { outcome: "nothing-deleted", exitCode: clean.status, clean: output.outcome, error: output.error, rejectedBatches: output.rejectedBatches ?? 0, rejected });
}

const base = git("rev-parse", "HEAD").trim();
git("checkout", "-q", "--detach", output.branch);
const failed = truths.filter((truth) => !passes(truth)).map((truth) => truth.name);
finish(failed.length === 0 ? 0 : 1, {
  outcome: failed.length === 0 ? "still-works" : "broken",
  failed,
  deletedSymbols: output.verifiedSymbols,
  rejectedBatches: output.rejectedBatches,
  rejected,
  change: git("diff", "--shortstat", base).trim(),
  deletedFiles: git("diff", "--name-only", "--diff-filter=D", base).split("\n").filter(Boolean),
});
