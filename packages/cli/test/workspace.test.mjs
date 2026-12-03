import test from "node:test";
import assert from "node:assert/strict";

import {
  describeWorkspaces,
  inWorkspace,
  requireWorkspaces,
  resolveWorkspaces,
  scopeDependencies,
  scopeDelta,
  scopeSnapshot,
  subjectFile,
} from "../src/workspace.ts";

const manifests = [
  { directory: "", json: { name: "root" } },
  { directory: "packages/a", json: { name: "@scope/a" } },
  { directory: "packages/b", json: { name: "@scope/b" } },
  { directory: "apps/web", json: { name: "web" } },
];

function snapshot() {
  return {
    candidates: ["packages/a/src/a.ts#dead", "packages/b/src/b.ts#dead", "apps/web/page.ts#dead"],
    unusedFiles: ["packages/a/src/orphan.ts", "packages/b/src/orphan.ts"],
    internalOnly: ["packages/a/src/only.ts#internal", "apps/web/page.ts#internal"],
    diagnostics: [
      { code: "unused_enum_member", file: "packages/a/src/a.ts" },
      { code: "unused_enum_member", file: "packages/b/src/b.ts" },
      { code: "config_warning", message: "global" },
    ],
  };
}

test("resolves workspace patterns by directory and package name", () => {
  assert.deepEqual(
    resolveWorkspaces(manifests, ["packages/*"]).map((workspace) => workspace.directory),
    ["packages/a", "packages/b"],
  );
  assert.deepEqual(
    resolveWorkspaces(manifests, ["@scope/a", "./apps/web/"]).map((workspace) => workspace.name),
    ["web", "@scope/a"],
  );
  assert.deepEqual(resolveWorkspaces(manifests, ["missing"]), []);
  assert.throws(
    () => requireWorkspaces(manifests, ["missing"]),
    /no workspace matched missing/,
  );
  assert.equal(describeWorkspaces(resolveWorkspaces(manifests, ["packages/a"])), "packages/a");
});

test("subjectFile and path containment do not match prefixes", () => {
  assert.equal(subjectFile("packages/a/src/a.ts#dead"), "packages/a/src/a.ts");
  assert.equal(subjectFile("packages/a/src/a.ts"), "packages/a/src/a.ts");
  assert.equal(inWorkspace("packages/a/src/a.ts", [{ name: "a", directory: "packages/a" }]), true);
  assert.equal(inWorkspace("packages/ab/src/a.ts", [{ name: "a", directory: "packages/a" }]), false);
});

test("scoping keeps only the selected workspace findings", () => {
  const workspaces = resolveWorkspaces(manifests, ["packages/a"]);
  const scoped = scopeSnapshot(snapshot(), workspaces);
  assert.deepEqual(scoped.candidates, ["packages/a/src/a.ts#dead"]);
  assert.deepEqual(scoped.unusedFiles, ["packages/a/src/orphan.ts"]);
  assert.deepEqual(scoped.internalOnly, ["packages/a/src/only.ts#internal"]);
  assert.deepEqual(
    scoped.diagnostics.map((diagnostic) => diagnostic.file ?? "global"),
    ["packages/a/src/a.ts", "global"],
  );
});

test("a root workspace keeps the full snapshot", () => {
  const workspaces = resolveWorkspaces(manifests, ["root"]);
  assert.deepEqual(scopeSnapshot(snapshot(), workspaces), snapshot());
});

test("scoped deltas and dependency summaries are recomputed", () => {
  const workspaces = resolveWorkspaces(manifests, ["packages/a"]);
  const delta = scopeDelta({
    newlyDead: [
      { symbol: "packages/a/src/a.ts#dead", file: "packages/a/src/a.ts", estimatedLines: 3 },
      { symbol: "packages/b/src/b.ts#dead", file: "packages/b/src/b.ts", estimatedLines: 5 },
    ],
    newlyDeadFiles: ["packages/a/src/orphan.ts", "packages/b/src/orphan.ts"],
    cascade: { symbols: 9, files: 9, lines: 99 },
    diagnostics: [{ code: "unused_file", file: "packages/b/src/b.ts" }],
  }, workspaces);
  assert.deepEqual(delta.newlyDead.map((item) => item.symbol), ["packages/a/src/a.ts#dead"]);
  assert.deepEqual(delta.newlyDeadFiles, ["packages/a/src/orphan.ts"]);
  assert.deepEqual(delta.cascade, { symbols: 1, files: 1, lines: 3 });
  assert.deepEqual(delta.diagnostics, []);

  const dependency = scopeDependencies({
    packages: [
      {
        name: "@scope/a",
        directory: "packages/a",
        unused: [{ name: "left-pad", kind: "dependencies", version: "1", reason: "unused" }],
        misplaced: [],
        unlisted: [],
        transitive: [],
        counts: { dependencies: 1, devDependencies: 0, used: 0 },
      },
      {
        name: "@scope/b",
        directory: "packages/b",
        unused: [
          { name: "a", kind: "dependencies", version: "1", reason: "unused" },
          { name: "b", kind: "devDependencies", version: "1", reason: "unused" },
        ],
        misplaced: [
          { name: "c", kind: "dependencies", targetKind: "devDependencies", version: "1", reason: "misplaced" },
        ],
        unlisted: [],
        transitive: [],
        counts: { dependencies: 2, devDependencies: 1, used: 0 },
      },
    ],
    summary: {
      packages: 2,
      unused: 3,
      misplaced: 1,
      unlisted: 0,
      transitive: 0,
      unusedByKind: {
        dependencies: 2,
        devDependencies: 1,
        optionalDependencies: 0,
        peerDependencies: 0,
      },
    },
  }, workspaces);
  assert.deepEqual(dependency.packages.map((pkg) => pkg.name), ["@scope/a"]);
  assert.deepEqual(dependency.summary, {
    packages: 1,
    unused: 1,
    misplaced: 0,
    unlisted: 0,
    transitive: 0,
    unusedByKind: {
      dependencies: 1,
      devDependencies: 0,
      optionalDependencies: 0,
      peerDependencies: 0,
    },
  });
});
