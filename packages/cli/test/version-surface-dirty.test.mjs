import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = join(root, "packages", "cli", "src", "main.ts");
const engine = process.env.SHRIKE_ENGINE ?? join(root, "target", "debug", "shrike-engine");
const hasEngine = existsSync(engine);

function run(args, cwd = root) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, SHRIKE_ENGINE: engine },
  });
}

test("--version and -v match the version command", () => {
  const expected = run(["version", "--json"]);
  assert.equal(expected.status, 0, expected.stderr);
  for (const args of [["--version", "--json"], ["-v", "--json"]]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), JSON.parse(expected.stdout));
  }
  for (const args of [["--version"], ["-v"]]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, run(["version"]).stdout);
  }
});

test("--version rejects unknown flags", () => {
  const result = run(["--version", "--bogus"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown flag/);
});

test("surface cleanup honors --allow-dirty on a dirty tree", { skip: !hasEngine }, (t) => {
  const work = mkdtempSync(join(tmpdir(), "shrike-surface-dirty-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  for (const [path, content] of Object.entries({
    "package.json": '{"name":"dirty-fixture","private":true}\n',
    "shrike.config.ts": 'export default { checks: [{ name: "noop", command: "node -e \\"process.exit(0)\\"" }] };\n',
    ".env": "USED=1\nUNUSED=2\n",
    "src/index.ts": 'export const value = process.env.USED;\n',
  })) {
    const full = join(work, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  const git = (...args) => spawnSync("git", args, { cwd: work, encoding: "utf8" });
  assert.equal(git("init", "-q").status, 0);
  assert.equal(git("config", "user.email", "test@example.com").status, 0);
  assert.equal(git("config", "user.name", "Test").status, 0);
  assert.equal(git("add", ".").status, 0);
  assert.equal(git("commit", "-q", "-m", "init").status, 0);
  writeFileSync(join(work, "dirty.txt"), "dirty\n");

  const rejected = run(["clean", "--with", "env", "--dry-run", "--json"], work);
  assert.equal(rejected.status, 2, rejected.stderr);
  assert.match(rejected.stderr, /clean working tree/);
  const allowed = run(["clean", "--with", "env", "--dry-run", "--allow-dirty", "--json"], work);
  assert.notEqual(allowed.status, 2, allowed.stderr);
  assert.doesNotMatch(allowed.stderr, /clean working tree/);
});
