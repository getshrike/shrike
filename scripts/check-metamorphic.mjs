#!/usr/bin/env node
/**
 * Label-free correctness gate: a change that cannot matter must not change the
 * answer.
 *
 * A corpus case needs a person to write down the right answer. These relations
 * do not, so they also hold on a real repository that nobody has labelled:
 *
 *   warm       the same request again, answered from the cache
 *   commit     the commit tree instead of the working tree
 *   comment    one leading comment in every script file
 *   crlf       CRLF line endings in every source file
 *   named      a unique name in every package that has none
 *
 * Usage: check-metamorphic.mjs                     every must-not-report case
 *        check-metamorphic.mjs --repo <directory>  one git repository, at HEAD
 *
 * Everything runs on temporary copies. The repository is never edited.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { engineRequest } from "./lib/engine.mjs";

const root = resolve(new URL("..", import.meta.url).pathname);
const engine = [
  process.env.SHRIKE_ENGINE,
  join(root, "target", "release", "shrike-engine"),
  join(root, "target", "debug", "shrike-engine"),
].find((path) => path && existsSync(path));
if (!engine) {
  console.error("SKIP: shrike-engine is not built");
  process.exit(4);
}
const repoFlag = process.argv.indexOf("--repo");
const repo = repoFlag === -1 ? null : resolve(process.argv[repoFlag + 1] ?? ".");

const SCRIPT = /\.[cm]?[jt]sx?$/;
const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/;
const isManifest = (path) => /(?:^|\/)package\.json$/.test(path);

/** Without one of these keys, a manifest only marks a module format, and a name
 * would turn it into a package of its own. */
const PACKAGE_KEYS = [
  "dependencies", "devDependencies", "peerDependencies", "scripts", "workspaces", "exports", "bin",
];

/** Each edit keeps the program's meaning. Null leaves the file alone. */
const EDITS = {
  comment: (path, text) =>
    SCRIPT.test(path) && !text.startsWith("#!") ? `// metamorphic\n${text}` : null,
  crlf: (path, text) =>
    SOURCE.test(path) && !text.includes("\r") ? text.replaceAll("\n", "\r\n") : null,
  named: (path, text) => {
    if (!isManifest(path)) return null;
    let manifest;
    try {
      manifest = JSON.parse(text);
    } catch {
      return null;
    }
    if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest) || manifest.name) return null;
    if (path !== "package.json" && !PACKAGE_KEYS.some((key) => key in manifest)) return null;
    const name = `metamorphic-${path.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
    return JSON.stringify({ ...manifest, name }, null, 2);
  },
};

const work = mkdtempSync(join(tmpdir(), "shrike-metamorphic-"));
const git = (directory, ...args) =>
  execFileSync("git", [
    "-C", directory,
    "-c", "user.name=metamorphic", "-c", "user.email=metamorphic@example.invalid",
    "-c", "core.autocrlf=false", "-c", "core.excludesFile=/dev/null", "-c", "commit.gpgsign=false",
    ...args,
  ], { encoding: "utf8", maxBuffer: 2 ** 28, stdio: ["ignore", "pipe", "inherit"] });

/** A fresh checkout to analyze, with one edit applied to every file. */
function prepare(variant) {
  const directory = join(work, variant);
  if (repo) {
    execFileSync("git", ["clone", "-q", "--shared", repo, directory], { stdio: ["ignore", "ignore", "inherit"] });
  } else {
    mkdirSync(directory);
    cpSync(join(root, "fixtures", "must-not-report", "cases"), directory, { recursive: true });
    git(directory, "init", "-q");
    git(directory, "add", "-A");
    git(directory, "commit", "-q", "--no-verify", "-m", "corpus");
  }
  const edit = EDITS[variant];
  if (edit) {
    for (const path of git(directory, "ls-files", "-z").split("\0")) {
      if (!SOURCE.test(path) && !isManifest(path)) continue;
      const file = join(directory, path);
      let text;
      try {
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      // A file that is not valid UTF-8 cannot be written back unchanged.
      if (text.includes("\uFFFD")) continue;
      const edited = edit(path, text);
      if (edited !== null) writeFileSync(file, edited);
    }
  }
  return directory;
}

let requests = 0;
async function analyze(directory, id, options = {}) {
  requests += 1;
  const { snapshot } = await engineRequest(engine, "analyze", {
    root: join(directory, id),
    config: {},
    cacheDir: join(work, "cache", options.cache ?? String(requests)),
    ...(options.gitCommit ? { gitCommit: options.gitCommit } : {}),
  }, { timeoutMs: 600_000 });
  return new Set([
    ...snapshot.candidates,
    ...snapshot.unusedFiles.map((path) => `unused file ${path}`),
    ...(snapshot.internalOnly ?? []).map((key) => `internal only ${key}`),
  ]);
}

const failures = [];
let findings = 0;
function compare(id, relation, expected, actual) {
  const vanished = [...expected].filter((item) => !actual.has(item));
  const appeared = [...actual].filter((item) => !expected.has(item));
  if (vanished.length + appeared.length === 0) return;
  const sample = [...vanished.map((item) => `- ${item}`), ...appeared.map((item) => `+ ${item}`)];
  failures.push(`${id}: ${relation}: ${vanished.length} vanished, ${appeared.length} appeared\n    ${sample.slice(0, 8).join("\n    ")}`);
}

try {
  const base = prepare("base");
  const commit = git(base, "rev-parse", "HEAD").trim();
  const variants = Object.keys(EDITS).map((variant) => [variant, prepare(variant)]);
  const ids = repo
    ? ["."]
    : JSON.parse(readFileSync(join(root, "fixtures", "must-not-report", "manifest.json"), "utf8"))
      .entries.map((entry) => entry.id);
  const queue = [...ids];
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      try {
        const cache = `warm-${id}`;
        const expected = await analyze(base, id, { cache });
        findings += expected.size;
        compare(id, "warm", expected, await analyze(base, id, { cache }));
        compare(id, "commit", expected, await analyze(base, id, { gitCommit: commit }));
        for (const [variant, directory] of variants) {
          compare(id, variant, expected, await analyze(directory, id));
        }
      } catch (error) {
        failures.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: repo ? 1 : Math.min(8, availableParallelism()) }, worker));
  if (failures.length > 0) {
    for (const failure of failures.sort()) console.error(`FAIL ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`OK: ${ids.length} project(s), ${findings} findings unchanged by ${2 + variants.length} relations (${requests} analyses)`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
