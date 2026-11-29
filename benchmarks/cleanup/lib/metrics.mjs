/**
 * Scoring math for the cleanup deletion-task benchmark.
 *
 * A task declares the units a tool should remove (`expected`) and the units it
 * must leave alone (`protect`). A finding is a normalized unit reported by a
 * tool; an applied run is a diff against the task's base commit. The same
 * unit vocabulary is used for both so a report-only tool and a tool that
 * actually deletes code can be scored on the same task.
 */

export const UNIT_KINDS = [
  "file",
  "symbol",
  "dependency",
  "flag",
  "route",
  "css",
  "asset",
  "clone",
];

/** Parse `kind:value` into a unit. Paths keep their colons; only the first
 * colon separates the kind. */
export function parseUnit(unit) {
  if (typeof unit !== "string") throw new Error("unit must be a string");
  const index = unit.indexOf(":");
  if (index <= 0) throw new Error(`invalid unit: ${unit}`);
  const kind = unit.slice(0, index);
  if (!UNIT_KINDS.includes(kind)) throw new Error(`unknown unit kind: ${kind}`);
  const value = unit.slice(index + 1);
  if (value.length === 0) throw new Error(`empty unit value: ${unit}`);
  if (kind === "symbol") {
    const hash = value.lastIndexOf("#");
    if (hash <= 0 || hash === value.length - 1) throw new Error(`invalid symbol unit: ${unit}`);
    return { kind, file: value.slice(0, hash), name: value.slice(hash + 1), unit };
  }
  if (kind === "clone") return parseCloneUnit(unit, value);
  if (kind === "dependency") return { kind, name: value, unit };
  if (kind === "flag") {
    const hash = value.lastIndexOf("#");
    if (hash > 0) {
      return { kind, file: value.slice(0, hash), name: value.slice(hash + 1), unit };
    }
    return { kind, name: value, unit };
  }
  if (kind === "css") {
    const hash = value.lastIndexOf("#");
    if (hash > 0) {
      return { kind, file: value.slice(0, hash), name: value.slice(hash + 1), unit };
    }
  }
  return { kind, file: value, unit };
}

export function cloneUnit(fileA, startA, endA, fileB, startB, endB) {
  const [left, right] = [fileA, fileB].sort();
  const [leftStart, leftEnd, rightStart, rightEnd] =
    left === fileA ? [startA, endA, startB, endB] : [startB, endB, startA, endA];
  return `clone:${left}:${leftStart}-${leftEnd}:${right}:${rightStart}-${rightEnd}`;
}

function parseCloneUnit(unit, value) {
  // clone:<file>:<start>-<end>:<file>:<start>-<end>
  const match = /^(.*?):(\d+)-(\d+):(.*?):(\d+)-(\d+)$/.exec(value);
  if (!match) throw new Error(`invalid clone unit: ${unit}`);
  return {
    kind: "clone",
    file: match[1],
    fileB: match[4],
    start: Number(match[2]),
    end: Number(match[3]),
    startB: Number(match[5]),
    endB: Number(match[6]),
    unit,
  };
}

/** Normalize a repository path to POSIX, relative to the task root. */
export function normalizePath(value) {
  if (typeof value !== "string") return "";
  let path = value.replace(/\\/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  return path.replace(/^\/+/, "");
}

function escapeRegExp(value) {
  return value.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** A small glob matcher for task scopes: `*`, `**`, and `?`. */
export function globToRegExp(pattern) {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        source += ".*";
        index += 1;
        if (pattern[index + 1] === "/") index += 1;
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += escapeRegExp(char);
    }
  }
  return new RegExp(`${source}$`);
}

export function inScope(path, patterns) {
  if (!patterns || patterns.length === 0) return true;
  const normalized = normalizePath(path);
  return patterns.some((pattern) => globToRegExp(normalizePath(pattern)).test(normalized));
}

function overlap(startA, endA, startB, endB) {
  const overlapLines = Math.min(endA, endB) - Math.max(startA, startB) + 1;
  const shortest = Math.min(endA - startA + 1, endB - startB + 1);
  return shortest > 0 && overlapLines / shortest >= 0.5;
}

function cloneMatches(expected, finding) {
  if (finding.kind !== "clone") return false;
  const same =
    expected.file === finding.file
    && expected.fileB === finding.fileB
    && overlap(expected.start, expected.end, finding.start, finding.end)
    && overlap(expected.startB, expected.endB, finding.startB, finding.endB);
  const swapped =
    expected.file === finding.fileB
    && expected.fileB === finding.file
    && overlap(expected.start, expected.end, finding.startB, finding.endB)
    && overlap(expected.startB, expected.endB, finding.start, finding.end);
  return same || swapped;
}

/** Does a finding cover an expected unit? */
export function findingCovers(expected, finding) {
  if (expected.kind === "clone") return cloneMatches(expected, finding);
  if (expected.kind === "file") {
    return finding.kind === "file" && finding.file === expected.file;
  }
  if (expected.kind === "symbol") {
    if (finding.kind === "symbol") {
      return finding.file === expected.file && finding.name === expected.name;
    }
    return finding.kind === "file" && finding.file === expected.file;
  }
  if (expected.kind === "dependency") {
    return finding.kind === "dependency" && finding.name === expected.name;
  }
  if (expected.kind === "flag") {
    return finding.kind === "flag"
      && (expected.file === undefined || finding.file === expected.file)
      && (expected.name === undefined || finding.name === expected.name);
  }
  if (expected.kind === "route" || expected.kind === "css" || expected.kind === "asset") {
    return finding.kind === expected.kind
      && (expected.file === undefined || finding.file === expected.file)
      && (expected.name === undefined || finding.name === expected.name);
  }
  return false;
}

/** Does a finding hit a protected unit? */
export function findingHitsProtected(protectedUnit, finding) {
  if (protectedUnit.kind === "clone") return cloneMatches(protectedUnit, finding);
  if (protectedUnit.kind === "file") {
    return finding.kind === "file" && finding.file === protectedUnit.file;
  }
  if (protectedUnit.kind === "symbol") {
    if (finding.kind === "symbol") {
      return finding.file === protectedUnit.file && finding.name === protectedUnit.name;
    }
    return finding.kind === "file" && finding.file === protectedUnit.file;
  }
  return findingCovers(protectedUnit, finding);
}

/** Score a report-only tool's findings against a task. */
export function scoreFindings(task, findings) {
  const expected = (task.expected ?? []).map((entry) => parseUnit(entry.unit));
  const protect = (task.protect ?? []).map((entry) => parseUnit(entry.unit));
  const scoped = findings.filter((finding) => {
    const path = finding.file ?? (finding.kind === "dependency" ? "package.json" : "");
    return inScope(path, task.scope);
  });

  const covered = new Set();
  const protectedHits = new Set();
  const unexpected = [];
  const expectedFiles = new Set(
    expected.filter((unit) => unit.kind === "file").map((unit) => unit.file),
  );
  for (const finding of scoped) {
    let matched = false;
    for (const unit of expected) {
      if (findingCovers(unit, finding)) {
        covered.add(unit.unit);
        matched = true;
      }
    }
    // A symbol inside an expected dead file is part of the same deletion, not
    // an unrelated finding.
    if (finding.kind === "symbol" && expectedFiles.has(finding.file)) matched = true;
    for (const unit of protect) {
      if (findingHitsProtected(unit, finding)) {
        protectedHits.add(unit.unit);
        matched = true;
      }
    }
    if (!matched) unexpected.push(finding);
  }

  return {
    expected: expected.length,
    covered: covered.size,
    deletionCoverage: expected.length === 0 ? 1 : covered.size / expected.length,
    protected: protect.length,
    protectedHit: protectedHits.size,
    falsePositiveRate: protect.length === 0 ? 0 : protectedHits.size / protect.length,
    unexpected: unexpected.length,
    findings: scoped.length,
    missing: expected.map((unit) => unit.unit).filter((unit) => !covered.has(unit)),
    protectedUnits: [...protectedHits].sort(),
  };
}

/**
 * Parse a `git diff --unified=0` patch into removed old-file lines.
 * `removed` maps a path to a map of old line number to removed text;
 * `deleted` records files that no longer exist in the new tree.
 */
export function parseUnifiedDiff(patch) {
  const removed = new Map();
  const deleted = new Set();
  let file = "";
  let oldLine = 0;
  const note = (path) => {
    if (!removed.has(path)) removed.set(path, new Map());
    return removed.get(path);
  };
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(raw);
      file = normalizePath(match?.[2] ?? "");
      oldLine = 0;
      continue;
    }
    if (raw.startsWith("deleted file mode")) {
      deleted.add(file);
      continue;
    }
    if (raw.startsWith("--- ")) continue;
    if (raw.startsWith("+++ ")) {
      if (raw.slice(4).trim() === "/dev/null") deleted.add(file);
      continue;
    }
    if (raw.startsWith("@@")) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (match) oldLine = Number.parseInt(match[1], 10);
      continue;
    }
    if (raw.startsWith("\\ No newline")) continue;
    if (raw.startsWith("-")) {
      note(file).set(oldLine, raw.slice(1));
      oldLine += 1;
      continue;
    }
    if (raw.startsWith(" ")) oldLine += 1;
  }
  for (const [path, lines] of removed) {
    if (lines.size === 0) removed.delete(path);
  }
  return { removed, deleted };
}

/** True when every line in `span` was removed or the file is gone. */
function spanRemoved(removed, deleted, file, span) {
  if (deleted.has(file)) return true;
  const lines = removed.get(file);
  if (!lines) return false;
  for (let line = span.start; line <= span.end; line += 1) {
    if (!lines.has(line)) return false;
  }
  return true;
}

function spanFor(entry) {
  if (!Array.isArray(entry.span) || entry.span.length !== 2) return null;
  const [start, end] = entry.span.map((value) => Number(value));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return { start, end };
}

/**
 * Score an applied deletion against a task. `diff` is the unified diff from
 * the base commit to the post-deletion tree. Each expected unit contributes
 * its removed-line fraction; a deleted file is complete.
 */
export function scoreApplied(task, diff) {
  const { removed, deleted } = diff;
  const expected = (task.expected ?? []).map((entry) => ({ ...entry, parsed: parseUnit(entry.unit) }));
  const protect = (task.protect ?? []).map((entry) => ({ ...entry, parsed: parseUnit(entry.unit) }));

  let total = 0;
  let removedUnits = 0;
  const missing = [];
  const protectedRemoved = [];
  for (const entry of expected) {
    const unit = entry.parsed;
    let fraction = 0;
    if (unit.kind === "file") {
      if (deleted.has(unit.file)) fraction = 1;
      else if (removed.has(unit.file)) fraction = 0;
    } else if (unit.kind === "symbol") {
      const span = spanFor(entry);
      if (deleted.has(unit.file)) {
        fraction = 1;
      } else if (span && removed.has(unit.file)) {
        const lines = removed.get(unit.file);
        let hit = 0;
        for (let line = span.start; line <= span.end; line += 1) {
          if (lines.has(line)) hit += 1;
        }
        fraction = hit / (span.end - span.start + 1);
      }
    } else if (unit.kind === "dependency") {
      const lines = removed.get("package.json");
      const pattern = new RegExp(`"${unit.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*:`);
      if (lines && [...lines.values()].some((text) => pattern.test(text))) fraction = 1;
    } else if (unit.kind === "flag" || unit.kind === "route" || unit.kind === "css" || unit.kind === "asset") {
      const span = spanFor(entry);
      if (unit.file && (deleted.has(unit.file) || (span && spanRemoved(removed, deleted, unit.file, span)))) {
        fraction = 1;
      }
    } else if (unit.kind === "clone") {
      // Removing either instance merges the clone family.
      const first = spanRemoved(removed, deleted, unit.file, { start: unit.start, end: unit.end });
      const second = spanRemoved(removed, deleted, unit.fileB, { start: unit.startB, end: unit.endB });
      if (first || second) fraction = 1;
    }
    total += fraction;
    if (fraction >= 1) removedUnits += 1;
    else missing.push(unit.unit);
  }

  for (const entry of protect) {
    const unit = entry.parsed;
    const span = spanFor(entry);
    if (unit.kind === "file") {
      if (deleted.has(unit.file)) protectedRemoved.push(unit.unit);
      continue;
    }
    if (unit.kind === "symbol") {
      if (deleted.has(unit.file)) {
        protectedRemoved.push(unit.unit);
        continue;
      }
      if (span && removed.has(unit.file)) {
        const lines = removed.get(unit.file);
        for (let line = span.start; line <= span.end; line += 1) {
          if (lines.has(line)) {
            protectedRemoved.push(unit.unit);
            break;
          }
        }
      }
    }
  }

  return {
    expected: expected.length,
    removedUnits,
    deletionCoverage: expected.length === 0 ? 1 : total / expected.length,
    protected: protect.length,
    protectedRemoved: protectedRemoved.length,
    protectedRemovalRate: protect.length === 0 ? 0 : protectedRemoved.length / protect.length,
    missing,
    protectedUnits: protectedRemoved.sort(),
  };
}

export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

export function mean(values) {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
