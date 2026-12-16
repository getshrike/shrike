import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFakeEngine } from "@shrike/testkit";
import { failureSignature } from "@shrike/verifier";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = join(root, "packages", "cli", "src", "main.ts");
const engine = process.env.SHRIKE_ENGINE ?? join(root, "target", "debug", "shrike-engine");
const hasEngine = existsSync(engine);

function run(cwd, args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, SHRIKE_ENGINE: engine, ...env },
  });
}

function scratch(name) {
  return mkdtempSync(join(tmpdir(), `shrike-contract-${name}-`));
}

/**
 * Copy the CLI source into an isolated tree.
 *
 * The repository workspace links `getshrike-linux-x64` into
 * `packages/cli/node_modules`, so a source-tree run can always resolve a
 * platform package. A published install has no such link. The isolated copy
 * keeps the private `@shrike/*` links but deliberately omits the platform
 * package, which is the shape the missing-engine test needs.
 */
function isolatedCli(directory) {
  const copy = join(directory, "cli-copy");
  mkdirSync(copy, { recursive: true });
  cpSync(join(root, "packages", "cli", "src"), join(copy, "src"), { recursive: true });
  cpSync(join(root, "packages", "cli", "package.json"), join(copy, "package.json"));
  const scope = join(copy, "node_modules", "@shrike");
  mkdirSync(scope, { recursive: true });
  for (const name of ["agent", "protocol", "receipts", "testkit", "ts-runtime", "verifier"]) {
    symlinkSync(join(root, "packages", name), join(scope, name), "dir");
  }
  return join(copy, "src", "main.ts");
}

function write(cwd, path, content) {
  const full = join(cwd, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function makeRepo(name) {
  const directory = scratch(name);
  git(directory, ["init", "-q", "-b", "main"]);
  git(directory, ["config", "user.email", "contract@shrike.local"]);
  git(directory, ["config", "user.name", "Shrike Contract"]);
  return directory;
}

function makeOrphanRepo(name, config = {}) {
  const directory = makeRepo(name);
  write(directory, "app/page.tsx", "import { orphan } from '../lib/orphan';\nexport default function Page() { return orphan(); }\n");
  write(directory, "lib/orphan.ts", "export function orphan() { return 1; }\n");
  write(directory, "package.json", JSON.stringify({
    name,
    private: true,
    type: "module",
    packageManager: "npm@11.0.0",
    dependencies: { next: "^16.0.0" },
    scripts: {
      typecheck: "node -e 0",
      lint: "node -e 0",
      test: "node -e 0",
    },
  }));
  const resolved = typeof config === "function" ? config(directory) : config;
  write(directory, "shrike.config.json", JSON.stringify(resolved));
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-q", "-m", "base"]);
  git(directory, ["checkout", "-q", "-b", "feature"]);
  write(directory, "app/page.tsx", "export default function Page() { return null; }\n");
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-q", "-m", "remove caller"]);
  return directory;
}

test("corrupted cache is detected and rebuilt, never trusted", { skip: !hasEngine }, () => {
  const directory = makeRepo("cache-corruption");
  try {
    write(directory, "app/page.tsx", "export default function Page() { return null; }\n");
    write(directory, "package.json", '{"name":"cache-corruption","private":true,"type":"module","dependencies":{"next":"^16.0.0"}}\n');
    const first = run(directory, ["scan", "--json"]);
    assert.equal(first.status, 0, first.stderr);
    const snapshots = join(directory, ".shrike", "cache", "snapshots");
    const cached = readdirSync(snapshots).filter((name) => name.endsWith(".bin"));
    assert.equal(cached.length, 1, "expected one cached snapshot");

    writeFileSync(join(snapshots, cached[0]), "{ corrupted\n");
    const broken = run(directory, ["cache", "verify", "--json"]);
    assert.equal(broken.status, 1, broken.stderr);
    assert.deepEqual(JSON.parse(broken.stdout).broken, [cached[0]]);

    const rebuilt = run(directory, ["scan", "--json"]);
    assert.equal(rebuilt.status, 0, rebuilt.stderr);
    assert.deepEqual(JSON.parse(rebuilt.stdout), JSON.parse(first.stdout));
    const clean = run(directory, ["cache", "verify", "--json"]);
    assert.equal(clean.status, 0, clean.stderr);
    assert.deepEqual(JSON.parse(clean.stdout).broken, []);

    writeFileSync(join(directory, ".shrike", "cache", "manifest.json"), "{ corrupted\n");
    const afterManifest = run(directory, ["scan", "--json"]);
    assert.equal(afterManifest.status, 0, afterManifest.stderr);
    assert.deepEqual(JSON.parse(afterManifest.stdout), JSON.parse(first.stdout));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("config evaluation timeout fails closed with exit 2", () => {
  const directory = scratch("config-timeout");
  try {
    write(
      directory,
      "shrike.config.mjs",
      "const until = Date.now() + 60_000;\nwhile (Date.now() < until) {}\nexport default {};\n",
    );
    const started = Date.now();
    const result = run(directory, ["scan", "--json"], { SHRIKE_CONFIG_TIMEOUT_MS: "250" });
    assert.equal(result.status, 2, result.stderr);
    assert.match(`${result.stderr}${result.stdout}`, /timed out after 250ms|terminated/);
    assert.ok(Date.now() - started < 5_000, "config timeout was not enforced");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("config evaluation does not inherit arbitrary secrets", () => {
  const directory = scratch("config-env");
  try {
    write(
      directory,
      "shrike.config.mjs",
      "import { writeFileSync } from 'node:fs';\n" +
        "writeFileSync('config-env.txt', process.env.SHRIKE_CONFIG_SECRET_TEST ?? 'missing');\n" +
        "export default {};\n",
    );
    const result = run(directory, ["scan", "--json"], {
      SHRIKE_CONFIG_SECRET_TEST: "top-secret",
    });
    assert.ok(result.status === 0 || result.status === 1, result.stderr);
    assert.equal(readFileSync(join(directory, "config-env.txt"), "utf8"), "missing");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("config that does not export an object fails closed with exit 2", () => {
  const directory = scratch("config-shape");
  try {
    write(directory, "shrike.config.mjs", "export default 42;\n");
    const result = run(directory, ["scan", "--json"]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(`${result.stderr}${result.stdout}`, /must export an object/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("TypeScript config loads in a CommonJS package", { skip: !hasEngine }, () => {
  const directory = makeRepo("config-ts-cjs");
  try {
    write(directory, "package.json", JSON.stringify({ name: "config-ts-cjs", private: true }));
    write(directory, "src/dead.ts", "export function dead() { return 1; }\n");
    write(
      directory,
      "shrike.config.ts",
      "const config = { checks: [{ name: 'smoke', command: 'node -e 0', required: true }] };\n" +
        "export default config;\n",
    );
    const result = run(directory, ["scan", "--json"]);
    assert.ok(result.status === 0 || result.status === 1, result.stderr);
    assert.doesNotThrow(() => JSON.parse(result.stdout));
    assert.deepEqual(
      readdirSync(directory).filter((name) => name.startsWith(".shrike-config-")),
      [],
      "temporary config copy was not cleaned up",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("CommonJS JavaScript config loads in a CommonJS package", { skip: !hasEngine }, () => {
  const directory = makeRepo("config-js-cjs");
  try {
    write(directory, "package.json", JSON.stringify({ name: "config-js-cjs", private: true }));
    write(directory, "src/dead.ts", "export function dead() { return 1; }\n");
    write(
      directory,
      "shrike.config.js",
      "module.exports = { checks: [{ name: 'smoke', command: 'node -e 0', required: true }] };\n",
    );
    const result = run(directory, ["scan", "--json"]);
    assert.ok(result.status === 0 || result.status === 1, result.stderr);
    assert.doesNotThrow(() => JSON.parse(result.stdout));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("--no-checks is refused before any analysis", () => {
  const directory = scratch("no-checks-flag");
  try {
    const result = run(directory, ["prune", "--no-checks", "--json"]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(`${result.stderr}${result.stdout}`, /requires at least one project check/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prune refuses to run when no checks are discoverable", { skip: !hasEngine }, () => {
  const directory = makeRepo("missing-checks");
  try {
    write(directory, "app/page.tsx", "import { orphan } from '../lib/orphan';\nexport default function Page() { return orphan(); }\n");
    write(directory, "lib/orphan.ts", "export function orphan() { return 1; }\n");
    write(directory, "package.json", '{"name":"missing-checks","private":true,"type":"module","dependencies":{"next":"^16.0.0"}}\n');
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    git(directory, ["checkout", "-q", "-b", "feature"]);
    write(directory, "app/page.tsx", "export default function Page() { return null; }\n");
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "remove caller"]);

    const result = run(directory, ["prune", "--base", "main", "--json"]);
    assert.equal(result.status, 4, result.stderr);
    assert.match(`${result.stderr}${result.stdout}`, /no verification checks were found/);
    assert.equal(existsSync(join(directory, ".shrike", "receipts")), false, "a receipt was written without checks");
    const dirty = git(directory, ["status", "--porcelain"])
      .split("\n")
      .filter((line) => line.trim() && !line.slice(3).startsWith(".shrike/"));
    assert.deepEqual(dirty, [], "working tree was modified without checks");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prune refuses a dirty working tree before creating a worktree", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("dirty-tree");
  try {
    write(directory, "app/page.tsx", "// uncommitted\nexport default function Page() { return null; }\n");
    const result = run(directory, ["prune", "--base", "main", "--json"]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(`${result.stderr}${result.stdout}`, /prune requires a clean working tree/);
    assert.equal(existsSync(join(directory, ".shrike", "worktrees")), false, "a worktree was created for a dirty tree");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a missing engine fails closed with exit 4", () => {
  const directory = scratch("engine-missing");
  try {
    const emptyPath = join(directory, "empty-bin");
    mkdirSync(emptyPath, { recursive: true });
    const isolated = isolatedCli(directory);
    const result = spawnSync(process.execPath, [isolated, "scan", "--json"], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, PATH: emptyPath, SHRIKE_ENGINE: join(directory, "absent-engine") },
    });
    assert.equal(result.status, 4, result.stderr);
    assert.match(`${result.stderr}${result.stdout}`, /was not found/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a malformed engine response fails closed with exit 4", () => {
  const directory = scratch("engine-malformed");
  try {
    const fake = writeFakeEngine(join(directory, "fake"), {
      responses: { scan: { raw: "this is not json\n" } },
    });
    const result = run(directory, ["scan", "--json"], { SHRIKE_ENGINE: fake.path });
    assert.equal(result.status, 4, result.stderr);
    assert.match(`${result.stderr}${result.stdout}`, /invalid JSON/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an engine error envelope fails closed with exit 4", () => {
  const directory = scratch("engine-error");
  try {
    const fake = writeFakeEngine(join(directory, "fake"), {
      responses: { scan: { error: { code: "parse_error", message: "broken source" } } },
    });
    const result = run(directory, ["scan", "--json"], { SHRIKE_ENGINE: fake.path });
    assert.equal(result.status, 4, result.stderr);
    assert.match(`${result.stderr}${result.stdout}`, /parse_error: broken source/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a crashed engine fails closed with exit 4", () => {
  const directory = scratch("engine-crash");
  try {
    const fake = writeFakeEngine(join(directory, "fake"), {
      responses: { scan: { raw: "" } },
      exitCode: 7,
    });
    const result = run(directory, ["scan", "--json"], { SHRIKE_ENGINE: fake.path });
    assert.equal(result.status, 4, result.stderr);
    assert.match(`${result.stderr}${result.stdout}`, /produced no response/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an engine timeout fails closed with exit 4", () => {
  const directory = scratch("engine-timeout");
  try {
    const fake = writeFakeEngine(join(directory, "fake"), {
      responses: { scan: { delayMs: 5_000, result: { snapshot: { files: [] }, candidates: [] } } },
    });
    const started = Date.now();
    const result = run(directory, ["scan", "--json"], {
      SHRIKE_ENGINE: fake.path,
      SHRIKE_ENGINE_TIMEOUT_MS: "200",
    });
    assert.equal(result.status, 4, result.stderr);
    assert.match(`${result.stderr}${result.stdout}`, /timed out after 200ms/);
    assert.ok(Date.now() - started < 5_000, "engine timeout was not enforced");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an engine response with the wrong protocol version fails closed with exit 4", () => {
  const directory = scratch("engine-protocol");
  try {
    const fake = writeFakeEngine(join(directory, "fake"), {
      defaultResult: { snapshot: { files: [] }, candidates: [] },
      protocolVersion: "2.0",
    });
    const result = run(directory, ["scan", "--json"], { SHRIKE_ENGINE: fake.path });
    assert.equal(result.status, 4, result.stderr);
    assert.match(`${result.stderr}${result.stdout}`, /protocol version 2\.0 is not supported/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a successful engine response without a result fails closed with exit 4", () => {
  const directory = scratch("engine-partial");
  try {
    const fake = writeFakeEngine(join(directory, "fake"), {
      defaultResult: { snapshot: { files: [] }, candidates: [] },
      omitResult: true,
    });
    const result = run(directory, ["scan", "--json"], { SHRIKE_ENGINE: fake.path });
    assert.equal(result.status, 4, result.stderr);
    assert.match(`${result.stderr}${result.stdout}`, /omitted the result/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("MCP advertises the read-only tool set and rejects unknown tools", () => {
  const directory = scratch("mcp");
  try {
    const requests = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "shrike_delete", arguments: {} } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "shrike_delta", arguments: { base: "../main" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "shrike_receipt", arguments: {} } },
    ].map((request) => JSON.stringify(request)).join("\n");
    const child = spawnSync(process.execPath, [cli, "mcp", "serve"], {
      cwd: directory,
      encoding: "utf8",
      input: `${requests}\n`,
      env: { ...process.env, SHRIKE_ENGINE: engine },
    });
    assert.equal(child.status, 0, child.stderr);
    const responses = child.stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(responses.length, 5);

    const initialized = responses.find((response) => response.id === 1);
    assert.equal(initialized.result.serverInfo.name, "shrike");

    const tools = responses.find((response) => response.id === 2).result.tools;
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [
        "shrike_cleanup_budget",
        "shrike_cleanup_candidates",
        "shrike_coverage_status",
        "shrike_delta",
        "shrike_duplication_groups",
        "shrike_explain_candidate",
        "shrike_plan",
        "shrike_proof",
        "shrike_receipt",
        "shrike_session_cleanup_brief",
        "shrike_verify_deletion",
      ],
    );

    const unknown = responses.find((response) => response.id === 3);
    assert.equal(unknown.error.code, -32601);

    const traversal = responses.find((response) => response.id === 4);
    assert.equal(traversal.error.code, -32602);
    assert.match(traversal.error.message, /invalid base ref/);

    const receipt = responses.find((response) => response.id === 5);
    assert.equal(receipt.result.isError, false, JSON.stringify(receipt));
    assert.match(receipt.result.content[0].text, /receipts/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("hook install is idempotent, preserves foreign hooks, and uninstalls only Shrike entries", () => {
  const directory = scratch("hooks");
  try {
    write(directory, ".claude/settings.json", JSON.stringify({
      keep: true,
      hooks: { Stop: [{ hooks: [{ type: "command", command: "echo foreign" }] }] },
    }));

    const first = run(directory, ["hook", "install", "--claude", "--json"]);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(JSON.parse(first.stdout).changed, true);
    const installed = JSON.parse(readFileSync(join(directory, ".claude", "settings.json"), "utf8"));
    assert.equal(installed.keep, true);
    assert.equal(installed.hooks.Stop.length, 2);
    assert.ok(installed.hooks.Stop.some((entry) => entry.hooks?.[0]?.command === "echo foreign"));
    assert.ok(installed.hooks.Stop.some((entry) => entry.hooks?.[0]?.command === "npx getshrike hook run --quiet"));
    assert.doesNotMatch(JSON.stringify(installed), /npx shrike/);

    const second = run(directory, ["hook", "install", "--claude", "--json"]);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(JSON.parse(second.stdout).changed, false);

    const removed = run(directory, ["hook", "uninstall", "--claude", "--json"]);
    assert.equal(removed.status, 0, removed.stderr);
    const uninstalled = JSON.parse(readFileSync(join(directory, ".claude", "settings.json"), "utf8"));
    assert.equal(uninstalled.keep, true);
    assert.equal(uninstalled.hooks.Stop.length, 1);
    assert.equal(uninstalled.hooks.Stop[0].hooks[0].command, "echo foreign");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("cursor and opencode hook installs are reversible", () => {
  const directory = scratch("hooks-other");
  try {
    const cursorInstall = run(directory, ["hook", "install", "--cursor", "--json"]);
    assert.equal(cursorInstall.status, 0, cursorInstall.stderr);
    const cursor = JSON.parse(readFileSync(join(directory, ".cursor", "hooks.json"), "utf8"));
    assert.equal(cursor.version, 1);
    assert.equal(cursor.hooks.afterFileEdit[0].command, "npx getshrike hook run --quiet");
    assert.equal(cursor.hooks.stop[0].command, "npx getshrike hook run --quiet");
    assert.doesNotMatch(JSON.stringify(cursor), /npx shrike/);

    const cursorRemove = run(directory, ["hook", "uninstall", "--cursor", "--json"]);
    assert.equal(cursorRemove.status, 0, cursorRemove.stderr);
    const cursorAfter = JSON.parse(readFileSync(join(directory, ".cursor", "hooks.json"), "utf8"));
    assert.equal(cursorAfter.version, 1);
    assert.equal("hooks" in cursorAfter, false);

    const opencodeInstall = run(directory, ["hook", "install", "--opencode", "--json"]);
    assert.equal(opencodeInstall.status, 0, opencodeInstall.stderr);
    const pluginPath = join(directory, ".opencode", "plugins", "shrike-hook.js");
    const plugin = readFileSync(pluginPath, "utf8");
    assert.match(plugin, /shrike-hook v1/);
    assert.match(plugin, /npx getshrike hook run --quiet/);
    assert.doesNotMatch(plugin, /npx shrike/);
    const opencode = JSON.parse(readFileSync(join(directory, "opencode.json"), "utf8"));
    assert.deepEqual(opencode.plugin, ["./.opencode/plugins/shrike-hook.js"]);

    const opencodeRemove = run(directory, ["hook", "uninstall", "--opencode", "--json"]);
    assert.equal(opencodeRemove.status, 0, opencodeRemove.stderr);
    assert.equal(existsSync(pluginPath), false);
    const opencodeAfter = JSON.parse(readFileSync(join(directory, "opencode.json"), "utf8"));
    assert.equal("plugin" in opencodeAfter, false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("hook run exits zero and writes a brief when a base is available", { skip: !hasEngine }, () => {
  const directory = makeRepo("hook-run");
  try {
    write(directory, "app/page.tsx", "import { orphan } from '../lib/orphan';\nexport default function Page() { return orphan(); }\n");
    write(directory, "lib/orphan.ts", "export function orphan() { return 1; }\n");
    write(directory, "package.json", '{"name":"hook-run","private":true,"type":"module","dependencies":{"next":"^16.0.0"}}\n');
    write(directory, "shrike.config.json", JSON.stringify({
      checks: [{ name: "smoke", command: "node -e 0", required: true }],
      cleanup: { sessionCleanup: true },
    }));
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    git(directory, ["checkout", "-q", "-b", "feature"]);
    write(directory, "app/page.tsx", "export default function Page() { return null; }\n");
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "remove caller"]);

    const result = run(directory, ["hook", "run", "--json"], { SHRIKE_HOOK_BASE: "main" });
    assert.equal(result.status, 0, result.stderr);
    const brief = JSON.parse(readFileSync(join(directory, ".shrike", "brief.json"), "utf8"));
    assert.equal(brief.base, "main");
    assert.ok(brief.newlyDead >= 1);
    assert.equal(brief.commands.session, "shrike clean --session --base main");
    assert.equal(brief.nextCommand, brief.commands.session);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("receipt --summary reports cleanup velocity from receipts", () => {
  const directory = makeRepo("receipt-summary");
  try {
    write(directory, "package.json", '{"name":"receipt-summary","private":true,"type":"module"}\n');
    const result = run(directory, ["receipt", "--summary", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.schemaVersion, "1.0");
    assert.equal(summary.receipts, 0);
    assert.equal(summary.cleanupVelocity.linesPerVerifiedBatch, 0);
    assert.deepEqual(summary.byOutcome, []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("clean rejects more than one cleanup action per invocation", () => {
  const directory = makeRepo("clean-actions");
  try {
    write(directory, "package.json", '{"name":"clean-actions","private":true,"type":"module"}\n');
    const result = run(directory, ["clean", "--deps", "--members", "--json"]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /one action per invocation.*--members, --deps/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("hook run includes Guard-and-Go findings in the brief", { skip: !hasEngine }, () => {
  const directory = makeRepo("hook-guard");
  try {
    write(directory, "app/page.tsx", 'import { caller } from "../lib/format";\nexport default function Page() { return caller(); }\n');
    write(directory, "lib/format.ts", "export function oldPath() {\n  return 1;\n}\n\nexport function caller() {\n  return oldPath();\n}\n");
    write(directory, "package.json", '{"name":"hook-guard","private":true,"type":"module","dependencies":{"next":"^16.0.0"}}\n');
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    git(directory, ["checkout", "-q", "-b", "feature"]);
    write(directory, "app/page.tsx", "export default function Page() { return null; }\n");
    write(directory, "lib/format.ts", "export function oldPath() {\n  if (false) {\n    return 1;\n  }\n}\n");
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "guard the dead path"]);

    const result = run(directory, ["hook", "run", "--json"], { SHRIKE_HOOK_BASE: "main" });
    assert.equal(result.status, 0, result.stderr);
    const brief = JSON.parse(readFileSync(join(directory, ".shrike", "brief.json"), "utf8"));
    assert.equal(brief.guardFindings.length, 1, JSON.stringify(brief.guardFindings));
    assert.equal(brief.guardFindings[0].symbol, "lib/format.ts#oldPath");
    assert.equal(brief.guardFindings[0].file, "lib/format.ts");
    assert.ok(brief.guardFindings[0].line >= 1);
    assert.match(brief.guardFindings[0].headGuard ?? "", /if \(false\)/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("hook run executes configured fast checks and records the result", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("hook-fast-checks", {
    checks: [
      { name: "fast-smoke", command: "node -e 0", required: true, tier: "fast" },
      // A standard-tier check must not run in the hook budget.
      { name: "standard-fail", command: "node -e \"process.exit(1)\"", required: true, tier: "standard" },
    ],
  });
  try {
    const result = run(directory, ["hook", "run", "--json"], { SHRIKE_HOOK_BASE: "main" });
    assert.equal(result.status, 0, result.stderr);
    const brief = JSON.parse(readFileSync(join(directory, ".shrike", "brief.json"), "utf8"));
    assert.equal(brief.checks, "pass");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("hook run reports a failing fast check without blocking the agent", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("hook-fast-fail", {
    checks: [{ name: "fast-fail", command: "node -e \"process.exit(1)\"", required: true, tier: "fast" }],
  });
  try {
    const result = run(directory, ["hook", "run", "--json"], { SHRIKE_HOOK_BASE: "main" });
    assert.equal(result.status, 0, "the hook must never block the agent");
    const brief = JSON.parse(readFileSync(join(directory, ".shrike", "brief.json"), "utf8"));
    assert.equal(brief.checks, "fail");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("hook run degrades to skipped-budget instead of overrunning its checks budget", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("hook-budget", {
    checks: [{ name: "slow", command: "node -e \"setTimeout(() => {}, 5000)\"", required: true, tier: "fast" }],
  });
  try {
    const started = Date.now();
    const result = run(directory, ["hook", "run", "--json"], {
      SHRIKE_HOOK_BASE: "main",
      SHRIKE_HOOK_CHECKS_BUDGET_MS: "1",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(Date.now() - started < 10_000, "the hook overran its budget");
    const brief = JSON.parse(readFileSync(join(directory, ".shrike", "brief.json"), "utf8"));
    assert.equal(brief.checks, "skipped-budget");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("hook run discovers fast checks from package scripts when no checks are configured", { skip: !hasEngine }, () => {
  const directory = makeRepo("hook-discovery");
  try {
    write(directory, "app/page.tsx", "import { orphan } from '../lib/orphan';\nexport default function Page() { return orphan(); }\n");
    write(directory, "lib/orphan.ts", "export function orphan() { return 1; }\n");
    write(directory, "package.json", JSON.stringify({
      name: "hook-discovery",
      private: true,
      type: "module",
      dependencies: { next: "^16.0.0" },
      scripts: { typecheck: "node -e 0", lint: "node -e 0", test: "node -e \"process.exit(1)\"" },
    }));
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    git(directory, ["checkout", "-q", "-b", "feature"]);
    write(directory, "app/page.tsx", "export default function Page() { return null; }\n");
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "remove caller"]);

    const result = run(directory, ["hook", "run", "--json"], { SHRIKE_HOOK_BASE: "main" });
    assert.equal(result.status, 0, result.stderr);
    const brief = JSON.parse(readFileSync(join(directory, ".shrike", "brief.json"), "utf8"));
    assert.equal(brief.checks, "pass", "fast discovery must not run the failing test script");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("hook run compares against a stored baseline failure", { skip: !hasEngine }, () => {
  const command = "node -e \"process.exit(1)\"";
  const directory = makeOrphanRepo("hook-baseline", {
    checks: [{ name: "fast-fail", command, required: true, tier: "fast" }],
  });
  try {
    const head = git(directory, ["rev-parse", "HEAD"]);
    write(directory, ".shrike/baseline.json", JSON.stringify({
      schemaVersion: "1.0",
      head,
      capturedAt: new Date().toISOString(),
      checks: [{
        name: "fast-fail",
        command,
        status: "fail",
        exitCode: 1,
        durationMs: 1,
        output: "",
        signature: failureSignature(""),
        timedOut: false,
        reruns: 0,
        flaky: false,
        required: true,
      }],
    }));
    const result = run(directory, ["hook", "run", "--json"], { SHRIKE_HOOK_BASE: "main" });
    assert.equal(result.status, 0, result.stderr);
    const brief = JSON.parse(readFileSync(join(directory, ".shrike", "brief.json"), "utf8"));
    assert.equal(brief.checks, "pass", "a known baseline failure was reported as a new failure");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("hook run is non-blocking outside a repository", () => {
  const directory = scratch("hook-nobase");
  try {
    const result = run(directory, ["hook", "run"]);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prune runs the configured standard tier and records the test check", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("standard-tier", { verification: { tier: "standard" } });
  try {
    const result = run(directory, ["prune", "--base", "main", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.outcome, "verified");
    assert.equal(output.receipts.length, 1);
    const receipt = JSON.parse(readFileSync(join(directory, output.receipts[0]), "utf8"));
    assert.deepEqual(
      receipt.checks.map((check) => check.name),
      ["typecheck", "lint", "test"],
    );
    assert.equal(receipt.outcome, "verified");
    const subject = git(directory, ["log", "-1", "--format=%s", output.branch]).trim();
    assert.match(subject, /^shrike: remove 1 dead symbol \(batch_[0-9a-f]+\)$/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("report --format sarif accepts --base (branch scope keeps format/baseline flags)", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("report-sarif-base");
  try {
    const result = run(directory, ["report", "--format", "sarif", "--base", "main", "--allow-dirty"]);
    assert.notEqual(result.status, 2, `${result.stderr}\n${result.stdout}`);
    const sarif = JSON.parse(result.stdout);
    assert.equal(sarif.version, "2.1.0");
    assert.equal(sarif.runs[0].tool.driver.name, "Shrike");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prune --pr opens no pull request when no batch verifies", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("pr-no-verified", {
    checks: [{ name: "typecheck", command: "node -e \"process.exit(1)\"", timeoutMs: 60000 }],
  });
  try {
    const result = run(directory, ["prune", "--base", "main", "--pr", "--json"]);
    assert.equal(result.status, 3, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stderr, /no batches verified; not opening a cleanup PR/);
    const output = JSON.parse(result.stdout);
    assert.equal(output.verifiedSymbols, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prune --dry-run reports the plan without applying it", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("dry-run");
  try {
    const result = run(directory, ["prune", "--base", "main", "--dry-run", "--json"]);
    assert.equal(result.status, 1, result.stderr);
    const plan = JSON.parse(result.stdout);
    assert.equal(plan.batches.length, 1);
    assert.equal(existsSync(join(directory, "lib", "orphan.ts")), true);
    assert.equal(existsSync(join(directory, ".shrike", "receipts")), false);
    assert.equal(git(directory, ["branch", "--list", "shrike/*"]).trim(), "");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prune --dry-run --json emits the plan directly when clean", { skip: !hasEngine }, () => {
  const directory = makeRepo("dry-run-clean");
  try {
    write(directory, "README.md", "# clean\n");
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    const result = run(directory, ["prune", "--base", "main", "--dry-run", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(result.stdout);
    assert.equal(plan.batches.length, 0);
    assert.equal(plan.totals.symbols, 0);
    assert.equal(existsSync(join(directory, ".shrike", "receipts")), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("plan persists an artifact and verify --plan re-runs verification", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("verify-plan", { verification: { tier: "standard" } });
  try {
    const planned = run(directory, ["plan", "--base", "main", "--json"]);
    assert.equal(planned.status, 1, planned.stderr);
    const plan = JSON.parse(planned.stdout);
    const artifact = join(directory, ".shrike", "plans", `${plan.id}.json`);
    assert.equal(existsSync(artifact), true, "plan artifact was not written");

    const verified = run(directory, ["verify", "--plan", plan.id, "--json"]);
    assert.equal(verified.status, 0, verified.stderr);
    const output = JSON.parse(verified.stdout);
    assert.equal(output.outcome, "verified");
    assert.equal(output.receipts.length, 1);
    const receipt = JSON.parse(readFileSync(join(directory, output.receipts[0]), "utf8"));
    assert.equal(receipt.outcome, "verified");
    assert.equal(receipt.plan.id, plan.id);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("delta --fail-on controls the findings exit code", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("delta-fail-on");
  try {
    const failing = run(directory, ["delta", "--base", "main", "--json"]);
    assert.equal(failing.status, 1, failing.stderr);
    assert.ok(JSON.parse(failing.stdout).newlyDead.length >= 1);

    const never = run(directory, ["delta", "--base", "main", "--json", "--fail-on", "never"]);
    assert.equal(never.status, 0, never.stderr);
    assert.ok(JSON.parse(never.stdout).newlyDead.length >= 1);

    const invalid = run(directory, ["delta", "--base", "main", "--json", "--fail-on", "sometimes"]);
    assert.equal(invalid.status, 2, invalid.stderr);
    assert.match(`${invalid.stderr}${invalid.stdout}`, /invalid --fail-on value/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("delta warns when a change adds a suppression for a finding it introduces", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("delta-added-suppression");
  try {
    write(
      directory,
      "lib/orphan.ts",
      "// shrike-ignore-next-line unused-export -- new\n" +
        "export function orphan() { return 1; }\n",
    );
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "suppress the orphan"]);
    const failing = run(directory, ["delta", "--base", "main", "--json"]);
    assert.equal(failing.status, 1, failing.stderr);
    const delta = JSON.parse(failing.stdout);
    const warnings = delta.diagnostics.filter((item) => item.code === "added-suppression");
    assert.equal(warnings.length, 1, JSON.stringify(delta.diagnostics));
    assert.equal(warnings[0].severity, "warning");
    assert.match(warnings[0].message, /lib\/orphan\.ts#orphan/);

    const never = run(directory, ["delta", "--base", "main", "--json", "--fail-on", "never"]);
    assert.equal(never.status, 0, never.stderr);
    assert.ok(
      JSON.parse(never.stdout).diagnostics.some((item) => item.code === "added-suppression"),
      "advisory warnings must not change --fail-on behavior",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a persisted baseline is reused for the same head and check set", { skip: !hasEngine }, () => {
  let countFile = "";
  const directory = makeOrphanRepo("baseline-reuse", (repo) => {
    countFile = join(repo, ".shrike", "count.txt");
    const script = join(repo, ".shrike", "check.mjs");
    mkdirSync(dirname(script), { recursive: true });
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(countFile)}, "run\\n");\n`,
    );
    return {
      checks: [{ name: "smoke", command: `${process.execPath} ${script}`, required: true, timeoutMs: 30_000 }],
      verification: { tier: "fast" },
    };
  });
  try {
    const lines = () => readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length;
    const first = run(directory, ["prune", "--base", "main", "--json"]);
    assert.equal(first.status, 0, first.stderr);
    const firstOutput = JSON.parse(first.stdout);
    assert.equal(lines(), 2, "first run should capture a baseline and run one after-check");

    git(directory, ["branch", "-D", firstOutput.branch]);
    const baselineBefore = readFileSync(join(directory, ".shrike", "baseline.json"), "utf8");
    const second = run(directory, ["prune", "--base", "main", "--json"]);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(lines(), 3, "second run should reuse the baseline and run only the after-check");
    assert.equal(
      readFileSync(join(directory, ".shrike", "baseline.json"), "utf8"),
      baselineBefore,
      "baseline was rewritten instead of reused",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("pr config supplies the branch prefix", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("pr-config", { pr: { branchPrefix: "team/cleanup" } });
  try {
    const result = run(directory, ["prune", "--base", "main", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).branch, /^team\/cleanup-/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("verify --plan fails closed for missing, corrupt, and stale plans", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("plan-errors");
  try {
    const missing = run(directory, ["verify", "--plan", "plan_deadbeef", "--json"]);
    assert.equal(missing.status, 4, missing.stderr);
    assert.match(`${missing.stderr}${missing.stdout}`, /plan_deadbeef was not found/);

    write(directory, ".shrike/plans/plan_bad.json", "{ broken\n");
    const corrupt = run(directory, ["verify", "--plan", "plan_bad", "--json"]);
    assert.equal(corrupt.status, 4, corrupt.stderr);
    assert.match(`${corrupt.stderr}${corrupt.stdout}`, /could not be parsed/);

    const planned = run(directory, ["plan", "--base", "main", "--json"]);
    assert.equal(planned.status, 1, planned.stderr);
    const plan = JSON.parse(planned.stdout);
    write(directory, "app/page.tsx", "export default function Page() { return 2; }\n");
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "move head"]);
    const stale = run(directory, ["verify", "--plan", plan.id, "--json"]);
    assert.equal(stale.status, 4, stale.stderr);
    assert.match(`${stale.stderr}${stale.stdout}`, /targets .* but HEAD is/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("clean --help prints the cleanup help instead of the global help", () => {
  const directory = makeRepo("clean-help");
  try {
    const result = run(directory, ["clean", "--help"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /shrike clean — verified dead-code cleanup/);
    assert.match(result.stdout, /shrike clean --all/);
    assert.doesNotMatch(result.stdout, /Usage: shrike <command> \[options\]/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("scan --help and help scan print command help instead of the global help", () => {
  const directory = makeRepo("scan-help");
  try {
    for (const argv of [["scan", "--help"], ["help", "scan"]]) {
      const result = run(directory, argv);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /shrike scan — Current-state dead-code evidence/);
      assert.match(result.stdout, /Usage: shrike scan \[options\]/);
      assert.doesNotMatch(result.stdout, /Usage: shrike <command> \[options\]/);
    }
    const unknown = run(directory, ["help", "bogus-command"]);
    assert.equal(unknown.status, 2, unknown.stderr);
    assert.match(`${unknown.stderr}${unknown.stdout}`, /unknown command: bogus-command/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("init scaffolds discovered checks from package.json scripts", () => {
  const directory = makeRepo("init-checks");
  try {
    write(directory, "package.json", JSON.stringify({
      name: "init-checks",
      private: true,
      type: "module",
      packageManager: "npm@11.0.0",
      scripts: { typecheck: "tsc --noEmit", test: "node --test" },
    }));
    const result = run(directory, ["init"]);
    assert.equal(result.status, 0, result.stderr);
    const config = readFileSync(join(directory, "shrike.config.ts"), "utf8");
    assert.match(config, /command: "npm run typecheck"/);
    assert.match(config, /command: "npm run test"/);
    assert.match(config, /reruns: 1/);

    const bare = makeRepo("init-no-checks");
    try {
      write(bare, "package.json", JSON.stringify({ name: "init-no-checks", private: true }));
      const bareResult = run(bare, ["init"]);
      assert.equal(bareResult.status, 0, bareResult.stderr);
      assert.match(readFileSync(join(bare, "shrike.config.ts"), "utf8"), /checks: \[\]/);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("init scaffolds a direct local tsc command and prints the next step", () => {
  const directory = makeRepo("init-direct-tsc");
  try {
    write(directory, "package.json", JSON.stringify({
      name: "init-direct-tsc",
      private: true,
      type: "module",
      scripts: { typecheck: "tsc --noEmit" },
    }));
    write(directory, "node_modules/typescript/bin/tsc", "#!/usr/bin/env node\n");
    const result = run(directory, ["init"]);
    assert.equal(result.status, 0, result.stderr);
    const config = readFileSync(join(directory, "shrike.config.ts"), "utf8");
    assert.match(config, /command: "node node_modules\/typescript\/bin\/tsc --noEmit"/);
    assert.match(result.stdout, /Next: shrike clean --all --in-place/);

    const json = run(directory, ["init", "--force", "--json"]);
    assert.equal(json.status, 0, json.stderr);
    assert.equal(JSON.parse(json.stdout).next, "shrike clean --all --in-place");
    assert.match(JSON.parse(json.stdout).note, /Skip scan\/plan\/dry-run\/explain audits/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("init scaffolds the direct tsc command for a declared-but-not-installed typescript", () => {
  const directory = makeRepo("init-declared-tsc");
  try {
    write(directory, "package.json", JSON.stringify({
      name: "init-declared-tsc",
      private: true,
      type: "module",
      scripts: { typecheck: "tsc --noEmit" },
      devDependencies: { typescript: "^5.9.3" },
    }));
    const result = run(directory, ["init"]);
    assert.equal(result.status, 0, result.stderr);
    const config = readFileSync(join(directory, "shrike.config.ts"), "utf8");
    assert.match(config, /command: "node node_modules\/typescript\/bin\/tsc --noEmit"/);
    assert.doesNotMatch(config, /pnpm run typecheck/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("clean refuses the shrike repository root unless --allow-root", () => {
  const directory = makeRepo("own-root");
  try {
    write(directory, "package.json", '{"name":"shrike-monorepo","private":true}\n');
    write(directory, "packages/cli/package.json", '{"name":"getshrike","private":true}\n');
    const refused = run(directory, ["clean", "--all", "--json"]);
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(`${refused.stderr}${refused.stdout}`, /refusing to run clean in the Shrike repository itself/);
    const allowed = run(directory, ["clean", "--all", "--allow-root", "--json"]);
    assert.doesNotMatch(`${allowed.stderr}${allowed.stdout}`, /refusing to run clean in the Shrike repository itself/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("clean --all accepts an uncommitted shrike config", { skip: !hasEngine }, () => {
  const directory = makeRepo("config-dirty");
  try {
    write(directory, "app/page.tsx", "export default function Page() { return null; }\n");
    write(directory, "lib/dead.ts", "export function orphan() { return 1; }\n");
    write(directory, "package.json", JSON.stringify({
      name: "config-dirty",
      private: true,
      type: "module",
      scripts: { typecheck: "node -e 0" },
    }));
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    const init = run(directory, ["init"]);
    assert.equal(init.status, 0, init.stderr);
    // Deliberately do not commit the scaffolded config. An installed agent
    // skill under .agents/skills/shrike/ is likewise tool setup dirtiness.
    write(directory, ".agents/skills/shrike/SKILL.md", "# Shrike\n");
    const result = run(directory, ["clean", "--all", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).outcome, "verified");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("clean --all auto-scaffolds a missing config", { skip: !hasEngine }, () => {
  const directory = makeRepo("auto-scaffold");
  try {
    write(directory, "app/page.tsx", "export default function Page() { return null; }\n");
    write(directory, "lib/dead.ts", "export function orphan() { return 1; }\n");
    write(directory, "package.json", JSON.stringify({
      name: "auto-scaffold",
      private: true,
      type: "module",
      scripts: { typecheck: "node -e 0" },
    }));
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    const result = run(directory, ["clean", "--all", "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const cleaned = JSON.parse(result.stdout);
    assert.equal(cleaned.outcome, "verified");
    assert.deepEqual(cleaned.next, [`git switch ${cleaned.branch}`]);
    const config = readFileSync(join(directory, "shrike.config.ts"), "utf8");
    assert.match(config, /command: "pnpm run typecheck"/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("clean --all rejects a branch base", () => {
  const directory = makeRepo("clean-all-base");
  try {
    const result = run(directory, ["clean", "--all", "--base", "main", "--json"]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(`${result.stderr}${result.stdout}`, /--all and --base cannot be used together/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("clean and prune produce the same dry-run plan", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("clean-alias");
  try {
    const prune = run(directory, ["prune", "--base", "main", "--dry-run", "--json"]);
    const clean = run(directory, ["clean", "--base", "main", "--dry-run", "--json"]);
    assert.equal(clean.status, prune.status, clean.stderr);
    assert.equal(clean.status, 1, clean.stderr);
    assert.deepEqual(JSON.parse(clean.stdout), JSON.parse(prune.stdout));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("why emits proof JSON and explains the symbol in text", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("why");
  try {
    const proof = run(directory, ["proof", "lib/orphan.ts#orphan", "--json"]);
    const why = run(directory, ["why", "lib/orphan.ts#orphan", "--json"]);
    assert.equal(proof.status, 0, proof.stderr);
    assert.equal(why.status, 0, why.stderr);
    assert.deepEqual(JSON.parse(why.stdout), JSON.parse(proof.stdout));

    const human = run(directory, ["why", "lib/orphan.ts#orphan"]);
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /lib\/orphan\.ts#orphan/);
    assert.match(human.stdout, /dead at HEAD/);
    assert.match(human.stdout, /Next: npx getshrike clean --all/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("coverage accepts --tests and --write as separate value flags", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("coverage-flags");
  try {
    write(directory, "coverage.json", JSON.stringify({
      "lib/orphan.ts": {
        path: "lib/orphan.ts",
        statementMap: {
          0: { start: { line: 1, column: 0 }, end: { line: 1, column: 42 } },
        },
        s: { 0: 1 },
        fnMap: {},
        f: {},
      },
    }));
    const result = run(directory, [
      "coverage", "--tests", "coverage.json", "--write", "out/coverage.json", "--json",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.format, "istanbul");
    assert.ok(
      report.records.some((record) => record.symbol === "lib/orphan.ts#orphan" && record.status === "covered"),
      `expected a covered orphan record: ${JSON.stringify(report.records)}`,
    );
    assert.ok(existsSync(join(directory, "out/coverage.json")), "--write did not write the report");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("every report --cleanup candidate is explainable by id", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("explain-report");
  try {
    write(directory, "package.json", JSON.stringify({
      name: "explain-report",
      private: true,
      type: "module",
      packageManager: "npm@11.0.0",
      dependencies: { next: "^16.0.0", "left-pad": "^1.3.0" },
      scripts: {
        typecheck: "node -e 0",
        lint: "node -e 0",
        test: "node -e 0",
      },
    }));
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "add unused dependency"]);

    const report = run(directory, ["report", "--cleanup", "--json"]);
    assert.equal(report.status, 1, report.stderr);
    const candidates = JSON.parse(report.stdout).candidates;
    assert.ok(
      candidates.some((candidate) => candidate.kind === "unused-dependency"),
      `expected an unused dependency candidate: ${JSON.stringify(candidates.map((candidate) => candidate.kind))}`,
    );
    for (const candidate of candidates) {
      const explained = run(directory, ["explain", candidate.id, "--json"]);
      assert.equal(explained.status, 0, `${candidate.id}: ${explained.stderr}`);
      assert.equal(JSON.parse(explained.stdout).id, candidate.id);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("explain respects cleanup.contextCost", { skip: !hasEngine }, () => {
  const directory = makeOrphanRepo("explain-context", { cleanup: { contextCost: false } });
  try {
    const report = run(directory, ["report", "--cleanup", "--json"]);
    assert.equal(report.status, 1, report.stderr);
    const candidate = JSON.parse(report.stdout).candidates[0];
    assert.ok(candidate, "expected a cleanup candidate");

    const hidden = run(directory, ["explain", candidate.id]);
    assert.equal(hidden.status, 0, hidden.stderr);
    assert.doesNotMatch(hidden.stdout, /context tokens/);

    write(directory, "shrike.config.json", JSON.stringify({ cleanup: { contextCost: true } }));
    const shown = run(directory, ["explain", candidate.id]);
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /context tokens/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("plan --base projects Guard-and-Go into a cleanup batch", { skip: !hasEngine }, () => {
  const directory = makeRepo("guard-candidates");
  try {
    cpSync(join(root, "fixtures/guard/base"), directory, { recursive: true });
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    cpSync(join(root, "fixtures/guard/head"), directory, { recursive: true });
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "guard"]);

    const result = run(directory, ["plan", "--base", "HEAD~1", "--cleanup", "--json"]);
    assert.equal(result.status, 1, result.stderr);
    const plan = JSON.parse(result.stdout);
    const batch = plan.batches.find((candidate) => candidate.kind === "guard-and-go");
    assert.ok(batch, `expected a guard-and-go batch: ${JSON.stringify(plan.batches)}`);
    assert.equal(batch.action, "remove-guarded-code");
    assert.ok(batch.subjects.includes("lib/format.ts#oldPath"));
    assert.deepEqual(plan.blocked, []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a report --with flags candidate is explainable with the same analysis", { skip: !hasEngine }, () => {
  const directory = makeRepo("flag-candidates");
  try {
    write(directory, "package.json", JSON.stringify({
      name: "flag-candidates",
      private: true,
      type: "module",
      scripts: {
        typecheck: "node -e 0",
        lint: "node -e 0",
        test: "node -e 0",
      },
    }));
    write(directory, "app/page.tsx", "import { run } from '../src/a';\nexport default function Page() { return run(); }\n");
    write(directory, "src/a.ts", [
      "const BETA = false;",
      "export function run() {",
      "  if (BETA) {",
      "    console.log('dead');",
      "  }",
      "  return 1;",
      "}",
      "",
    ].join("\n"));
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "flag"]);

    const report = run(directory, ["report", "--cleanup", "--with", "flags", "--json"]);
    assert.equal(report.status, 1, report.stderr);
    const flag = JSON.parse(report.stdout).candidates.find(
      (candidate) => candidate.kind === "stale-flag",
    );
    assert.ok(flag, "expected a stale-flag candidate");
    assert.equal(flag.action, "remove-flag-branch");
    const explained = run(directory, ["explain", flag.id, "--with", "flags", "--json"]);
    assert.equal(explained.status, 0, explained.stderr);
    assert.equal(JSON.parse(explained.stdout).id, flag.id);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a --base delta reads the base commit without a worktree", { skip: !hasEngine }, () => {
  const directory = makeRepo("base-objects");
  try {
    write(
      directory,
      "package.json",
      JSON.stringify({ name: "base-objects", private: true, main: "src/page.ts" }),
    );
    write(
      directory,
      "src/a.ts",
      "export function kept() {\n  return 1;\n}\n",
    );
    write(
      directory,
      "src/page.ts",
      "import { kept } from \"./a\";\nexport default function Page() {\n  return kept();\n}\n",
    );
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    write(
      directory,
      "src/page.ts",
      "export default function Page() {\n  return null;\n}\n",
    );
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "head"]);

    const delta = run(directory, ["delta", "--base", "HEAD~1", "--json"]);
    assert.equal(delta.status, 1, delta.stderr);
    const report = JSON.parse(delta.stdout);
    assert.ok(
      report.newlyDead.some((item) => item.symbol === "src/a.ts#kept"),
      `expected kept to be newly dead: ${delta.stdout}`,
    );
    assert.equal(
      existsSync(join(directory, ".shrike", "worktrees")),
      false,
      "the base commit was analyzed through a worktree",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a --base delta reuses one engine process for every request", { skip: !hasEngine }, () => {
  const directory = makeRepo("engine-reuse");
  try {
    write(
      directory,
      "package.json",
      JSON.stringify({ name: "engine-reuse", private: true, main: "src/page.ts" }),
    );
    write(directory, "src/a.ts", "export function kept() {\n  return 1;\n}\n");
    write(
      directory,
      "src/page.ts",
      "import { kept } from \"./a\";\nexport default function Page() {\n  return kept();\n}\n",
    );
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    write(directory, "src/page.ts", "export default function Page() {\n  return null;\n}\n");
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "head"]);

    const log = join(directory, "engine-starts.log");
    const wrapper = join(directory, "engine-wrapper");
    writeFileSync(wrapper, `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(log)}, "start\\n");
const result = require("node:child_process").spawnSync(
  process.env.SHRIKE_REAL_ENGINE,
  [],
  { stdio: "inherit" },
);
process.exit(result.status === null ? 1 : result.status);
`);
    chmodSync(wrapper, 0o755);

    const delta = run(directory, ["delta", "--base", "HEAD~1", "--allow-dirty", "--json"], {
      SHRIKE_ENGINE: wrapper,
      SHRIKE_REAL_ENGINE: engine,
    });
    assert.equal(delta.status, 1, delta.stderr);
    assert.equal(
      readFileSync(log, "utf8").trim().split("\n").length,
      1,
      `engine started more than once: ${delta.stderr}`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a --base delta sends snapshot cache handles instead of inline snapshots", { skip: !hasEngine }, () => {
  const directory = makeRepo("delta-handles");
  try {
    write(
      directory,
      "package.json",
      JSON.stringify({ name: "delta-handles", private: true, main: "src/page.ts" }),
    );
    write(directory, "src/a.ts", "export function kept() {\n  return 1;\n}\n");
    write(
      directory,
      "src/page.ts",
      "import { kept } from \"./a\";\nexport default function Page() {\n  return kept();\n}\n",
    );
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    write(directory, "src/page.ts", "export default function Page() {\n  return null;\n}\n");
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "head"]);

    const log = join(directory, "engine-requests.log");
    const wrapper = join(directory, "engine-wrapper");
    writeFileSync(wrapper, `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const child = spawn(process.env.SHRIKE_REAL_ENGINE, process.argv.slice(2), {
  stdio: ["pipe", "pipe", "inherit"],
});
process.stdin.on("data", (chunk) => {
  appendFileSync(${JSON.stringify(log)}, chunk);
  child.stdin.write(chunk);
});
process.stdin.on("end", () => child.stdin.end());
child.stdout.pipe(process.stdout);
child.on("close", (code) => process.exit(code ?? 1));
`);
    chmodSync(wrapper, 0o755);

    const delta = run(directory, ["delta", "--base", "HEAD~1", "--allow-dirty", "--json"], {
      SHRIKE_ENGINE: wrapper,
      SHRIKE_REAL_ENGINE: engine,
    });
    assert.equal(delta.status, 1, delta.stderr);
    const requests = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const deltaRequests = requests.filter((request) => request.command === "delta");
    assert.equal(deltaRequests.length, 1, `expected one delta request: ${delta.stderr}`);
    const payload = deltaRequests[0].payload;
    assert.match(payload.baseSnapshotKey?.key ?? "", /^blake3:[0-9a-f]{64}$/);
    assert.match(payload.headSnapshotKey?.key ?? "", /^blake3:[0-9a-f]{64}$/);
    assert.equal("baseSnapshot" in payload, false, "base snapshot was serialized inline");
    assert.equal("headSnapshot" in payload, false, "head snapshot was serialized inline");
    const analyzeRequests = requests.filter((request) => request.command === "analyze");
    assert.equal(analyzeRequests.length, 2, `expected two analyze requests: ${delta.stderr}`);
    for (const request of analyzeRequests) {
      assert.equal(
        request.payload.includeGraph,
        false,
        "delta only needs the lean candidate projection",
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a lean delta fails closed when its snapshot cache disappears", { skip: !hasEngine }, () => {
  const directory = makeRepo("delta-lean-eviction");
  try {
    write(
      directory,
      "package.json",
      JSON.stringify({ name: "delta-lean-eviction", private: true, main: "src/page.ts" }),
    );
    write(directory, "src/a.ts", "export function kept() {\n  return 1;\n}\n");
    write(
      directory,
      "src/page.ts",
      "import { kept } from \"./a\";\nexport default function Page() {\n  return kept();\n}\n",
    );
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    write(directory, "src/page.ts", "export default function Page() {\n  return null;\n}\n");
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "head"]);

    const log = join(directory, "engine-requests.log");
    const wrapper = join(directory, "engine-wrapper");
    writeFileSync(wrapper, `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const { appendFileSync, readdirSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const { createInterface } = require("node:readline");
const child = spawn(process.env.SHRIKE_REAL_ENGINE, process.argv.slice(2), {
  stdio: ["pipe", "pipe", "inherit"],
});
createInterface({ input: process.stdin }).on("line", (line) => {
  appendFileSync(${JSON.stringify(log)}, line + "\\n");
  try {
    const request = JSON.parse(line);
    if (request.command === "delta") {
      const dirs = new Set(
        [request.payload.baseSnapshotKey?.cacheDir, request.payload.headSnapshotKey?.cacheDir]
          .filter(Boolean)
          .map((dir) => join(dir, "snapshots")),
      );
      for (const dir of dirs) {
        for (const name of readdirSync(dir)) rmSync(join(dir, name), { force: true });
      }
    }
  } catch {}
  child.stdin.write(line + "\\n");
});
process.stdin.on("end", () => child.stdin.end());
child.stdout.pipe(process.stdout);
child.on("close", (code) => process.exit(code ?? 1));
`);
    chmodSync(wrapper, 0o755);

    const result = run(directory, ["delta", "--base", "HEAD~1", "--allow-dirty", "--json"], {
      SHRIKE_ENGINE: wrapper,
      SHRIKE_REAL_ENGINE: engine,
    });
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /snapshot_error|snapshot cache/i);
    const requests = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(
      requests.filter((request) => request.command === "delta").length,
      1,
      "a lean snapshot must not be retried inline after a cache miss",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a report --base guard candidate is explainable with the base", { skip: !hasEngine }, () => {
  const directory = makeRepo("guard-explain");
  try {
    cpSync(join(root, "fixtures/guard/base"), directory, { recursive: true });
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    cpSync(join(root, "fixtures/guard/head"), directory, { recursive: true });
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "guard"]);

    const report = run(directory, ["report", "--cleanup", "--base", "HEAD~1", "--json"]);
    assert.equal(report.status, 1, report.stderr);
    const guard = JSON.parse(report.stdout).candidates.find(
      (candidate) => candidate.kind === "guard-and-go",
    );
    assert.ok(guard, "expected a guard-and-go candidate");
    assert.equal(guard.action, "remove-guarded-code");
    const explained = run(directory, ["explain", guard.id, "--base", "HEAD~1", "--json"]);
    assert.equal(explained.status, 0, explained.stderr);
    assert.equal(JSON.parse(explained.stdout).id, guard.id);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("scan --workspace limits findings to the selected package", { skip: !hasEngine }, () => {
  const directory = makeRepo("workspace-scope");
  try {
    write(directory, "package.json", '{"name":"mono","private":true}\n');
    for (const [name, dead] of [["a", "deadA"], ["b", "deadB"]]) {
      write(directory, `packages/${name}/package.json`, JSON.stringify({
        name: `@scope/${name}`,
        private: true,
        main: "src/index.ts",
      }));
      write(
        directory,
        `packages/${name}/src/index.ts`,
        'import { used } from "./util";\nexport const live = used();\n',
      );
      write(
        directory,
        `packages/${name}/src/util.ts`,
        `export function used() { return 1; }\nexport function ${dead}() { return 2; }\n`,
      );
      write(directory, `packages/${name}/src/orphan.ts`, `export const orphan${name} = 1;\n`);
    }
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    const full = run(directory, ["scan", "--json"]);
    assert.equal(full.status, 1, full.stderr);
    const all = JSON.parse(full.stdout);
    assert.deepEqual(
      all.candidates.map((candidate) => candidate.symbol).sort(),
      [
        "packages/a/src/orphan.ts#orphana",
        "packages/a/src/util.ts#deadA",
        "packages/b/src/orphan.ts#orphanb",
        "packages/b/src/util.ts#deadB",
      ],
    );
    assert.deepEqual(
      all.snapshot.unusedFiles.sort(),
      ["packages/a/src/orphan.ts", "packages/b/src/orphan.ts"],
    );

    const scoped = run(directory, ["scan", "--workspace", "packages/a", "--json"]);
    assert.equal(scoped.status, 1, scoped.stderr);
    const result = JSON.parse(scoped.stdout);
    assert.deepEqual(result.workspace, ["packages/a"]);
    assert.deepEqual(
      result.candidates.map((candidate) => candidate.symbol),
      ["packages/a/src/orphan.ts#orphana", "packages/a/src/util.ts#deadA"],
    );
    assert.deepEqual(result.snapshot.unusedFiles, ["packages/a/src/orphan.ts"]);

    const report = run(directory, ["report", "--workspace", "packages/a", "--json"]);
    assert.equal(report.status, 1, report.stderr);
    const scopedReport = JSON.parse(report.stdout);
    assert.deepEqual(scopedReport.workspace, ["packages/a"]);
    const reportedPaths = scopedReport.groups.flatMap((group) =>
      group.items.map((item) => item.path));
    assert.ok(reportedPaths.length > 0);
    assert.ok(reportedPaths.every((path) => path.startsWith("packages/a/")), reportedPaths.join(","));

    const missing = run(directory, ["scan", "--workspace", "packages/missing"]);
    assert.equal(missing.status, 2, missing.stderr);
    assert.match(missing.stderr, /no workspace matched packages\/missing/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("lean scan JSON omits the internal dependency projection and duplicated graph", { skip: !hasEngine }, () => {
  const directory = makeRepo("scan-lean-json");
  try {
    write(directory, "package.json", JSON.stringify({
      name: "lean-scan",
      private: true,
      main: "src/index.ts",
    }));
    write(directory, "src/index.ts", 'import { used } from "./util";\nexport const live = used();\n');
    write(directory, "src/util.ts", "export function used() { return 1; }\nexport function dead() { return 2; }\n");
    write(directory, "src/orphan.ts", "export const orphan = 1;\n");
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);

    const lean = run(directory, ["scan", "--json"]);
    assert.equal(lean.status, 1, lean.stderr);
    const leanResult = JSON.parse(lean.stdout);
    assert.equal(leanResult.dependencyInput, undefined);
    assert.equal(leanResult.dependencyInputBytes, undefined);
    assert.deepEqual(leanResult.snapshot.files, []);
    assert.deepEqual(leanResult.snapshot.symbols, []);
    assert.deepEqual(leanResult.snapshot.candidates, []);
    assert.deepEqual(leanResult.snapshot.unusedFiles, ["src/orphan.ts"]);
    assert.equal(leanResult.next, "shrike clean --all");
    assert.match(leanResult.note, /skip plan\/dry-run audits/);
    assert.ok(leanResult.candidates.some((candidate) => candidate.symbol === "src/util.ts#dead"));

    const full = run(directory, ["scan", "--with-graph", "--json"]);
    assert.equal(full.status, 1, full.stderr);
    const fullResult = JSON.parse(full.stdout);
    assert.equal(fullResult.next, "shrike clean --all");
    assert.equal(fullResult.dependencyInput, undefined);
    assert.ok(fullResult.snapshot.symbols.length > 0, "expected --with-graph to keep snapshot symbols");
    assert.ok(fullResult.snapshot.files.length > 0, "expected --with-graph to keep snapshot files");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("scan surfaces unused member diagnostics in human and JSON output", { skip: !hasEngine }, () => {
  const directory = makeRepo("member-diagnostics");
  try {
    write(directory, "package.json", JSON.stringify({
      name: "members",
      private: true,
      main: "src/index.ts",
    }));
    write(
      directory,
      "src/status.ts",
      'export enum Status { Active = "active", Inactive = "inactive" }\n',
    );
    write(
      directory,
      "src/index.ts",
      'import { Status } from "./status";\nexport const current = Status.Active;\n',
    );
    const human = run(directory, ["scan"]);
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /Unused members: 1 member/);
    assert.match(human.stdout, /src\/status\.ts:1\s+Inactive\s+\[unused_enum_member\]/);

    const json = run(directory, ["scan", "--json"]);
    assert.equal(json.status, 0, json.stderr);
    const result = JSON.parse(json.stdout);
    assert.deepEqual(result.memberDiagnostics, [{
      code: "unused_enum_member",
      file: "src/status.ts",
      line: 1,
      name: "Inactive",
      message: "`Status` declares enum member `Inactive` but no project reference reads it",
      removable: true,
    }]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("scan --fail-on-parse-error fails only when the flag is set", { skip: !hasEngine }, () => {
  const directory = makeRepo("parse-gate");
  try {
    write(directory, "package.json", JSON.stringify({
      name: "parse-gate",
      private: true,
      main: "src/index.ts",
    }));
    write(directory, "src/index.ts", "export const broken = ;\n");
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    const open = run(directory, ["scan", "--json"]);
    assert.equal(open.status, 0, open.stderr);
    assert.equal(JSON.parse(open.stdout).diagnosticsSummary.byCode.unparsed_file, 1);
    const gated = run(directory, ["scan", "--json", "--fail-on-parse-error"]);
    assert.equal(gated.status, 1, gated.stderr);
    assert.equal(JSON.parse(gated.stdout).diagnosticsSummary.byCode.unparsed_file, 1);

    const report = run(directory, ["report", "--json"]);
    assert.equal(report.status, 0, report.stderr);
    const reportGated = run(directory, ["report", "--json", "--fail-on-parse-error"]);
    assert.equal(reportGated.status, 1, reportGated.stderr);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("report --fail-on-baseline-growth fails when dead weight grows", { skip: !hasEngine }, () => {
  const directory = makeRepo("baseline-growth");
  try {
    write(directory, "package.json", JSON.stringify({
      name: "baseline-growth",
      private: true,
      main: "src/index.ts",
    }));
    write(
      directory,
      "src/index.ts",
      'import { used } from "./util";\nexport const live = used();\n',
    );
    write(
      directory,
      "src/util.ts",
      "export function used() { return 1; }\nexport function deadOne() { return 2; }\n",
    );
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "base"]);
    const saved = run(directory, ["baseline", "save", "--json"]);
    assert.equal(saved.status, 0, saved.stderr);
    const baseline = join(directory, ".shrike", "baseline.json");
    const contents = JSON.parse(readFileSync(baseline, "utf8"));
    assert.equal(contents.summary.candidates, 1);

    const stable = run(directory, [
      "report", "--baseline", ".shrike/baseline.json",
      "--fail-on-baseline-growth", "--json",
    ]);
    assert.equal(stable.status, 0, stable.stderr);
    assert.equal(JSON.parse(stable.stdout).baselineGrowth.growth, false);

    write(
      directory,
      "src/util.ts",
      "export function used() { return 1; }\n" +
        "export function deadOne() { return 2; }\n" +
        "export function deadTwo() { return 3; }\n",
    );
    const grown = run(directory, [
      "report", "--baseline", ".shrike/baseline.json",
      "--fail-on-baseline-growth", "--json",
    ]);
    assert.equal(grown.status, 1, grown.stderr);
    const report = JSON.parse(grown.stdout);
    assert.equal(report.baselineGrowth.growth, true);
    assert.equal(report.baselineGrowth.reason, "summary");

    const pruned = run(directory, ["baseline", "prune", "--json"]);
    assert.equal(pruned.status, 0, pruned.stderr);
    assert.equal(JSON.parse(readFileSync(baseline, "utf8")).summary, undefined);
    const afterPrune = run(directory, [
      "report", "--baseline", ".shrike/baseline.json",
      "--fail-on-baseline-growth", "--json",
    ]);
    assert.equal(afterPrune.status, 1, afterPrune.stderr);
    const afterPruneReport = JSON.parse(afterPrune.stdout);
    assert.equal(afterPruneReport.baselineGrowth.growth, true);
    assert.equal(afterPruneReport.baselineGrowth.reason, "new-candidates");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
