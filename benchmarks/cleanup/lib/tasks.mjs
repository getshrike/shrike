/**
 * Task loading, repository materialization, and check execution.
 *
 * Tasks are JSON manifests under `benchmarks/cleanup/tasks/<id>/task.json`.
 * A task either carries a local fixture (`repo.path` relative to the task
 * directory) or points at a checkout under the benchmark work directory. The
 * work directory is shared with `benchmarks/competitors/setup.sh`, so the
 * pinned real repositories are cloned once and reused.
 */
import { spawnSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
export const TASKS_DIR = join(ROOT, "benchmarks", "cleanup", "tasks");

const EXCLUDED_DIRS = new Set([
  ".git", ".shrike", ".fallow", ".knip", ".next", "coverage", "node_modules",
]);
const EXCLUDED_FILES = new Set([".DS_Store"]);

export function loadManifest() {
  const path = join(TASKS_DIR, "manifest.json");
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(parsed.tasks)) throw new Error(`${path}: tasks must be an array`);
  return parsed;
}

export function listTaskIds() {
  return loadManifest().tasks;
}

export function loadTask(id) {
  const dir = join(TASKS_DIR, id);
  const path = join(dir, "task.json");
  if (!existsSync(path)) throw new Error(`unknown task: ${id}`);
  const task = JSON.parse(readFileSync(path, "utf8"));
  task.id = task.id ?? id;
  task.dir = dir;
  validateTask(task, path);
  return task;
}

function fail(path, message) {
  throw new Error(`${path}: ${message}`);
}

export function validateTask(task, path = task.id) {
  if (task.schemaVersion !== "1.0") fail(path, "schemaVersion must be \"1.0\"");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(task.id ?? "")) fail(path, "id must be kebab-case");
  if (typeof task.title !== "string" || task.title.length === 0) fail(path, "title is required");
  if (!task.repo || typeof task.repo !== "object") fail(path, "repo is required");
  if (!Array.isArray(task.expected) || task.expected.length === 0) fail(path, "expected must be non-empty");
  for (const entry of task.expected) {
    if (typeof entry.unit !== "string") fail(path, "expected entries need a unit");
    if (!/^(file|symbol|dependency|flag|route|css|asset|clone):/.test(entry.unit)) {
      fail(path, `invalid expected unit: ${entry.unit}`);
    }
  }
  if (task.protect !== undefined && !Array.isArray(task.protect)) fail(path, "protect must be an array");
  if (task.scope !== undefined && !Array.isArray(task.scope)) fail(path, "scope must be an array");
  if (task.checks !== undefined && !Array.isArray(task.checks)) fail(path, "checks must be an array");
  if (task.prepare !== undefined) {
    if (!Array.isArray(task.prepare)) fail(path, "prepare must be an array");
    for (const command of task.prepare) commandFor(command);
  }
  if (task.mutations !== undefined && !Array.isArray(task.mutations)) fail(path, "mutations must be an array");
  if (task.apply !== undefined) {
    if (!Array.isArray(task.apply) || task.apply.length === 0) fail(path, "apply must be a non-empty array");
    const actions = new Set(["all", "deps", "move-deps", "flags", "members", "css", "dupes"]);
    for (const action of task.apply) {
      if (!actions.has(action)) fail(path, `unknown apply action: ${action}`);
    }
  }
  if (!["dead-code", "duplicate"].includes(task.kind ?? "dead-code")) {
    fail(path, "kind must be \"dead-code\" or \"duplicate\"");
  }
}

function shouldCopy(source) {
  const name = basename(source);
  if (EXCLUDED_DIRS.has(name) || EXCLUDED_FILES.has(name)) return false;
  return true;
}

function copyTree(source, target) {
  cpSync(source, target, {
    recursive: true,
    filter: (path) => shouldCopy(path),
  });
}

function git(cwd, args, options = {}) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${result.status}): ${result.stderr?.trim() ?? ""}`);
  }
  return result.stdout.trim();
}

function cloneRepo(task, workDir) {
  const directory = join(workDir, "repos", task.id);
  if (existsSync(directory)) return directory;
  const source = task.repo.source;
  if (!source) return null;
  mkdirSync(dirname(directory), { recursive: true });
  const revision = task.repo.revision;
  const args = ["clone", "--quiet", "--depth", "1"];
  if (revision) args.push("--branch", revision);
  args.push(source, directory);
  let result = spawnSync("git", args, {
    encoding: "utf8",
    timeout: 180_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.status !== 0) {
    rmSync(directory, { recursive: true, force: true });
    // A commit SHA is not a branch or tag; fetch it explicitly.
    const full = spawnSync("git", ["clone", "--quiet", source, directory], {
      encoding: "utf8",
      timeout: 180_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    if (full.status !== 0) {
      rmSync(directory, { recursive: true, force: true });
      return null;
    }
    if (revision) {
      const checkout = spawnSync("git", ["checkout", "--quiet", revision], { cwd: directory, encoding: "utf8" });
      if (checkout.status !== 0) {
        rmSync(directory, { recursive: true, force: true });
        return null;
      }
    }
  }
  return directory;
}

export function resolveSource(task, workDir) {
  if (task.repo.local === true) {
    const path = resolve(task.dir, task.repo.path ?? "repo");
    return existsSync(path) ? realpathSync(path) : null;
  }
  if (task.repo.path) {
    const path = resolve(workDir, task.repo.path);
    return existsSync(path) ? realpathSync(path) : null;
  }
  if (task.repo.source) return cloneRepo(task, workDir);
  return null;
}

export function taskAvailable(task, workDir) {
  const source = resolveSource(task, workDir);
  if (source === null) {
    return {
      available: false,
      reason: task.repo.local
        ? `fixture missing: ${task.repo.path ?? "repo"}`
        : `checkout missing: ${task.repo.path ?? task.repo.source} (run benchmarks/competitors/setup.sh or pass --work)`,
    };
  }
  return { available: true, source };
}

function applyMutations(task, target) {
  for (const mutation of task.mutations ?? []) {
    const path = join(target, mutation.path);
    if (mutation.op === "write") {
      mkdirSync(dirname(path), { recursive: true });
      const content = mutation.from
        ? readFileSync(join(task.dir, mutation.from), "utf8")
        : mutation.content;
      if (typeof content !== "string") throw new Error(`${task.id}: write mutation needs content or from`);
      writeFileSync(path, content);
      continue;
    }
    if (mutation.op === "delete") {
      rmSync(path, { force: true });
      continue;
    }
    if (mutation.op === "replace") {
      const before = readFileSync(path, "utf8");
      if (!before.includes(mutation.find)) {
        throw new Error(`${task.id}: replace target not found in ${mutation.path}`);
      }
      writeFileSync(path, before.replace(mutation.find, mutation.replace ?? ""));
      continue;
    }
    throw new Error(`${task.id}: unknown mutation op: ${mutation.op}`);
  }
}

function linkNodeModules(source, target) {
  const modules = join(source, "node_modules");
  if (!existsSync(modules) || existsSync(join(target, "node_modules"))) return;
  symlinkSync(modules, join(target, "node_modules"), "dir");
}

function runPrepare(task, directory) {
  for (const [index, command] of (task.prepare ?? []).entries()) {
    const expanded = expandCommand(command, { root: ROOT, repo: directory });
    const result = spawnSync(expanded[0], expanded.slice(1), {
      cwd: directory,
      encoding: "utf8",
      timeout: 180_000,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(
        `${task.id}: prepare ${index + 1} failed (${result.status}): `
        + `${String(result.stderr || result.stdout).slice(-1000)}`,
      );
    }
  }
}

/**
 * Copy the task's source into an isolated worktree, apply mutations, and
 * commit the result. The returned commit is the diff base for applied runs.
 */
export function materializeTask(task, workDir) {
  const resolved = taskAvailable(task, workDir);
  if (!resolved.available) throw new Error(resolved.reason);
  const target = join(workDir, "cleanup", task.id, "base");
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  copyTree(resolved.source, target);
  linkNodeModules(resolved.source, target);
  applyMutations(task, target);
  runPrepare(task, target);
  if (!existsSync(join(target, ".git"))) {
    git(target, ["init", "--quiet", "-b", "main"]);
    git(target, ["config", "user.email", "benchmark@shrike.local"]);
    git(target, ["config", "user.name", "Shrike Benchmark"]);
  }
  git(target, ["add", "-A"]);
  git(target, ["commit", "--quiet", "-m", `benchmark: ${task.id}`]);
  return { directory: target, source: resolved.source, baseCommit: git(target, ["rev-parse", "HEAD"]) };
}

/** Copy a prepared base into a per-tool directory. The base's `.git` is kept:
 * Shrike resolves HEAD and report-only tools may use git-aware config. */
export function copyForTool(base, workDir, taskId, tool) {
  const target = join(workDir, "cleanup", taskId, tool);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  const skip = new Set([".shrike", ".fallow", ".knip", ".next", "coverage", "node_modules"]);
  cpSync(base, target, {
    recursive: true,
    filter: (path) => {
      const name = basename(path);
      return name !== "node_modules" && !skip.has(name);
    },
  });
  const modules = join(base, "node_modules");
  if (existsSync(modules) && !existsSync(join(target, "node_modules"))) {
    symlinkSync(modules, join(target, "node_modules"), "dir");
  }
  return target;
}

export function resetTo(directory, commit) {
  git(directory, ["reset", "--hard", "--quiet", commit]);
  git(directory, ["clean", "-fdq"]);
}

export function diffFrom(directory, commit) {
  return git(directory, ["diff", "--unified=0", "--no-color", commit, "--"]);
}

function commandFor(check) {
  const command = Array.isArray(check) ? check : check.command;
  if (!Array.isArray(command) || command.length === 0) {
    throw new Error(`invalid check: ${JSON.stringify(check)}`);
  }
  return command;
}

/** Replace task placeholders with absolute paths. */
export function expandCommand(command, context) {
  return command.map((part) => String(part)
    .replaceAll("{{root}}", context.root)
    .replaceAll("{{repo}}", context.repo));
}

/**
 * Run a task's checks in order. Checks are `{ name, command }` or a command
 * array. A check that exits nonzero is recorded but does not stop later
 * checks; the caller decides how to treat the set.
 */
export function runChecks(task, directory, options = {}) {
  const results = [];
  for (const [index, check] of (task.checks ?? []).entries()) {
    const name = Array.isArray(check) ? `check-${index + 1}` : (check.name ?? `check-${index + 1}`);
    const command = commandFor(check);
    const started = process.hrtime.bigint();
    const result = spawnSync(command[0], expandCommand(command.slice(1), {
      root: options.root ?? ROOT,
      repo: directory,
    }), {
      cwd: directory,
      encoding: "utf8",
      timeout: (Array.isArray(check) ? undefined : check.timeoutMs) ?? options.timeoutMs ?? 180_000,
      env: {
        ...process.env,
        CI: "1",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
      },
    });
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    results.push({
      name,
      command: command.join(" "),
      status: result.status,
      signal: result.signal ?? null,
      ms: Number(ms.toFixed(1)),
      stdout: String(result.stdout ?? "").slice(-4000),
      stderr: String(result.stderr ?? "").slice(-4000),
    });
  }
  return results;
}

export function checksPassed(results) {
  return results.every((result) => result.status === 0);
}

export function taskPrompt(task) {
  const scope = task.scope?.length ? `\nFocus on: ${task.scope.join(", ")}.` : "";
  return [
    `You are cleaning up dead code in a JavaScript/TypeScript repository.`,
    `Task: ${task.title}.`,
    `Remove code that is provably unused. Do not change behavior, public API,`,
    `or any file outside the focus paths. Run the repository checks after editing.`,
    scope,
    ``,
  ].join("\n");
}

export function writePrompt(task, workDir) {
  const directory = join(workDir, "cleanup", task.id);
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "prompt.md");
  writeFileSync(path, taskPrompt(task));
  return path;
}

/** List task directories for `--list` and validation. */
export function taskDirectories() {
  return readdirSync(TASKS_DIR)
    .filter((name) => {
      const path = join(TASKS_DIR, name);
      return statSync(path).isDirectory() && existsSync(join(path, "task.json"));
    })
    .sort();
}
