import { booleanFlag, stringFlag, type ParsedArgs } from "./args.ts";
import { UsageError } from "./errors.ts";
import type { CleanupProjection } from "@shrike/protocol";
import type { SurfaceCandidate, SurfaceOptions } from "@shrike/surface";
import { requestEngine } from "./engine.ts";
import { cacheDirectory, engineConfig, type CleanupConfig, type ShrikeConfig } from "./config.ts";
import type { FlagsReport, GuardFinding, Snapshot } from "./cli-types.ts";
import type { DependencyReport } from "./dependencies.ts";
import type { CleanupReport } from "./report/types.ts";
import { compareText } from "./report/format.ts";

/**
 * Optional cleanup analyses. The first values are wired through the existing
 * evidence paths; the surface values run the static string-surface search and
 * project as report-only until `clean --with` verifies an exact removal.
 */
export const CLEANUP_ANALYSES = [
  "coverage",
  "runtime",
  "type-aware",
  "dupes",
  "dead-tests",
  "routes",
  "flags",
  "surface",
  "env",
  "i18n",
  "config-keys",
  "assets",
] as const;

export type CleanupAnalysis = (typeof CLEANUP_ANALYSES)[number];

export function isCleanupAnalysis(value: string): value is CleanupAnalysis {
  return (CLEANUP_ANALYSES as readonly string[]).includes(value);
}

/** Resolve `--with`/`--tests`/`--routes` with one set of exclusivity rules. */
export function analysisSelection(args: ParsedArgs): string | undefined {
  const withValue = stringFlag(args, "with");
  const tests = booleanFlag(args, "tests");
  const routes = booleanFlag(args, "routes");
  if (tests && withValue !== undefined) {
    throw new UsageError("--tests cannot be combined with --with");
  }
  if (routes && (tests || withValue !== undefined)) {
    throw new UsageError("--routes cannot be combined with --tests or --with");
  }
  const analysis = tests ? "dead-tests" : routes ? "routes" : withValue;
  if (analysis !== undefined && !isCleanupAnalysis(analysis)) {
    throw new UsageError(
      `invalid --with value: ${analysis}; expected ${CLEANUP_ANALYSES.join(", ")}`,
    );
  }
  return analysis;
}

/** The surface families a `--with` value enables, or undefined for none. */
export function surfaceOptionsFor(value: string | undefined): SurfaceOptions | undefined {
  switch (value) {
    case "surface":
      return { env: true, i18n: true, config: true, assets: true };
    case "env":
      return { env: true };
    case "i18n":
      return { i18n: true };
    case "config-keys":
      return { config: true };
    case "assets":
      return { assets: true };
    default:
      return undefined;
  }
}

export type SurfaceAnalysis = "surface" | "env" | "i18n" | "config-keys" | "assets";

export function isSurfaceAnalysis(value: string | undefined): value is SurfaceAnalysis {
  return surfaceOptionsFor(value) !== undefined;
}

export interface CleanupOptions {
  includeKinds?: string[];
  excludeKinds?: string[];
  confidenceThreshold?: "proven" | "strong" | "probable";
  requireRemovalAssertion?: boolean;
  guardAndGo?: boolean;
  duplicates?: boolean;
  deadTests?: boolean;
  deadStories?: boolean;
  deadFixtures?: boolean;
  routes?: boolean;
  builtRoutes?: string[];
  builtRouteFiles?: string[];
  orphanRoutes?: OrphanRouteRecord[];
  routeDiagnostics?: string[];
  dependencies?: DependencyCandidate[];
  misplacedDependencies?: MisplacedDependencyCandidate[];
  flags?: FlagCandidate[];
  guards?: GuardCandidate[];
  coverage?: CoverageEvidence[];
  typeAware?: TypeAwareEvidence[];
  surface?: SurfaceCandidate[];
  surfaceDiagnostics?: string[];
}

/**
 * One definition of the engine cleanup payload defaults. The schema declares
 * the user-facing subset; this table supplies the host-side evidence arrays.
 */
export const DEFAULT_CLEANUP_OPTIONS = {
  includeKinds: [] as string[],
  excludeKinds: [] as string[],
  confidenceThreshold: undefined as CleanupOptions["confidenceThreshold"],
  requireRemovalAssertion: false,
  guardAndGo: true,
  duplicates: false,
  deadTests: false,
  deadStories: false,
  deadFixtures: false,
  routes: false,
  builtRoutes: [] as string[],
  builtRouteFiles: [] as string[],
  orphanRoutes: [] as OrphanRouteRecord[],
  routeDiagnostics: [] as string[],
  dependencies: [] as DependencyCandidate[],
  misplacedDependencies: [] as MisplacedDependencyCandidate[],
  flags: [] as FlagCandidate[],
  guards: [] as GuardCandidate[],
  coverage: [] as CoverageEvidence[],
  typeAware: [] as TypeAwareEvidence[],
  surface: [] as SurfaceCandidate[],
  surfaceDiagnostics: [] as string[],
};

function cleanupOptionsPayload(options: CleanupOptions): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...DEFAULT_CLEANUP_OPTIONS };
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

export interface OrphanRouteRecord {
  file: string;
  route: string;
  methods: string[];
  deadReferrers: string[];
  detail: string;
}

export interface CoverageEvidence {
  symbol: string;
  status: string;
}

export interface TypeAwareEvidence {
  symbol: string;
  status: string;
  reason: string;
}

export interface DependencyCandidate {
  file: string;
  package: string;
  name: string;
  kind: string;
  version: string;
}

export interface MisplacedDependencyCandidate {
  file: string;
  package: string;
  name: string;
  kind: string;
  targetKind: string;
  version: string;
  reason: string;
}

export interface FlagCandidate {
  file: string;
  name: string;
  state: string;
  dynamic: boolean;
  branch: string;
  line: number;
  lines: number;
  safe: boolean;
  retirement: string[];
  detail: string;
}

export interface GuardCandidate {
  symbol: string;
  file: string;
  line: number;
  lines: number;
  headGuard: string;
  baseWitness: string[];
}

export interface CleanupContext {
  root: string;
  config: ShrikeConfig;
}

/**
 * Project one snapshot into the unified cleanup candidate model.
 *
 * The engine owns the projection; the host only chooses options. This keeps the
 * candidate IDs, evidence, and confidence rules identical across `scan`,
 * `report`, `plan`, `explain`, and `clean`.
 */
export async function projectCleanup(
  snapshot: Snapshot,
  options: CleanupOptions = {},
  context?: CleanupContext,
): Promise<CleanupProjection> {
  const payload: Record<string, unknown> = {
    snapshot,
    options: cleanupOptionsPayload(options),
  };
  if (options.duplicates) {
    if (!context) {
      throw new Error("duplicate projection requires the repository root and config");
    }
    payload.root = context.root;
    payload.config = engineConfig(context.config);
    payload.cacheDir = cacheDirectory(context.root, context.config);
  }
  return requestEngine<CleanupProjection>("cleanup", payload);
}

/**
 * Remove candidates the projection blocked or a suppression hid from the
 * snapshot that feeds a deletion plan. Symbols that are not part of the
 * cleanup input are left alone, so a cascade item is never dropped just
 * because the projection does not name it.
 */
export function gateCleanupInputs(
  snapshot: Snapshot,
  projection: CleanupProjection,
): { blocked: string[]; hidden: string[] } {
  const original = new Set<string>([...snapshot.candidates, ...snapshot.unusedFiles]);
  const blocked = projection.candidates
    .filter((candidate) => candidate.confidence === "blocked")
    .map((candidate) => candidate.subject)
    .sort();
  const allowed = new Set(
    projection.candidates
      .filter((candidate) => candidate.confidence !== "blocked")
      .map((candidate) => candidate.subject),
  );
  const keep = (subject: string): boolean =>
    !original.has(subject) || allowed.has(subject);
  const hidden = [...original].filter((subject) => !keep(subject)).sort();
  snapshot.candidates = snapshot.candidates.filter(keep);
  snapshot.unusedFiles = snapshot.unusedFiles.filter(keep);
  return { blocked, hidden };
}

const WHOLE_FILE_KINDS = new Set([
  "unused-file",
  "dead-test",
  "unused-story",
  "unused-fixture",
]);

/**
 * Promote actionable whole-file candidates into the snapshot's unused-file
 * list so the existing verifier deletes them as one batch. A blocked symbol in
 * the same file blocks the promotion: deleting the file would bypass the
 * evidence that stopped the symbol.
 */
export function applyWholeFileCandidates(
  snapshot: Snapshot,
  projection: CleanupProjection,
): string[] {
  const added: string[] = [];
  const blockedFiles = new Set(
    projection.candidates
      .filter((candidate) => candidate.confidence === "blocked")
      .map((candidate) => candidate.subject.split("#")[0] ?? candidate.subject),
  );
  for (const candidate of projection.candidates) {
    if (!WHOLE_FILE_KINDS.has(candidate.kind)) continue;
    if (candidate.confidence === "blocked") continue;
    const file = candidate.subject;
    if (file.includes("#")) continue;
    if (blockedFiles.has(file)) continue;
    if (!snapshot.unusedFiles.includes(file)) {
      snapshot.unusedFiles.push(file);
      added.push(file);
    }
    snapshot.candidates = snapshot.candidates.filter((key) => !key.startsWith(`${file}#`));
  }
  snapshot.unusedFiles = [...new Set(snapshot.unusedFiles)].sort();
  snapshot.candidates = [...new Set(snapshot.candidates)].sort();
  return added.sort();
}

export interface CleanupProjectionResult {
  projection: CleanupProjection;
  suppressions?: { total: number; matched: number; stale: number; missingReason: number };
  /** Candidate subjects a suppression hid from the projection. */
  hiddenSubjects: string[];
}

/**
 * Project one repository snapshot with every host-side input the cleanup
 * model accepts. This is the single path used by `report`, `plan`, and
 * `clean`, so the three commands see the same candidate IDs and evidence.
 *
 * Optional analyses stay opt-in: `withValue` names one analysis from
 * `CLEANUP_ANALYSES`. Surface families project as report-only; `clean --with`
 * is the separate verifier path. Suppressions are applied last and can only
 * hide a candidate the engine already proved.
 */
export async function projectCleanupForRoot(
  root: string,
  snapshot: Snapshot,
  config: ShrikeConfig,
  withValue?: string,
  buildPath?: string,
  guards: GuardCandidate[] = [],
): Promise<CleanupProjectionResult> {
  if (withValue !== undefined && !isCleanupAnalysis(withValue)) {
    throw new Error(
      `invalid analysis: ${withValue}; expected ${CLEANUP_ANALYSES.join(", ")}`,
    );
  }
  const { analyzeDependencies, loadPackageManifests } = await import("./dependencies.ts");
  const dependencies = analyzeDependencies(
    root,
    snapshot,
    config.ignoreDependencies,
    await loadPackageManifests(root),
  );
  const flags = withValue === "flags"
    ? await flagEvidenceFor(root, config)
    : [];
  const coverage = withValue === "coverage" || withValue === "runtime"
    ? await coverageEvidenceFor(root, snapshot, config, withValue)
    : [];
  const typeAware = withValue === "type-aware"
    ? await typeAwareEvidenceFor(root, snapshot, config)
    : [];
  const routeEvidence = withValue === "routes"
    ? await loadRouteEvidence(root, snapshot, config, buildPath)
    : undefined;
  const routeCallers = withValue === "routes"
    ? await (await import("./route-callers.ts")).analyzeRouteCallers(root, snapshot)
    : { orphans: [], diagnostics: [] };
  const surface = await surfaceEvidenceFor(root, snapshot, config, withValue);
  const projection = await projectCleanup(
    snapshot,
    {
      ...cleanupOptionsFromConfig(config.cleanup),
      duplicates: withValue === "dupes",
      deadTests: withValue === "dead-tests",
      deadStories: withValue === "dead-tests",
      deadFixtures: withValue === "dead-tests",
      routes: withValue === "routes",
      builtRoutes: routeEvidence?.routes ?? [],
      builtRouteFiles: routeEvidence?.files ?? [],
      orphanRoutes: routeCallers.orphans,
      routeDiagnostics: routeCallers.diagnostics,
      dependencies: dependencyCandidates(dependencies),
      misplacedDependencies: misplacedDependencyCandidates(dependencies),
      flags,
      guards,
      coverage,
      typeAware,
      surface: surface.candidates,
      surfaceDiagnostics: surface.diagnostics,
    },
    { root, config },
  );
  if (!config.suppressions.enabled) return { projection, hiddenSubjects: [] };
  const { parseSuppressions, applySuppressions, symbolLineMap } = await import("./suppressions.ts");
  const parsed = parseSuppressions(root, snapshot.files.map((file) => file.path));
  const applied = applySuppressions(projection, parsed, symbolLineMap(snapshot.symbols));
  const kept = new Set(applied.candidates.map((candidate) => candidate.subject));
  return {
    projection: { ...projection, candidates: applied.candidates },
    suppressions: applied.report.summary,
    hiddenSubjects: projection.candidates
      .filter((candidate) => !kept.has(candidate.subject))
      .map((candidate) => candidate.subject)
      .sort(),
  };
}

async function flagEvidenceFor(
  root: string,
  config: ShrikeConfig,
): Promise<FlagCandidate[]> {
  const report = await requestEngine<FlagsReport>("flags", {
    root,
    config: engineConfig(config),
    cacheDir: cacheDirectory(root, config),
    options: {
      providers: config.analysis.flags.providers,
      maxAgeDays: config.analysis.flags.maxAgeDays,
    },
  });
  return flagCandidates(report);
}

/**
 * Map the flag analysis into projection records. Only a literal-constant guard
 * with an exact removal span is marked safe; every other flag branch stays a
 * blocked candidate so the report shows why it was not actionable.
 */
export function flagCandidates(report: FlagsReport): FlagCandidate[] {
  const candidates: FlagCandidate[] = [];
  for (const flag of report.flags) {
    for (const branch of flag.branches ?? []) {
      const span = branch.removalSpan;
      const safe = !flag.dynamic
        && (flag.state === "on" || flag.state === "off")
        && flag.retirement.includes("literal-constant")
        && span !== undefined;
      const line = Math.max(1, span?.line ?? branch.span.line);
      const endLine = Math.max(line, span?.endLine ?? line);
      candidates.push({
        file: branch.file,
        name: flag.name,
        state: flag.dynamic ? "dynamic" : flag.state,
        dynamic: flag.dynamic,
        branch: branch.dead,
        line,
        lines: endLine - line + 1,
        safe,
        retirement: [...flag.retirement].sort(),
        detail: safe
          ? `${flag.name} is a literal constant; the ${branch.dead} branch never executes and the live branch is empty`
          : `${flag.name} is ${flag.dynamic ? "dynamic" : flag.state}; no exact removable span is proven`,
      });
    }
  }
  return candidates.sort((left, right) =>
    compareText(left.file, right.file) ||
    left.line - right.line ||
    compareText(left.name, right.name));
}

/**
 * Convert Guard-and-Go findings into projection records. The guard analysis
 * only runs on a base/head delta; the projection consumes its findings so the
 * report and the session brief share one candidate model.
 */
export function guardCandidates(findings: readonly GuardFinding[]): GuardCandidate[] {
  return findings
    .map((finding) => ({
      symbol: finding.details.symbol,
      file: finding.file,
      line: Math.max(1, finding.span.line),
      lines: Math.max(1, finding.details.retainedLines),
      headGuard: finding.details.headGuard,
      baseWitness: [...finding.details.baseWitness],
    }))
    .sort((left, right) =>
      compareText(left.file, right.file) ||
      left.line - right.line ||
      compareText(left.symbol, right.symbol));
}

async function coverageEvidenceFor(
  root: string,
  snapshot: Snapshot,
  config: ShrikeConfig,
  value: "coverage" | "runtime",
): Promise<CoverageEvidence[]> {
  const input = value === "runtime"
    ? config.analysis.coverage.runtime
    : config.analysis.coverage.tests;
  if (!input) {
    throw new Error(
      `--with ${value} requires analysis.coverage.${value === "runtime" ? "runtime" : "tests"}`,
    );
  }
  const { analyzeCoverage } = await import("@shrike/coverage");
  return coverageEvidence(analyzeCoverage(root, snapshot, { path: input }));
}

/**
 * Run the static string-surface search for the selected families. The
 * projection stays report-only: blockers become diagnostics, and candidates
 * carry a policy gap, so no surface key authorizes a default or planned
 * deletion. `clean --with <family>` is the explicit verifier path.
 */
export async function surfaceEvidenceFor(
  root: string,
  snapshot: Snapshot,
  config: ShrikeConfig,
  withValue: string | undefined,
): Promise<{ candidates: SurfaceCandidate[]; diagnostics: string[] }> {
  const options = surfaceOptionsFor(withValue);
  if (options === undefined) return { candidates: [], diagnostics: [] };
  const { analyzeSurface } = await import("@shrike/surface");
  const report = analyzeSurface(root, snapshot, {
    ...options,
    cacheDir: cacheDirectory(root, config),
  });
  return {
    candidates: report.candidates,
    diagnostics: report.blockers
      .map((blocker) => `${blocker.kind}: ${blocker.file}: ${blocker.reason}`)
      .sort(),
  };
}

/**
 * Load the route manifest a full build produced. A source route is an entry,
 * so absence from the build is the only evidence that it did not ship. Partial,
 * stale, or route-less evidence fails closed: every route would otherwise look
 * unreferenced.
 */
export async function loadRouteEvidence(
  root: string,
  snapshot: Snapshot,
  config: ShrikeConfig,
  buildPath?: string,
): Promise<{ routes: string[]; files: string[] }> {
  const { loadBuildEvidence } = await import("./build.ts");
  const explicit = buildPath ?? config.build.snapshot;
  const loaded = loadBuildEvidence(root, explicit);
  if (loaded.error) {
    throw new Error(`--with routes requires build evidence: ${loaded.error}`);
  }
  if (!loaded.path) {
    throw new Error(
      `--with routes requires build evidence; pass --build <path> (looked for ${explicit})`,
    );
  }
  if (loaded.evidence.status !== undefined && loaded.evidence.status !== "full") {
    throw new Error(
      `--with routes requires fresh build evidence; status is ${loaded.evidence.status}`,
    );
  }
  if (loaded.evidence.routes.length === 0) {
    throw new Error("--with routes requires build evidence with at least one route");
  }
  const join = await requestEngine<{ status: string }>("join-build", {
    snapshot,
    build: loaded.evidence,
  });
  if (join.status !== "full") {
    throw new Error(
      `--with routes requires full build evidence; join status is ${join.status}`,
    );
  }
  return {
    routes: [...new Set(loaded.evidence.routes.map((route) => route.route))].sort(),
    files: [
      ...new Set([
        ...loaded.evidence.files,
        ...loaded.evidence.routes.flatMap((route) => route.files),
      ]),
    ].sort(),
  };
}

async function typeAwareEvidenceFor(
  root: string,
  snapshot: Snapshot,
  config: ShrikeConfig,
): Promise<TypeAwareEvidence[]> {
  const { runTypeAware } = await import("./commands/type-aware.ts");
  const report = await runTypeAware(root, snapshot, {
    tsconfig: config.analysis.typeAware.tsconfig,
    timeoutMs: config.analysis.typeAware.timeoutMs,
    cacheDir: config.cacheDir,
  });
  return typeAwareEvidence(report);
}

/** Convert a coverage report into the engine's symbol evidence list. */
export function coverageEvidence(report: {
  records: Array<{ symbol: string; status: string }>;
}): CoverageEvidence[] {
  return report.records
    .map((record) => ({ symbol: record.symbol, status: record.status }))
    .sort((left, right) => compareText(left.symbol, right.symbol));
}

/** Convert a type-aware report into the engine's symbol evidence list. */
export function typeAwareEvidence(report: {
  candidates: Array<{ candidate: string; status: string; reason: string }>;
}): TypeAwareEvidence[] {
  return report.candidates
    .map((record) => ({ symbol: record.candidate, status: record.status, reason: record.reason }))
    .sort((left, right) => compareText(left.symbol, right.symbol));
}

export function cleanupOptionsFromConfig(config: CleanupConfig): CleanupOptions {
  return {
    includeKinds: config.includeKinds,
    excludeKinds: config.excludeKinds,
    confidenceThreshold: config.confidenceThreshold,
    requireRemovalAssertion: config.requireRemovalAssertion,
    guardAndGo: config.guardAndGo,
    duplicates: false,
  };
}

/**
 * Convert dependency hygiene findings into the engine's dependency candidate
 * records. Only prod/dev declarations are eligible; peer, optional, workspace,
 * and referenced dependencies never reach this list.
 */
export function dependencyCandidates(report: DependencyReport): DependencyCandidate[] {
  const candidates: DependencyCandidate[] = [];
  for (const pkg of report.packages) {
    for (const unused of pkg.unused) {
      if (unused.kind !== "dependencies" && unused.kind !== "devDependencies") continue;
      candidates.push({
        file: pkg.directory === "" ? "package.json" : `${pkg.directory}/package.json`,
        package: pkg.name,
        name: unused.name,
        kind: unused.kind,
        version: unused.version,
      });
    }
  }
  return candidates.sort((left, right) =>
    compareText(left.file, right.file) ||
    compareText(left.package, right.package) ||
    compareText(left.name, right.name));
}

/**
 * Convert misplaced dependency findings into the engine's move records. A move
 * keeps the package installed; it only changes which manifest section owns it.
 */
export function misplacedDependencyCandidates(
  report: DependencyReport,
): MisplacedDependencyCandidate[] {
  const candidates: MisplacedDependencyCandidate[] = [];
  for (const pkg of report.packages) {
    for (const misplaced of pkg.misplaced) {
      candidates.push({
        file: pkg.directory === "" ? "package.json" : `${pkg.directory}/package.json`,
        package: pkg.name,
        name: misplaced.name,
        kind: misplaced.kind,
        targetKind: misplaced.targetKind,
        version: misplaced.version,
        reason: misplaced.reason,
      });
    }
  }
  return candidates.sort((left, right) =>
    compareText(left.file, right.file) ||
    compareText(left.package, right.package) ||
    compareText(left.name, right.name));
}

/**
 * Fields the cleanup report gains in schema 1.1. Existing `groups` and
 * `protected` are untouched; the unified model is additive.
 */
export function cleanupReportFields(
  projection: CleanupProjection,
): Pick<CleanupReport, "candidates" | "evidenceSummary" | "gaps" | "actions"> {
  const gaps = projection.candidates.flatMap((candidate) =>
    candidate.gaps.map((gap) => ({
      ...gap,
      candidate: candidate.id,
      subject: candidate.subject,
    })),
  );
  gaps.sort((left, right) =>
    compareText(left.subject, right.subject) ||
    compareText(left.kind, right.kind) ||
    compareText(left.candidate, right.candidate),
  );
  const actions = Object.entries(projection.summary.byAction)
    .map(([action, count]) => ({ action, count }))
    .sort((left, right) => compareText(left.action, right.action));
  return {
    candidates: projection.candidates,
    evidenceSummary: projection.evidenceSummary,
    gaps,
    actions,
  };
}
