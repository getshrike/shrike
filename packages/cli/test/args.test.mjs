import test from "node:test";
import assert from "node:assert/strict";

import { commandBooleanFlags, parseArgs, stringFlag } from "../src/args.ts";

test("coverage treats --tests and --write as value flags", () => {
  const args = parseArgs(
    ["--tests", "coverage.json", "--write", "out/coverage.json", "--json"],
    commandBooleanFlags("coverage"),
  );
  assert.equal(stringFlag(args, "tests"), "coverage.json");
  assert.equal(stringFlag(args, "write"), "out/coverage.json");
  assert.equal(args.values.get("json"), true);
  assert.deepEqual(args.positionals, []);
});

test("clean still treats --tests as a boolean", () => {
  const args = parseArgs(["--all", "--tests", "--json"], commandBooleanFlags("clean"));
  assert.equal(args.values.get("tests"), true);
  assert.equal(args.values.get("all"), true);
});
