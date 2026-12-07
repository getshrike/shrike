#!/usr/bin/env node
/**
 * Boundary check: library sources never write to stdout.
 *
 * Stdout is a process contract. The CLI owns it for the user-facing commands,
 * and two protocol entrypoints own their own stream: the LSP server (JSON-RPC
 * on stdout) and the testkit fake engine (engine envelopes on stdout). Every
 * other package source must return values or write diagnostics to stderr.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { root: { type: "string" } } });
const root = resolve(values.root ?? new URL("..", import.meta.url).pathname);

const ALLOWED = new Set([
  "packages/lsp/src/server.ts",
  "packages/testkit/src/fake-engine.ts",
]);
const WRITE = /process\.stdout|console\.log\b|console\.info\b/;
const SOURCE = /\.(?:m?[jt]sx?)$/;

function sources(directory) {
  const found = [];
  for (const entry of readdirSync(directory).sort()) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) found.push(...sources(path));
    else if (SOURCE.test(entry)) found.push(path);
  }
  return found;
}

const failures = [];
let scanned = 0;
const packages = join(root, "packages");
for (const packageName of readdirSync(packages).sort()) {
  const src = join(packages, packageName, "src");
  let entries;
  try {
    if (!statSync(src).isDirectory()) continue;
    entries = sources(src);
  } catch {
    continue;
  }
  if (packageName === "cli") continue;
  for (const path of entries) {
    scanned += 1;
    const relativePath = relative(root, path).split(sep).join("/");
    if (ALLOWED.has(relativePath)) continue;
    const lines = readFileSync(path, "utf8").split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      if (WRITE.test(line)) {
        failures.push(`${relativePath}:${index + 1}: ${line.trim()}`);
      }
    }
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL stdout-boundary: ${failure}`);
  process.exit(1);
}
console.log(`OK: ${scanned} library sources avoid stdout outside the CLI and protocol entrypoints`);
