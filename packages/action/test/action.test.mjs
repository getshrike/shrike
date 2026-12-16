import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const bundled = join(root, "packages", "action", "dist", "main.cjs");
const action = existsSync(bundled) ? bundled : join(root, "packages", "action", "src", "main.ts");

function scratch(name) {
  return mkdtempSync(join(tmpdir(), `shrike-action-${name}-`));
}

function fakeShrike(directory, exitCode = 0) {
  const bin = join(directory, "bin");
  mkdirSync(bin, { recursive: true });
  const path = join(bin, "shrike");
  writeFileSync(
    path,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_SHRIKE_LOG, JSON.stringify({ args, author: process.env.GIT_AUTHOR_NAME ?? null, email: process.env.GIT_AUTHOR_EMAIL ?? null, gh: process.env.GH_TOKEN ?? null }) + "\\n");
if (args[0] === "delta") console.log(JSON.stringify({ newlyDead: [{ symbol: "lib/x.ts#x", file: "lib/x.ts", estimatedLines: 2 }], newlyDeadFiles: [] }));
if (args[0] === "report") console.log(JSON.stringify({ runs: [{ results: [{}, {}] }] }));
if (args[0] === "prune") console.log(JSON.stringify({ outcome: "verified", receipts: ["rcpt_test"] }));
process.exit(${exitCode});
`,
  );
  chmodSync(path, 0o755);
  return bin;
}

/**
 * Install a fake `getshrike` package in the project. The manifest deliberately
 * omits the `./package.json` export so resolution must fall back to the main
 * entry, matching the published package shape that exposed the bug.
 */
function fakeInstalledPackage(directory) {
  const pkg = join(directory, "node_modules", "getshrike");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  mkdirSync(join(pkg, "bin"), { recursive: true });
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({
      name: "getshrike",
      version: "1.0.0",
      type: "module",
      exports: { ".": "./dist/index.js" },
    }),
  );
  writeFileSync(join(pkg, "dist", "index.js"), "export {};\n");
  writeFileSync(
    join(pkg, "bin", "shrike.mjs"),
    `import { appendFileSync } from "node:fs";
appendFileSync(process.env.FAKE_SHRIKE_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
console.log(JSON.stringify({ newlyDead: [], newlyDeadFiles: [] }));
`,
  );
}

function run(directory, env) {
  const output = join(directory, "github-output");
  writeFileSync(output, "");
  const log = join(directory, "shrike.log");
  writeFileSync(log, "");
  const result = spawnSync(process.execPath, [action], {
    cwd: directory,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${join(directory, "bin")}:${process.env.PATH}`,
      GITHUB_WORKSPACE: directory,
      GITHUB_OUTPUT: output,
      FAKE_SHRIKE_LOG: log,
      INPUT_BASE: "origin/main",
      ...env,
    },
  });
  return { result, output: readFileSync(output, "utf8"), log: readFileSync(log, "utf8") };
}

test("delta mode reports a count and fails only above max-items", () => {
  const directory = scratch("delta");
  try {
    fakeShrike(directory);
    // Hyphenated env names are what the real runner sets (INPUT_MAX-ITEMS).
    const below = run(directory, { INPUT_MODE: "delta", "INPUT_MAX-ITEMS": "2" });
    assert.equal(below.result.status, 0, below.result.stderr);
    assert.match(below.output, /count=1/);
    assert.match(below.output, /delta-path=/);

    const above = run(directory, { INPUT_MODE: "delta", "INPUT_MAX-ITEMS": "0" });
    assert.equal(above.result.status, 0, above.result.stderr);

    writeFileSync(join(directory, "bin", "shrike"), readFileSync(join(directory, "bin", "shrike"), "utf8").replace("process.exit(0)", "process.exit(1)"));
    const failing = run(directory, { INPUT_MODE: "delta", "INPUT_MAX-ITEMS": "0" });
    assert.equal(failing.result.status, 0, "exit 1 from delta is a finding, not an Action failure");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("fail-on newly-dead fails on a finding even when max-items is disabled", () => {
  const directory = scratch("fail-on");
  try {
    fakeShrike(directory);
    const { result } = run(directory, { INPUT_MODE: "delta", "INPUT_MAX-ITEMS": "0", "INPUT_FAIL-ON": "newly-dead" });
    assert.equal(result.status, 1, result.stderr);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("invalid fail-on fails closed without invoking the CLI", () => {
  const directory = scratch("fail-on-invalid");
  try {
    fakeShrike(directory);
    const { result, log } = run(directory, { INPUT_MODE: "delta", "INPUT_FAIL-ON": "sometimes" });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /expected newly-dead or never/);
    assert.equal(log, "");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("delta artifacts are replaced on rerun and removed when the delta fails", () => {
  const directory = scratch("artifact");
  try {
    fakeShrike(directory);
    const first = run(directory, { INPUT_MODE: "delta" });
    assert.equal(first.result.status, 0, first.result.stderr);
    const artifact = join(directory, ".shrike", "action-delta.json");
    const firstBytes = readFileSync(artifact, "utf8");
    assert.equal(JSON.parse(firstBytes).newlyDead.length, 1);

    const second = run(directory, { INPUT_MODE: "delta" });
    assert.equal(second.result.status, 0, second.result.stderr);
    assert.equal(readFileSync(artifact, "utf8"), firstBytes, "the artifact was appended to instead of replaced");

    writeFileSync(join(directory, "bin", "shrike"), "#!/usr/bin/env node\nprocess.exit(4);\n");
    const failed = run(directory, { INPUT_MODE: "delta" });
    assert.equal(failed.result.status, 4, failed.result.stderr);
    assert.equal(existsSync(artifact), false, "a failed run left stale evidence behind");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("SHRIKE_CLI accepts a JavaScript launcher without an executable bit", () => {
  const directory = scratch("shrike-cli");
  try {
    const launcher = join(directory, "launcher.mjs");
    writeFileSync(
      launcher,
      `import { appendFileSync } from "node:fs";
appendFileSync(process.env.FAKE_SHRIKE_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
console.log(JSON.stringify({ newlyDead: [], newlyDeadFiles: [] }));
`,
    );
    const { result, log } = run(directory, { INPUT_MODE: "delta", SHRIKE_CLI: launcher });
    assert.equal(result.status, 0, result.stderr);
    assert.match(log, /"delta"/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a project-local getshrike resolves without a package.json export", () => {
  const directory = scratch("local-package");
  try {
    fakeInstalledPackage(directory);
    const { result, log } = run(directory, {
      INPUT_MODE: "delta",
      PATH: join(directory, "empty-bin"),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(log, /"delta"/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a missing SHRIKE_CLI fails closed with a spawn error", () => {
  const directory = scratch("shrike-cli-missing");
  try {
    const { result } = run(directory, {
      INPUT_MODE: "delta",
      SHRIKE_CLI: join(directory, "absent-shrike"),
    });
    assert.equal(result.status, 4, result.stderr);
    assert.match(result.stderr, /failed to run/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prune refuses a fork pull request before invoking the CLI", () => {
  const directory = scratch("fork");
  try {
    fakeShrike(directory);
    const event = join(directory, "event.json");
    writeFileSync(event, JSON.stringify({
      pull_request: { head: { repo: { full_name: "fork/app" } } },
      repository: { full_name: "owner/app" },
    }));
    const { result, log } = run(directory, {
      INPUT_MODE: "prune",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
    });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /refusing prune on a fork/);
    assert.equal(log, "", "the CLI was invoked on a fork");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prune on the base repository records the outcome and receipts", () => {
  const directory = scratch("prune");
  try {
    fakeShrike(directory);
    mkdirSync(join(directory, "home"), { recursive: true });
    const event = join(directory, "event.json");
    writeFileSync(event, JSON.stringify({
      pull_request: { head: { repo: { full_name: "owner/app" } } },
      repository: { full_name: "owner/app" },
    }));
    const { result, output, log } = run(directory, {
      INPUT_MODE: "prune",
      INPUT_TOKEN: "test-token",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
      HOME: join(directory, "home"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(output, /outcome=verified/);
    assert.match(output, /receipts=1/);
    assert.match(log, /"prune"/);
    assert.match(log, /"gh":"test-token"/, "the token input must reach the CLI as GH_TOKEN for gh");
    assert.match(log, /"author":"github-actions\[bot\]"/);
    assert.match(log, /"email":"41898282\+github-actions\[bot\]@users\.noreply\.github\.com"/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("underscore input env spellings still work as a fallback", () => {
  const directory = scratch("underscore-inputs");
  try {
    fakeShrike(directory);
    const { result } = run(directory, { INPUT_MODE: "delta", INPUT_MAX_ITEMS: "0", INPUT_FAIL_ON: "newly-dead" });
    assert.equal(result.status, 1, result.stderr);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("count is symbols only and files are reported separately", () => {
  const directory = scratch("count-files");
  try {
    fakeShrike(directory);
    const bin = join(directory, "bin", "shrike");
    writeFileSync(
      bin,
      readFileSync(bin, "utf8").replace(
        "newlyDeadFiles: []",
        'newlyDeadFiles: ["lib/x.ts", "lib/y.ts"]',
      ),
    );
    chmodSync(bin, 0o755);
    const { result, output } = run(directory, { INPUT_MODE: "delta" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(output, /count=1/);
    assert.match(output, /files=2/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("incomparable snapshots fail closed in gate mode but stay advisory otherwise", () => {
  const directory = scratch("incomparable");
  try {
    fakeShrike(directory);
    const bin = join(directory, "bin", "shrike");
    writeFileSync(
      bin,
      readFileSync(bin, "utf8").replace(
        'console.log(JSON.stringify({ newlyDead: [{ symbol: "lib/x.ts#x", file: "lib/x.ts", estimatedLines: 2 }], newlyDeadFiles: [] }))',
        'console.log(JSON.stringify({ newlyDead: [], newlyDeadFiles: [], incomparable: { reason: "resolver configuration changed" } }))',
      ),
    );
    chmodSync(bin, 0o755);
    const gate = run(directory, { INPUT_MODE: "delta", "INPUT_FAIL-ON": "newly-dead" });
    assert.equal(gate.result.status, 1, gate.result.stderr);
    assert.match(gate.output, /count=0/);
    const advisory = run(directory, { INPUT_MODE: "delta", "INPUT_FAIL-ON": "never" });
    assert.equal(advisory.result.status, 0, advisory.result.stderr);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("report mode writes the SARIF artifact and counts results", () => {
  const directory = scratch("report");
  try {
    fakeShrike(directory);
    const { result, output } = run(directory, { INPUT_MODE: "report" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(output, /count=2/);
    assert.match(output, /sarif-path=/);
    const sarif = JSON.parse(readFileSync(join(directory, ".shrike", "report.sarif"), "utf8"));
    assert.equal(sarif.runs[0].results.length, 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("unknown modes fail closed without invoking the CLI", () => {
  const directory = scratch("unknown");
  try {
    fakeShrike(directory);
    const { result, log } = run(directory, { INPUT_MODE: "scan" });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /expected delta, prune, or report/);
    assert.equal(log, "");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
