#!/usr/bin/env node
/**
 * Invariant catalog audit.
 *
 * Every invariant row must carry exactly one status:
 *   - proved: a generated-input property, bounded proof, corpus, or state model
 *   - counterexample-backed: a regression derived from a concrete failure
 *   - out of scope: named in Known gaps with the reason it is not modeled
 *
 * The gate also requires unique, contiguous family numbering, so a new family
 * cannot be half-enumerated without failing.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const STATUSES = new Set(["proved", "counterexample-backed", "out of scope"]);
export const FAMILIES = ["S", "D", "R", "F", "Δ", "E", "P", "A", "M", "H"];

const PROVED = /propert(?:y|ies)|bounded proof|corpus|state sequence|metamorphic/i;
const COUNTEREXAMPLE = /regression|counterexample/i;

export function parseInvariantRows(doc) {
  const rows = [];
  const lines = doc.split("\n");
  for (const [index, line] of lines.entries()) {
    const match = line.match(/^\| ((?:[A-Z]|Δ)\d+) \|/);
    if (!match) continue;
    rows.push({
      line: index + 1,
      id: match[1],
      cells: line.slice(1, -1).split("|").map((cell) => cell.trim()),
    });
  }
  return rows;
}

export function auditInvariants(doc) {
  const rows = parseInvariantRows(doc);
  const problems = [];
  const seen = new Set();
  const knownGaps = doc.split(/^## Known gaps/m)[1] ?? "";

  for (const row of rows) {
    const where = `line ${row.line} (${row.id})`;
    if (row.cells.length !== 5) {
      problems.push(
        `${where}: expected 5 cells (ID, invariant, enforcement, status, evidence), found ${row.cells.length}`,
      );
      continue;
    }
    const [id, statement, enforcement, status, evidence] = row.cells;
    if (seen.has(id)) problems.push(`${where}: duplicate id`);
    seen.add(id);

    const family = id.startsWith("Δ") ? "Δ" : id[0];
    if (!FAMILIES.includes(family)) {
      problems.push(`${where}: unknown invariant family ${JSON.stringify(family)}`);
    }
    if (!statement) problems.push(`${where}: empty invariant statement`);
    if (!enforcement) problems.push(`${where}: empty enforcement site`);
    if (!evidence) problems.push(`${where}: empty evidence`);

    if (!STATUSES.has(status)) {
      problems.push(
        `${where}: status must be one of ${[...STATUSES].join(", ")}, got ${JSON.stringify(status)}`,
      );
      continue;
    }
    if (status === "proved" && !PROVED.test(evidence)) {
      problems.push(`${where}: proved row has no property, bounded proof, corpus, or state evidence`);
    }
    if (status === "counterexample-backed" && !COUNTEREXAMPLE.test(evidence)) {
      problems.push(`${where}: counterexample-backed row has no regression or counterexample evidence`);
    }
    if (status === "out of scope" && !knownGaps.includes(`\`${id}\``)) {
      problems.push(`${where}: out-of-scope row must be named in Known gaps with a reason`);
    }
  }

  for (const family of FAMILIES) {
    const numbers = rows
      .filter((row) => (family === "Δ" ? row.id.startsWith("Δ") : row.id.startsWith(family)))
      .map((row) => Number(row.id.replace(family, "")))
      .sort((left, right) => left - right);
    const expected = numbers.map((_, index) => index + 1);
    if (numbers.join(",") !== expected.join(",")) {
      problems.push(
        `family ${family}: invariant ids must number contiguously from ${family}1, got ${numbers.map((number) => `${family}${number}`).join(", ")}`,
      );
    }
  }

  return { rows, problems };
}

function main() {
  const { values } = parseArgs({ options: { root: { type: "string" } } });
  const root = resolve(
    values.root ?? fileURLToPath(new URL("..", import.meta.url)),
  );
  const path = resolve(root, "docs", "invariants.md");
  const doc = readFileSync(path, "utf8");
  const { rows, problems } = auditInvariants(doc);
  if (problems.length) {
    for (const problem of problems) {
      console.error(`FAIL invariants: ${problem}`);
    }
    process.exit(1);
  }
  const counts = new Map([...STATUSES].map((status) => [status, 0]));
  for (const row of rows) counts.set(row.cells[3], counts.get(row.cells[3]) + 1);
  console.log(
    `OK: ${rows.length} invariant rows (${[...counts].map(([status, count]) => `${count} ${status}`).join(", ")}); families ${FAMILIES.join(", ")} contiguous`,
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
