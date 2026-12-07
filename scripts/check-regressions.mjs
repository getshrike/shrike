#!/usr/bin/env node
/**
 * Docs gate: every historical `fix:` commit on the current branch is named in
 * docs/bug-regressions.md.
 *
 * The regression matrix claims that no behavior fix is left without a test.
 * That claim is only auditable if the page actually names every fix, so this
 * check fails when a new `fix:` subject is missing. Scanning `HEAD` rather
 * than every ref keeps the gate deterministic: an unrelated branch's fix does
 * not fail this branch's CI, and it is checked when that branch merges. It
 * skips a shallow clone, where the full history is not present by design.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const git = (...args) =>
  spawnSync("git", args, { cwd: root, encoding: "utf8" });

const workTree = git("rev-parse", "--is-inside-work-tree");
if (workTree.status !== 0) {
  console.log("SKIP regressions: not a Git work tree");
  process.exit(0);
}
const shallow = git("rev-parse", "--is-shallow-repository");
if (shallow.status === 0 && shallow.stdout.trim() === "true") {
  console.log("SKIP regressions: shallow clone does not contain full history");
  process.exit(0);
}

const log = git("log", "HEAD", "--format=%H%x09%s", "--grep=^fix");
if (log.status !== 0) {
  console.error(`FAIL regressions: git log exited ${log.status}: ${log.stderr.trim()}`);
  process.exit(1);
}
const page = readFileSync(join(root, "docs", "bug-regressions.md"), "utf8");
// The page uses short hashes. Match any documented token that is a prefix of
// the full object id so the gate does not break when Git widens abbreviations.
const documented = new Set(page.match(/\b[0-9a-f]{7,40}\b/g) ?? []);

const missing = [];
let fixCommits = 0;
for (const line of log.stdout.split("\n")) {
  if (!line.trim()) continue;
  const tab = line.indexOf("\t");
  const hash = tab === -1 ? line.trim() : line.slice(0, tab);
  const subject = tab === -1 ? "" : line.slice(tab + 1);
  fixCommits += 1;
  const named = [...documented].some((short) => hash.startsWith(short));
  if (!named) missing.push(`${hash.slice(0, 7)} ${subject}`);
}

if (missing.length) {
  for (const item of missing) {
    console.error(`FAIL regressions: ${item} is not named in docs/bug-regressions.md`);
  }
  process.exit(1);
}
console.log(`OK: ${fixCommits} fix commits, 0 unaccounted`);
