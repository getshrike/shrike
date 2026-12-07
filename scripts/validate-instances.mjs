#!/usr/bin/env node
/**
 * Validate real JSON instances against the Shrike JSON Schemas.
 *
 * `check-schemas.mjs` only proves the schema files and fixtures are parseable.
 * This gate proves the contract in the other direction: actual engine output,
 * the default config, and generated/fixture receipts conform to their schemas.
 * A deliberately invalid object must fail (negative self-test), so a schema
 * that silently accepts everything also fails this gate.
 */
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_CONFIG, engineConfig } from "../packages/cli/src/config.ts";
import { ENGINE_COMMANDS } from "../packages/protocol/src/index.ts";
import { summarizeReceipts } from "../packages/receipts/src/summary.ts";

const root = resolve(new URL("..", import.meta.url).pathname);
const engineCandidates = [
  join(root, "target", "release", "shrike-engine"),
  join(root, "target", "debug", "shrike-engine"),
];
const engine = process.env.SHRIKE_ENGINE ?? engineCandidates.find(existsSync);
const failures = [];
const coveredCommands = new Set();
let checked = 0;

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const schemas = new Map();
const schemaNames = readdirSync(join(root, "schemas"))
  .filter((name) => name.endsWith(".schema.json"))
  .map((name) => name.slice(0, -".schema.json".length))
  .sort();
for (const name of schemaNames) {
  const path = join(root, "schemas", `${name}.schema.json`);
  const schema = JSON.parse(readFileSync(path, "utf8"));
  ajv.addSchema(schema);
  schemas.set(name, schema);
}
const validator = (name) => ajv.getSchema(schemas.get(name).$id);

function validate(name, instance, label) {
  checked += 1;
  const ok = validator(name)(instance);
  if (!ok) {
    const first = validator(name).errors?.slice(0, 3).map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ");
    failures.push(`${label}: does not match ${name}.schema.json (${first})`);
  }
}

function request(id, command, payload) {
  return JSON.stringify({ protocolVersion: "1.0", id, command, payload });
}

function run(line) {
  if (!engine) throw new Error("build shrike-engine first (cargo build --release -p shrike-engine)");
  const result = spawnSync(engine, [], {
    input: `${line}\n`,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`engine failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function fixtureRoots(directory, depth = 0) {
  if (depth > 4 || !existsSync(directory)) return [];
  const found = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const path = join(directory, entry.name);
    if (existsSync(join(path, "package.json"))) found.push(path);
    found.push(...fixtureRoots(path, depth + 1));
  }
  return found;
}

async function main() {
  // The CLI's own default config is the canonical config instance.
  validate("config", engineConfig(DEFAULT_CONFIG), "DEFAULT_CONFIG");
  for (const name of ["current", "branch", "candidates"]) {
    const report = JSON.parse(readFileSync(join(root, "fixtures", "report", `${name}.json`), "utf8"));
    validate("cleanup-report", report, `fixtures/report/${name}.json`);
  }

  const relative = (p) => p.slice(root.length + 1);
  const roots = fixtureRoots(join(root, "fixtures"));
  const samples = new Map();
  for (const dir of roots) {
    const analyzeLine = request("req_schema", "analyze", {
      root: relative(dir),
      config: {},
    });
    validate("protocol", JSON.parse(analyzeLine), `${relative(dir)} request envelope`);
    let response;
    try {
      response = run(analyzeLine);
    } catch (error) {
      failures.push(`${relative(dir)} analyze: ${error.message}`);
      continue;
    }
    validate("protocol", response, `${relative(dir)} response envelope`);
    coveredCommands.add("analyze");
    if (!response.ok) {
      failures.push(`${relative(dir)} analyze: engine error ${response.error?.code}`);
      continue;
    }
    const snapshot = response.result.snapshot;
    validate("graph-snapshot", snapshot, `${relative(dir)} snapshot`);
    samples.set("analyze", snapshot);
    // Keep a small spread of roots; the last one is used for the derived
    // delta/plan commands below.
    samples.set("last", snapshot);
  }

  // One small fixture drives the protocol envelope of every other command.
  const base = samples.get("analyze");
  if (base) {
    const head = run(request("req_schema", "analyze", {
      root: "fixtures/delta/removed-caller/head",
      config: {},
    })).result.snapshot;
    validate("graph-snapshot", head, "delta head snapshot");
    samples.set("head", head);

    const commands = [
      ["ping", {}],
      ["scan", { root: "fixtures/build-graph/source", config: {} }],
      ["delta", { baseSnapshot: base, headSnapshot: head, baseCommit: "base", headCommit: "head" }],
      ["proof", { snapshot: base, symbol: base.symbols[0].key }],
    ];
    for (const [command, payload] of commands) {
      const line = request("req_schema", command, payload);
      validate("protocol", JSON.parse(line), `${command} request envelope`);
      const response = run(line);
      validate("protocol", response, `${command} response envelope`);
      coveredCommands.add(command);
      if (command === "scan") validate("graph-snapshot", response.result.snapshot, "scan snapshot");
      if (command === "delta") {
        validate("delta", response.result, "delta result");
        const plan = run(request("req_schema", "plan", {
          snapshot: base,
          delta: response.result,
          config: engineConfig(DEFAULT_CONFIG),
        }));
        validate("protocol", plan, "plan response envelope");
        validate("deletion-plan", plan.result, "deletion plan result");
        coveredCommands.add("plan");
      }
    }

    const editsRequest = request("req_schema", "edits", {
      root: "fixtures/delta/removed-caller/head",
      snapshot: base,
      symbols: [],
      wholeFiles: [],
    });
    validate("protocol", JSON.parse(editsRequest), "edits request envelope");
    const edits = run(editsRequest);
    validate("protocol", edits, "edits response envelope");
    coveredCommands.add("edits");
    if (edits.ok) validate("edits", edits.result, "edits result");
    else failures.push(`edits: engine error ${edits.error?.code}`);
  }

  // Opt-in analysis commands emit their own schemas.
  const analysisRoot = "fixtures/delta/removed-caller/head";
  const analyses = [
    ["dupes", { root: analysisRoot, config: {}, options: { minTokens: 10, minLines: 1 } }, "duplication"],
    ["health", { root: analysisRoot, config: {} }, "health"],
    ["arch", { root: analysisRoot, config: {} }, "architecture"],
    ["flags", { root: analysisRoot, config: {} }, "flags"],
    ["style", { root: analysisRoot, config: {} }, "styling"],
    ["security", { root: analysisRoot, config: {} }, "security"],
  ];
  for (const [command, payload, schema] of analyses) {
    const line = request("req_schema", command, payload);
    validate("protocol", JSON.parse(line), `${command} request envelope`);
    const response = run(line);
    validate("protocol", response, `${command} response envelope`);
    coveredCommands.add(command);
    if (response.ok) validate(schema, response.result, `${command} result`);
    else failures.push(`${command}: engine error ${response.error?.code}`);
  }

  // The remaining published commands. Success results without a dedicated
  // schema are still envelope-checked; cleanup's projection has no schema.
  for (const command of ["ping", "version", "shutdown"]) {
    const line = request("req_schema", command, {});
    validate("protocol", JSON.parse(line), `${command} request envelope`);
    validate("protocol", run(line), `${command} response envelope`);
    coveredCommands.add(command);
  }

  if (base) {
    const head = samples.get("head");
    for (const command of ["join-build", "augment-build"]) {
      const line = request("req_schema", command, { snapshot: base, build: {} });
      validate("protocol", JSON.parse(line), `${command} request envelope`);
      validate("protocol", run(line), `${command} response envelope`);
      coveredCommands.add(command);
    }

    const cleanupLine = request("req_schema", "cleanup", {
      snapshot: base,
      options: {},
    });
    validate("protocol", JSON.parse(cleanupLine), "cleanup request envelope");
    const cleanup = run(cleanupLine);
    validate("protocol", cleanup, "cleanup response envelope");
    coveredCommands.add("cleanup");
    if (!cleanup.ok) failures.push(`cleanup: engine error ${cleanup.error?.code}`);

    const guardBase = run(request("req_schema", "analyze", {
      root: "fixtures/delta/removed-caller/base",
      config: {},
    })).result.snapshot;
    validate("graph-snapshot", guardBase, "guard base snapshot");
    const guardLine = request("req_schema", "guard", {
      baseRoot: "fixtures/delta/removed-caller/base",
      headRoot: "fixtures/delta/removed-caller/head",
      baseSnapshot: guardBase,
      headSnapshot: head,
    });
    validate("protocol", JSON.parse(guardLine), "guard request envelope");
    validate("protocol", run(guardLine), "guard response envelope");
    coveredCommands.add("guard");
  }

  const gitHead = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).stdout.trim();
  const sourcesLine = request("req_schema", "sources", {
    root,
    gitCommit: gitHead,
    paths: ["README.md"],
  });
  validate("protocol", JSON.parse(sourcesLine), "sources request envelope");
  validate("protocol", run(sourcesLine), "sources response envelope");
  coveredCommands.add("sources");

  const manifestsLine = request("req_schema", "manifests", { root });
  validate("protocol", JSON.parse(manifestsLine), "manifests request envelope");
  validate("protocol", run(manifestsLine), "manifests response envelope");
  coveredCommands.add("manifests");

  validate("edits", {
    files: [{
      file: "src/a.ts",
      delete: false,
      edits: [{ startByte: 0, endByte: 1, replacement: "" }],
      linesRemoved: 1,
      sourceBytes: 10,
      editedBytes: 9,
    }],
  }, "edits sample");
  if (validator("edits")({
    files: [{
      file: "src/a.ts",
      delete: false,
      edits: [],
      linesRemoved: 0,
      sourceBytes: 0,
    }],
  })) {
    failures.push("edits: schema accepted a file without editedBytes");
  }

  // Host-only analysis reports are not produced by the engine. Validate a
  // minimal instance of each so a broken schema cannot pass the gate, and
  // prove the negative self-test rejects a wrong discriminator.
  const zeroHash = `sha256:${"0".repeat(64)}`;
  const coverageSample = {
    schemaVersion: "1.1",
    inputHash: zeroHash,
    format: "normalized",
    records: [{ symbol: "src/a.ts#a", file: "src/a.ts", status: "unknown" }],
    advisories: [],
    files: [{ file: "src/a.ts", status: "unknown", symbols: 1, covered: 0 }],
    summary: { files: 1, symbols: 1, covered: 0, uncovered: 0, partial: 0, unknown: 1 },
  };
  const mutationSample = {
    schemaVersion: "1.0",
    kind: "mutation",
    target: "1 file",
    inputHash: zeroHash,
    testCommand: "node --test",
    mutants: [{
      id: "mut_1",
      file: "src/a.ts",
      span: { start: 0, end: 1, line: 1, column: 1 },
      mutator: "logical-not",
      original: "a",
      replacement: "!a",
      status: "killed",
    }],
    summary: {
      total: 1, killed: 1, survived: 0, timeout: 0, skipped: 0, error: 0,
      scoreBasisPoints: 10000,
    },
    diagnostics: [],
  };
  const similarSample = {
    schemaVersion: "1.0",
    kind: "similar",
    model: "pinned-model",
    threshold: 0.8,
    inputHash: zeroHash,
    candidates: [{
      a: "src/a.ts#a",
      b: "src/b.ts#b",
      score: 0.9,
      disclaimer: "review aid, not proof",
    }],
    diagnostics: [],
  };
  validate("coverage", coverageSample, "coverage sample");
  validate("mutation", mutationSample, "mutation sample");
  validate("similar", similarSample, "similar sample");
  validate("receipt-summary", summarizeReceipts([]), "empty receipt summary");
  checked += 1;
  if (validator("similar")({ ...similarSample, kind: "duplication" })) {
    failures.push("negative self-test: wrong similar kind was accepted");
  }

  // Receipt fixtures and any locally generated receipts must be instances.
  for (const dir of [join(root, "fixtures", "receipts"), join(root, ".shrike", "receipts")]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const receipt = JSON.parse(readFileSync(join(dir, name), "utf8"));
      validate("receipt", receipt, `${relative(dir)}/${name}`);
    }
  }

  // Negative self-test: a corrupted snapshot must be rejected.
  checked += 1;
  const corrupted = { ...base, graphHash: 42 };
  if (validator("graph-snapshot")(corrupted)) {
    failures.push("negative self-test: invalid graphHash (number) was accepted");
  }
  // Negative self-test: a diagnostic without a declared category must fail.
  // Classification moved to the producer; an omitted category is not `other`.
  checked += 1;
  const unclassified = {
    ...base,
    diagnostics: [{
      severity: "warning",
      code: "unresolved_import",
      message: "cannot resolve `./missing`",
    }],
  };
  if (validator("graph-snapshot")(unclassified)) {
    failures.push("negative self-test: a diagnostic without category was accepted");
  }

  // Negative self-test: a report with an unknown mode must be rejected.
  checked += 1;
  const badReport = {
    ...JSON.parse(readFileSync(join(root, "fixtures", "report", "current.json"), "utf8")),
    mode: "everything",
  };
  if (validator("cleanup-report")(badReport)) {
    failures.push("negative self-test: invalid report mode was accepted");
  }

  // H2's domain is the published command set: every command must have at
  // least one validated request/response pair, so a new command cannot ship
  // without an envelope instance.
  for (const command of ENGINE_COMMANDS) {
    if (!coveredCommands.has(command)) {
      failures.push(`published command ${command} has no validated request/response pair`);
    }
  }

  if (failures.length) {
    for (const failure of failures.slice(0, 30)) console.error(`FAIL ${failure}`);
    if (failures.length > 30) console.error(`... and ${failures.length - 30} more`);
    process.exit(1);
  }
  console.log(
    `OK: ${checked} JSON instances validate against ${schemas.size} schemas (${roots.length} fixture snapshots, ${coveredCommands.size}/${ENGINE_COMMANDS.length} commands)`,
  );
}

main().catch((error) => {
  console.error(`FAIL ${error.stack ?? error}`);
  process.exit(1);
});
