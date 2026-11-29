/**
 * Tool adapters for the cleanup benchmark.
 *
 * Shrike runs from source so the benchmark measures the working tree, not a
 * stale bundle. Knip, Fallow, and jscpd are discovered in the shared
 * competitor work directory and on PATH; a missing tool is skipped, never
 * installed at benchmark time. The coding-agent adapter is command-agnostic:
 * `--agent-cmd` receives a repository copy and a prompt file.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  extractJson, fallowFindings, jscpdFindings, knipFindings, shrikeDuplicationFindings, shrikeFindings,
} from "./findings.mjs";
import { ROOT } from "./tasks.mjs";

const DEFAULT_TIMEOUT = 240_000;

function which(name) {
  const result = spawnSync("sh", ["-c", `command -v ${JSON.stringify(name)}`], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

function toolIn(work, name) {
  const candidates = [
    join(work, "tools", "node_modules", ".bin", name),
    "/tmp/opencode/bench-v2/tools/node_modules/.bin",
    "/tmp/opencode/bench-tools/node_modules/.bin",
  ];
  for (const candidate of candidates) {
    const path = candidate.endsWith(name) ? candidate : join(candidate, name);
    if (existsSync(path)) return path;
  }
  return which(name);
}

export function shrikeEngine() {
  const candidates = [
    process.env.SHRIKE_ENGINE,
    join(ROOT, "target", "release", "shrike-engine"),
    join(ROOT, "target", "debug", "shrike-engine"),
  ];
  return candidates.find((path) => typeof path === "string" && existsSync(path)) ?? null;
}

export function shrikeCli() {
  if (process.env.SHRIKE_CLI && existsSync(process.env.SHRIKE_CLI)) return process.env.SHRIKE_CLI;
  // Measure the working tree, not a bundle that may predate the change under
  // test. Node 22+ runs the TypeScript entry point directly.
  return join(ROOT, "packages", "cli", "src", "main.ts");
}

export function detectTools(work, requested) {
  const available = {};
  const skipped = [];
  for (const tool of requested) {
    if (tool === "shrike") {
      const engine = shrikeEngine();
      if (engine === null) skipped.push({ tool, reason: "build shrike-engine first" });
      else available[tool] = { command: shrikeCli(), engine };
      continue;
    }
    if (tool === "agent") {
      if (!process.env.SHRIKE_AGENT_CMD) skipped.push({ tool, reason: "pass --agent-cmd or set SHRIKE_AGENT_CMD" });
      else available[tool] = { command: process.env.SHRIKE_AGENT_CMD };
      continue;
    }
    const name = tool === "fallow" ? "fallow" : tool;
    const path = toolIn(work, name);
    if (path === null) skipped.push({ tool, reason: `${name} not found in ${join(work, "tools")} or PATH` });
    else available[tool] = { command: path };
  }
  return { available, skipped };
}

export function versionOf(tool, info) {
  if (tool === "shrike") {
    const result = spawnSync(process.execPath, [info.command, "version"], {
      encoding: "utf8",
      env: { ...process.env, SHRIKE_ENGINE: info.engine, NO_COLOR: "1" },
      timeout: 30_000,
    });
    return result.status === 0 ? result.stdout.trim().split("\n")[0] : null;
  }
  if (tool === "agent") return info.command;
  const result = spawnSync(info.command, ["--version"], { encoding: "utf8", timeout: 30_000 });
  return result.status === 0 ? result.stdout.trim().split("\n")[0] : null;
}

function cleanCaches(directory) {
  for (const name of [".shrike", ".fallow", ".knip", ".next", "node_modules/.cache/knip"]) {
    rmSync(join(directory, name), { recursive: true, force: true });
  }
}

function run(command, args, directory, options = {}) {
  const started = process.hrtime.bigint();
  const result = spawnSync(command, args, {
    cwd: directory,
    encoding: "utf8",
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
    env: {
      ...process.env,
      ...(options.env ?? {}),
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      CI: "1",
    },
  });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  if (result.error) throw result.error;
  return {
    status: result.status,
    signal: result.signal ?? null,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
    ms: Number(ms.toFixed(1)),
    command: [command, ...args].join(" "),
  };
}

function shrikeArgs(task, command) {
  const args = [command, "--json"];
  if (command === "report" || command === "plan") {
    args.push("--cleanup");
    if (task.kind === "duplicate") args.push("--with", "dupes");
  }
  return args;
}

export function runShrikeFindings(task, directory, info) {
  cleanCaches(directory);
  const duplicate = task.kind === "duplicate";
  const args = duplicate
    ? [info.command, "dupes", "--json"]
    : [info.command, ...shrikeArgs(task, "report")];
  const result = run(process.execPath, args, directory, {
    env: { SHRIKE_ENGINE: info.engine },
  });
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`shrike ${duplicate ? "dupes" : "report"} failed (${result.status}): ${result.stderr.slice(0, 600)}`);
  }
  const report = extractJson(result.stdout);
  if (report === null) throw new Error(`shrike ${duplicate ? "dupes" : "report"} did not print JSON`);
  if (duplicate) {
    const groups = report.cloneGroups ?? [];
    return {
      findings: shrikeDuplicationFindings(report),
      runtimeMs: result.ms,
      candidates: groups.length,
      command: result.command,
      status: result.status,
    };
  }
  const candidates = report.candidates ?? report.cleanup?.candidates ?? [];
  return {
    findings: shrikeFindings(candidates),
    runtimeMs: result.ms,
    candidates: candidates.length,
    command: result.command,
    status: result.status,
  };
}

export function runKnipFindings(task, directory, info) {
  cleanCaches(directory);
  const result = run(info.command, ["--reporter", "json", "--no-progress"], directory);
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`knip failed (${result.status}): ${result.stderr.slice(0, 600)}`);
  }
  const report = extractJson(result.stdout);
  if (report === null) throw new Error("knip did not print JSON");
  return {
    findings: knipFindings(report),
    runtimeMs: result.ms,
    candidates: (report.issues ?? []).length,
    command: result.command,
    status: result.status,
  };
}

export function runFallowFindings(task, directory, info) {
  cleanCaches(directory);
  const result = run(info.command, ["dead-code", "--quiet", "--format", "json", "--no-cache"], directory);
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`fallow failed (${result.status}): ${result.stderr.slice(0, 600)}`);
  }
  const report = extractJson(result.stdout);
  if (report === null) throw new Error("fallow did not print JSON");
  return {
    findings: fallowFindings(report),
    runtimeMs: result.ms,
    candidates: Object.values(report).reduce(
      (sum, value) => sum + (Array.isArray(value) ? value.length : 0),
      0,
    ),
    command: result.command,
    status: result.status,
  };
}

export function runJscpdFindings(task, directory, info, workDir) {
  cleanCaches(directory);
  const output = join(workDir, "cleanup", task.id, "jscpd");
  rmSync(output, { recursive: true, force: true });
  mkdirSync(output, { recursive: true });
  const result = run(info.command, [
    "--reporters", "json", "--output", output, "--silent",
    "--min-lines", "5", "--min-tokens", "50", ".",
  ], directory);
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`jscpd failed (${result.status}): ${result.stderr.slice(0, 600)}`);
  }
  const reportPath = join(output, "jscpd-report.json");
  if (!existsSync(reportPath)) {
    throw new Error(`jscpd did not write ${reportPath}`);
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  return {
    findings: jscpdFindings(report),
    runtimeMs: result.ms,
    candidates: (report.duplicates ?? []).length,
    command: result.command,
    status: result.status,
  };
}

function branches(directory) {
  const result = run("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads"], directory);
  if (result.status !== 0) throw new Error(`git for-each-ref failed: ${result.stderr.slice(0, 600)}`);
  return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
}

function cleanupArgs(action, task) {
  if (action === "all") return ["clean", "--all", "--in-place", "--json"];
  if (action === "deps") return ["clean", "--deps", "--json"];
  if (action === "move-deps") return ["clean", "--move-deps", "--json"];
  if (action === "flags") return ["clean", "--flags", "--json"];
  if (action === "members") return ["clean", "--members", "--json"];
  if (action === "css") return ["clean", "--css", "--json"];
  if (action === "dupes") {
    if (!task.mergePatch) {
      throw new Error(`${task.id}: duplicate apply needs a task mergePatch`);
    }
    return [
      "clean", "--with", "dupes", "--json",
      "--merge-patch", join(task.dir, task.mergePatch),
    ];
  }
  throw new Error(`${task.id}: unknown apply action: ${action}`);
}

function receiptFailures(directory, payload) {
  const failures = [];
  for (const path of payload.receipts ?? []) {
    try {
      const receipt = JSON.parse(readFileSync(join(directory, path), "utf8"));
      if (receipt.outcome !== "verified") {
        const rejection = (receipt.rejections ?? [])[0];
        failures.push({
          batch: receipt.batch?.id ?? "batch",
          reason: rejection?.reason ?? `receipt outcome: ${receipt.outcome}`,
        });
      }
    } catch {
      // A missing receipt is reported by the outcome; do not hide the diff.
    }
  }
  return failures;
}

/**
 * Run Shrike's verified cleanup actions in sequence. `clean --all` applies,
 * checks, and commits each batch in place. Dependency, flag, and duplicate
 * actions verify in a worktree and commit a branch; fast-forwarding that branch
 * applies exactly the verified change, including regenerated lockfiles.
 */
export function runShrikeApply(task, directory, info) {
  cleanCaches(directory);
  const actions = task.apply ?? ["all"];
  const results = [];
  const failures = [];
  let runtimeMs = 0;
  for (const action of actions) {
    const before = new Set(branches(directory));
    const args = [info.command, ...cleanupArgs(action, task)];
    const result = run(process.execPath, args, directory, {
      env: { SHRIKE_ENGINE: info.engine },
    });
    runtimeMs += result.ms;
    if (result.status !== 0 && result.status !== 1 && result.status !== 3) {
      throw new Error(`shrike clean ${action} failed (${result.status}): ${result.stderr.slice(0, 600)}`);
    }
    const payload = extractJson(result.stdout);
    if (payload === null) throw new Error(`shrike clean ${action} did not print JSON`);
    const created = branches(directory).filter((branch) => !before.has(branch));
    let branch = null;
    if (payload.outcome === "verified" && created.length === 1) {
      const merge = run("git", ["merge", "--ff-only", created[0]], directory);
      if (merge.status !== 0) {
        throw new Error(`could not apply verified branch ${created[0]}: ${merge.stderr.slice(0, 600)}`);
      }
      branch = created[0];
    }
    const actionFailures = receiptFailures(directory, payload);
    failures.push(...actionFailures.map((failure) => ({ action, ...failure })));
    results.push({
      action,
      outcome: payload.outcome ?? "unknown",
      branch,
      receipts: payload.receipts ?? [],
      command: result.command,
      status: result.status,
      runtimeMs: result.ms,
    });
  }
  const verified = results.filter((result) => result.outcome === "verified").length;
  return {
    applied: verified,
    actions: results,
    outcome: verified === results.length ? "verified" : "partial",
    receipts: results.flatMap((result) => result.receipts),
    failures,
    runtimeMs: Number(runtimeMs.toFixed(1)),
    command: results.map((result) => result.command).join(" && "),
    status: results[results.length - 1]?.status ?? null,
  };
}

export function runAgent(task, directory, workDir, command) {
  const promptPath = join(workDir, "cleanup", task.id, "prompt.md");
  const started = process.hrtime.bigint();
  const result = spawnSync("/bin/sh", ["-c", command], {
    cwd: directory,
    encoding: "utf8",
    timeout: DEFAULT_TIMEOUT,
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      CI: "1",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      SHRIKE_TASK_ID: task.id,
      SHRIKE_TASK_PROMPT_FILE: promptPath,
      SHRIKE_TASK_REPO: directory,
      SHRIKE_TASK_SCOPE: JSON.stringify(task.scope ?? []),
    },
  });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  if (result.error) throw result.error;
  return {
    status: result.status,
    signal: result.signal ?? null,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
    runtimeMs: Number(ms.toFixed(1)),
    command,
  };
}
