import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

import { booleanFlag, rejectUnknownFlags, stringFlag, type ParsedArgs } from "../args.ts";
import { ExitCode } from "../errors.ts";
import { writeHuman, writeJson } from "../output.ts";
import { buildCleanupReport } from "./report.ts";
import type { CleanupReport } from "../report/types.ts";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function cell(value: string): string {
  return `<td>${escapeHtml(value)}</td>`;
}

/** A static, self-contained dashboard. No server, no timestamps, no scripts. */
export function renderDashboard(report: CleanupReport): string {
  const candidates = report.candidates ?? [];
  const top = candidates.slice(0, 100);
  const candidateRows = top.map((candidate) => `<tr>${cell(candidate.confidence)}${cell(candidate.kind)}${cell(candidate.action)}${cell(candidate.subject)}${cell(String(candidate.impact.lines))}</tr>`).join("\n");
  const dependencyRows = report.dependencies.map((dependency) => `<tr>${cell(dependency.package)}${cell(dependency.name)}${cell(dependency.kind)}</tr>`).join("\n");
  const diagnostics = report.diagnostics.groups.map((group) => `<tr>${cell(group.category)}${cell(group.code)}${cell(String(group.count))}${cell(group.files.join(", "))}</tr>`).join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shrike dashboard</title>
<style>
:root { color-scheme: light dark; --bg:#0f1115; --panel:#171a21; --line:#2a2f3a; --text:#e6e8ee; --muted:#9aa3b2; --accent:#7bd88f; }
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--text); font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif; }
header { padding:28px 32px 18px; border-bottom:1px solid var(--line); }
main { padding:24px 32px 48px; max-width:1400px; }
h1 { margin:0 0 6px; font-size:22px; }
h2 { margin:28px 0 10px; font-size:16px; }
p { margin:0; color:var(--muted); }
.cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; }
.card { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:14px 16px; }
.card b { display:block; font-size:22px; }
.card span { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
table { width:100%; border-collapse:collapse; background:var(--panel); border:1px solid var(--line); border-radius:10px; overflow:hidden; }
th,td { text-align:left; padding:8px 12px; border-bottom:1px solid var(--line); vertical-align:top; }
th { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
tr:last-child td { border-bottom:0; }
</style>
</head>
<body>
<header><h1>Shrike dashboard</h1><p>${escapeHtml(report.mode === "branch" ? "Branch cleanup" : "Current tree")} · ${escapeHtml(String(report.summary.analyzedFiles))} files analyzed · ${escapeHtml(String(report.summary.analyzedLines))} lines</p></header>
<main>
<div class="cards">
<div class="card"><b>${escapeHtml(String(report.summary.removableLines))}</b><span>removable lines</span></div>
<div class="card"><b>${escapeHtml(String(report.summary.removableSymbols))}</b><span>removable symbols</span></div>
<div class="card"><b>${escapeHtml(String(report.summary.removableFiles))}</b><span>removable files</span></div>
<div class="card"><b>${escapeHtml((report.summary.deadWeightBasisPoints / 100).toFixed(2))}%</b><span>dead weight</span></div>
<div class="card"><b>${escapeHtml(String(candidates.length))}</b><span>candidates</span></div>
</div>
<h2>Cleanup candidates${candidates.length > top.length ? ` (first ${top.length} of ${candidates.length})` : ""}</h2>
<table><thead><tr><th>Confidence</th><th>Kind</th><th>Action</th><th>Subject</th><th>Lines</th></tr></thead><tbody>
${candidateRows || `<tr><td colspan="5">No candidates.</td></tr>`}
</tbody></table>
<h2>Dependencies</h2>
<table><thead><tr><th>Package</th><th>Name</th><th>Kind</th></tr></thead><tbody>
${dependencyRows || `<tr><td colspan="3">No dependency findings.</td></tr>`}
</tbody></table>
<h2>Diagnostics</h2>
<table><thead><tr><th>Category</th><th>Code</th><th>Count</th><th>Files</th></tr></thead><tbody>
${diagnostics || `<tr><td colspan="4">No diagnostics.</td></tr>`}
</tbody></table>
</main>
</body>
</html>
`;
}

export async function dashboardCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["output", "json", "help", "base", "allow-dirty", "cleanup"]);
  const reportArgs: ParsedArgs = {
    positionals: [],
    values: new Map(args.values),
    repeated: args.repeated,
  };
  reportArgs.values.delete("output");
  reportArgs.values.set("cleanup", true);
  const report = await buildCleanupReport(root, reportArgs);
  const output = resolve(root, stringFlag(args, "output") ?? ".shrike/dashboard.html");
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, renderDashboard(report));
  const relativePath = relative(root, output).split("\\").join("/");
  if (booleanFlag(args, "json")) {
    writeJson({ output: relativePath, candidates: report.candidates?.length ?? 0 });
  } else {
    writeHuman(`Wrote ${relativePath}.`);
  }
  return ExitCode.OK;
}
