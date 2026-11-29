#!/usr/bin/env node
/**
 * End-to-end `clean --session` gate.
 *
 * The session base filters current-state cleanup to files changed since the
 * agent started. Pre-existing dead code outside that set must never enter the
 * plan, and the verified pipeline must still produce a receipt.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "packages", "cli", "src", "main.ts");
const engine = process.env.SHRIKE_ENGINE ?? join(root, "target", "debug", "shrike-engine");
if (!existsSync(engine)) {
  console.error(`SKIP e2e-session: engine not found at ${engine}`);
  process.exit(0);
}

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

function write(cwd, path, content) {
  const full = join(cwd, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function run(cwd, args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, SHRIKE_ENGINE: engine, NO_COLOR: "1", ...env },
  });
}

const directory = mkdtempSync(join(tmpdir(), "shrike-session-"));
try {
  git(directory, ["init", "-q", "-b", "main"]);
  git(directory, ["config", "user.email", "e2e@shrike.local"]);
  git(directory, ["config", "user.name", "E2E"]);
  write(directory, "src/index.ts", 'import { live } from "./live.ts";\nexport const value = live;\n');
  write(directory, "src/live.ts", "export const live = 1;\n");
  write(directory, "src/old-dead.ts", "export function oldDead() { return 1; }\n");
  write(directory, "package.json", `${JSON.stringify({
    name: "session-e2e",
    private: true,
    type: "module",
    main: "./src/index.ts",
  }, null, 2)}\n`);
  write(directory, "shrike.config.json", `${JSON.stringify({
    checks: [{
      name: "session-check",
      command: "node -e \"process.exit(require('fs').existsSync('src/new-dead.ts')?1:0)\"",
      required: true,
      timeoutMs: 30_000,
    }],
  }, null, 2)}\n`);
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-q", "-m", "base"]);
  const base = git(directory, ["rev-parse", "HEAD"]);

  write(directory, "src/new-dead.ts", "export function addedByAgent() { return 2; }\n");
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-q", "-m", "agent"]);

  const brief = run(directory, ["session", "brief", "--base", base, "--json"]);
  assert.equal(brief.status, 1, `session brief exit: ${brief.stderr}`);
  const briefJson = JSON.parse(brief.stdout);
  assert.equal(briefJson.schemaVersion, "1.0");
  assert.ok(briefJson.id.startsWith("brief:"), "session brief id is not content-addressed");
  assert.ok(briefJson.changedFiles.includes("src/new-dead.ts"), "session brief missed the changed file");
  assert.ok(
    briefJson.newlyDead.some((item) => item.symbol === "src/new-dead.ts#addedByAgent"),
    "session brief missed the newly dead symbol",
  );
  assert.ok(
    !briefJson.newlyDead.some((item) => item.symbol.includes("oldDead")),
    "session brief included pre-session dead code",
  );
  assert.match(briefJson.verificationCommand, /clean --session/);
  assert.ok(briefJson.newlyDead.every((item) => item.startLine >= 1 && item.endLine >= item.startLine));

  const missing = run(directory, ["clean", "--session", "--dry-run", "--json"]);
  assert.equal(missing.status, 2, "session without a base should be a usage error");

  const dry = run(directory, ["clean", "--session", "--dry-run", "--json"], { SHRIKE_SESSION_BASE: base });
  assert.equal(dry.status, 1, `dry-run exit: ${dry.stderr}`);
  const planned = JSON.parse(dry.stdout);
  const symbols = planned.batches.flatMap((batch) => batch.symbols);
  assert(symbols.includes("src/new-dead.ts#addedByAgent"), "session-added symbol missing from plan");
  assert(!symbols.some((symbol) => symbol.includes("oldDead")), "pre-session dead code entered the plan");
  assert(!planned.batches.flatMap((batch) => batch.files).includes("src/old-dead.ts"), "pre-session dead file entered the plan");

  const applied = run(directory, ["clean", "--session", "--in-place", "--json"], { SHRIKE_SESSION_BASE: base });
  assert.equal(applied.status, 0, `apply exit: ${applied.stderr} ${applied.stdout}`);
  const output = JSON.parse(applied.stdout);
  assert.equal(output.outcome, "verified");
  assert.equal(output.receipts.length, 1);
  assert.equal(existsSync(join(directory, "src/new-dead.ts")), false, "session file was not deleted");
  assert.equal(existsSync(join(directory, "src/old-dead.ts")), true, "pre-session dead file was deleted");
  const receipt = JSON.parse(readFileSync(join(directory, output.receipts[0]), "utf8"));
  assert.equal(receipt.outcome, "verified");
  assert.ok(receipt.batch.symbols.includes("src/new-dead.ts#__module__"), "receipt missing session file");
  assert.ok(!receipt.batch.symbols.some((symbol) => symbol.includes("oldDead")), "receipt contains pre-session code");
  console.log("ok clean --session filters to changed files and verifies");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
