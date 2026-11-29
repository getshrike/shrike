/**
 * Host-side flag age.
 *
 * Age comes from `git blame` at the flag's oldest read site. The engine
 * artifact never contains dates: `shrike flags --flag-age` adds `ageDays` to
 * the host report, and a missing git history leaves it `null`.
 */
import { execFileSync } from "node:child_process";

import type { FlagsReport } from "./cli-types.ts";
import { compareText } from "./report/format.ts";

const DAY_MS = 86_400_000;

export interface FlagAgeSite {
  file: string;
  line: number;
}

function blameAgeDays(root: string, site: FlagAgeSite, nowMs: number): number | null {
  try {
    const output = execFileSync(
      "git",
      ["blame", "--line-porcelain", "-L", `${site.line},${site.line}`, "--", site.file],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const match = /^author-time (\d+)$/m.exec(output);
    if (!match) return null;
    const authored = Number(match[1]) * 1000;
    if (!Number.isFinite(authored)) return null;
    return Math.max(0, Math.floor((nowMs - authored) / DAY_MS));
  } catch {
    return null;
  }
}

function oldestSite(flag: FlagsReport["flags"][number]): FlagAgeSite | null {
  const sites: FlagAgeSite[] = [
    ...flag.readSites.map((site) => ({ file: site.file, line: site.span.line })),
    ...(flag.branches ?? []).map((branch) => ({ file: branch.file, line: branch.span.line })),
  ];
  if (sites.length === 0) return null;
  return sites.sort((left, right) =>
    compareText(left.file, right.file) || left.line - right.line)[0]!;
}

/**
 * Add `ageDays` to every flag from its oldest read site.
 *
 * When `maxAgeDays` is set, keep only flags whose oldest read is at least that
 * old. A flag with no git history has an unknown age and is kept: the filter
 * must not hide evidence just because the host cannot date it.
 */
export function applyFlagAges(
  root: string,
  report: FlagsReport,
  nowMs: number = Date.now(),
  maxAgeDays: number | null = null,
): FlagsReport {
  const flags = report.flags.map((flag) => {
    const site = oldestSite(flag);
    return {
      ...flag,
      ageDays: site === null ? null : blameAgeDays(root, site, nowMs),
    };
  });
  const kept = maxAgeDays === null
    ? flags
    : flags.filter((flag) => flag.ageDays === null || flag.ageDays >= maxAgeDays);
  return {
    ...report,
    flags: kept,
    summary: {
      ...report.summary,
      flags: kept.length,
      retirable: kept.filter((flag) => !flag.dynamic && flag.retirement.length > 0).length,
    },
  };
}
