import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const script = join(root, "scripts", "set-version.mjs");
const PROTOCOL = 'export const SHRIKE_VERSION = "1.2.0";\nexport const keep = 1;\n';
const APP = '{"name":"@probe/site","private":true,"version":"0.5.0"}\n';

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function releaseWorkspace({ packages, platforms, version }) {
  const directory = mkdtempSync(join(tmpdir(), "shrike-version-"));
  mkdirSync(join(directory, "scripts"), { recursive: true });
  copyFileSync(script, join(directory, "scripts", "set-version.mjs"));
  const originals = new Map();
  const addManifest = (relative, value) => {
    write(join(directory, relative), `${JSON.stringify(value, null, 2)}\n`);
    originals.set(relative, value);
  };

  addManifest("package.json", {
    name: "root",
    private: true,
    version,
    description: "keep",
  });
  for (const name of packages) {
    addManifest(`packages/${name}/package.json`, {
      name: `@probe/${name}`,
      version,
      dependencies: { keep: "1.0.0" },
    });
  }
  for (const name of platforms) {
    addManifest(`packages/platform/${name}/package.json`, {
      name: `@probe/${name}`,
      version,
      os: ["linux"],
      cpu: ["x64"],
    });
  }
  write(join(directory, "packages/protocol/src/index.ts"), PROTOCOL.replace("1.2.0", version));
  write(join(directory, "packages/empty/README.md"), "not a package\n");
  write(join(directory, "apps/site/package.json"), APP);
  write(
    join(directory, "Cargo.toml"),
    [
      "[workspace.package]",
      `version = "${version}"`,
      "",
      "[workspace.dependencies]",
      `shrike-core = { version = "${version}", path = "crates/shrike-core" }`,
      `shrike-graph = { path = "crates/shrike-graph", version = "${version}" }`,
      'oxc_ast = "0.90.0"',
      'serde = { features = ["derive"], version = "1.0.0" }',
      "",
    ].join("\n"),
  );
  return { directory, originals };
}

function snapshot(directory) {
  const files = [];
  const visit = (path) => {
    for (const entry of readdirSync(path)) {
      const full = join(path, entry);
      if (statSync(full).isDirectory()) visit(full);
      else files.push(full);
    }
  };
  visit(directory);
  return new Map(files.map((file) => [file, readFileSync(file, "utf8")]));
}

function runSetter(directory, version) {
  execFileSync(process.execPath, [join(directory, "scripts", "set-version.mjs"), version], {
    cwd: directory,
    encoding: "utf8",
  });
}

test("every release shape updates workspace versions and is idempotent", () => {
  const layouts = [
    { packages: ["cli", "protocol"], platforms: [] },
    { packages: ["cli", "protocol", "action"], platforms: ["darwin-x64", "linux-x64"] },
  ];
  const transitions = [
    ["1.2.0", "1.3.0"],
    ["1.2.0", "1.2.0"],
    ["1.2.0", "2.0.0-beta.1"],
  ];
  for (const layout of layouts) {
    for (const [from, to] of transitions) {
      const { directory, originals } = releaseWorkspace({ ...layout, version: from });
      try {
        runSetter(directory, to);
        for (const [relative, original] of originals) {
          assert.deepEqual(
            JSON.parse(readFileSync(join(directory, relative), "utf8")),
            { ...original, version: to },
            `${relative} ${from}->${to}`,
          );
        }

        const cargo = readFileSync(join(directory, "Cargo.toml"), "utf8");
        assert.match(
          cargo,
          new RegExp(`\\[workspace\\.package\\]\\nversion = "${to.replaceAll(".", "\\.")}"`),
        );
        for (const pin of [
          `shrike-core = { version = "${to}", path = "crates/shrike-core" }`,
          `shrike-graph = { path = "crates/shrike-graph", version = "${to}" }`,
          'oxc_ast = "0.90.0"',
          'serde = { features = ["derive"], version = "1.0.0" }',
        ]) {
          assert.ok(cargo.includes(pin), `${from}->${to}: Cargo.toml lost ${pin}`);
        }

        assert.equal(
          readFileSync(join(directory, "packages", "protocol", "src", "index.ts"), "utf8"),
          PROTOCOL.replace("1.2.0", to),
          `${from}->${to}: protocol constant`,
        );
        assert.equal(
          readFileSync(join(directory, "apps", "site", "package.json"), "utf8"),
          APP,
          `${from}->${to}: private app must stay outside the release version`,
        );

        const once = snapshot(directory);
        runSetter(directory, to);
        assert.deepEqual(
          snapshot(directory),
          once,
          `${layout.packages.join(",")} ${from}->${to}: second run is not byte-identical`,
        );
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  }
});

test("invalid release versions are rejected without touching files", () => {
  const { directory } = releaseWorkspace({
    packages: ["cli", "protocol"],
    platforms: [],
    version: "1.2.0",
  });
  try {
    const before = snapshot(directory);
    for (const version of ["", "1.2", "v1.2.3", "1.2.3.4", "1.2.3-"]) {
      const result = spawnSync(
        process.execPath,
        [join(directory, "scripts", "set-version.mjs"), version],
        { cwd: directory, encoding: "utf8" },
      );
      assert.equal(result.status, 1, `${version || "<empty>"} should be rejected`);
      assert.deepEqual(snapshot(directory), before, `${version || "<empty>"} changed files`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
