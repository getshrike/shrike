import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { closeEngineSession } from "../src/engine.ts";
import { attachBuildEvidence } from "../src/session.ts";

const directories = [];
const originalEngine = process.env.SHRIKE_ENGINE;

after(() => {
  closeEngineSession();
  if (originalEngine === undefined) delete process.env.SHRIKE_ENGINE;
  else process.env.SHRIKE_ENGINE = originalEngine;
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function scratch() {
  const directory = mkdtempSync(join(tmpdir(), "shrike-build-absent-"));
  directories.push(directory);
  return directory;
}

function fakeEngine(directory, commandsPath) {
  const path = join(directory, process.platform === "win32" ? "shrike-engine.exe" : "shrike-engine");
  writeFileSync(path, `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf("\\n");
    if (newline < 0) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line.length === 0) continue;
    const request = JSON.parse(line);
    appendFileSync(${JSON.stringify(commandsPath)}, request.command + "\\n");
    process.stdout.write(JSON.stringify({
      protocolVersion: "1.0",
      id: request.id,
      ok: true,
      result: { snapshot: null, join: { status: "none" } },
    }) + "\\n");
  }
});
`);
  if (process.platform !== "win32") chmodSync(path, 0o755);
  return path;
}

test("an absent evidence file does not send the graph to augment-build", async () => {
  const directory = scratch();
  const commandsPath = join(directory, "commands.log");
  process.env.SHRIKE_ENGINE = fakeEngine(directory, commandsPath);
  const snapshot = {
    schemaVersion: "1.0",
    protocolVersion: "1.0",
    toolVersion: "test",
    configHash: `blake3:${"0".repeat(64)}`,
    resolverHash: `blake3:${"0".repeat(64)}`,
    files: [],
    symbols: [],
    modules: [],
    entries: [],
    edges: [],
    sccs: [],
    live: [],
    candidates: [],
    unusedFiles: [],
    internalOnly: [],
    witnesses: [],
    proofs: [],
    unknowns: [],
    diagnostics: [],
    graphHash: `blake3:${"0".repeat(64)}`,
  };
  const args = { positionals: [], values: new Map() };
  const config = { build: { evidence: false, snapshot: undefined, requireEvidence: false } };

  const result = await attachBuildEvidence(directory, snapshot, args, config);

  assert.equal(result, null);
  assert.equal(
    existsSync(commandsPath) ? readFileSync(commandsPath, "utf8") : "",
    "",
    "augment-build was called even though no evidence file exists",
  );
});

test("required evidence still fails closed with the absent status", async () => {
  const directory = scratch();
  const commandsPath = join(directory, "commands.log");
  process.env.SHRIKE_ENGINE = fakeEngine(directory, commandsPath);
  const snapshot = { files: [], symbols: [] };
  const args = { positionals: [], values: new Map([["require-build-evidence", true]]) };
  const config = { build: { evidence: false, snapshot: undefined, requireEvidence: false } };

  await assert.rejects(
    attachBuildEvidence(directory, snapshot, args, config),
    (error) => {
      assert.match(error.message, /required but status is none/);
      return true;
    },
  );
  assert.equal(
    existsSync(commandsPath) ? readFileSync(commandsPath, "utf8") : "",
    "",
    "required-evidence failure still round-tripped the graph",
  );
});
