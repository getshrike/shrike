import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ENGINE_COMMANDS } from "@shrike/protocol";
import { COMMAND_SPECS, commandRow } from "../src/commands/spec.ts";
import { commandBooleanFlags } from "../src/args.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path) => readFileSync(`${root}${path}`, "utf8");

/** MCP tools that read receipts are CLI-local; the rest map to engine reads. */
const MCP_ENGINE_TOOLS = new Map([
  ["shrike_delta", "delta"],
  ["shrike_plan", "plan"],
  ["shrike_proof", "proof"],
  ["shrike_cleanup_candidates", "cleanup"],
  ["shrike_explain_candidate", "cleanup"],
  ["shrike_verify_deletion", "plan"],
  ["shrike_duplication_groups", "dupes"],
]);
const MCP_LOCAL_ALLOWLIST = new Set([
  "shrike_receipt",
  "shrike_coverage_status",
  "shrike_session_cleanup_brief",
  "shrike_cleanup_budget",
]);

test("protocol command list matches the Rust constant and the JSON Schema", () => {
  const rust = read("crates/shrike-protocol/src/types.rs");
  const block = rust.match(/pub const COMMANDS: &\[&str\] = &\[([\s\S]*?)\];/)[1];
  const rustCommands = [...block.matchAll(/"([a-z-]+)"/g)].map((match) => match[1]);
  assert.deepEqual([...ENGINE_COMMANDS], rustCommands);

  const schema = JSON.parse(read("schemas/protocol.schema.json"));
  const schemaCommands = schema.$defs.request.properties.command.enum;
  assert.deepEqual([...schemaCommands], [...ENGINE_COMMANDS]);
});

test("every CLI command is declared once with a reachable lazy handler", () => {
  const names = COMMAND_SPECS.map(([name]) => name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.length > 0);
  for (const [name, summary, run, help, valueFlags, engine] of COMMAND_SPECS) {
    assert.equal(commandRow(name)?.[0], name);
    assert.equal(typeof run, "function", `${name} has no handler`);
    assert.ok(summary.length > 0, `${name} has no help summary`);
    if (help) assert.ok(["clean", "install", "ci"].includes(help));
    if (valueFlags) assert.ok(valueFlags.every((flag) => typeof flag === "string"));
    for (const engineCommand of engine ?? []) {
      assert.ok(
        ENGINE_COMMANDS.includes(engineCommand),
        `${name} maps to unknown engine command ${engineCommand}`,
      );
    }
  }
});

test("flag arity is owned by the command spec", () => {
  const coverage = commandRow("coverage");
  assert.ok(coverage[4].includes("tests"));
  assert.ok(commandBooleanFlags("coverage").has("tests") === false);
  assert.ok(commandBooleanFlags("clean").has("tests"));
  assert.ok(commandBooleanFlags("coverage").has("json"));
});

test("MCP tools map to real engine commands or an explicit local allowlist", () => {
  const source = read("packages/cli/src/commands/mcp.ts");
  const tools = [...source.matchAll(/name: "(shrike_[a-z-]+)"/g)].map((match) => match[1]);
  assert.ok(tools.length > 0, "could not find MCP tool definitions");
  for (const tool of tools) {
    if (MCP_ENGINE_TOOLS.has(tool)) {
      assert.ok(
        ENGINE_COMMANDS.includes(MCP_ENGINE_TOOLS.get(tool)),
        `${tool} maps to an unknown engine command`,
      );
    } else {
      assert.ok(MCP_LOCAL_ALLOWLIST.has(tool), `MCP tool ${tool} is not classified`);
    }
  }
});
