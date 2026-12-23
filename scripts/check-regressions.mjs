#!/usr/bin/env node
/**
 * Docs gate: every historical `fix:` commit on the current branch is named in
 * docs/bug-regressions.md, and every matrix row carries an executable evidence
 * class. `n/a` is rejected: a fix either has a check or it does not belong in
 * the matrix.
 *
 * A row names a fix by commit hash or by its exact commit subject. The subject
 * form lets one squash-merged commit carry both the fix and its row: the final
 * hash does not exist yet when the row is written, but the subject does. A
 * trailing ` (#123)` that GitHub appends on squash is ignored.
 *
 * Scanning `HEAD` rather than every ref keeps the gate deterministic: an
 * unrelated branch's fix does not fail this branch's CI, and it is checked when
 * that branch merges. It skips a shallow clone, where the full history is not
 * present by design.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const EVIDENCE_CLASSES = new Set([
  "property",
  "regression",
  "bounded proof",
  "integration",
]);

const SUBJECT = /`(fix(?:\([^`)]*\))?!?: [^`]+)`/g;

/** A commit subject without the pull request suffix added by a squash merge. */
export function plainSubject(subject) {
  return subject.replace(/ \(#\d+\)$/, "").trim();
}

/** Parse the fix/behavior/evidence/class rows of the regression matrix. */
export function parseRows(page) {
  const rows = [];
  const lines = page.split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith("| `")) continue;
    const cells = line.slice(1, -1).split("|").map((cell) => cell.trim());
    if (cells.length !== 4) {
      rows.push({ line: index + 1, malformed: `expected 4 cells, found ${cells.length}` });
      continue;
    }
    const [fixCell, behavior, evidence, classCell] = cells;
    rows.push({
      line: index + 1,
      fixes: [...fixCell.matchAll(/`([0-9a-f]{7,40})`/g)].map((match) => match[1]),
      subjects: [...fixCell.matchAll(SUBJECT)].map((match) => plainSubject(match[1])),
      behavior,
      evidence,
      classes: classCell.split("+").map((name) => name.trim()).filter(Boolean),
      classCell,
    });
  }
  return rows;
}

/** Return every reason the matrix rows are not auditable evidence. */
export function auditRows(rows) {
  const problems = [];
  for (const row of rows) {
    const where = `line ${row.line}`;
    if (row.malformed) {
      problems.push(`${where}: ${row.malformed}`);
      continue;
    }
    if (row.fixes.length + row.subjects.length === 0) problems.push(`${where}: no fix commit token`);
    if (row.evidence.length === 0) problems.push(`${where}: empty evidence cell`);
    if (/no automated assertion|visual check/i.test(row.evidence)) {
      problems.push(`${where}: evidence is manual: ${row.evidence}`);
    }
    if (row.classes.length === 0) {
      problems.push(`${where}: empty evidence class`);
    }
    for (const name of row.classes) {
      if (name === "n/a") {
        problems.push(`${where}: n/a is not accepted; add an executable check`);
      } else if (!EVIDENCE_CLASSES.has(name)) {
        problems.push(`${where}: unknown evidence class ${JSON.stringify(name)}`);
      }
    }
  }
  return problems;
}

/** Fix commits that no matrix row names. */
export function missingFixes(commits, rows) {
  const documented = rows.flatMap((row) => row.fixes ?? []);
  const subjects = new Set(rows.flatMap((row) => row.subjects ?? []));
  return commits.filter(
    (commit) =>
      !documented.some((short) => commit.hash.startsWith(short)) &&
      !subjects.has(plainSubject(commit.subject)),
  );
}

function main() {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });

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
  const commits = log.stdout
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      const tab = line.indexOf("\t");
      return {
        hash: tab === -1 ? line.trim() : line.slice(0, tab),
        subject: tab === -1 ? "" : line.slice(tab + 1),
      };
    });

  const page = readFileSync(join(root, "docs", "bug-regressions.md"), "utf8");
  const rows = parseRows(page);
  const problems = auditRows(rows);
  for (const commit of missingFixes(commits, rows)) {
    problems.push(`${commit.hash.slice(0, 7)} ${commit.subject} is not named in a matrix row`);
  }

  if (problems.length) {
    for (const problem of problems) {
      console.error(`FAIL regressions: ${problem}`);
    }
    process.exit(1);
  }
  console.log(
    `OK: ${commits.length} fix commits, ${rows.length} matrix rows, 0 unaccounted, 0 n/a`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
