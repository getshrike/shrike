import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectChecks, detectPackageManager, detectPackageManagerOrNull, onlyStaticChecks } from "../src/checks.ts";
import { classifyCheck, hasBlockingFailure } from "../src/classify.ts";
import { runCheck } from "../src/run.ts";

test("type-check is recognized as the typecheck script", () => {
  const checks = detectChecks(
    { "type-check": "tsc --noEmit", lint: "eslint ." },
    { manager: "npm", tier: "fast" },
  );
  assert.deepEqual(
    checks.map((check) => [check.name, check.command]),
    [
      ["typecheck", "npm run type-check"],
      ["lint", "npm run lint"],
    ],
  );
});

test("tier controls which discovered checks run", () => {
  const scripts = {
    typecheck: "tsc --noEmit",
    lint: "eslint .",
    test: "vitest run",
    build: "next build",
  };
  assert.deepEqual(
    detectChecks(scripts, { tier: "fast" }).map((check) => check.name),
    ["typecheck", "lint"],
  );
  assert.deepEqual(
    detectChecks(scripts, { tier: "standard" }).map((check) => check.name),
    ["typecheck", "lint", "test"],
  );
  assert.deepEqual(
    detectChecks(scripts, { tier: "full" }).map((check) => check.name),
    ["typecheck", "lint", "test", "build"],
  );
});

test("watch and dev scripts are never used as checks", () => {
  const checks = detectChecks(
    {
      typecheck: "tsc --noEmit --watch",
      lint: "eslint . --watch",
      test: "vitest --watch",
      build: "next dev",
    },
    { tier: "full" },
  );
  assert.deepEqual(checks, []);
});

test("project checks inherit only the safe environment unless a secret is declared", async () => {
  const key = "SHRIKE_SECRET_LEAK_TEST";
  const previous = process.env[key];
  process.env[key] = "top-secret";
  try {
    const command = `"${process.execPath}" -p "process.env.${key} ?? 'missing'"`;
    const inherited = await runCheck({ name: "env", command });
    assert.equal(inherited.output.trim(), "missing");

    const declared = await runCheck({
      name: "env",
      command,
      env: { [key]: "declared" },
    });
    assert.equal(declared.output.trim(), "declared");
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

test("a missing runner fails closed instead of passing", async () => {
  const result = await runCheck({
    name: "missing-runner",
    command: "shrike-missing-runner-does-not-exist --run",
  });
  assert.equal(result.status, "fail", "a missing binary exits non-zero");
  assert.equal(result.exitCode, 127);
  assert.notEqual(result.signature, null, "the failure has a stable signature");

  const baseline = { ...result, status: "pass", exitCode: 0, signature: null };
  const classification = classifyCheck(result, baseline);
  assert.equal(classification, "fail");
  assert.equal(
    hasBlockingFailure([
      { ...result, baselineStatus: "pass", baselineSignature: null, classification },
    ]),
    true,
    "a missing runner must block the deletion batch",
  );
});

test("package manager detection distinguishes missing from a fallback label", (t) => {
  const root = mkdtempSync(join(tmpdir(), "shrike-manager-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.equal(detectPackageManagerOrNull(root), null);
  assert.equal(detectPackageManager(root), "pnpm");

  writeFileSync(join(root, "package.json"), JSON.stringify({ packageManager: "yarn@4.5.0" }));
  assert.equal(detectPackageManagerOrNull(root), "yarn");

  rmSync(join(root, "package.json"));
  writeFileSync(join(root, "bun.lock"), "");
  assert.equal(detectPackageManagerOrNull(root), "bun");
});

test("only recognized static tools count as static checks", () => {
  const only = (...names) => onlyStaticChecks(names.map((name) => ({ name })));
  assert.equal(only("typecheck"), true);
  assert.equal(only("typecheck", "lint", "biome:ci"), true);
  assert.equal(only("typecheck", "test"), false);
  assert.equal(only("lint", "build"), false);
  // An unfamiliar name may run the project, so it makes no claim.
  assert.equal(only("typecheck", "verify"), false);
  assert.equal(only("client"), false);
  assert.equal(only(), false);
});
