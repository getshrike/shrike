import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const script = join(root, "scripts", "set-version.mjs");

test("set-version updates workspace dependency pins without touching third-party pins", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "shrike-version-"));
  try {
    mkdirSync(join(sandbox, "packages", "cli"), { recursive: true });
    mkdirSync(join(sandbox, "packages", "protocol", "src"), { recursive: true });
    mkdirSync(join(sandbox, "scripts"));
    // set-version resolves the workspace from its own file location, so run a
    // copy inside the sandbox instead of changing the real workspace.
    copyFileSync(script, join(sandbox, "scripts", "set-version.mjs"));
    writeFileSync(join(sandbox, "package.json"), '{ "version": "1.2.0" }\n');
    writeFileSync(join(sandbox, "packages", "cli", "package.json"), '{ "version": "1.2.0" }\n');
    writeFileSync(
      join(sandbox, "packages", "protocol", "src", "index.ts"),
      'export const SHRIKE_VERSION = "1.2.0";\n',
    );
    writeFileSync(
      join(sandbox, "Cargo.toml"),
      [
        "[workspace.package]",
        'version = "1.2.0"',
        "",
        "[workspace.dependencies]",
        'shrike-core = { version = "1.2.0", path = "crates/shrike-core" }',
        'shrike-graph = { version = "1.2.0", path = "crates/shrike-graph" }',
        'oxc_ast = "0.90.0"',
        "",
      ].join("\n"),
    );

    execFileSync(process.execPath, [join(sandbox, "scripts", "set-version.mjs"), "1.3.0"], {
      cwd: sandbox,
      encoding: "utf8",
    });

    const cargo = readFileSync(join(sandbox, "Cargo.toml"), "utf8");
    assert.match(cargo, /version = "1\.3\.0"/);
    assert.match(cargo, /shrike-core = \{ version = "1\.3\.0"/);
    assert.match(cargo, /shrike-graph = \{ version = "1\.3\.0"/);
    assert.match(cargo, /oxc_ast = "0\.90\.0"/);
    assert.equal(
      JSON.parse(readFileSync(join(sandbox, "packages", "cli", "package.json"), "utf8")).version,
      "1.3.0",
    );
    assert.match(
      readFileSync(join(sandbox, "packages", "protocol", "src", "index.ts"), "utf8"),
      /SHRIKE_VERSION = "1\.3\.0"/,
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
