import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = join(root, "packages", "cli", "src", "main.ts");
const fixture = join(root, "fixtures", "routes", "basic");
const engine = process.env.SHRIKE_ENGINE ?? join(root, "target", "debug", "shrike-engine");
const hasEngine = existsSync(engine);

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: fixture,
    encoding: "utf8",
    env: { ...process.env, SHRIKE_ENGINE: engine },
  });
}

test("routes are report-only and need a full build manifest", { skip: !hasEngine }, () => {
  const report = run([
    "report", "--with", "routes", "--build", "build-evidence.json", "--json",
  ]);
  assert.equal(report.status, 0, report.stderr);
  const parsed = JSON.parse(report.stdout);
  const routes = parsed.candidates.filter((candidate) => candidate.kind === "unused-route");
  assert.deepEqual(
    routes.map((candidate) => ({
      subject: candidate.subject,
      action: candidate.action,
      confidence: candidate.confidence,
    })),
    [{ subject: "app/orphan/page.tsx", action: "remove-route", confidence: "blocked" }],
  );

  const plan = run([
    "plan", "--base", "HEAD", "--with", "routes", "--build", "build-evidence.json", "--allow-dirty", "--json",
  ]);
  assert.equal(plan.status, 1, plan.stderr);
  const planned = JSON.parse(plan.stdout);
  assert.equal(planned.totals.batches, 0);
  assert.deepEqual(planned.blocked.map((item) => item.subject), ["app/orphan/page.tsx"]);

  const missing = run(["report", "--with", "routes", "--json"]);
  assert.equal(missing.status, 4);
  assert.match(missing.stderr, /requires build evidence/);

  const clean = run(["clean", "--all", "--with", "routes", "--dry-run", "--json"]);
  assert.equal(clean.status, 2);
  assert.match(clean.stderr, /routes are report-only/);
});

test("dead-only route callers are reported advisory with dynamic blockers", { skip: !hasEngine }, () => {
  const orphanFixture = join(root, "fixtures", "routes", "orphans");
  const report = spawnSync(process.execPath, [cli, "report", "--with", "routes", "--build", "build-evidence.json", "--json"], {
    cwd: orphanFixture,
    encoding: "utf8",
    env: { ...process.env, SHRIKE_ENGINE: engine },
  });
  assert.equal(report.status, 1, report.stderr);
  const parsed = JSON.parse(report.stdout);
  const routes = parsed.candidates.filter((candidate) => candidate.kind === "unused-route");
  assert.deepEqual(routes.map((candidate) => ({
    subject: candidate.subject,
    confidence: candidate.confidence,
    gaps: candidate.gaps.map((gap) => gap.kind).sort(),
    deadReferrers: candidate.evidence.find((item) => item.kind === "route-references")?.detail,
  })), [{
    subject: "app/api/views/route.ts",
    confidence: "blocked",
    gaps: ["external-caller", "route"],
    deadReferrers: "the route /api/views (GET, POST) has only dead static callers: src/dead.ts; referenced only from dead code: src/dead.ts",
  }]);
  assert.ok(parsed.diagnostics.groups.some((group) => group.code === "route-callers-incomplete"));
  assert.equal(parsed.diagnostics.actionable > 0, true);
});
