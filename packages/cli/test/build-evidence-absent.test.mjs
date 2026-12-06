import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
  const directory = mkdtempSync(join(tmpdir(), "shrike-build-dispatch-"));
  directories.push(directory);
  return directory;
}

function write(root, path, content) {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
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
    const status = request.payload.snapshot.joinStatus;
    appendFileSync(${JSON.stringify(commandsPath)}, JSON.stringify({ command: request.command, build: request.payload?.build ?? null }) + "\\n");
    process.stdout.write(JSON.stringify({
      protocolVersion: "1.0",
      id: request.id,
      ok: true,
      result: {
        snapshot: { marker: status },
        join: {
          status,
          joined: 0,
          total: 0,
          coverage: 0,
          unmatched: [],
          routes: [],
          bytes: { matched: 0, shared: 0, totalRoute: 0 },
          diagnostics: [],
        },
      },
    }) + "\\n");
  }
});
`);
  if (process.platform !== "win32") chmodSync(path, 0o755);
  return path;
}

function args(values = {}) {
  return { positionals: [], values: new Map(Object.entries(values)) };
}

function calls(commandsPath) {
  if (!existsSync(commandsPath)) return [];
  return readFileSync(commandsPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const VALID = `${JSON.stringify({ files: ["a.ts"], symbols: ["a.ts#value"] })}\n`;

const evidenceStates = [
  { name: "absent" },
  {
    name: "discovered",
    prepare: (directory) => write(directory, ".shrike/build/evidence.json", VALID),
    path: ".shrike/build/evidence.json",
  },
  {
    name: "malformed",
    prepare: (directory) => write(directory, ".shrike/build/evidence.json", "{\n"),
  },
  {
    name: "explicit",
    prepare: (directory) => write(directory, "custom/evidence.json", VALID),
    args: { build: "custom/evidence.json" },
    path: "custom/evidence.json",
  },
  { name: "explicit-missing", args: { build: "custom/missing.json" } },
  { name: "explicit-traversal", args: { build: "../outside.json" } },
  { name: "build-failed", args: { "build-command": "node --definitely-not-a-flag" } },
];

const requiredSources = [
  { name: "none", args: {}, config: false },
  { name: "flag", args: { "require-build-evidence": true }, config: false },
  { name: "config", args: {}, config: true },
];

const joinStatuses = ["none", "full", "partial", "low-coverage", "stale", "unsupported"];

test("build evidence dispatch is exact for every state", async () => {
  const engineDirectory = scratch();
  const commandsPath = join(engineDirectory, "commands.log");
  closeEngineSession();
  process.env.SHRIKE_ENGINE = fakeEngine(engineDirectory, commandsPath);

  for (const evidence of evidenceStates) {
    for (const required of requiredSources) {
      for (const status of joinStatuses) {
        const directory = scratch();
        evidence.prepare?.(directory);
        const config = {
          build: { evidence: false, snapshot: undefined, requireEvidence: required.config },
        };
        const parsed = args({ ...evidence.args, ...required.args });
        const head = { files: [], symbols: [], joinStatus: status };
        const label = `${evidence.name}/${required.name}/${status}`;
        const before = calls(commandsPath).length;
        let result = null;
        let failure = null;
        try {
          result = await attachBuildEvidence(directory, head, parsed, config);
        } catch (error) {
          failure = error;
        }
        const sent = calls(commandsPath).slice(before);

        if (["malformed", "explicit-missing", "explicit-traversal"].includes(evidence.name)) {
          const expected = {
            malformed: /invalid JSON/,
            "explicit-missing": /does not exist/,
            "explicit-traversal": /traversal/,
          }[evidence.name];
          assert.equal(sent.length, 0, `${label}: an unreadable evidence path must not reach the engine`);
          assert.match(failure?.message ?? "", expected, label);
          continue;
        }

        if (evidence.name === "absent") {
          assert.equal(sent.length, 0, `${label}: absent evidence must not reach the engine`);
          if (required.name === "none") {
            assert.equal(result, null, label);
            assert.equal(failure, null, label);
          } else {
            assert.match(failure?.message ?? "", /required but status is none/, label);
          }
          continue;
        }

        if (evidence.name === "build-failed") {
          if (required.name !== "none") {
            assert.equal(sent.length, 0, `${label}: a required build failure must not reach the engine`);
            assert.match(failure?.message ?? "", /build failed/, label);
            continue;
          }
          assert.equal(sent.length, 1, label);
          assert.equal(sent[0].command, "augment-build", label);
          assert.equal(sent[0].build.status, "build-failed", label);
          assert.equal(failure, null, label);
          assert.equal(result.join.status, status, label);
          assert.equal(result.evidence.status, "build-failed", label);
          assert.equal(
            head.marker,
            status === "full" || status === "partial" ? status : undefined,
            label,
          );
          continue;
        }

        assert.equal(sent.length, 1, `${label}: readable evidence joins exactly once`);
        assert.equal(sent[0].command, "augment-build", label);
        assert.deepEqual(sent[0].build.files, ["a.ts"], label);
        if (required.name !== "none" && status !== "full" && status !== "partial") {
          assert.match(failure?.message ?? "", /required but status is/, label);
          assert.equal(head.marker, undefined, label);
          continue;
        }
        assert.equal(failure, null, label);
        assert.equal(result.join.status, status, label);
        assert.equal(result.path, resolve(directory, evidence.path), label);
        assert.equal(
          head.marker,
          status === "full" || status === "partial" ? status : undefined,
          label,
        );
      }
    }
  }
});
