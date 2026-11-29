import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

import { booleanFlag, rejectUnknownFlags, stringFlag, type ParsedArgs } from "../args.ts";
import { cacheDirectory, engineConfig, loadConfig } from "../config.ts";
import { requestEngine } from "../engine.ts";
import { UsageError } from "../errors.ts";
import { writeHuman, writeJson } from "../output.ts";
import { buildCleanupReport } from "./report.ts";
import { reportExitCode } from "../report/build.ts";

interface DupesLens {
  summary: { groups: number; instances: number; duplicatedLines: number; duplicatedBasisPoints: number };
  cloneGroups: Array<{
    id: string;
    lines: number;
    tokens: number;
    family: string;
    instances: Array<{ file: string; startLine: number; endLine: number }>;
  }>;
}

interface HealthLens {
  summary: { functions: number; files: number; averageCyclomatic: number; maxCyclomatic: number };
  functions: Array<{
    symbol: string;
    file: string;
    cyclomatic: number;
    cognitive: number;
    lines: number;
    crap?: number;
  }>;
}

interface ArchLens {
  summary: { cycles: number; violations: number };
  cycles: Array<{ id: string; size: number; files: string[]; packages: string[]; path?: string[] }>;
  violations: Array<{
    sourceFile: string;
    targetFile: string;
    sourceZone: string;
    targetZone: string;
    rule: string;
  }>;
}

export interface VizData {
  schemaVersion: "1.0";
  report: unknown;
  duplication: DupesLens;
  health: HealthLens;
  architecture: ArchLens;
}

const LENSES = ["dead", "duplication", "health", "architecture", "coverage"] as const;

function selectedLenses(args: ParsedArgs): Set<string> {
  const value = stringFlag(args, "lens");
  if (value === undefined) return new Set(LENSES);
  const lenses = new Set(value.split(",").map((item) => item.trim()).filter(Boolean));
  for (const lens of lenses) {
    if (!LENSES.includes(lens as (typeof LENSES)[number])) {
      throw new UsageError(`invalid --lens value: ${lens}; expected ${LENSES.join(", ")}`);
    }
  }
  return lenses;
}

async function lenses(
  root: string,
  args: ParsedArgs,
  selected: Set<string>,
): Promise<{ duplication: DupesLens; health: HealthLens; architecture: ArchLens }> {
  const config = await loadConfig(root);
  const payload = (options: Record<string, unknown>) => ({
    root,
    config: engineConfig(config),
    cacheDir: cacheDirectory(root, config),
    options,
  });
  const [duplication, health, architecture] = await Promise.all([
    selected.has("duplication")
      ? requestEngine<DupesLens>("dupes", payload({
        mode: config.analysis.duplication.mode,
        near: config.analysis.duplication.near,
        minLines: config.analysis.duplication.minLines,
        minTokens: config.analysis.duplication.minTokens,
        maxGroups: config.analysis.duplication.maxGroups,
      }))
      : Promise.resolve({ summary: { groups: 0, instances: 0, duplicatedLines: 0, duplicatedBasisPoints: 0 }, cloneGroups: [] }),
    selected.has("health")
      ? requestEngine<HealthLens>("health", payload({
        complexityThreshold: config.analysis.health.complexityThreshold,
        crapThreshold: config.analysis.health.crapThreshold,
        hotspots: config.analysis.health.hotspots,
      }))
      : Promise.resolve({ summary: { functions: 0, files: 0, averageCyclomatic: 0, maxCyclomatic: 0 }, functions: [] }),
    selected.has("architecture")
      ? requestEngine<ArchLens>("arch", payload({
        preset: config.analysis.architecture.preset,
        zones: config.analysis.architecture.zones,
        policies: config.analysis.architecture.policies,
      }))
      : Promise.resolve({ summary: { cycles: 0, violations: 0 }, cycles: [], violations: [] }),
  ]);
  return { duplication, health, architecture };
}

function escapeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** A self-contained report page. No server, no network, no timestamps. */
export function renderViz(data: VizData): string {
  const selected = data.report && typeof data.report === "object" ? data.report : {};
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shrike cleanup report</title>
<style>
:root { color-scheme: light dark; --bg:#0f1115; --panel:#171a21; --line:#2a2f3a; --text:#e6e8ee; --muted:#9aa3b2; --accent:#7bd88f; --warn:#f0c674; --bad:#ef7d7d; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--text); font:14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
header { padding:28px 32px 18px; border-bottom:1px solid var(--line); }
h1 { margin:0 0 6px; font-size:22px; letter-spacing:-0.01em; }
p { margin:0; color:var(--muted); }
main { padding:24px 32px 48px; max-width:1400px; }
nav { display:flex; gap:8px; flex-wrap:wrap; margin:18px 0 0; }
button { border:1px solid var(--line); background:var(--panel); color:var(--text); padding:7px 12px; border-radius:8px; cursor:pointer; }
button[aria-selected="true"] { border-color:var(--accent); color:var(--accent); }
section[hidden] { display:none; }
.cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; margin:0 0 20px; }
.card { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:14px 16px; }
.card b { display:block; font-size:22px; margin-bottom:2px; }
.card span { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:0.04em; }
table { width:100%; border-collapse:collapse; background:var(--panel); border:1px solid var(--line); border-radius:10px; overflow:hidden; }
th, td { text-align:left; padding:9px 12px; border-bottom:1px solid var(--line); vertical-align:top; }
th { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:0.04em; }
tr:last-child td { border-bottom:0; }
code { color:var(--accent); }
.muted { color:var(--muted); }
.warn { color:var(--warn); }
.bad { color:var(--bad); }
.empty { padding:18px; color:var(--muted); background:var(--panel); border:1px dashed var(--line); border-radius:10px; }
input { width:min(420px,100%); margin:0 0 14px; padding:9px 12px; border-radius:8px; border:1px solid var(--line); background:var(--panel); color:var(--text); }
</style>
</head>
<body>
<header>
<h1>Shrike cleanup report</h1>
<p id="subtitle"></p>
<nav id="tabs" aria-label="Report lenses"></nav>
</header>
<main>
<section id="lens-dead">
<div class="cards" id="dead-cards"></div>
<h2>Cleanup candidates</h2>
<input id="filter" placeholder="Filter by file, symbol, kind, or action" aria-label="Filter candidates">
<table><thead><tr><th>Confidence</th><th>Kind</th><th>Action</th><th>Subject</th><th>Lines</th></tr></thead><tbody id="candidates"></tbody></table>
</section>
<section id="lens-duplication" hidden>
<div class="cards" id="duplication-cards"></div>
<table><thead><tr><th>Group</th><th>Family</th><th>Lines</th><th>Instances</th></tr></thead><tbody id="clones"></tbody></table>
</section>
<section id="lens-health" hidden>
<div class="cards" id="health-cards"></div>
<table><thead><tr><th>Function</th><th>File</th><th>Cyclomatic</th><th>Cognitive</th><th>Lines</th><th>CRAP</th></tr></thead><tbody id="functions"></tbody></table>
</section>
<section id="lens-architecture" hidden>
<div class="cards" id="architecture-cards"></div>
<table><thead><tr><th>Cycle</th><th>Size</th><th>Files</th></tr></thead><tbody id="cycles"></tbody></table>
<table style="margin-top:16px"><thead><tr><th>Source</th><th>Target</th><th>Zones</th><th>Rule</th></tr></thead><tbody id="violations"></tbody></table>
</section>
<section id="lens-coverage" hidden>
<div class="cards" id="coverage-cards"></div>
<table><thead><tr><th>Coverage</th><th>Confidence</th><th>Kind</th><th>Subject</th></tr></thead><tbody id="coverage"></tbody></table>
</section>
</main>
<script id="shrike-data" type="application/json">${escapeJson({ ...data, report: selected })}</script>
<script>
const data = JSON.parse(document.getElementById("shrike-data").textContent);
const report = data.report || {};
const candidates = report.candidates || [];
const summary = report.summary || {};
const fmt = (value) => typeof value === "number" ? value.toLocaleString("en-US") : "0";
const text = (tag, value) => { const node = document.createElement(tag); node.textContent = String(value); return node; };
function card(parent, value, label) { const node = document.createElement("div"); node.className = "card"; node.append(text("b", value), text("span", label)); parent.append(node); }
function row(parent, cells) { const tr = document.createElement("tr"); for (const cell of cells) { const td = document.createElement("td"); if (cell instanceof Node) td.append(cell); else td.textContent = String(cell); tr.append(td); } parent.append(tr); }
function empty(tbody, columns, message) { const tr = document.createElement("tr"); const td = document.createElement("td"); td.colSpan = columns; td.className = "empty"; td.textContent = message; tr.append(td); tbody.append(tr); }
const dead = document.getElementById("dead-cards");
card(dead, fmt(summary.removableLines), "removable lines");
card(dead, fmt(summary.removableSymbols), "removable symbols");
card(dead, fmt(summary.removableFiles), "removable files");
card(dead, fmt(candidates.length), "candidates");
card(dead, ((summary.deadWeightBasisPoints || 0) / 100).toFixed(2) + "%", "dead weight");
const candidateBody = document.getElementById("candidates");
function renderCandidates(filter) {
  candidateBody.replaceChildren();
  const needle = filter.trim().toLowerCase();
  const visible = candidates.filter((item) => !needle || [item.subject, item.kind, item.action, item.confidence].join(" ").toLowerCase().includes(needle));
  for (const item of visible) row(candidateBody, [item.confidence, item.kind, item.action, item.subject, item.impact?.lines ?? 0]);
  if (visible.length === 0) empty(candidateBody, 5, "No matching candidates.");
}
renderCandidates("");
document.getElementById("filter").addEventListener("input", (event) => renderCandidates(event.target.value));
const dupes = data.duplication;
const dupCards = document.getElementById("duplication-cards");
card(dupCards, fmt(dupes.summary.groups), "clone groups");
card(dupCards, fmt(dupes.summary.instances), "instances");
card(dupCards, (dupes.summary.duplicatedBasisPoints / 100).toFixed(2) + "%", "duplicated lines");
const cloneBody = document.getElementById("clones");
for (const group of dupes.cloneGroups) row(cloneBody, [group.id, group.family, group.lines, group.instances.map((item) => item.file + ":" + item.startLine + "-" + item.endLine).join("\\n")]);
if (dupes.cloneGroups.length === 0) empty(cloneBody, 4, "No clone groups.");
const health = data.health;
const healthCards = document.getElementById("health-cards");
card(healthCards, fmt(health.summary.functions), "functions");
card(healthCards, fmt(health.summary.averageCyclomatic), "average cyclomatic");
card(healthCards, fmt(health.summary.maxCyclomatic), "max cyclomatic");
const functionBody = document.getElementById("functions");
for (const fn of health.functions.slice(0, 100)) row(functionBody, [fn.symbol, fn.file, fn.cyclomatic, fn.cognitive, fn.lines, fn.crap ?? ""]);
if (health.functions.length === 0) empty(functionBody, 6, "No functions analyzed.");
const arch = data.architecture;
const archCards = document.getElementById("architecture-cards");
card(archCards, fmt(arch.summary.cycles), "cycles");
card(archCards, fmt(arch.summary.violations), "boundary violations");
const cycleBody = document.getElementById("cycles");
for (const cycle of arch.cycles) row(cycleBody, [cycle.id, cycle.size, cycle.files.join(", ")]);
if (arch.cycles.length === 0) empty(cycleBody, 3, "No cycles.");
const violationBody = document.getElementById("violations");
for (const item of arch.violations) row(violationBody, [item.sourceFile, item.targetFile, item.sourceZone + " -> " + item.targetZone, item.rule]);
if (arch.violations.length === 0) empty(violationBody, 4, "No boundary violations.");
const coverageBody = document.getElementById("coverage");
const counts = {};
for (const item of candidates) { const key = item.risk?.testCoverage || "unknown"; counts[key] = (counts[key] || 0) + 1; }
const coverageCards = document.getElementById("coverage-cards");
for (const key of Object.keys(counts).sort()) card(coverageCards, fmt(counts[key]), key);
for (const item of candidates) row(coverageBody, [item.risk?.testCoverage || "unknown", item.confidence, item.kind, item.subject]);
if (candidates.length === 0) empty(coverageBody, 4, "No candidates to join to coverage.");
const tabs = document.getElementById("tabs");
const names = { dead: "Dead code", duplication: "Duplication", health: "Health", architecture: "Architecture", coverage: "Coverage" };
for (const key of Object.keys(names)) {
  const button = text("button", names[key]);
  button.setAttribute("role", "tab");
  button.setAttribute("aria-selected", key === "dead" ? "true" : "false");
  button.addEventListener("click", () => {
    for (const other of tabs.querySelectorAll("button")) other.setAttribute("aria-selected", "false");
    button.setAttribute("aria-selected", "true");
    for (const section of document.querySelectorAll("main section")) section.hidden = section.id !== "lens-" + key;
  });
  tabs.append(button);
}
document.getElementById("subtitle").textContent = (report.mode === "branch" ? "Branch cleanup" : "Current tree") + " · " + fmt(report.summary?.analyzedFiles || 0) + " files analyzed";
</script>
</body>
</html>
`;
}

export async function vizCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["output", "lens", "json", "help", "base", "allow-dirty", "cleanup"]);
  const selected = selectedLenses(args);
  const reportArgs: ParsedArgs = {
    positionals: [],
    values: new Map(args.values),
    repeated: args.repeated,
  };
  reportArgs.values.delete("output");
  reportArgs.values.delete("lens");
  reportArgs.values.set("cleanup", true);
  const report = await buildCleanupReport(root, reportArgs);
  const analysis = await lenses(root, args, selected);
  const output = resolve(root, stringFlag(args, "output") ?? ".shrike/report.html");
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, renderViz({
    schemaVersion: "1.0",
    report,
    duplication: analysis.duplication,
    health: analysis.health,
    architecture: analysis.architecture,
  }));
  const relativePath = relative(root, output).split("\\").join("/");
  if (booleanFlag(args, "json")) {
    writeJson({ output: relativePath, candidates: report.candidates?.length ?? 0 });
  } else {
    writeHuman(`Wrote ${relativePath} (${report.candidates?.length ?? 0} candidate(s)).`);
  }
  return reportExitCode(report);
}
