import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const script = join(root, "scripts", "check-readme-tagline.mjs");
const realReadme = readFileSync(join(root, "README.md"), "utf8");

function layout(readme) {
  const directory = mkdtempSync(join(tmpdir(), "shrike-readme-"));
  writeFileSync(join(directory, "README.md"), readme);
  return directory;
}

function run(directory) {
  return spawnSync(process.execPath, [script, "--root", directory], { encoding: "utf8" });
}

function assertFails(readme, message) {
  const directory = layout(readme);
  try {
    const result = run(directory);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, new RegExp(message));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the README tagline is one sentence naming both languages", () => {
  const directory = layout(realReadme);
  try {
    const result = run(directory);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /README tagline is one \d+-character sentence/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the pre-fix two-sentence tagline fails", () => {
  assertFails(
    realReadme.replace(
      "<strong>Code intelligence for TypeScript and JavaScript.</strong>",
      "<strong>Code intelligence for TypeScript and JavaScript. Shrike finds dead code, deletes it, and verifies your app still builds.</strong>",
    ),
    /exactly one sentence|under 80 characters/,
  );
});

test("a tagline without JavaScript fails", () => {
  assertFails(
    realReadme.replace(
      "Code intelligence for TypeScript and JavaScript.",
      "Code intelligence for TypeScript.",
    ),
    /name TypeScript and JavaScript/,
  );
});

test("a missing positioning line fails", () => {
  assertFails(
    realReadme.replace(
      "  The cleanup layer for code written by AI agents.\n",
      "",
    ),
    /tagline followed by one positioning line/,
  );
});

test("an overlong one-sentence tagline fails", () => {
  assertFails(
    realReadme.replace(
      "Code intelligence for TypeScript and JavaScript.",
      "Code intelligence and cleanup tooling for every TypeScript and JavaScript repository.",
    ),
    /under 80 characters/,
  );
});
