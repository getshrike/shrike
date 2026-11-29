#!/usr/bin/env node
/**
 * End-to-end `clean --members` gate.
 *
 * A private member with no project reference is promoted only when the graph
 * carries an exact declaration span. The action runs in a branch worktree,
 * applies the configured check, records deletion coverage, and writes a
 * receipt. Public members stay advisory and must not be removed.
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
  console.error(`SKIP e2e-members: engine not found at ${engine}`);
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

function run(cwd, args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, SHRIKE_ENGINE: engine, NO_COLOR: "1" },
  });
}

const directory = mkdtempSync(join(tmpdir(), "shrike-members-"));
try {
  git(directory, ["init", "-q", "-b", "main"]);
  git(directory, ["config", "user.email", "e2e@shrike.local"]);
  git(directory, ["config", "user.name", "E2E"]);
  write(directory, "package.json", `${JSON.stringify({
    name: "members-e2e",
    private: true,
    type: "module",
    main: "./src/index.ts",
    scripts: { typecheck: "node -e \"process.exit(0)\"" },
  }, null, 2)}\n`);
  write(directory, "src/live.ts", [
    "export class Live {",
    "  used(): number {",
    "    return 1;",
    "  }",
    "",
    "  private secret(): number {",
    "    return 2;",
    "  }",
    "",
    "  #hidden(): number {",
    "    return 3;",
    "  }",
    "",
    "  public advisory(): number {",
    "    return 4;",
    "  }",
    "}",
    "",
  ].join("\n"));
  write(directory, "src/index.ts", 'import { Live } from "./live.ts";\nexport const value = new Live().used();\n');
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-q", "-m", "base"]);

  const dry = run(directory, ["clean", "--members", "--dry-run", "--json"]);
  assert.equal(dry.status, 1, `dry-run exit: ${dry.stderr}`);
  const planned = JSON.parse(dry.stdout);
  const names = planned.removals.map((removal) => removal.name);
  assert.deepEqual(names, ["secret", "#hidden"], `unexpected member removals: ${names.join(", ")}`);
  assert.ok(
    !names.includes("advisory"),
    "a public member must stay advisory",
  );
  assert.ok(
    planned.removals.every((removal) => removal.startLine >= 1 && removal.endLine >= removal.startLine),
    "a removal is missing its exact line span",
  );

  const applied = run(directory, ["clean", "--members", "--json"]);
  assert.equal(applied.status, 0, `apply exit: ${applied.stderr} ${applied.stdout}`);
  const output = JSON.parse(applied.stdout);
  assert.equal(output.outcome, "verified");
  assert.equal(output.receipts.length, 1);
  const receipt = JSON.parse(readFileSync(join(directory, output.receipts[0]), "utf8"));
  assert.equal(receipt.batch.action, "remove-member");
  assert.deepEqual(receipt.batch.symbols, ["src/live.ts#secret", "src/live.ts##hidden"]);
  assert.equal(receipt.deletionCoverage.verdict, "complete");
  assert.equal(receipt.deletionCoverage.removedLines, 6);

  const branches = git(directory, ["branch", "--list", "shrike/cleanup-members-*"])
    .split("\n")
    .map((line) => line.trim().replace(/^\* /, ""))
    .filter(Boolean);
  assert.equal(branches.length, 1, "expected one member-removal branch");
  const branchSource = git(directory, ["show", `${branches[0]}:src/live.ts`]);
  assert.ok(!branchSource.includes("secret"), "the private member was not removed");
  assert.ok(!branchSource.includes("#hidden"), "the private field was not removed");
  assert.ok(branchSource.includes("advisory"), "the public member must stay in place");
  assert.ok(branchSource.includes("used"), "the live member must stay in place");
  console.log("ok clean --members removes private members, keeps public members, and verifies");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
