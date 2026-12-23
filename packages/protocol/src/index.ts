/**
 * Single source of truth for the TypeScript view of the Shrike wire protocol
 * and its JSON artifacts. These types mirror the JSON Schemas in `schemas/`;
 * keep both in sync in the same change. No index signatures: unknown fields
 * are surfaced through an explicit `extensions` record where genuinely needed.
 */

/** Engine/host wire protocol version. Mirrors `shrike_core::PROTOCOL_VERSION`. */
export const PROTOCOL_VERSION = "1.0";

/** Product version reported by the engine, host, and receipts. */
export const SHRIKE_VERSION = "1.10.0";

export interface Span {
  start: number;
  end: number;
  line: number;
  column: number;
  endLine?: number;
}

export type DiagnosticCategory =
  | "parse"
  | "asset-import"
  | "unresolved-import"
  | "boundary"
  | "routing"
  | "react"
  | "next"
  | "types"
  | "build-evidence"
  | "other";

export interface Diagnostic {
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  category: DiagnosticCategory;
  actionable: boolean;
  file?: string;
  span?: Span;
  removalSpan?: Span;
  details?: string[];
}

export interface DeadBranchRecord {
  test: "true" | "false";
  branch: "then" | "else";
  span: Span;
  removalSpan: Span;
}

export interface FileRecord {
  path: string;
  contentHash: string;
  moduleKind: string;
  parseStatus: "ok" | "error" | "skipped";
  generated: boolean;
  package?: string | null;
  publicApi: boolean;
  lines: number;
  deadBranches?: DeadBranchRecord[];
}

export interface SymbolRecord {
  key: string;
  name: string;
  kind: string;
  file: string;
  span: Span;
  /** Exact variable-declarator span when it differs from the statement span. */
  declaratorSpan?: Span;
  exported: boolean;
  entry: boolean;
  publicApi: boolean;
  generated: boolean;
  typeOnly: boolean;
  lines: number;
}

export interface EntryRecord {
  symbol: string;
  framework: string;
  kind: string;
  route?: string | null;
  runtime: "both" | "client" | "server" | string;
  certainty: "certain" | "probable" | "unknown" | string;
}

export interface EdgeRecord {
  source: string;
  target: string;
  kind: string;
  certainty: "certain" | "probable" | "unknown" | string;
  file: string;
  span: Span;
}

export interface ModuleRecord {
  path: string;
  file: string;
  specifiers: string[];
  resolved: string[];
  unresolved: string[];
  external: string[];
  typeRefs: string[];
}

export interface UnknownRecord {
  reason: string;
  scope: string;
  package?: string | null;
  file: string;
  span: Span;
}

export interface WitnessRecord {
  symbol: string;
  path: string[];
}

export interface ProofRecord {
  symbol: string;
  reason: string;
  incoming: string[];
  outgoing: string[];
}

export interface GraphSnapshot {
  schemaVersion: "1.0";
  protocolVersion: "1.0";
  toolVersion: string;
  configHash: string;
  resolverHash: string;
  files: FileRecord[];
  symbols: SymbolRecord[];
  modules: ModuleRecord[];
  entries: EntryRecord[];
  edges: EdgeRecord[];
  sccs: string[][];
  live: string[];
  candidates: string[];
  unusedFiles: string[];
  internalOnly: string[];
  witnesses: WitnessRecord[];
  proofs: ProofRecord[];
  unknowns: UnknownRecord[];
  diagnostics: Diagnostic[];
  graphHash: string;
}

/**
 * Cache-backed reference to a snapshot persisted by `analyze`.
 *
 * A host can send this to `delta` instead of retransmitting the snapshot.
 * The engine verifies the cache file and falls back to the inline snapshot
 * when the host still has one.
 */
export interface SnapshotHandle {
  cacheDir: string;
  key: string;
}

/** The `analyze` result body. The snapshot is always the complete graph. */
export interface AnalyzeResult {
  snapshot: GraphSnapshot;
  diagnostics?: Diagnostic[];
  /** Present when the engine persisted or read the binary snapshot cache. */
  snapshotKey?: string;
}

export interface DeltaReport {
  schemaVersion: "1.0";
  base: { ref: string | null; commit: string };
  head: { commit: string; dirty: boolean };
  newlyDead: { symbol: string; file: string; estimatedLines: number }[];
  newlyDeadFiles: string[];
  cascade: { symbols: number; files: number; lines: number };
  batches: { id: string; symbols: number; files: number; lines: number }[];
  incomparable: unknown;
  diagnostics: Diagnostic[];
}

export interface DeletionPlan {
  schemaVersion: "1.0";
  id: string;
  deltaHash: string;
  base: { ref: string | null; commit: string };
  head: { commit: string; dirty: boolean };
  totals: { symbols: number; files: number; lines: number };
  batches: { id: string; symbols: string[]; files: string[]; lines: number; patch: string }[];
  blocked: { symbol: string; reason: string }[];
  policy?: { entryPolicy: string; maxSymbols: number; maxFiles: number; allowOversized: boolean };
  diagnostics?: Diagnostic[];
}

/** One non-overlapping UTF-8 byte replacement computed from a parsed file. */
export interface TextEdit {
  startByte: number;
  endByte: number;
  replacement: string;
}

/** The engine's byte-exact plan for one file in a deletion batch. */
export interface FileEdits {
  file: string;
  /** The whole file is removed; `edits` is empty. */
  delete: boolean;
  edits: TextEdit[];
  linesRemoved: number;
  /** Source and edited byte lengths let the host reject a stale file. */
  sourceBytes: number;
  editedBytes: number;
}

export interface EditsResult {
  files: FileEdits[];
}

export interface BuildEvidence {
  source: string;
  version: string;
  files: string[];
  symbols: string[];
  routes: { route: string; files: string[]; symbols: string[]; runtime?: string }[];
  sizes: Record<string, number>;
  snapshotHash: string;
  layers: Record<string, string>;
  moduleIds: Record<string, string>;
  clientReferences: { from: string; to: string; kind: string }[];
  fileHashes: Record<string, string>;
  unknownRecords: number;
  status?: string;
  clientBoundaryLeaks?: boolean;
}

export interface BuildJoin {
  status: string;
  joined: number;
  total: number;
  coverage: number;
  unmatched: string[];
  routes: { route: string; files: number; symbols: number; bytes: number }[];
  bytes: { matched: number; shared: number; totalRoute: number };
  diagnostics: { code: string; severity: string; message: string }[];
}

export interface ScanCandidate {
  symbol: string;
  file: string;
  kind: string;
  lines: number;
  reason: string;
  incoming?: number;
  outgoing?: number;
}

export interface ScanResult {
  snapshot: GraphSnapshot;
  candidates: ScanCandidate[];
  diagnostics?: Diagnostic[];
  /** Total analyzed files when the lean projection omits `snapshot.files`. */
  fileCount?: number;
  /** Dependency projection, present on a full-graph scan response. */
  dependencyInput?: DependencyInput;
  /** Hex byte length of `dependencyInput`, fixed to 16 digits. */
  dependencyInputBytes?: string;
}

/** A workspace manifest discovered by the engine, relative to the root. */
export interface PackageJson {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  bin?: string | Record<string, string>;
  bundleDependencies?: string[] | boolean;
  bundledDependencies?: string[] | boolean;
}

export interface PackageManifest {
  directory: string;
  json: PackageJson;
}

/**
 * The engine's compact dependency projection. It travels in the scan response
 * envelope so the host can answer a scan without decoding the full snapshot.
 * The byte length of its JSON is declared in `dependencyInputBytes`.
 */
export interface DependencyInput {
  files: string[];
  generatedFiles: string[];
  unparsedFiles: string[];
  unknowns: { file: string; package?: string | null }[];
  modules: {
    path: string;
    specifiers: string[];
    external?: string[];
    typeRefs?: string[];
  }[];
  entries: { symbol: string; framework: string }[];
  moduleKeys: string[];
  liveModules: string[];
  packages?: PackageManifest[];
  diagnostics: Diagnostic[];
  candidateCount: number;
  unusedFileCount: number;
}

export type CleanupKind =
  | "unused-export"
  | "unused-file"
  | "unused-dependency"
  | "misplaced-dependency"
  | "unused-member"
  | "unused-css"
  | "unused-asset"
  | "unused-i18n-key"
  | "unused-env-var"
  | "unused-config-key"
  | "unused-route"
  | "dead-test"
  | "unused-story"
  | "unused-fixture"
  | "stale-flag"
  | "dead-branch"
  | "guard-and-go"
  | "duplicate-code"
  | "public-api-reduction";

export type CleanupConfidence = "proven" | "strong" | "probable" | "blocked";
export type EvidenceStatus = "supports" | "contradicts" | "unknown";

export interface CleanupEvidence {
  kind: string;
  status: EvidenceStatus;
  source: string;
  coverage: "complete" | "partial" | "unavailable";
  detail: string;
}

export interface EvidenceGap {
  kind: string;
  reason: string;
  remediation: string;
}

export interface CleanupImpact {
  lines: number;
  bytes: number;
  symbols: number;
  files: number;
  dependencies: number;
  contextTokens: number;
  bundleBytes?: number;
  routes: number;
}

export interface CleanupRisk {
  publicApi: boolean;
  runtimeHot: boolean;
  testCoverage: "covered" | "uncovered" | "unknown";
  churn?: number;
  dynamic: boolean;
}

export interface VerificationPlan {
  checks: string[];
  tests: string[];
  removalAssertion: boolean;
  requireEvidence: string[];
  bisect: boolean;
}

export interface CleanupCandidate {
  id: string;
  kind: CleanupKind;
  subject: string;
  confidence: CleanupConfidence;
  evidence: CleanupEvidence[];
  gaps: EvidenceGap[];
  action: string;
  impact: CleanupImpact;
  risk: CleanupRisk;
  verification: VerificationPlan;
}

export interface CleanupProjection {
  schemaVersion: "1.0";
  graphHash: string;
  candidates: CleanupCandidate[];
  summary: {
    candidates: number;
    actionable: number;
    blocked: number;
    lines: number;
    contextTokens: number;
    byKind: Record<string, number>;
    byConfidence: Record<string, number>;
    byAction: Record<string, number>;
  };
  evidenceSummary: { kind: string; count: number }[];
  diagnostics: Diagnostic[];
}

export type EngineCommand =
  | "ping"
  | "version"
  | "analyze"
  | "scan"
  | "delta"
  | "plan"
  | "proof"
  | "join-build"
  | "augment-build"
  | "cleanup"
  | "dupes"
  | "health"
  | "arch"
  | "flags"
  | "style"
  | "security"
  | "guard"
  | "sources"
  | "manifests"
  | "edits"
  | "shutdown";

/** Mirror of `shrike_protocol::COMMANDS`. Keep in sync with the Rust constant
 * and the `command` enum in `schemas/protocol.schema.json`; the command
 * contract test fails when one side drifts. */
export const ENGINE_COMMANDS = [
  "ping",
  "version",
  "analyze",
  "scan",
  "delta",
  "plan",
  "proof",
  "join-build",
  "augment-build",
  "cleanup",
  "dupes",
  "health",
  "arch",
  "flags",
  "style",
  "security",
  "guard",
  "sources",
  "manifests",
  "edits",
  "shutdown",
] as const satisfies readonly EngineCommand[];

export interface EngineRequest<T = unknown> {
  protocolVersion: "1.0";
  id: string;
  command: EngineCommand | string;
  payload: T;
}

export interface EngineError {
  code: string;
  message: string;
  details?: unknown;
}

export type EngineResponse<T = unknown> =
  | { protocolVersion: "1.0"; id: string; ok: true; result: T; error?: null }
  | { protocolVersion: "1.0"; id: string; ok: false; result?: null; error: EngineError };

// Typed views of the opt-in engine analysis artifacts. Each mirrors the
// matching JSON Schema in `schemas/`; command modules import these instead of
// declaring local copies that can drift from the contract.

export interface DuplicationReport {
  schemaVersion: string;
  graphHash: string;
  options: {
    mode: string;
    near: boolean;
    minLines: number;
    minTokens: number;
    maxGroups: number;
  };
  summary: {
    files: number;
    tokens: number;
    lines: number;
    groups: number;
    instances: number;
    duplicatedLines: number;
    duplicatedBasisPoints: number;
  };
  cloneGroups: Array<{
    id: string;
    lines: number;
    tokens: number;
    family: string;
    instances: Array<{ file: string; startLine: number; endLine: number }>;
  }>;
  diagnostics: Array<{ code: string; message: string; file?: string }>;
}

export interface HealthReport {
  schemaVersion: string;
  graphHash: string;
  functions: Array<{
    symbol: string;
    file: string;
    cyclomatic: number;
    cognitive: number;
    lines: number;
    params: number;
    nesting: number;
    crapBasisPoints?: number;
    startLine: number;
    endLine: number;
  }>;
  files: Array<{
    path: string;
    functions: number;
    lines: number;
    maxCyclomatic: number;
    maxCognitive: number;
  }>;
  hotspots: Array<{
    symbol: string;
    file: string;
    cyclomatic: number;
    churn: number;
    score: number;
  }>;
  summary: {
    functions: number;
    files: number;
    highComplexity: number;
    highCrap: number;
  };
}

export interface ArchitectureReport {
  schemaVersion: string;
  graphHash: string;
  cycles: Array<{ id: string; size: number; files: string[]; packages: string[]; path: string[] }>;
  violations: Array<{
    sourceFile: string;
    targetFile: string;
    sourceZone: string;
    targetZone: string;
    rule: string;
  }>;
  summary: { cycles: number; violations: number };
  diagnostics: Array<{ code: string; message: string; file?: string }>;
}

export interface FlagsReport {
  schemaVersion: string;
  graphHash: string;
  flags: Array<{
    name: string;
    provider: string;
    state: string;
    dynamic: boolean;
    retirement: string[];
    readSites: Array<{ file: string; span: { line: number } }>;
    ageDays?: number | null;
    branches?: Array<{
      file: string;
      span: { start: number; end: number; line: number; endLine?: number };
      dead: "then" | "else";
      removalSpan?: { start: number; end: number; line: number; endLine?: number };
    }>;
  }>;
  summary: { flags: number; retirable: number; dynamicFiles: number };
  diagnostics: Array<{ code: string; message: string; file?: string }>;
}

export interface StyleItem {
  name: string;
  file: string;
  deletable: boolean;
  reason: string;
  span: { line: number };
  removalSpan?: { start: number; end: number; line: number; endLine?: number };
}

export interface StyleReport {
  schemaVersion: string;
  graphHash: string;
  unusedClasses: StyleItem[];
  unusedKeyframes: StyleItem[];
  unusedFontFaces: StyleItem[];
  unusedTokens: StyleItem[];
  duplicateBlocks: Array<{ fingerprint: string; selectors: string[]; files: string[]; lines: number }>;
  brokenReferences: Array<{ kind: string; name: string; file: string; detail: string }>;
  summary: {
    classes: number;
    unused: number;
    duplicates: number;
    brokenReferences: number;
    unusedKeyframes: number;
    unusedFontFaces: number;
    unusedTokens: number;
  };
  diagnostics: Array<{ code: string; message: string; file?: string }>;
}

/** Guard-and-Go finding from the base/head delta. */
export interface GuardFinding {
  code: string;
  severity: string;
  file: string;
  span: { line: number; column?: number };
  details: {
    symbol: string;
    baseWitness: string[];
    headGuard: string;
    retainedLines: number;
  };
}

export interface GuardReport {
  schemaVersion: string;
  findings: GuardFinding[];
  summary: { findings: number; suppressed: number };
}

export interface SecurityReport {
  schemaVersion: string;
  graphHash: string;
  candidates: Array<{
    source: string;
    sink: string;
    sanitized: boolean;
    confidence: string;
    file: string;
    span: { line: number };
  }>;
  blindSpots: Array<{ kind: string; reason: string; file: string; span: { line: number } }>;
  summary: { candidates: number; sanitized: number; blindSpots: number };
  diagnostics: Array<{ code: string; message: string; file?: string }>;
}

export * from "./offsets.ts";
