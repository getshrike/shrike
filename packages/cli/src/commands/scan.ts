import { booleanFlag, rejectUnknownFlags, stringFlags, type ParsedArgs } from "../args.ts";
import { cacheDirectory, engineConfig, loadConfig } from "../config.ts";
import { parseEngineLine, requestEngineRaw } from "../engine.ts";
import { ExitCode } from "../errors.ts";
import { formatCount, writeHuman, writeJson, writeRawJson } from "../output.ts";
import {
  analyzeDependencies, loadPackageManifests, primeDependencyEvidence,
  type DependencyReport, type SnapshotLike,
} from "../dependencies.ts";
import { logPhase, logTiming } from "../timing.ts";
import {
  memberDiagnostics, parseErrorCount, summarizeDiagnostics,
  type DiagnosticLike, type DiagnosticSummary, type MemberDiagnostic,
} from "../diagnostics.ts";
import { advisoryAnalysisEnabled, collectAdvisories } from "../advisories.ts";
import type { ScanResult } from "../cli-types.ts";
import {
  describeWorkspaces, inWorkspace, requireWorkspaces, scopeDependencies, scopeSnapshot,
  subjectFile,
} from "../workspace.ts";
import type { CleanupProjection, DependencyInput } from "@shrike/protocol";
import { watchRepository } from "../watch.ts";

type DependencyCache = ReturnType<typeof primeDependencyEvidence>;

interface FastScan {
  resultPrefix: Buffer;
  resultTail: Buffer;
  dependencies: DependencyReport;
  diagnosticsSummary: DiagnosticSummary;
  memberDiagnostics: MemberDiagnostic[];
  candidateCount: number;
  unusedFileCount: number;
}

/** Declared envelope fields of the scan response contract. */
const LENGTH_FIELD = Buffer.from(',"dependencyInputBytes":"');
const PROJECTION_FIELD = Buffer.from(',"dependencyInput":');
const ERROR_FIELD = Buffer.from(',"error":null}');
const HEX_DIGITS = 16;
/** The length field is the last envelope field; only a bounded suffix is read. */
const LENGTH_SEARCH_BYTES = 128;

function isDependencyInput(value: unknown): value is DependencyInput {
  if (typeof value !== "object" || value === null) return false;
  const input = value as DependencyInput;
  return Array.isArray(input.files) && Array.isArray(input.generatedFiles)
    && Array.isArray(input.unparsedFiles) && Array.isArray(input.unknowns)
    && Array.isArray(input.modules) && Array.isArray(input.entries)
    && Array.isArray(input.moduleKeys) && Array.isArray(input.liveModules)
    && Array.isArray(input.diagnostics)
    && (input.packages === undefined || Array.isArray(input.packages))
    && typeof input.candidateCount === "number"
    && typeof input.unusedFileCount === "number";
}

/**
 * Split a raw scan response into result slices and the compact dependency
 * projection. The declared `dependencyInputBytes` field gives the exact byte
 * length, so the host reads only a bounded suffix instead of searching a
 * tens-of-megabytes buffer for a text marker.
 *
 * Returns null for older engines or test doubles without the declared field;
 * those fall back to a full decode. Both slices stay Buffer views: no part of
 * the snapshot is decoded or re-encoded.
 */
export function splitScanResponse(line: Buffer, id: string): {
  resultPrefix: Buffer;
  resultTail: Buffer;
  input: DependencyInput;
  path: "length-prefixed";
} | null {
  const prefix = Buffer.from(`{"protocolVersion":"1.0","id":${JSON.stringify(id)},"ok":true,"result":`);
  if (line.length < prefix.length || !line.subarray(0, prefix.length).equals(prefix)) return null;

  const tailStart = Math.max(prefix.length, line.length - LENGTH_SEARCH_BYTES);
  const suffixStart = tailStart + line.subarray(tailStart).lastIndexOf(LENGTH_FIELD);
  if (suffixStart < tailStart) return null;
  const hexStart = suffixStart + LENGTH_FIELD.length;
  const hex = line.subarray(hexStart, hexStart + HEX_DIGITS).toString("ascii");
  if (!/^[0-9a-f]{16}$/.test(hex) || line[hexStart + HEX_DIGITS] !== 0x22) return null;

  const projectionEnd = suffixStart;
  const length = Number.parseInt(hex, 16);
  const projectionStart = projectionEnd - length;
  if (projectionStart < prefix.length + PROJECTION_FIELD.length) return null;
  if (
    !line.subarray(projectionStart - PROJECTION_FIELD.length, projectionStart)
      .equals(PROJECTION_FIELD)
  ) return null;

  const errorAt = tailStart + line.subarray(tailStart).lastIndexOf(ERROR_FIELD);
  if (errorAt < tailStart) return null;
  const resultEnd = errorAt - 1;
  if (line[resultEnd] !== 0x7d || resultEnd < projectionEnd) return null;

  let input: unknown;
  try {
    input = JSON.parse(line.subarray(projectionStart, projectionEnd).toString("utf8"));
  } catch {
    return null;
  }
  if (!isDependencyInput(input)) return null;

  return {
    resultPrefix: line.subarray(prefix.length, projectionStart - PROJECTION_FIELD.length),
    resultTail: line.subarray(projectionEnd, resultEnd),
    input,
    path: "length-prefixed",
  };
}

function projectionSnapshot(input: DependencyInput): SnapshotLike {
  return {
    files: input.files,
    generatedFiles: input.generatedFiles,
    unparsedFiles: input.unparsedFiles,
    unknowns: input.unknowns,
    modules: input.modules,
    entries: input.entries,
    moduleKeys: input.moduleKeys,
    live: input.liveModules,
  };
}

function fastScan(
  line: Buffer,
  id: string,
  root: string,
  config: Awaited<ReturnType<typeof loadConfig>>,
  cache?: DependencyCache,
): FastScan | null {
  const split = splitScanResponse(line, id);
  if (!split) return null;
  const started = performance.now();
  logPhase("scan-projection", split.path);
  const dependencies = analyzeDependencies(
    root,
    projectionSnapshot(split.input),
    config.ignoreDependencies,
    split.input.packages,
    cache,
  );
  logTiming("dependencies", started);
  return {
    resultPrefix: split.resultPrefix,
    resultTail: split.resultTail,
    dependencies,
    diagnosticsSummary: summarizeDiagnostics(split.input.diagnostics),
    memberDiagnostics: memberDiagnostics(split.input.diagnostics),
    candidateCount: split.input.candidateCount,
    unusedFileCount: split.input.unusedFileCount,
  };
}

function scanExitCode(
  candidateCount: number,
  unusedFileCount: number,
  dependencies: DependencyReport,
  parseErrors: number,
  failOnParseError: boolean,
): number {
  return candidateCount > 0
    || unusedFileCount > 0
    || dependencies.summary.unused > 0
    || dependencies.summary.misplaced > 0
    || dependencies.summary.unlisted > 0
    || (failOnParseError && parseErrors > 0)
    ? ExitCode.FINDINGS
    : ExitCode.OK;
}

export async function scanCommand(root: string, args: ParsedArgs): Promise<number> {
  if (booleanFlag(args, "watch")) return watchScan(root, args);
  return scanOnce(root, args);
}

/**
 * Re-run a scan after edits. The engine snapshot cache makes an unchanged scan
 * cheap; a change re-analyzes only the files whose hashes moved.
 */
async function watchScan(root: string, args: ParsedArgs): Promise<number> {
  const json = booleanFlag(args, "json");
  let last: number = ExitCode.OK;
  let running = false;
  let rerun = false;
  let closed = false;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const run = async (paths: string[] | null): Promise<void> => {
    if (closed) return;
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    try {
      if (paths && !json) {
        writeHuman(`\nChanged: ${paths.length === 1 ? paths[0] : `${paths.length} paths`}`);
      }
      last = await scanOnce(root, args, { compact: json });
    } catch (error) {
      last = ExitCode.COULD_NOT_RUN;
      const message = error instanceof Error ? error.message : String(error);
      if (json) writeRawJson([`${JSON.stringify({ error: message })}\n`]);
      else writeHuman(`Scan failed: ${message}`);
    } finally {
      running = false;
      if (rerun && !closed) {
        rerun = false;
        void run([]);
      }
    }
  };

  let closeWatch = (): void => {};
  const handle = watchRepository(root, {
    onChange: (paths) => {
      void run(paths);
    },
    onError: (error) => {
      if (!json) writeHuman(`Watch unavailable: ${error.message}`);
      closeWatch();
      resolveDone();
    },
  });
  closeWatch = () => handle.close();

  const stop = (): void => {
    if (closed) return;
    closed = true;
    closeWatch();
    resolveDone();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await run(null);
  if (!json) writeHuman("\nWatching for changes. Press Ctrl-C to stop.");
  await done;
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  return last;
}

async function scanOnce(
  root: string,
  args: ParsedArgs,
  options: { compact?: boolean } = {},
): Promise<number> {
  const started = performance.now();
  const config = await loadConfig(root);
  logTiming("config", started);
  const engineStarted = performance.now();
  const cleanupRequested = booleanFlag(args, "cleanup");
  const workspacePatterns = stringFlags(args, "workspace");
  const advisoriesEnabled = advisoryAnalysisEnabled(config);
  // Current-state reports only need the candidate projection. The full graph
  // (edges, witnesses, proofs, SCCs) is opt-in because it dominates response
  // bytes and serialization time on large repositories.
  const includeGraph = booleanFlag(args, "with-graph") || cleanupRequested || advisoriesEnabled;
  const response = requestEngineRaw("scan", {
    root,
    config: engineConfig(config),
    cacheDir: cacheDirectory(root, config),
    includeGraph,
  });
  // Dependency evidence is independent of the engine response. Walk it while
  // the engine analyzes; the later dependency pass then reuses these listings
  // instead of paying for the same directory reads again.
  const dependencyCache = cleanupRequested ? null : primeDependencyEvidence(root);
  const raw = await response;
  logTiming("engine", engineStarted);
  // A scoped run must decode the candidate list, so the raw-slice fast path is
  // only available for an unscoped scan.
  const fast = cleanupRequested || workspacePatterns.length > 0 || advisoriesEnabled
    ? null
    : fastScan(raw.line, raw.id, root, config, dependencyCache ?? undefined);
  const failOnParseError = booleanFlag(args, "fail-on-parse-error");
  if (fast) {
    if (booleanFlag(args, "json") && includeGraph) {
      // Full-graph JSON keeps the engine snapshot verbatim (spliced, never
      // decoded/re-encoded); the internal dependency projection stays out
      // of CLI output either way.
      const outputStarted = performance.now();
      writeRawJson([
        fast.resultPrefix,
        fast.resultTail,
        `,"dependencies":${JSON.stringify(fast.dependencies)}`,
        `,"diagnosticsSummary":${JSON.stringify(fast.diagnosticsSummary)}`,
        ...(fast.memberDiagnostics.length > 0
          ? [',"memberDiagnostics":' + JSON.stringify(fast.memberDiagnostics)]
          : []),
        ...(fast.candidateCount > 0 ? [',"next":"shrike clean --all"'] : []),
        ...(fast.candidateCount > 0 ? [',"note":"clean verifies every batch; skip plan/dry-run audits unless a batch is quarantined"'] : []),
        "}\n",
      ]);
      logTiming("output", outputStarted);
    } else if (booleanFlag(args, "json")) {
      const outputStarted = performance.now();
      // Decode and trim the duplicated snapshot graph payload: the lean
      // sidecar already filters it to candidates, and the top-level
      // candidate list carries the same symbols. The engine's internal
      // dependencyInput projection (used above to build the dependency
      // report without a decode) is host plumbing, not CLI output —
      // omitting it roughly halves lean scan JSON that agents pipe into
      // context. Agents pay for the candidate list once, not three times.
      const result = parseEngineLine<ScanResult>(raw.line, raw.id);
      const { dependencyInput: _dependencyInput, dependencyInputBytes: _bytes, ...leanResult } = result;
      leanResult.snapshot = {
        ...result.snapshot,
        files: [],
        symbols: [],
        modules: [],
        entries: [],
        edges: [],
        sccs: [],
        live: [],
        witnesses: [],
        proofs: [],
        candidates: [],
      };
      writeRawJson([`${JSON.stringify({
        ...leanResult,
        dependencies: fast.dependencies,
        diagnosticsSummary: fast.diagnosticsSummary,
        ...(fast.memberDiagnostics.length > 0 ? { memberDiagnostics: fast.memberDiagnostics } : {}),
        ...(fast.candidateCount > 0 ? { next: "shrike clean --all", note: "clean verifies every batch; skip plan/dry-run audits unless a batch is quarantined" } : {}),
      })}\n`]);
      logTiming("output", outputStarted);
    } else {
      const result = parseEngineLine<ScanResult>(raw.line, raw.id);
      renderScan(result, fast.dependencies, fast.diagnosticsSummary, fast.memberDiagnostics);
    }
    return scanExitCode(
      fast.candidateCount,
      fast.unusedFileCount,
      fast.dependencies,
      parseErrorCount(fast.diagnosticsSummary),
      failOnParseError,
    );
  }
  const result = parseEngineLine<ScanResult>(raw.line, raw.id);
  const manifests = result.dependencyInput?.packages ?? await loadPackageManifests(root);
  const workspaces = requireWorkspaces(manifests, workspacePatterns);
  if (workspaces.length > 0) {
    scopeSnapshot(result.snapshot, workspaces);
    result.candidates = result.candidates.filter((candidate) =>
      inWorkspace(subjectFile(candidate.symbol), workspaces));
  }
  const depsStarted = performance.now();
  const dependencies = scopeDependencies(
    analyzeDependencies(
      root,
      result.snapshot,
      config.ignoreDependencies,
      manifests,
      dependencyCache ?? undefined,
    ),
    workspaces,
  );
  logTiming("dependencies", depsStarted);
  const advisoryDiagnostics = advisoriesEnabled
    ? await collectAdvisories(root, result.snapshot, config)
    : [];
  const diagnosticsSummary = summarizeDiagnostics([
    ...(result.snapshot.diagnostics ?? []),
    ...advisoryDiagnostics,
  ]);
  const members = memberDiagnostics(result.snapshot.diagnostics ?? []);
  let cleanup: CleanupProjection | undefined;
  if (cleanupRequested) {
    const {
      projectCleanup, cleanupOptionsFromConfig, dependencyCandidates,
      misplacedDependencyCandidates,
    } = await import("../cleanup.ts");
    cleanup = await projectCleanup(result.snapshot, {
      ...cleanupOptionsFromConfig(config.cleanup),
      dependencies: dependencyCandidates(dependencies),
      misplacedDependencies: misplacedDependencyCandidates(dependencies),
    });
  }
  if (booleanFlag(args, "json")) {
    // dependencyInput is the engine→host projection used above to build the
    // dependency report; it is never part of CLI JSON output.
    const { dependencyInput: _dependencyInput, dependencyInputBytes: _bytes, ...publicResult } = result;
    const payload = {
      ...publicResult,
      dependencies,
      diagnosticsSummary,
      ...(advisoryDiagnostics.length > 0 ? { advisories: advisoryDiagnostics } : {}),
      ...(result.candidates.length > 0 ? { next: "shrike clean --all", note: "clean verifies every batch; skip plan/dry-run audits unless a batch is quarantined" } : {}),
      ...(members.length > 0 ? { memberDiagnostics: members } : {}),
      ...(workspaces.length > 0
        ? { workspace: workspaces.map((workspace) => workspace.directory) }
        : {}),
      ...(cleanup ? { cleanup } : {}),
    };
    if (!includeGraph) {
      // Lean payload: the snapshot duplicates the candidate list (symbols +
      // files for candidates only). Keep only the fields consumers read —
      // hashes, unused files, internal-only — so an agent piping scan JSON
      // into context pays for the candidate list once, not twice.
      payload.snapshot = {
        ...result.snapshot,
        files: [],
        symbols: [],
        modules: [],
        entries: [],
        edges: [],
        sccs: [],
        live: [],
        witnesses: [],
        proofs: [],
        candidates: [],
      } as typeof result.snapshot;
    }
    if (options.compact) writeRawJson([`${JSON.stringify(payload)}\n`]);
    else writeJson(payload);
  } else {
    renderScan(
      result,
      dependencies,
      diagnosticsSummary,
      members,
      describeWorkspaces(workspaces),
      advisoryDiagnostics,
    );
    if (cleanup) renderCleanup(cleanup);
  }
  return scanExitCode(
    result.candidates.length,
    result.snapshot.unusedFiles?.length ?? 0,
    dependencies,
    parseErrorCount(diagnosticsSummary),
    failOnParseError,
  );
}

function renderScan(
  result: ScanResult,
  dependencies: DependencyReport,
  diagnosticsSummary: DiagnosticSummary,
  members: MemberDiagnostic[],
  workspace = "",
  advisories: DiagnosticLike[] = [],
): void {
  const fileCount = result.fileCount ?? result.snapshot.files.length;
  const scope = workspace.length > 0 ? ` [workspace: ${workspace}]` : "";
  writeHuman(`Shrike scan: ${formatCount(result.candidates.length, "candidate")} (${fileCount} files)${scope}`);
  const incoming = new Map<string, number>();
  if (result.candidates.some((item) => item.incoming === undefined)) {
    for (const edge of result.snapshot.edges ?? []) {
      incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + 1);
    }
  }
  for (const item of result.candidates) {
    const references = item.incoming ?? incoming.get(item.symbol) ?? 0;
    const evidence = references > 0
      ? `only dead references (${references})`
      : "no incoming references";
    writeHuman(`  ${item.symbol}  -${item.lines} lines  [${evidence}]`);
  }
  const unusedFiles = result.snapshot.unusedFiles ?? [];
  if (unusedFiles.length > 0) {
    writeHuman(`Unused files: ${formatCount(unusedFiles.length, "file")} (no entry or import)`);
    for (const file of unusedFiles) writeHuman(`  ${file}  (file)`);
  }
  const internalOnly = result.snapshot.internalOnly ?? [];
  if (internalOnly.length > 0) {
    writeHuman(
      `Exported but only used internally: ${formatCount(internalOnly.length, "export")} (not deletion candidates)`,
    );
    for (const symbol of internalOnly.slice(0, 20)) writeHuman(`  ${symbol}`);
    if (internalOnly.length > 20) writeHuman(`  ... ${internalOnly.length - 20} more`);
  }
  renderMembers(members);
  renderDiagnostics(diagnosticsSummary);
  renderAdvisories(advisories);
  renderDependencies(dependencies);
  if (result.candidates.length > 0) writeHuman("Next: shrike clean --all (clean verifies each batch; skip further audits unless a batch is quarantined)");
}

function renderAdvisories(advisories: DiagnosticLike[]): void {
  if (advisories.length === 0) return;
  writeHuman(`Advisories (opt-in, informational): ${formatCount(advisories.length, "finding")}`);
  for (const item of advisories) {
    const location = item.file
      ? `${item.file}${item.span ? `:${item.span.line}:${item.span.column}` : ""}  `
      : "";
    writeHuman(`  ${location}[${item.code}] ${item.message}`);
  }
}

function renderMembers(members: MemberDiagnostic[]): void {
  if (members.length === 0) return;
  writeHuman(
    `Unused members: ${formatCount(members.length, "member")} ` +
      "(remove with `shrike clean --members`)",
  );
  for (const member of members) {
    const location = member.line > 0 ? `${member.file}:${member.line}` : member.file;
    writeHuman(
      `  ${location}  ${member.name}  [${member.code}]` +
        (member.removable ? "" : "  (advisory)"),
    );
  }
}

function renderCleanup(projection: CleanupProjection): void {
  if (projection.candidates.length === 0) return;
  writeHuman(
    `Cleanup candidates: ${formatCount(projection.summary.candidates, "candidate")}, ` +
      `${projection.summary.actionable} actionable, ${projection.summary.blocked} blocked`,
  );
  for (const candidate of projection.candidates) {
    writeHuman(
      `  ${candidate.id}  ${candidate.confidence.padEnd(8)}  ${candidate.action}  ${candidate.subject}`,
    );
  }
}

export async function depsCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["json", "help"]);
  const config = await loadConfig(root);
  const response = requestEngineRaw("scan", {
    root,
    config: engineConfig(config),
    cacheDir: cacheDirectory(root, config),
    includeGraph: false,
  });
  const dependencyCache = primeDependencyEvidence(root);
  const raw = await response;
  const fast = fastScan(raw.line, raw.id, root, config, dependencyCache);
  let dependencies: DependencyReport;
  if (fast) {
    dependencies = fast.dependencies;
  } else {
    const result = parseEngineLine<ScanResult>(raw.line, raw.id);
    dependencies = analyzeDependencies(
      root,
      result.snapshot,
      config.ignoreDependencies,
      await loadPackageManifests(root),
      dependencyCache,
    );
  }
  if (booleanFlag(args, "json")) writeJson(dependencies);
  else renderDependencies(dependencies);
  return dependencies.summary.unused > 0 ||
    dependencies.summary.misplaced > 0 ||
    dependencies.summary.unlisted > 0
    ? ExitCode.FINDINGS
    : ExitCode.OK;
}

function renderDependencies(report: DependencyReport): void {
  const { summary } = report;
  if (
    summary.unused === 0 &&
    summary.misplaced === 0 &&
    summary.unlisted === 0 &&
    summary.transitive === 0
  ) {
    writeHuman("Dependencies: none unused, misplaced, or unlisted.");
    return;
  }
  writeHuman(
    `Dependencies: ${formatCount(summary.unused, "unused")}, ` +
      `${formatCount(summary.misplaced, "misplaced")}, ` +
      `${formatCount(summary.unlisted, "unlisted")}` +
      (summary.transitive > 0 ? `, ${formatCount(summary.transitive, "transitive")}` : ""),
  );
  for (const pkg of report.packages) {
    const label = pkg.directory === "" ? pkg.name : `${pkg.name} (${pkg.directory})`;
    for (const item of pkg.unused) {
      writeHuman(`  ${label}: ${item.name}  [${item.kind}]`);
    }
    for (const item of pkg.misplaced) {
      writeHuman(`  ${label}: ${item.name}  [${item.kind} -> ${item.targetKind}]`);
    }
    for (const item of pkg.unlisted) {
      writeHuman(`  ${label}: ${item.name}  [imported but not declared]`);
    }
    for (const item of pkg.transitive) {
      writeHuman(`  ${label}: ${item.name}  [provided by a declared dependency; informational]`);
    }
  }
}

function renderDiagnostics(summary: DiagnosticSummary): void {
  if (summary.total === 0) return;
  writeHuman(
    `Diagnostics: ${summary.total} (${summary.actionable} actionable, ${summary.informational} informational)`,
  );
  for (const group of summary.groups.slice(0, 6)) {
    const label = group.actionable ? group.category : `${group.category} (info)`;
    writeHuman(`  ${label}: ${group.count} × ${group.code}${group.files[0] ? `  [${group.files[0]}]` : ""}`);
  }
}
