import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

import { booleanFlag, rejectUnknownFlags, stringFlag, type ParsedArgs } from "../args.ts";
import { ExitCode } from "../errors.ts";
import { writeHuman, writeJson } from "../output.ts";
import { buildCleanupReport } from "./report.ts";

export interface BadgeSummary {
  basisPoints: number;
  removableLines: number;
  candidates: number;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function color(basisPoints: number): string {
  if (basisPoints < 100) return "#4c1";
  if (basisPoints < 500) return "#dfb317";
  return "#e05d44";
}

/** Render a deterministic shields-style SVG badge. */
export function renderBadge(summary: BadgeSummary, label = "shrike"): string {
  const percent = (summary.basisPoints / 100).toFixed(2);
  const value = `${percent}% dead`;
  const labelWidth = Math.max(46, label.length * 7 + 10);
  const valueWidth = Math.max(66, value.length * 7 + 10);
  const width = labelWidth + valueWidth;
  const labelX = labelWidth / 2;
  const valueX = labelWidth + valueWidth / 2;
  const title = `${label}: ${value}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20" role="img" aria-label="${escapeXml(title)}">
<title>${escapeXml(title)}</title>
<linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>
<clipPath id="r"><rect width="${width}" height="20" rx="3" fill="#fff"/></clipPath>
<g clip-path="url(#r)"><rect width="${labelWidth}" height="20" fill="#555"/><rect x="${labelWidth}" width="${valueWidth}" height="20" fill="${color(summary.basisPoints)}"/><rect width="${width}" height="20" fill="url(#s)"/></g>
<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">
<text x="${labelX}" y="15" fill="#010101" fill-opacity=".3">${escapeXml(label)}</text>
<text x="${labelX}" y="14">${escapeXml(label)}</text>
<text x="${valueX}" y="15" fill="#010101" fill-opacity=".3">${escapeXml(value)}</text>
<text x="${valueX}" y="14">${escapeXml(value)}</text>
</g>
</svg>
`;
}

export async function badgeCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["output", "label", "json", "help", "base", "allow-dirty", "cleanup"]);
  const reportArgs: ParsedArgs = {
    positionals: [],
    values: new Map(args.values),
    repeated: args.repeated,
  };
  reportArgs.values.delete("output");
  reportArgs.values.delete("label");
  reportArgs.values.set("cleanup", true);
  const report = await buildCleanupReport(root, reportArgs);
  const output = resolve(root, stringFlag(args, "output") ?? ".shrike/badge.svg");
  mkdirSync(dirname(output), { recursive: true });
  const summary: BadgeSummary = {
    basisPoints: report.summary.deadWeightBasisPoints,
    removableLines: report.summary.removableLines,
    candidates: report.candidates?.length ?? 0,
  };
  writeFileSync(output, renderBadge(summary, stringFlag(args, "label") ?? "shrike"));
  const relativePath = relative(root, output).split("\\").join("/");
  if (booleanFlag(args, "json")) writeJson({ output: relativePath, ...summary });
  else writeHuman(`Wrote ${relativePath} (${(summary.basisPoints / 100).toFixed(2)}% dead).`);
  return ExitCode.OK;
}
