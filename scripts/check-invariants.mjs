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
 * cannot be half-enumerated without failing. Every text evidence token must
 * appear in non-doc source and every cited source path must exist, so a renamed
 * test or moved module cannot leave stale evidence.
 * Finally, every Cargo/pnpm workspace member must be named by a row or listed
 * in Coverage exclusions.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const STATUSES = new Set(["proved", "counterexample-backed", "out of scope"]);
export const FAMILIES = ["S", "D", "R", "F", "Δ", "E", "P", "A", "M", "O", "H"];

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

const EVIDENCE_EXTENSIONS = new Set([
  ".rs",
  ".ts",
  ".mjs",
  ".js",
  ".json",
  ".toml",
  ".yaml",
  ".yml",
]);
const EVIDENCE_SKIP = new Set(["target", "node_modules", ".git", ".shrike", "dist", ".next", "docs"]);

const STATUS_TEXT = new Set(["proved", "counterexample-backed", "out of scope"]);
const SOURCE_PATH = /^(?:crates|packages|scripts|schemas|benchmarks)\//;

/** Text evidence tokens: test names, fields, and concepts rather than paths. */
export function evidenceTokens(doc) {
  const tokens = new Set();
  for (const row of parseInvariantRows(doc)) {
    if (row.cells.length !== 5) continue;
    for (const match of row.cells[4].matchAll(/`([^`]+)`/g)) {
      const token = match[1];
      if (STATUS_TEXT.has(token) || token.includes("/") || /\.[a-z0-9]+$/i.test(token)) continue;
      tokens.add(token);
    }
  }
  return [...tokens].sort();
}

/** Cited source paths, with any `::item` suffix removed. */
export function evidencePaths(doc) {
  const paths = new Set();
  for (const row of parseInvariantRows(doc)) {
    if (row.cells.length !== 5) continue;
    for (const match of row.cells[4].matchAll(/`([^`]+)`/g)) {
      const path = match[1].split("::")[0];
      if (SOURCE_PATH.test(path)) paths.add(path);
    }
  }
  return [...paths].sort();
}

function evidenceSource(root) {
  const parts = [];
  const walk = (relative) => {
    let entries;
    try {
      entries = readdirSync(join(root, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (EVIDENCE_SKIP.has(entry.name)) continue;
        walk(path);
      } else if (entry.isFile() && EVIDENCE_EXTENSIONS.has(extname(entry.name))) {
        try {
          parts.push(readFileSync(join(root, path), "utf8"));
        } catch {
          // An unreadable file cannot certify evidence; the token stays missing.
        }
      }
    }
  };
  walk("");
  return parts.join("\n");
}

/** Every evidence token and source path must still exist. */
export function auditEvidence(doc, root) {
  const source = evidenceSource(root);
  const problems = [];
  for (const token of evidenceTokens(doc)) {
    if (!source.includes(token)) {
      problems.push(`evidence token \`${token}\` is not present in non-doc source`);
    }
  }
  for (const path of evidencePaths(doc)) {
    if (!existsSync(join(root, path))) {
      problems.push(`evidence path \`${path}\` does not exist`);
    }
  }
  return problems;
}

/** Expand one workspace pattern such as `crates/*` into existing directories. */
function expandPattern(root, pattern) {
  let candidates = [""];
  for (const part of pattern.split("/")) {
    const next = [];
    for (const prefix of candidates) {
      if (part === "*") {
        const directory = join(root, prefix);
        if (!existsSync(directory)) continue;
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          if (entry.isDirectory()) next.push(prefix ? `${prefix}/${entry.name}` : entry.name);
        }
      } else {
        next.push(prefix ? `${prefix}/${part}` : part);
      }
    }
    candidates = next;
  }
  return candidates;
}

/** Enumerate the members declared by Cargo.toml and pnpm-workspace.yaml. */
export function loadWorkspaceMembers(root) {
  const members = new Set();

  const cargo = readFileSync(join(root, "Cargo.toml"), "utf8");
  const cargoMembers = cargo.match(/^\s*members\s*=\s*\[([\s\S]*?)\]/m);
  if (cargoMembers === null) {
    throw new Error("Cargo.toml has no workspace members array");
  }
  for (const match of cargoMembers[1].matchAll(/"([^"]+)"/g)) {
    for (const path of expandPattern(root, match[1])) {
      if (existsSync(join(root, path, "Cargo.toml"))) members.add(path);
    }
  }

  const workspace = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
  let inPackages = false;
  for (const line of workspace.split("\n")) {
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    if (/^[A-Za-z_][\w-]*:/.test(line)) {
      inPackages = false;
      continue;
    }
    const match = line.match(/^\s*-\s*["']?([^"']+?)["']?\s*$/);
    if (match === null) continue;
    for (const path of expandPattern(root, match[1])) {
      if (existsSync(join(root, path, "package.json"))) members.add(path);
    }
  }

  return [...members].sort();
}

/** Parse the `## Coverage exclusions` table into member patterns and reasons. */
export function parseCoverageExclusions(doc) {
  const section = doc.split(/^## Coverage exclusions\s*$/m)[1];
  if (section === undefined) return [];
  const body = section.split(/^## /m)[0];
  const exclusions = [];
  for (const [index, line] of body.split("\n").entries()) {
    if (!line.startsWith("| `")) continue;
    const cells = line.slice(1, -1).split("|").map((cell) => cell.trim());
    exclusions.push({
      line: index + 1,
      members: [...cells[0].matchAll(/`([^`]+)`/g)].map((match) => match[1]),
      reason: cells[1] ?? "",
    });
  }
  return exclusions;
}

function escapePattern(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function patternMatches(member, pattern) {
  if (!pattern.includes("*")) return member === pattern;
  const regex = new RegExp(
    `^${pattern.split("*").map(escapePattern).join("[^/]+")}$`,
  );
  return regex.test(member);
}

/**
 * Every workspace member must be named in an invariant row or listed in
 * Coverage exclusions. An exclusion that names no member, has no reason, or
 * contradicts a referenced member is an error, so the list cannot rot.
 */
export function auditCoverage(doc, members) {
  const problems = [];
  const { rows } = auditInvariants(doc);
  const rowText = rows.map((row) => row.cells.join(" ")).join("\n");
  const exclusions = parseCoverageExclusions(doc);
  const patterns = new Set();

  for (const exclusion of exclusions) {
    if (exclusion.members.length === 0) {
      problems.push(`coverage exclusion line ${exclusion.line}: no member path`);
    }
    if (exclusion.reason.length === 0) {
      problems.push(`coverage exclusion line ${exclusion.line}: empty reason`);
    }
    for (const member of exclusion.members) patterns.add(member);
  }

  for (const member of members) {
    const referenced = rowText.includes(member);
    const excluded = [...patterns].some((pattern) => patternMatches(member, pattern));
    if (referenced && excluded) {
      problems.push(`${member}: named by an invariant and also excluded`);
    } else if (!referenced && !excluded) {
      problems.push(`${member}: no invariant row and no coverage exclusion`);
    }
  }

  for (const pattern of patterns) {
    if (!members.some((member) => patternMatches(member, pattern))) {
      problems.push(`coverage exclusion ${pattern}: matches no workspace member`);
    }
  }

  return problems;
}

function main() {
  const { values } = parseArgs({ options: { root: { type: "string" } } });
  const root = resolve(
    values.root ?? fileURLToPath(new URL("..", import.meta.url)),
  );
  const path = resolve(root, "docs", "invariants.md");
  const doc = readFileSync(path, "utf8");
  const { rows, problems } = auditInvariants(doc);
  const members = loadWorkspaceMembers(root);
  problems.push(...auditCoverage(doc, members));
  problems.push(...auditEvidence(doc, root));
  if (problems.length) {
    for (const problem of problems) {
      console.error(`FAIL invariants: ${problem}`);
    }
    process.exit(1);
  }
  const counts = new Map([...STATUSES].map((status) => [status, 0]));
  for (const row of rows) counts.set(row.cells[3], counts.get(row.cells[3]) + 1);
  console.log(
    `OK: ${rows.length} invariant rows (${[...counts].map(([status, count]) => `${count} ${status}`).join(", ")}); families ${FAMILIES.join(", ")} contiguous; ${members.length} workspace members covered or excluded`,
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
