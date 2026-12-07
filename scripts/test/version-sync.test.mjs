import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const script = join(root, "scripts", "check-version-sync.mjs");

function workspace({ version, cargo, crates, thirdParty = [] }) {
  const directory = mkdtempSync(join(tmpdir(), "shrike-version-sync-"));
  writeFileSync(
    join(directory, "Cargo.toml"),
    cargo ??
      `[workspace]\nmembers = []\n\n[workspace.package]\nversion = "${version}"\n`,
  );
  const blocks = [
    ...crates.map(([name, crateVersion]) => `[[package]]\nname = "${name}"\nversion = "${crateVersion}"\n`),
    ...thirdParty.map(([name, crateVersion]) => `[[package]]\nname = "${name}"\nversion = "${crateVersion}"\n`),
  ];
  writeFileSync(join(directory, "Cargo.lock"), `version = 4\n\n${blocks.join("\n")}`);
  return directory;
}

function run(directory) {
  return spawnSync(process.execPath, [script, "--root", directory], { encoding: "utf8" });
}

test("version sync accepts exactly the lock shapes that match the workspace", () => {
  const shapes = [
    { version: "1.2.3", crates: [["shrike-core", "1.2.3"]], thirdParty: [["serde", "1.0.0"]] },
    {
      version: "2.0.0-beta.1",
      crates: [
        ["shrike-core", "2.0.0-beta.1"],
        ["shrike-graph", "2.0.0-beta.1"],
        ["shrike-engine", "2.0.0-beta.1"],
      ],
      thirdParty: [["oxc_ast", "0.90.0"]],
    },
  ];
  for (const shape of shapes) {
    const directory = workspace(shape);
    try {
      const result = run(directory);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, new RegExp(`${shape.crates.length} workspace crates at`));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("version sync rejects a stale crate and ignores third-party versions", () => {
  const stale = workspace({
    version: "1.3.0",
    crates: [
      ["shrike-core", "1.3.0"],
      ["shrike-graph", "1.2.0"],
    ],
    thirdParty: [["serde", "1.0.0"]],
  });
  try {
    const result = run(stale);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /shrike-graph 1\.2\.0 != workspace 1\.3\.0/);
    assert.doesNotMatch(result.stderr, /serde/);
  } finally {
    rmSync(stale, { recursive: true, force: true });
  }

  const empty = workspace({ version: "1.3.0", crates: [], thirdParty: [["serde", "1.0.0"]] });
  try {
    const result = run(empty);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no shrike-\* packages/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("version sync reads only the workspace package section", () => {
  const misplaced = workspace({
    cargo: [
      "[workspace]",
      "members = []",
      "",
      "[workspace.package]",
      "edition = \"2021\"",
      "",
      "[workspace.dependencies]",
      "version = \"9.9.9\"",
      "",
    ].join("\n"),
    crates: [["shrike-core", "9.9.9"]],
  });
  try {
    const result = run(misplaced);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /\[workspace\.package\] has no version/);
    assert.doesNotMatch(result.stderr, /9\.9\.9 !=/);
  } finally {
    rmSync(misplaced, { recursive: true, force: true });
  }
});
