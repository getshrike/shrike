import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("cliEntry selects exactly one existing packaged entry for every layout shape", () => {
  const layouts = ["dist", "src", "nested/deep", "with space"];
  for (const layout of layouts) {
    for (const bundled of [true, false]) {
      const directory = mkdtempSync(join(tmpdir(), "shrike-entry-matrix-"));
      try {
        const root = join(directory, layout);
        mkdirSync(root, { recursive: true });
        if (bundled) writeFileSync(join(root, "main.js"), "export {};\n");
        writeFileSync(join(root, "..", "main.ts"), "export {};\n");
        const entry = cliEntry(root);
        assert.equal(entry, bundled ? join(root, "main.js") : join(root, "..", "main.ts"));
        assert.equal(existsSync(entry), true, `${layout}/${bundled}: the selected entry exists`);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  }
});
