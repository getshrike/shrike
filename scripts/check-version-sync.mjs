#!/usr/bin/env node
/** Check that every workspace crate in Cargo.lock carries the workspace version. */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { root: { type: "string" } } });
const root = resolve(values.root ?? new URL("..", import.meta.url).pathname);

const cargo = readFileSync(join(root, "Cargo.toml"), "utf8");
let inPackage = false;
let expected;
for (const line of cargo.split(/\r?\n/)) {
  const section = /^\s*\[([^\]]+)\]\s*$/.exec(line);
  if (section) {
    inPackage = section[1] === "workspace.package";
    continue;
  }
  if (!inPackage) continue;
  const version = /^\s*version\s*=\s*"([^"]+)"/.exec(line);
  if (version) {
    expected = version[1];
    break;
  }
}
if (!expected) {
  console.error("FAIL version-sync: [workspace.package] has no version");
  process.exit(1);
}

const lock = readFileSync(join(root, "Cargo.lock"), "utf8");
const packages = [];
let current = null;
for (const line of lock.split("\n")) {
  if (line === "[[package]]") {
    current = {};
    packages.push(current);
    continue;
  }
  const name = /^name = "([^"]+)"/.exec(line);
  if (name && current) current.name = name[1];
  const version = /^version = "([^"]+)"/.exec(line);
  if (version && current) current.version = version[1];
}

const workspacePackages = packages.filter((entry) => entry.name?.startsWith("shrike-"));
if (workspacePackages.length === 0) {
  console.error("FAIL version-sync: Cargo.lock has no shrike-* packages");
  process.exit(1);
}
const mismatched = workspacePackages.filter((entry) => entry.version !== expected);
if (mismatched.length > 0) {
  for (const entry of mismatched) {
    console.error(`FAIL version-sync: ${entry.name} ${entry.version} != workspace ${expected}`);
  }
  process.exit(1);
}
console.log(`OK: ${workspacePackages.length} workspace crates at ${expected}`);
