import { DOCS_URL } from "./consts";
import type { FeatureSlug } from "./features";

export interface FeaturePageSection {
  title: string;
  body: string;
}

export interface FeaturePageStep {
  title: string;
  body: string;
}

export interface FeaturePageCommand {
  command: string;
  body: string;
}

export interface FeaturePageDoc {
  label: string;
  href: string;
}

export interface FeaturePageContent {
  metaDescription: string;
  headline: string;
  intro: string;
  facts: string[];
  sections: FeaturePageSection[];
  steps: FeaturePageStep[];
  commands: FeaturePageCommand[];
  docs: FeaturePageDoc[];
  related: FeatureSlug[];
}

const doc = (path: string) => `${DOCS_URL}${path}`;

/** Long-form content for the six feature pages linked from the header menu. */
export const FEATURE_PAGES: Record<FeatureSlug, FeaturePageContent> = {
  "orphan-delta": {
    metaDescription:
      "Find code that became dead anywhere in the repository because of a branch, including files the change never touched. Shrike's orphan delta is read-only.",
    headline: "Find the code this branch orphaned.",
    intro:
      "A change removes a caller, replaces a component, or retires a route. The code behind it stops being reachable even when the diff never touched the file. Shrike compares the merge base with your branch and reports only what became dead.",
    facts: ["Whole-graph analysis", "Read-only", "Any file, not just the diff"],
    sections: [
      {
        title: "Start from reachability",
        body: "Shrike starts at every entry it can prove: framework routes, package exports, scripts, test entries, and configured conventions. It follows imports, calls, JSX uses, re-exports, and dynamic edges. A symbol is a candidate only when no witness path reaches it.",
      },
      {
        title: "Diff the live sets",
        body: "The branch engine snapshots the merge base and the branch head, computes the live set for both, and subtracts. The result is code that was reachable before the change and is not reachable after it, including code several hops from the edit.",
      },
      {
        title: "Name the broken path",
        body: "Every finding carries the trigger that removed its last witness: removed-import, removed-call, removed-jsx, removed-route, renamed-export, removed-re-export, changed-dynamic, or indirect. That is a fact about the graph, not a guess about intent.",
      },
    ],
    steps: [
      {
        title: "Resolve the base",
        body: "Shrike uses git merge-base <base> HEAD, then falls back to git rev-parse <base>. Without --base, it tries origin/main, main, origin/master, then master.",
      },
      {
        title: "Analyze both trees",
        body: "The engine builds a reachability graph for the base and the head, then diffs the live sets. Protected code, public API, generated files, and unresolved edges stay out of the candidate list.",
      },
      {
        title: "Report, do not edit",
        body: "delta writes cache snapshots only. It exits 1 when it finds newly dead code; use --fail-on never for an advisory run or the GitHub Action for a pull-request check.",
      },
    ],
    commands: [
      {
        command: "npx getshrike delta --base origin/main",
        body: "Report code the branch orphaned anywhere in the repository.",
      },
      {
        command: "npx getshrike report --base origin/main",
        body: "Read the branch report with dead weight and branch-orphan labels.",
      },
      {
        command: "npx getshrike plan --base origin/main",
        body: "Turn the delta into deletion batches for a verified cleanup.",
      },
    ],
    docs: [
      { label: "Branch cleanup", href: doc("/guides/branch-cleanup") },
      { label: "Cleanup report", href: doc("/guides/cleanup-report") },
      { label: "GitHub Action", href: doc("/guides/github-action") },
    ],
    related: ["scan", "verified-cleanup", "ci-gates"],
  },
  scan: {
    metaDescription:
      "Report every dead-code candidate with stable evidence, unused members, protected reasons, and diagnostics. Shrike scan is read-only.",
    headline: "See every candidate before you change anything.",
    intro:
      "shrike scan reports the current dead-code state with evidence: candidate symbols and files, unused members, diagnostics, and the reasons protected code stayed. It runs on the tree you have now and never edits source.",
    facts: ["Current state", "Members and diagnostics", "Read-only"],
    sections: [
      {
        title: "A candidate needs proof",
        body: "Every candidate has a stable ID, kind, subject, confidence, supporting evidence, and a verification plan. The engine only reports a symbol after finding no path from any entry. Entries, tests, public API, generated or unparsed files, and unknown edges stay protected.",
      },
      {
        title: "Beyond exports",
        body: "Scan includes unused class, enum, and namespace members with file:line, plus advisory diagnostics for unused props, route conflicts, parse failures, and more. Diagnostics explain risk; they never authorize a deletion.",
      },
      {
        title: "Scope the report",
        body: "--workspace <glob> filters candidates, unused files, diagnostics, dependencies, and the dead-weight metric to matching packages while the graph still covers the whole repository. --cleanup adds unified cleanup candidates; --watch re-runs after edits.",
      },
    ],
    steps: [
      {
        title: "Analyze the repository",
        body: "The engine builds the full reachability graph from entries and manifests. It parses TypeScript and JavaScript, resolves imports, and records diagnostics instead of guessing.",
      },
      {
        title: "Project the evidence",
        body: "The CLI groups candidates by kind and confidence, lists unused files, and shows protected reasons. --json emits the lean report projection; --with-graph adds edges, witnesses, and proofs.",
      },
      {
        title: "Inspect one item",
        body: "shrike explain <id> prints the evidence, gaps, action, impact, risk, and verification plan for one candidate without re-analyzing.",
      },
    ],
    commands: [
      {
        command: "npx getshrike scan",
        body: "Show the current dead-code state.",
      },
      {
        command: 'npx getshrike scan --cleanup --workspace "packages/*"',
        body: "Scope a monorepo report and add cleanup candidates.",
      },
      {
        command: "npx getshrike explain <id>",
        body: "Read the evidence for one candidate.",
      },
    ],
    docs: [
      { label: "Cleanup report", href: doc("/guides/cleanup-report") },
      { label: "Analyses and candidates", href: doc("/guides/analyses") },
      { label: "Command reference", href: doc("/reference/commands") },
    ],
    related: ["orphan-delta", "verified-cleanup", "receipts"],
  },
  "verified-cleanup": {
    metaDescription:
      "Delete proven-dead code in independent batches that run your checks against a baseline in a worktree. Failed batches are bisected, reverted, and never committed.",
    headline: "Delete it in batches that pass your checks.",
    intro:
      "Shrike deletes only code it proved unreachable, in batches small enough to verify. Each batch runs your checks against a baseline in a worktree. A regression is bisected, reverted, and retried; nothing unverified is committed.",
    facts: [
      "Worktree by default",
      "Baseline-relative checks",
      "No commits to base",
    ],
    sections: [
      {
        title: "Batches stay independent",
        body: "Candidates are split into batches that never share a declaration. Small batches keep a failure local, make bisection possible, and keep the diff reviewable.",
      },
      {
        title: "Checks pass against reality",
        body: "Shrike captures your configured checks before any edit, then compares exit codes and failure signatures after each batch. A check that was already failing is not treated as success; it is a known failure unless you explicitly accept it.",
      },
      {
        title: "Revert is part of the workflow",
        body: "A batch that introduces a new failure is rejected. Shrike bisects the batch, reverts the culprit, retries the remainder, and commits only the passing result on a cleanup branch. Your base branch is never touched.",
      },
    ],
    steps: [
      {
        title: "Plan",
        body: "shrike plan splits the candidates, shows blast radius, and stores the plan for cleanup and verification.",
      },
      {
        title: "Apply in a worktree",
        body: "By default, edits happen in .shrike/worktrees/, linked to your installed dependencies. The temporary worktree is removed after the run.",
      },
      {
        title: "Verify each batch",
        body: "Checks run before and after. A regression triggers bisection; only the passing remainder is committed.",
      },
      {
        title: "Commit and receipt",
        body: "Passing batches land on shrike/cleanup-<plan-id> and each one writes a receipt. Add --pr to push the branch and open a draft PR.",
      },
    ],
    commands: [
      {
        command: "npx getshrike plan --base origin/main",
        body: "Review the batches and blast radius before changing files.",
      },
      {
        command: "npx getshrike clean --base origin/main --dry-run",
        body: "Print the cleanup plan without applying it.",
      },
      {
        command: "npx getshrike clean --base origin/main",
        body: "Apply, verify, and commit only the batches that pass.",
      },
    ],
    docs: [
      { label: "Branch cleanup", href: doc("/guides/branch-cleanup") },
      { label: "Verified pruning", href: doc("/guides/verified-pruning") },
      {
        label: "Current-state cleanup",
        href: doc("/guides/current-state-cleanup"),
      },
    ],
    related: ["receipts", "ci-gates", "orphan-delta"],
  },
  receipts: {
    metaDescription:
      "Read and re-check the content-addressed proof written for every verified cleanup batch: plan, removed symbols, checks, outcome, and rejected items.",
    headline: "Leave proof you can re-check.",
    intro:
      "Every verified batch writes a content-addressed receipt. It records what was planned, what changed, which checks ran, and how the batch ended. The receipt is portable JSON, not a log line.",
    facts: ["Per batch", "Content-addressed", "Re-checkable"],
    sections: [
      {
        title: "The record",
        body: "A receipt carries the base and head commits, plan and batch IDs, removed symbols and files, per-check results, outcome, rejected items, policy, content hash, and a recovery reference when one exists. Schema 1.1 adds deletion coverage, evidence, gaps, and removal assertions.",
      },
      {
        title: "Re-run the proof",
        body: "shrike verify --plan <id> re-runs verification for a saved plan in a fresh worktree and writes new receipts. If HEAD or the merge base moved, it refuses with a stale-plan error and asks for a new plan.",
      },
      {
        title: "Know what verified means",
        body: "Verified means your configured checks passed after removal relative to a baseline. It does not prove the code is unused in production, that the tests are complete, or that external consumers cannot import it. The receipt states exactly what was checked.",
      },
    ],
    steps: [
      {
        title: "List receipts",
        body: "shrike receipt lists the receipts under .shrike/receipts/.",
      },
      {
        title: "Read one",
        body: "shrike receipt <id> prints the plan, checks, outcome, and rejected items for one batch.",
      },
      {
        title: "Aggregate",
        body: "shrike receipt --summary totals removed lines, symbols, files, and per-batch velocity by outcome.",
      },
    ],
    commands: [
      {
        command: "npx getshrike receipt",
        body: "List the receipts written by cleanup and verification.",
      },
      {
        command: "npx getshrike receipt rcpt_<id>",
        body: "Inspect the proof for one verified batch.",
      },
      {
        command: "npx getshrike verify --plan <plan-id>",
        body: "Re-run a saved plan and write fresh receipts.",
      },
    ],
    docs: [
      { label: "Verified pruning", href: doc("/guides/verified-pruning") },
      { label: "Report format", href: doc("/reference/report-format") },
      { label: "Exit codes", href: doc("/reference/exit-codes") },
    ],
    related: ["verified-cleanup", "ci-gates", "agent-toolkit"],
  },
  "ci-gates": {
    metaDescription:
      "Gate pull requests on newly dead code, not the existing backlog. Shrike's read-only delta Action can be advisory or blocking and writes a JSON artifact.",
    headline: "Fail only on newly dead code.",
    intro:
      "A repository-wide dead-code total fails every pull request because of legacy debt. Shrike's CI gate reads the delta instead: code that was live at the merge base and is dead at the branch head. Keep it advisory or make only new findings blocking.",
    facts: ["Pull-request scoped", "Read-only delta", "Advisory or blocking"],
    sections: [
      {
        title: "Gate the change, not the backlog",
        body: "The Action runs delta against the base ref. Existing dead code stays out of the gate, so a team can adopt Shrike without a cleanup project first. Protect the merge base and fetch full history so the graph can compare both trees.",
      },
      {
        title: "Advisory by default",
        body: "shrike ci install writes an advisory workflow with fail-on: never and contents: read. Add --gate to set fail-on: newly-dead and allow pull-request annotations. Cap findings with --max-items; 0 disables the cap.",
      },
      {
        title: "Prune mode is separate",
        body: "mode: prune runs a verified cleanup and opens a draft PR with receipts. It refuses fork pull requests and needs contents: write plus pull-requests: write. Delta mode remains read-only.",
      },
    ],
    steps: [
      {
        title: "Generate",
        body: "shrike ci install writes .github/workflows/shrike.yml, or use --dry-run to print it. It never edits another workflow or runs analysis.",
      },
      {
        title: "Choose the gate",
        body: "Start advisory. Add --gate when the team is ready to block newly dead code, and set --max-items if you want a budget on findings.",
      },
      {
        title: "Read the result",
        body: "Delta mode writes .shrike/action-delta.json, updates the step summary, and exposes count and delta-path as outputs.",
      },
    ],
    commands: [
      {
        command: "npx getshrike ci install",
        body: "Write the advisory delta workflow.",
      },
      {
        command: "npx getshrike ci install --gate",
        body: "Make newly dead code block the pull request.",
      },
      {
        command: "npx getshrike ci install --dry-run",
        body: "Print the generated YAML and write nothing.",
      },
    ],
    docs: [
      { label: "GitHub Action", href: doc("/guides/github-action") },
      { label: "Configuration", href: doc("/reference/configuration") },
      { label: "Exit codes", href: doc("/reference/exit-codes") },
    ],
    related: ["orphan-delta", "receipts", "verified-cleanup"],
  },
  "agent-toolkit": {
    metaDescription:
      "Install a portable Shrike skill, add a bounded post-agent hook, and expose read-only cleanup tools over MCP. None of these paths deletes code.",
    headline: "Give your coding agent a cleanup loop.",
    intro:
      "Shrike installs a portable skill, optional client hooks, and a read-only MCP server. The agent learns when to measure, diagnose, and plan cleanup; none of these paths gives it permission to delete code.",
    facts: ["Portable skill", "Bounded hook", "Read-only MCP"],
    sections: [
      {
        title: "A skill, not a prompt dump",
        body: "shrike install writes a short SKILL.md plus references for commands, workflows, safety, and setup under .agents/skills/shrike/. Client adapters point at the same directory, so an agent loads exact flags only when it needs them.",
      },
      {
        title: "A brief after the agent stops",
        body: "The optional hook computes the delta, adds Guard-and-Go findings when budget remains, runs fast checks against a baseline, and writes a brief capped at 20 items and 32 KB. It never applies a deletion, commits, or blocks the agent.",
      },
      {
        title: "Read-only MCP",
        body: "shrike mcp serve exposes delta, plan, proof, receipts, candidates, duplication, coverage, and cleanup-budget tools over stdio. No tool edits source, runs checks, reads .env, or returns more than 256 KB.",
      },
    ],
    steps: [
      {
        title: "Install the skill",
        body: "shrike install is idempotent and previewable with --dry-run. Select targets with --target or let marker detection choose.",
      },
      {
        title: "Wire a hook",
        body: "Install a Stop, afterFileEdit, or session.idle hook for Claude Code, Cursor, or OpenCode. Existing client entries are preserved.",
      },
      {
        title: "Ask for the brief",
        body: "After a task, read .shrike/brief.json or run session brief on demand, then decide whether to plan or clean.",
      },
    ],
    commands: [
      {
        command: "npx getshrike install",
        body: "Write the portable skill and detected client adapters.",
      },
      {
        command: "npx getshrike hook install --claude",
        body: "Install a bounded post-agent hook for Claude Code.",
      },
      {
        command: "npx getshrike mcp serve",
        body: "Start the read-only MCP server over stdio.",
      },
    ],
    docs: [
      {
        label: "Agent integrations",
        href: doc("/guides/agent-integrations"),
      },
      { label: "Configuration", href: doc("/reference/configuration") },
      { label: "Command reference", href: doc("/reference/commands") },
    ],
    related: ["receipts", "ci-gates", "scan"],
  },
};
