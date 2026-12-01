/**
 * Conflict-aware cleanup batching.
 *
 * The unified candidate model is flat: one record per removable subject. A
 * cleanup plan turns that list into ordered batches that can be verified
 * together. Two candidates conflict when they touch the same file, because
 * removing one changes the evidence for the other; they are placed in
 * different batches and reported as a conflict so the reviewer can see why.
 */
import { createHash } from "node:crypto";

import type { CleanupCandidate, CleanupProjection } from "@shrike/protocol";
import { compareText } from "./report/format.ts";

export interface CleanupPlanBatch {
  id: string;
  action: string;
  kind: string;
  confidence: string;
  subjects: string[];
  files: string[];
  lines: number;
}

export interface CleanupPlanConflict {
  file: string;
  subjects: string[];
  reason: string;
}

export interface CleanupPlanBlocked {
  id: string;
  subject: string;
  reasons: string[];
}

export interface CleanupPlan {
  schemaVersion: "1.0";
  id: string;
  graphHash: string;
  totals: {
    candidates: number;
    actionable: number;
    blocked: number;
    batches: number;
    files: number;
    lines: number;
  };
  batches: CleanupPlanBatch[];
  conflicts: CleanupPlanConflict[];
  blocked: CleanupPlanBlocked[];
}

/**
 * The file a subject belongs to. Export, member, dependency, and file
 * candidates all put the path before `#`; a bare path is a file candidate.
 * Clone-family subjects are opaque hashes and are treated as fileless.
 */
export function candidateFile(subject: string): string | null {
  const hash = subject.indexOf("#");
  if (hash > 0) return subject.slice(0, hash);
  if (/^[A-Za-z0-9_@./-]+\.[A-Za-z0-9]+$/.test(subject)) return subject;
  return null;
}

function compareCandidates(left: CleanupCandidate, right: CleanupCandidate): number {
  return (
    compareText(left.action, right.action) ||
    compareText(left.kind, right.kind) ||
    compareText(left.subject, right.subject) ||
    compareText(left.id, right.id)
  );
}

function planId(graphHash: string, batches: CleanupPlanBatch[], conflicts: CleanupPlanConflict[]): string {
  const digest = createHash("sha256")
    .update(JSON.stringify({ graphHash, batches, conflicts }))
    .digest("hex")
    .slice(0, 16);
  return `cplan_${digest}`;
}

/**
 * Build a deterministic, conflict-aware cleanup plan.
 *
 * Batches are keyed by action first: exports are deleted, members are removed,
 * dependencies are pruned, and duplicates are merged by different verified
 * transforms. Every candidate with the same action, kind, and confidence can
 * share a batch, even in the same file: the verifier applies their spans in
 * one pass. A conflict is reported when different actions touch the same file,
 * because one transform can invalidate the evidence for the other.
 */
export function buildCleanupPlan(projection: CleanupProjection): CleanupPlan {
  const ordered = [...projection.candidates].sort(compareCandidates);
  const actionable = ordered.filter((candidate) => candidate.confidence !== "blocked");
  const blocked = ordered
    .filter((candidate) => candidate.confidence === "blocked")
    .map((candidate) => ({
      id: candidate.id,
      subject: candidate.subject,
      reasons:
        candidate.gaps.length > 0
          ? [...new Set(candidate.gaps.map((gap) => gap.kind))].sort()
          : ["blocked"],
    }));

  const batches: CleanupPlanBatch[] = [];
  const byAction = new Map<string, CleanupPlanBatch[]>();
  for (const candidate of actionable) {
    const file = candidateFile(candidate.subject);
    // A batch is a single verified transform: one action, kind, and
    // confidence. Spans are applied together, so same-file candidates are
    // safe; different actions are not.
    const key = `${candidate.action}\u0000${candidate.kind}\u0000${candidate.confidence}`;
    const existing = byAction.get(key) ?? [];
    let batch = existing[0];
    if (batch === undefined) {
      batch = {
        id: "",
        action: candidate.action,
        kind: candidate.kind,
        confidence: candidate.confidence,
        subjects: [],
        files: [],
        lines: 0,
      };
      batches.push(batch);
      existing.push(batch);
      byAction.set(key, existing);
    }
    batch.subjects.push(candidate.subject);
    if (file !== null && !batch.files.includes(file)) batch.files.push(file);
    batch.lines += candidate.impact.lines;
  }

  const filesByCandidate = new Map<string, Set<string>>();
  for (const candidate of actionable) {
    const file = candidateFile(candidate.subject);
    if (file === null) continue;
    const entry = filesByCandidate.get(file) ?? new Set<string>();
    entry.add(candidate.subject);
    filesByCandidate.set(file, entry);
  }
  const actionBySubject = new Map(
    actionable.map((candidate) => [candidate.subject, candidate.action]),
  );
  const conflicts: CleanupPlanConflict[] = [];
  for (const [file, subjects] of [...filesByCandidate].sort(([left], [right]) =>
    compareText(left, right),
  )) {
    if (subjects.size < 2) continue;
    const sorted = [...subjects].sort();
    const actions = new Set(sorted.map((subject) => actionBySubject.get(subject)));
    if (actions.size < 2) continue;
    conflicts.push({
      file,
      subjects: sorted,
      reason: "shared-file-actions",
    });
  }

  const files = new Set<string>();
  for (const batch of batches) for (const file of batch.files) files.add(file);
  const lines = batches.reduce((total, batch) => total + batch.lines, 0);

  // Batch identity comes from sorted candidate keys plus the plan id, never
  // from the order the candidates happened to arrive in.
  const id = planId(projection.graphHash, batches, conflicts);
  for (const batch of batches) {
    const subjects = [...batch.subjects].sort();
    batch.id = `batch_${createHash("sha256")
      .update(JSON.stringify({ id, subjects }))
      .digest("hex")
      .slice(0, 16)}`;
  }
  batches.sort((left, right) => compareText(left.id, right.id));

  return {
    schemaVersion: "1.0",
    id,
    graphHash: projection.graphHash,
    totals: {
      candidates: ordered.length,
      actionable: actionable.length,
      blocked: blocked.length,
      batches: batches.length,
      files: files.size,
      lines,
    },
    batches,
    conflicts,
    blocked,
  };
}

export function renderCleanupPlan(plan: CleanupPlan): string {
  const lines = [
    `Cleanup plan ${plan.id}`,
    `${plan.totals.actionable} actionable candidate(s), ${plan.totals.blocked} blocked, ` +
      `${plan.totals.batches} batch(es), ${plan.totals.files} file(s), ${plan.totals.lines} line(s)`,
  ];
  for (const batch of plan.batches) {
    lines.push(
      `  ${batch.id}  ${batch.action}  ${batch.confidence}  ${batch.subjects.length} subject(s), ` +
        `${batch.files.length} file(s), ${batch.lines} line(s)`,
    );
    for (const subject of batch.subjects) lines.push(`    ${subject}`);
  }
  if (plan.conflicts.length > 0) {
    lines.push("Conflicts (kept in separate batches):");
    for (const conflict of plan.conflicts) {
      lines.push(`  ${conflict.file}  ${conflict.reason}`);
      for (const subject of conflict.subjects) lines.push(`    ${subject}`);
    }
  }
  if (plan.blocked.length > 0) {
    lines.push("Blocked:");
    for (const item of plan.blocked) {
      lines.push(`  ${item.subject}  ${item.reasons.join(", ")}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
