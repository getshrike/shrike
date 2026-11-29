import test from "node:test";
import assert from "node:assert/strict";

import {
  flagCandidates,
  guardCandidates,
  misplacedDependencyCandidates,
} from "../src/cleanup.ts";

function flagsReport(flags) {
  return {
    schemaVersion: "1.1",
    graphHash: `blake3:${"0".repeat(64)}`,
    flags,
    summary: { flags: flags.length, retirable: flags.length, dynamicFiles: 0 },
    diagnostics: [],
  };
}

test("a literal flag with an exact span maps to a proven stale-flag candidate", () => {
  const candidates = flagCandidates(flagsReport([{
    name: "BETA",
    provider: "config",
    state: "off",
    dynamic: false,
    retirement: ["literal-constant", "single-read-site"],
    branches: [{
      file: "src/a.ts",
      span: { line: 4 },
      dead: "then",
      removalSpan: { line: 4, endLine: 6 },
    }],
  }]));

  assert.equal(candidates.length, 1);
  assert.deepEqual(candidates[0], {
    file: "src/a.ts",
    name: "BETA",
    state: "off",
    dynamic: false,
    branch: "then",
    line: 4,
    lines: 3,
    safe: true,
    retirement: ["literal-constant", "single-read-site"],
    detail: "BETA is a literal constant; the then branch never executes and the live branch is empty",
  });
});

test("a dynamic flag stays blocked even if a span leaks through", () => {
  const candidates = flagCandidates(flagsReport([{
    name: "REMOTE",
    provider: "sdk",
    state: "on",
    dynamic: true,
    retirement: ["literal-constant"],
    branches: [{
      file: "src/a.ts",
      span: { line: 8 },
      dead: "else",
      removalSpan: { line: 8, endLine: 8 },
    }],
  }]));

  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].safe, false);
  assert.equal(candidates[0].state, "dynamic");
  assert.match(candidates[0].detail, /dynamic/);
});

test("a non-literal flag without an exact span stays advisory", () => {
  const candidates = flagCandidates(flagsReport([{
    name: "FEATURE",
    provider: "config",
    state: "unknown",
    dynamic: false,
    retirement: ["single-read-site"],
    branches: [{ file: "src/a.ts", span: { line: 2 }, dead: "then" }],
  }]));

  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].safe, false);
  assert.equal(candidates[0].line, 2);
  assert.equal(candidates[0].lines, 1);
});

test("guard findings map to sorted candidates with their base witness", () => {
  const candidates = guardCandidates([
    {
      file: "src/z.ts",
      span: { line: 9 },
      details: {
        symbol: "src/z.ts#z",
        baseWitness: ["src/z.ts#entry", "src/z.ts#z"],
        headGuard: "if (false) { ... }",
        retainedLines: 4,
      },
    },
    {
      file: "src/a.ts",
      span: { line: 3 },
      details: {
        symbol: "src/a.ts#a",
        baseWitness: [],
        headGuard: "try { ... } catch { }",
        retainedLines: 0,
      },
    },
  ]);

  assert.deepEqual(candidates.map((candidate) => candidate.symbol), [
    "src/a.ts#a",
    "src/z.ts#z",
  ]);
  assert.equal(candidates[0].lines, 1, "a missing retained count still spans one line");
  assert.deepEqual(candidates[1].baseWitness, ["src/z.ts#entry", "src/z.ts#z"]);
});

test("misplaced dependencies map to move records with a nested manifest path", () => {
  const candidates = misplacedDependencyCandidates({
    packages: [
      {
        name: "app",
        directory: "",
        unused: [],
        misplaced: [{
          name: "test-only",
          kind: "dependencies",
          targetKind: "devDependencies",
          version: "^1.0.0",
          reason: "only development evidence references it: src/a.test.ts",
        }],
        unlisted: [],
        transitive: [],
        counts: { dependencies: 1, devDependencies: 0, used: 1 },
      },
      {
        name: "workspace-tool",
        directory: "packages/tool",
        unused: [],
        misplaced: [{
          name: "runtime-helper",
          kind: "devDependencies",
          targetKind: "dependencies",
          version: "^2.0.0",
          reason: "production code references it: packages/tool/src/index.ts",
        }],
        unlisted: [],
        transitive: [],
        counts: { dependencies: 0, devDependencies: 1, used: 1 },
      },
    ],
    summary: {
      packages: 2,
      unused: 0,
      misplaced: 2,
      unlisted: 0,
      transitive: 0,
      unusedByKind: { dependencies: 0, devDependencies: 0, peerDependencies: 0, optionalDependencies: 0 },
    },
  });

  assert.deepEqual(candidates, [
    {
      file: "package.json",
      package: "app",
      name: "test-only",
      kind: "dependencies",
      targetKind: "devDependencies",
      version: "^1.0.0",
      reason: "only development evidence references it: src/a.test.ts",
    },
    {
      file: "packages/tool/package.json",
      package: "workspace-tool",
      name: "runtime-helper",
      kind: "devDependencies",
      targetKind: "dependencies",
      version: "^2.0.0",
      reason: "production code references it: packages/tool/src/index.ts",
    },
  ]);
});
