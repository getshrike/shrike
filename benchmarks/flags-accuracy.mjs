#!/usr/bin/env node
/**
 * Labeled accuracy probe for the opt-in flags analyzer.
 *
 * The core corpus is saturated at 100%, so this probe measures a dimension the
 * core benchmark does not cover: environment and config flag reads expressed as
 * object destructuring. It also keeps inert comment/string lookalikes and a
 * computed key as false-positive and safety controls.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "packages", "cli", "bin", "shrike.mjs");

const { values } = parseArgs({
  options: {
    before: { type: "string" },
    after: { type: "string" },
    out: { type: "string" },
  },
});

const EXPECTED = ["PLAIN", "ALIAS", "DEFAULTED", "STRING-KEY", "BETA"];
const FORBIDDEN = ["COMMENT_ONLY", "STRING_ONLY", "DYNAMIC_UNKNOWN", "key"];

const FILES = {
  "package.json": '{"name":"flags-accuracy","private":true,"type":"module"}\n',
  "src/live.ts": [
    "const { PLAIN } = process.env;",
    "const { ALIAS: alias } = process.env;",
    'const { DEFAULTED = "1" } = process.env;',
    'const { "STRING-KEY": stringKey } = process.env;',
    "const { BETA } = flags;",
    "export const all = [PLAIN, alias, DEFAULTED, stringKey, BETA];",
    "",
  ].join("\n"),
  "src/inert.ts": [
    "// process.env.COMMENT_ONLY",
    'export const note = "process.env.STRING_ONLY";',
    "",
  ].join("\n"),
  "src/dynamic.ts": [
    'const key = "DYNAMIC_UNKNOWN";',
    "const { [key]: value } = process.env;",
    "export const out = value;",
    "",
  ].join("\n"),
};

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
}

function measure(engine) {
  const directory = mkdtempSync(join(tmpdir(), "shrike-flags-accuracy-"));
  try {
    for (const [path, content] of Object.entries(FILES)) {
      const full = join(directory, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    git(directory, ["init", "-q", "-b", "main"]);
    git(directory, ["config", "user.email", "accuracy@shrike.local"]);
    git(directory, ["config", "user.name", "Shrike Accuracy"]);
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "fixture"]);

    const result = spawnSync(process.execPath, [cli, "flags", "--json"], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, SHRIKE_ENGINE: engine },
    });
    let report;
    try {
      report = JSON.parse(result.stdout);
    } catch {
      throw new Error(`flags did not produce JSON (status ${result.status}): ${result.stderr}`);
    }
    const detected = report.flags.map((flag) => flag.name).sort();
    const truePositives = EXPECTED.filter((name) => detected.includes(name));
    const falsePositives = FORBIDDEN.filter((name) => detected.includes(name));
    const falseNegatives = EXPECTED.filter((name) => !detected.includes(name));
    const precision = truePositives.length / Math.max(1, truePositives.length + falsePositives.length);
    const recall = truePositives.length / EXPECTED.length;
    const f1 = (2 * precision * recall) / Math.max(Number.EPSILON, precision + recall);
    return {
      detected,
      expected: EXPECTED,
      forbidden: FORBIDDEN,
      truePositives: truePositives.length,
      falsePositives,
      falseNegatives,
      precision: Number(precision.toFixed(4)),
      recall: Number(recall.toFixed(4)),
      f1: Number(f1.toFixed(4)),
      dynamicDiagnostic: report.diagnostics.some(
        (diagnostic) => diagnostic.code === "dynamic_flag_access",
      ),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (!values.before && !values.after) {
  console.error("usage: node benchmarks/flags-accuracy.mjs --before <engine> --after <engine> [--out <file>]");
  process.exit(1);
}
const result = {
  observed: new Date().toISOString(),
  method: "labeled flags fixture: 5 destructured reads, 4 inert/dynamic controls",
  before: values.before ? measure(resolve(values.before)) : null,
  after: values.after ? measure(resolve(values.after)) : null,
};
const text = `${JSON.stringify(result, null, 2)}\n`;
if (values.out) writeFileSync(resolve(values.out), text);
process.stdout.write(text);
