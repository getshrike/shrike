#!/usr/bin/env node
/**
 * Cleanup deletion-task benchmark.
 *
 * Runs a task suite of real JS/TS repositories and planted deletion cases
 * against Shrike, Knip, Fallow, jscpd, and an optional coding-agent command.
 * The metrics are deletion coverage, false-positive rate, regression rate, and
 * runtime. Report-only tools are scored on the units they flag; `--apply`
 * additionally applies Shrike's cleanup plan or the agent's edits, runs the
 * task checks, and scores the resulting diff.
 *
 * This is a research artifact. It is not shipped as a CLI command and does not
 * run in the default analysis path.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
  detectTools, runAgent, runFallowFindings, runJscpdFindings, runKnipFindings,
  runShrikeApply, runShrikeFindings, versionOf,
} from "./lib/adapters.mjs";
import { mean, median, parseUnifiedDiff, scoreApplied, scoreFindings } from "./lib/metrics.mjs";
import {
  ROOT, checksPassed, copyForTool, diffFrom, listTaskIds, loadTask, materializeTask, resetTo,
  runChecks, taskAvailable, writePrompt,
} from "./lib/tasks.mjs";

function usage() {
  console.log(`Usage: node benchmarks/cleanup/run.mjs [options]

  --tasks <ids>       Comma-separated task ids, or "all" (default: all)
  --tools <names>     Comma-separated: shrike,knip,fallow,jscpd,agent
  --work <dir>        Checkout and results directory (default: $SHRIKE_BENCH_WORK
                      or /tmp/opencode/bench-v2)
  --apply             Apply Shrike's plan / the agent's edits and run checks
  --agent-cmd <cmd>   Shell command for the coding-agent adapter; receives
                      SHRIKE_TASK_PROMPT_FILE, SHRIKE_TASK_REPO, SHRIKE_TASK_SCOPE
  --out <file>        Write the JSON summary to a file
  --json              Print the JSON summary instead of the table
  --list              List tasks and whether their checkout is present
  --help              Show this message`);
}

function parseArgs(argv) {
  const options = {
    tasks: null,
    tools: null,
    work: process.env.SHRIKE_BENCH_WORK ?? "/tmp/opencode/bench-v2",
    apply: false,
    agentCmd: process.env.SHRIKE_AGENT_CMD ?? null,
    out: null,
    json: false,
    list: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      index += 1;
      return value;
    };
    if (arg === "--tasks") options.tasks = next();
    else if (arg === "--tools") options.tools = next();
    else if (arg === "--work") options.work = next();
    else if (arg === "--apply") options.apply = true;
    else if (arg === "--agent-cmd") options.agentCmd = next();
    else if (arg === "--out") options.out = next();
    else if (arg === "--json") options.json = true;
    else if (arg === "--list") options.list = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function split(value) {
  return value.split(",").map((part) => part.trim()).filter((part) => part.length > 0);
}

function percent(value) {
  return value === null || value === undefined ? "—" : `${(value * 100).toFixed(1)}%`;
}

function milliseconds(value) {
  if (value === null || value === undefined) return "—";
  return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;
}

function aggregate(tool, results) {
  const ok = results.filter((result) => result.tool === tool && result.status === "ok");
  const dead = ok.filter((result) => result.taskKind !== "duplicate" && result.score);
  const duplicates = ok.filter((result) => result.taskKind === "duplicate" && result.score);
  const applied = ok.filter((result) => result.apply != null && result.apply.score != null);
  const regressed = applied.filter((result) => result.apply.baselinePassed && result.apply.checks.length > 0);
  return {
    tasks: ok.length,
    deletionCoverage: mean(dead.map((result) => result.score.deletionCoverage)),
    falsePositiveRate: mean(dead.map((result) => result.score.falsePositiveRate)),
    cloneCoverage: mean(duplicates.map((result) => result.score.deletionCoverage)),
    unexpected: dead.reduce((sum, result) => sum + result.score.unexpected, 0),
    regressionRate: regressed.length === 0
      ? null
      : mean(regressed.map((result) => (result.apply.regression ? 1 : 0))),
    appliedDeletionCoverage: applied.length === 0
      ? null
      : mean(applied.map((result) => result.apply.score.deletionCoverage)),
    protectedRemovalRate: applied.length === 0
      ? null
      : mean(applied.map((result) => result.apply.score.protectedRemovalRate)),
    runtimeMedianMs: median(ok.map((result) => result.runtimeMs).filter((value) => Number.isFinite(value))),
    runtimeMeanMs: mean(ok.map((result) => result.runtimeMs).filter((value) => Number.isFinite(value))),
    applyTasks: applied.length,
    regressionTasks: regressed.length,
  };
}

function applyMetrics(task, directory, baseCommit, runApply) {
  const baseline = runChecks(task, directory);
  const baselinePassed = checksPassed(baseline);
  // A task whose baseline does not pass cannot measure regression, but its
  // deletion diff is still informative. Keep scoring the applied change.
  const applied = runApply();
  const checks = runChecks(task, directory);
  const diff = diffFrom(directory, baseCommit);
  return {
    baselinePassed,
    baseline,
    checks,
    regression: !baselinePassed || checks.length === 0 ? null : !checksPassed(checks),
    score: scoreApplied(task, parseUnifiedDiff(diff)),
    diff,
    apply: applied,
  };
}

function taskResult(task, tool, result) {
  return {
    task: task.id,
    title: task.title,
    taskKind: task.kind ?? "dead-code",
    tool,
    ...result,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return 0;
  }
  if (options.agentCmd) process.env.SHRIKE_AGENT_CMD = options.agentCmd;
  const work = resolve(options.work);
  const allIds = listTaskIds();
  if (options.list) {
    for (const id of allIds) {
      const task = loadTask(id);
      const availability = taskAvailable(task, work);
      console.log(`${id}\t${availability.available ? "ready" : availability.reason}\t${task.title}`);
    }
    return 0;
  }
  const selected = options.tasks === null || options.tasks === "all"
    ? allIds
    : split(options.tasks);
  for (const id of selected) {
    if (!allIds.includes(id)) throw new Error(`unknown task: ${id}`);
  }
  const requestedTools = options.tools === null
    ? ["shrike", "knip", "fallow", "jscpd", "agent"]
    : split(options.tools);
  const { available, skipped } = detectTools(work, requestedTools);
  const toolNames = Object.keys(available);
  if (toolNames.length === 0) {
    console.error("SKIP: no benchmark tools available");
    for (const entry of skipped) console.error(`  ${entry.tool}: ${entry.reason}`);
    return 4;
  }

  const results = [];
  const taskSkips = [];
  for (const id of selected) {
    const task = loadTask(id);
    const availability = taskAvailable(task, work);
    if (!availability.available) {
      taskSkips.push({ task: id, reason: availability.reason });
      continue;
    }
    const base = materializeTask(task, work);
    try {
      for (const tool of toolNames) {
        if ((task.kind ?? "dead-code") === "duplicate" && tool !== "shrike" && tool !== "jscpd") {
          continue;
        }
        if (tool === "agent" && !options.apply) {
          continue;
        }
        const directory = copyForTool(base.directory, work, task.id, tool);
        try {
          if (tool === "agent") {
            writePrompt(task, work);
            const applied = applyMetrics(task, directory, base.baseCommit, () =>
              runAgent(task, directory, work, available.agent.command));
            results.push(taskResult(task, tool, {
              status: "ok",
              runtimeMs: applied.apply?.runtimeMs ?? null,
              findings: null,
              score: null,
              apply: applied,
            }));
            continue;
          }

          const started = process.hrtime.bigint();
          let report;
          if (tool === "shrike") report = runShrikeFindings(task, directory, available.shrike);
          else if (tool === "knip") report = runKnipFindings(task, directory, available.knip);
          else if (tool === "fallow") report = runFallowFindings(task, directory, available.fallow);
          else if (tool === "jscpd") report = runJscpdFindings(task, directory, available.jscpd, work);
          else throw new Error(`unknown tool: ${tool}`);
          const score = scoreFindings(task, report.findings);
          const runtimeMs = Number(process.hrtime.bigint() - started) / 1e6;
          let applied = null;
          if (options.apply && tool === "shrike" && (task.apply?.length ?? 0) > 0) {
            resetTo(directory, base.baseCommit);
            applied = applyMetrics(task, directory, base.baseCommit, () =>
              runShrikeApply(task, directory, available.shrike));
          }
          results.push(taskResult(task, tool, {
            status: "ok",
            runtimeMs: Number(runtimeMs.toFixed(1)),
            findings: report.findings.length,
            candidates: report.candidates,
            score,
            apply: applied,
            command: report.command,
          }));
        } catch (error) {
          results.push(taskResult(task, tool, {
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
          }));
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(base.directory, { recursive: true, force: true });
    }
  }

  const tools = {};
  for (const tool of toolNames) {
    tools[tool] = {
      version: versionOf(tool, available[tool]),
      ...aggregate(tool, results),
    };
  }
  const summary = {
    schemaVersion: "1.0",
    suite: "cleanup-deletion",
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      root: ROOT,
      work,
    },
    tasks: selected,
    tools,
    results,
    skipped: [...skipped, ...taskSkips],
  };

  if (options.out) {
    mkdirSync(dirname(resolve(options.out)), { recursive: true });
    writeFileSync(resolve(options.out), `${JSON.stringify(summary, null, 2)}\n`);
  }
  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  }

  console.log("Cleanup deletion benchmark");
  console.log(`  tasks: ${selected.join(", ")}`);
  console.log(`  work:  ${work}`);
  console.log("");
  console.log("Tool    Tasks  Deletion  FP      Clone   Regression  Applied  Runtime");
  for (const tool of toolNames) {
    const entry = tools[tool];
    console.log([
      tool.padEnd(7),
      String(entry.tasks).padStart(5),
      percent(entry.deletionCoverage).padStart(9),
      percent(entry.falsePositiveRate).padStart(7),
      percent(entry.cloneCoverage).padStart(7),
      percent(entry.regressionRate).padStart(11),
      percent(entry.appliedDeletionCoverage).padStart(8),
      milliseconds(entry.runtimeMedianMs).padStart(8),
    ].join("  "));
  }
  console.log("");
  for (const result of results) {
    if (result.status !== "ok") {
      console.log(`FAIL ${result.task} · ${result.tool}: ${result.error}`);
      continue;
    }
    const coverage = result.score ? percent(result.score.deletionCoverage) : "—";
    const fp = result.score ? percent(result.score.falsePositiveRate) : "—";
    const applied = result.apply?.score
      ? ` · applied ${percent(result.apply.score.deletionCoverage)}`
      : "";
    const regression = result.apply?.regression === true ? " · REGRESSION" : "";
    console.log(`${result.task} · ${result.tool}: ${coverage} coverage · ${fp} FP${applied}${regression}`);
    if (result.score?.missing?.length) {
      console.log(`  missing: ${result.score.missing.join(", ")}`);
    }
    if (result.score?.protectedUnits?.length) {
      console.log(`  protected flagged: ${result.score.protectedUnits.join(", ")}`);
    }
    if (result.apply?.apply?.failures?.length) {
      for (const failure of result.apply.apply.failures) {
        console.log(`  apply ${failure.batch}: ${failure.reason}`);
      }
    }
  }
  const missing = [...skipped, ...taskSkips];
  if (missing.length > 0) {
    console.log("");
    console.log("Skipped:");
    for (const entry of missing) {
      console.log(`  ${entry.tool ?? entry.task}: ${entry.reason}`);
    }
  }
  return 0;
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  console.error(`benchmark: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
});
