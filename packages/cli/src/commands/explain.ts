import { booleanFlag, rejectUnknownFlags, stringFlag, type ParsedArgs } from "../args.ts";
import { loadConfig } from "../config.ts";
import { requestEngine } from "../engine.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { writeHuman, writeJson } from "../output.ts";
import { analyze, analyzePair, guardPayload } from "../session.ts";
import type { CleanupCandidate, CleanupProjection } from "@shrike/protocol";
import type { GuardReport } from "../cli-types.ts";

function findCandidate(
  projection: CleanupProjection,
  query: string,
): CleanupCandidate | undefined {
  const byId = projection.candidates.find((candidate) => candidate.id === query);
  if (byId) return byId;
  // Accept a symbol key, file path, or package name so an agent can explain a
  // candidate without first copying its opaque ID.
  return projection.candidates.find((candidate) => candidate.subject === query);
}

/**
 * `shrike explain` prints one candidate's evidence, gaps, and verification plan.
 *
 * It reuses the same host projection as `report --cleanup`, so a candidate ID
 * copied from the report always resolves. `--json` is the candidate object
 * exactly as the engine emitted it.
 *
 * `--with` and `--base` mirror the report flags: a flag candidate needs the
 * flag analysis, and a Guard-and-Go candidate needs the base/head delta. Pass
 * the same flags used to produce the report and its IDs resolve here.
 */
export async function explainCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["json", "help", "all", "with", "base", "build", "allow-dirty"]);
  const query = args.positionals[0];
  const showAll = booleanFlag(args, "all");
  if (!query && !showAll) {
    throw new UsageError("explain requires a candidate id or subject (or --all)");
  }
  if (args.positionals.length > 1) {
    throw new UsageError(`unexpected argument: ${args.positionals[1]}`);
  }
  const config = await loadConfig(root);
  const withValue = stringFlag(args, "with");
  const { projectCleanupForRoot, guardCandidates, isCleanupAnalysis, CLEANUP_ANALYSES } =
    await import("../cleanup.ts");
  if (withValue !== undefined && !isCleanupAnalysis(withValue)) {
    throw new UsageError(
      `invalid --with value: ${withValue}; expected ${CLEANUP_ANALYSES.join(", ")}`,
    );
  }
  let projection: CleanupProjection;
  let snapshotForLookup: Awaited<ReturnType<typeof analyze>>;
  if (stringFlag(args, "base") !== undefined) {
    const pair = await analyzePair(root, args, { extraFlags: ["with", "all"] });
    try {
      const guard = await requestEngine<GuardReport>("guard", guardPayload(pair, root));
      snapshotForLookup = pair.head;
      ({ projection } = await projectCleanupForRoot(
        root,
        pair.head,
        config,
        withValue,
        stringFlag(args, "build"),
        guardCandidates(guard.findings),
      ));
    } finally {
      pair.cleanup();
    }
  } else {
    const snapshot = await analyze(root, config);
    snapshotForLookup = snapshot;
    ({ projection } = await projectCleanupForRoot(
      root,
      snapshot,
      config,
      withValue,
      stringFlag(args, "build"),
    ));
  }

  if (showAll) {
    if (booleanFlag(args, "json")) {
      writeJson(projection);
    } else {
      for (const candidate of projection.candidates) {
        writeHuman(
          `${candidate.id}  ${candidate.confidence.padEnd(8)}  ${candidate.kind}  ${candidate.subject}`,
        );
      }
      writeHuman("");
      writeHuman(
        `${projection.summary.candidates} candidate(s), ${projection.summary.actionable} actionable, ` +
          `${projection.summary.blocked} blocked, ${projection.summary.lines} lines`,
      );
    }
    return ExitCode.OK;
  }

  const subject = query as string;
  const candidate = findCandidate(projection, subject);
  if (!candidate) {
    // A live (or internal-only) symbol is a successful explanation, not a
    // usage error: agents spot-checking traps get the witness path directly
    // instead of falling back to manual greps.
    const symbol = snapshotForLookup.symbols.find((entry) => entry.key === subject);
    if (symbol) {
      const live = snapshotForLookup.live?.includes(subject) ?? false;
      const internalOnly = snapshotForLookup.internalOnly?.includes(subject) ?? false;
      const witness = snapshotForLookup.witnesses?.find((entry) => entry.symbol === subject)?.path ?? [];
      if (booleanFlag(args, "json")) {
        writeJson({ symbol: subject, candidate: false, live, internalOnly, witness });
        return ExitCode.OK;
      }
      writeHuman(`${subject}`);
      if (live) {
        writeHuman("  status: live (not a cleanup candidate)");
        if (witness.length > 0) writeHuman(`  witness: ${witness.join(" -> ")}`);
      } else if (internalOnly) {
        writeHuman("  status: internal-only (not a cleanup candidate)");
      } else {
        writeHuman("  status: not a cleanup candidate");
      }
      return ExitCode.OK;
    }
    throw new UsageError(
      `no cleanup candidate matches ${query}; run \`shrike explain --all\` to list candidates`,
    );
  }
  if (booleanFlag(args, "json")) {
    writeJson(candidate);
    return ExitCode.OK;
  }

  writeHuman(`${candidate.subject}`);
  writeHuman(`  id: ${candidate.id}`);
  writeHuman(`  kind: ${candidate.kind}`);
  writeHuman(`  action: ${candidate.action}`);
  writeHuman(`  confidence: ${candidate.confidence}`);
  const context = config.cleanup.contextCost
    ? `, ~${candidate.impact.contextTokens} context tokens`
    : "";
  writeHuman(
    `  impact: ${candidate.impact.lines} lines, ${candidate.impact.symbols} symbol(s), ` +
      `${candidate.impact.files} file(s)${context}`,
  );
  writeHuman(
    `  risk: public-api=${candidate.risk.publicApi} dynamic=${candidate.risk.dynamic} ` +
      `runtime-hot=${candidate.risk.runtimeHot} coverage=${candidate.risk.testCoverage}`,
  );
  writeHuman("");
  writeHuman("  evidence:");
  if (candidate.evidence.length === 0) writeHuman("    (none)");
  for (const item of candidate.evidence) {
    writeHuman(
      `    [${item.status}] ${item.kind} (${item.source}, ${item.coverage}): ${item.detail}`,
    );
  }
  writeHuman("");
  writeHuman("  gaps:");
  if (candidate.gaps.length === 0) writeHuman("    (none)");
  for (const gap of candidate.gaps) {
    writeHuman(`    ${gap.kind}: ${gap.reason}`);
    writeHuman(`      close it: ${gap.remediation}`);
  }
  writeHuman("");
  writeHuman("  verification:");
  writeHuman(`    checks: ${candidate.verification.checks.join(", ") || "(none)"}`);
  if (candidate.verification.tests.length > 0) {
    writeHuman(`    tests: ${candidate.verification.tests.join(", ")}`);
  }
  writeHuman(`    removal assertion: ${candidate.verification.removalAssertion}`);
  writeHuman(`    require evidence: ${candidate.verification.requireEvidence.join(", ") || "(none)"}`);
  writeHuman(`    bisect: ${candidate.verification.bisect}`);
  writeHuman("");
  if (candidate.confidence === "blocked") {
    writeHuman("  Next: close the gaps above; this candidate cannot be deleted yet.");
  } else {
    writeHuman(`  Next: ${nextStep(candidate.action)}.`);
  }
  return ExitCode.OK;
}

/**
 * Point at the verifier that owns each action. The generic plan-and-clean
 * sentence is only true for symbol and file deletion; the other transforms
 * carry their own evidence and their own `clean` flag.
 */
function nextStep(action: string): string {
  switch (action) {
    case "remove-branch":
      return "run `shrike clean --branches` to remove the dead branch in a verified worktree";
    case "remove-flag-branch":
      return "run `shrike clean --flags` to remove the empty live guard in a verified worktree";
    case "remove-member":
      return "run `shrike clean --members` to remove the member in a verified worktree";
    case "remove-css-class":
      return "run `shrike clean --css` to remove the unused rule in a verified worktree";
    case "remove-dependency":
      return "run `shrike clean --deps` to remove the dependency in a verified worktree";
    case "move-dependency":
      return "run `shrike clean --move-deps` to move the dependency in a verified worktree";
    case "merge-duplicate":
      return "run `shrike clean --with dupes --merge-patch <file>` to verify a reviewed merge";
    case "remove-asset":
    case "remove-i18n-key":
    case "remove-env-var":
    case "remove-config-key":
      return "run `shrike clean --with <family>` to remove the surface entry in a verified worktree";
    case "remove-guarded-code":
      return "remove the guard with a reviewed change; `shrike guard --base <ref>` shows the base witness and retained span";
    default:
      return "run `shrike plan --cleanup` to batch it with compatible candidates, then verify the batch with `shrike clean`";
  }
}
