/**
 * Normalize each tool's report into the benchmark's unit vocabulary.
 *
 * The benchmark deliberately scores findings, not tool-specific report
 * shapes. A finding is `{ kind, file?, name?, start?, end?, ... }` plus the
 * raw record for diagnostics. Dependency subjects such as
 * `package.json#eslint@^9` become `dependency:eslint`; flag subjects keep the
 * file and flag name but drop the line number.
 */
import { cloneUnit, normalizePath } from "./metrics.mjs";

function symbolFinding(file, name, raw) {
  return { kind: "symbol", file: normalizePath(file), name, raw };
}

function fileFinding(file, raw) {
  return { kind: "file", file: normalizePath(file), raw };
}

function dependencyFinding(name, raw) {
  return { kind: "dependency", name, raw };
}

function flagFinding(file, name, raw) {
  return { kind: "flag", file: normalizePath(file), name, raw };
}

function routeFinding(file, raw) {
  return { kind: "route", file: normalizePath(file), raw };
}

function cloneFinding(fileA, startA, endA, fileB, startB, endB, raw) {
  return {
    kind: "clone",
    file: normalizePath(fileA),
    start: Number(startA),
    end: Number(endA),
    fileB: normalizePath(fileB),
    startB: Number(startB),
    endB: Number(endB),
    unit: cloneUnit(fileA, startA, endA, fileB, startB, endB),
    raw,
  };
}

/** Split `package.json#name@version` without breaking `@scope/name`. */
export function dependencyName(subject) {
  const value = subject.includes("#") ? subject.slice(subject.indexOf("#") + 1) : subject;
  const at = value.lastIndexOf("@");
  return at > 0 ? value.slice(0, at) : value;
}

const CLONE_PAIR = /([^\s,:]+):(\d+)-(\d+)/g;

/** Extract clone instances from a duplicate-code subject or evidence detail. */
function parseCloneText(text) {
  const matches = [...String(text).matchAll(CLONE_PAIR)];
  if (matches.length < 2) return null;
  const [first, second] = matches;
  return cloneFinding(
    first[1], first[2], first[3], second[1], second[2], second[3], text,
  );
}

export function shrikeFindings(candidates) {
  const findings = [];
  for (const candidate of candidates ?? []) {
    const subject = String(candidate.subject ?? "");
    const kind = String(candidate.kind ?? "");
    if (kind === "unused-dependency" || kind === "misplaced-dependency") {
      findings.push(dependencyFinding(dependencyName(subject), candidate));
      continue;
    }
    if (kind === "stale-flag" || kind === "dead-branch") {
      const hash = subject.lastIndexOf("#");
      const file = hash > 0 ? subject.slice(0, hash) : "";
      const tail = hash > 0 ? subject.slice(hash + 1) : subject;
      const at = tail.lastIndexOf("@");
      const name = at > 0 ? tail.slice(0, at) : tail;
      findings.push(flagFinding(file, name, candidate));
      continue;
    }
    if (kind === "duplicate-code") {
      const texts = [subject, ...(candidate.evidence ?? []).map((entry) => entry.detail ?? "")];
      const clone = texts.map(parseCloneText).find((value) => value !== null);
      if (clone) findings.push({ ...clone, raw: candidate });
      continue;
    }
    if (kind === "unused-route") {
      findings.push(routeFinding(subject, candidate));
      continue;
    }
    if (kind === "unused-css") {
      const hash = subject.lastIndexOf("#");
      findings.push({
        kind: "css",
        file: normalizePath(hash > 0 ? subject.slice(0, hash) : subject),
        name: hash > 0 ? subject.slice(hash + 1) : undefined,
        raw: candidate,
      });
      continue;
    }
    if (kind === "unused-asset") {
      findings.push({ kind: "asset", file: normalizePath(subject), raw: candidate });
      continue;
    }
    const hash = subject.lastIndexOf("#");
    if (hash > 0 && hash < subject.length - 1) {
      findings.push(symbolFinding(subject.slice(0, hash), subject.slice(hash + 1), candidate));
    } else if (subject.length > 0) {
      findings.push(fileFinding(subject, candidate));
    }
  }
  return findings;
}

/** Normalize `shrike dupes --json` clone groups into pair findings. */
export function shrikeDuplicationFindings(report) {
  const findings = [];
  for (const group of report?.cloneGroups ?? []) {
    const instances = group.instances ?? [];
    for (let left = 0; left < instances.length; left += 1) {
      for (let right = left + 1; right < instances.length; right += 1) {
        const first = instances[left];
        const second = instances[right];
        if (
          first?.file && second?.file
          && first.startLine !== undefined && first.endLine !== undefined
          && second.startLine !== undefined && second.endLine !== undefined
        ) {
          findings.push(cloneFinding(
            first.file, first.startLine, first.endLine,
            second.file, second.startLine, second.endLine,
            group,
          ));
        }
      }
    }
  }
  return findings;
}

export function knipFindings(report) {
  const findings = [];
  for (const issue of report?.issues ?? []) {
    const file = normalizePath(issue.file ?? "");
    for (const entry of issue.files ?? []) {
      findings.push(fileFinding(entry.name ?? entry.file ?? file, entry));
    }
    for (const entry of issue.exports ?? []) {
      findings.push(symbolFinding(file, entry.name, entry));
    }
    for (const entry of issue.types ?? []) {
      findings.push(symbolFinding(file, entry.name, entry));
    }
    for (const entry of issue.enumMembers ?? []) {
      findings.push(symbolFinding(file, entry.name, entry));
    }
    for (const entry of issue.namespaceMembers ?? []) {
      findings.push(symbolFinding(file, entry.name, entry));
    }
    for (const entry of issue.dependencies ?? []) {
      findings.push(dependencyFinding(entry.name, entry));
    }
    for (const entry of issue.devDependencies ?? []) {
      findings.push(dependencyFinding(entry.name, entry));
    }
    for (const entry of issue.optionalPeerDependencies ?? []) {
      findings.push(dependencyFinding(entry.name, entry));
    }
  }
  return findings;
}

/**
 * Fallow's JSON report uses `unused_*` arrays. The exact item shape varies
 * between releases, so accept strings, `{name}`, `{symbol}`, `{file}`, and
 * nested file/symbol objects.
 */
export function fallowFindings(report) {
  const findings = [];
  for (const [key, value] of Object.entries(report ?? {})) {
    if (!key.startsWith("unused_") || !Array.isArray(value)) continue;
    for (const item of value) {
      if (typeof item === "string") {
        if (key.includes("dependenc")) findings.push(dependencyFinding(item, item));
        else if (item.includes("#")) {
          const [file, name] = item.split("#");
          findings.push(symbolFinding(file, name, item));
        } else if (/\.[cm]?[jt]sx?$/.test(item)) findings.push(fileFinding(item, item));
        else findings.push(symbolFinding("", item, item));
        continue;
      }
      if (item === null || typeof item !== "object") continue;
      if (key.includes("dependenc")) {
        findings.push(dependencyFinding(item.name ?? item.dependency ?? String(item), item));
        continue;
      }
      const file = item.file ?? item.path ?? item.filename;
      const name = item.symbol ?? item.name ?? item.export;
      if (file && name) findings.push(symbolFinding(file, name, item));
      else if (file) findings.push(fileFinding(file, item));
    }
  }
  return findings;
}

export function jscpdFindings(report) {
  const findings = [];
  for (const duplicate of report?.duplicates ?? []) {
    const first = duplicate.firstFile ?? duplicate.first ?? {};
    const second = duplicate.secondFile ?? duplicate.second ?? {};
    const fileA = first.name ?? first.file ?? first.path;
    const fileB = second.name ?? second.file ?? second.path;
    const startA = first.start ?? first.startLine;
    const endA = first.end ?? first.endLine;
    const startB = second.start ?? second.startLine;
    const endB = second.end ?? second.endLine;
    if (fileA && fileB && startA !== undefined && endA !== undefined && startB !== undefined && endB !== undefined) {
      findings.push(cloneFinding(fileA, startA, endA, fileB, startB, endB, duplicate));
    }
  }
  return findings;
}

/** Find the first decodable JSON object in a tool's stdout. */
export function extractJson(text) {
  const source = String(text ?? "");
  const decoder = JSON.parse;
  for (let index = source.indexOf("{"); index >= 0; index = source.indexOf("{", index + 1)) {
    try {
      const value = decoder(source.slice(index));
      if (value !== null && typeof value === "object" && !Array.isArray(value)) return value;
    } catch {
      // Keep scanning: a banner can contain braces before the report.
    }
  }
  return null;
}
