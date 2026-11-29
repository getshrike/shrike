import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { cliEntry } from "../src/entry.ts";

test("cliEntry prefers the bundled main.js beside the running module", () => {
  const directory = mkdtempSync(join(tmpdir(), "shrike-entry-"));
  try {
    writeFileSync(join(directory, "main.js"), "export {};\n");
    assert.equal(cliEntry(directory), join(directory, "main.js"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("cliEntry falls back to the source main.ts", () => {
  const directory = mkdtempSync(join(tmpdir(), "shrike-entry-"));
  try {
    assert.equal(cliEntry(directory), join(directory, "..", "main.ts"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
