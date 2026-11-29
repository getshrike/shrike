import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = join(root, "packages", "cli", "src", "main.ts");
const fixture = join(root, "fixtures", "surface", "basic");
const engine = process.env.SHRIKE_ENGINE ?? join(root, "target", "debug", "shrike-engine");
const hasEngine = existsSync(engine);

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: fixture,
    encoding: "utf8",
    env: { ...process.env, SHRIKE_ENGINE: engine },
  });
}

const EXPECTED = [
  { subject: ".env#UNUSED", kind: "unused-env-var", action: "remove-env-var" },
  { subject: "config/app.json#unused", kind: "unused-config-key", action: "remove-config-key" },
  { subject: "locales/en.json#unused", kind: "unused-i18n-key", action: "remove-i18n-key" },
  { subject: "public/unused.svg", kind: "unused-asset", action: "remove-asset" },
];

test("surface candidates are opt-in and report-only in the projection", { skip: !hasEngine }, () => {
  const report = run(["report", "--with", "surface", "--json"]);
  assert.equal(report.status, 0, report.stderr);
  const parsed = JSON.parse(report.stdout);
  const surface = parsed.candidates.filter((candidate) =>
    candidate.kind === "unused-env-var" ||
    candidate.kind === "unused-config-key" ||
    candidate.kind === "unused-i18n-key" ||
    candidate.kind === "unused-asset");
  assert.deepEqual(
    surface.map((candidate) => ({
      subject: candidate.subject,
      kind: candidate.kind,
      action: candidate.action,
      confidence: candidate.confidence,
    })),
    EXPECTED.map((candidate) => ({ ...candidate, confidence: "blocked" })),
  );

  const plan = run(["plan", "--base", "HEAD", "--with", "surface", "--allow-dirty", "--json"]);
  assert.equal(plan.status, 1, plan.stderr);
  const planned = JSON.parse(plan.stdout);
  assert.equal(planned.totals.batches, 0);
  assert.deepEqual(
    planned.blocked.map((item) => item.subject).sort(),
    EXPECTED.map((candidate) => candidate.subject).sort(),
  );

  const clean = run(["clean", "--all", "--with", "surface", "--dry-run", "--json"]);
  assert.equal(clean.status, 2);
  assert.match(clean.stderr, /current-state action/);
});

test("a single surface family runs alone", { skip: !hasEngine }, () => {
  const report = run(["report", "--with", "env", "--json"]);
  assert.equal(report.status, 0, report.stderr);
  const parsed = JSON.parse(report.stdout);
  assert.deepEqual(
    parsed.candidates
      .filter((candidate) => candidate.kind === "unused-env-var")
      .map((candidate) => candidate.subject),
    [".env#UNUSED"],
  );
  assert.equal(
    parsed.candidates.some((candidate) => candidate.kind === "unused-asset"),
    false,
  );
});

test("dupes requires a merge patch for the verifier", { skip: !hasEngine }, () => {
  const clean = run(["clean", "--with", "dupes", "--dry-run", "--json"]);
  assert.equal(clean.status, 2);
  assert.match(clean.stderr, /--merge-patch/);
});
