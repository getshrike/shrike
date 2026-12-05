---
title: "How to delete dead code with Shrike"
description: "Preview a Shrike plan, choose branch or current-state cleanup, verify each batch against a baseline, and review the receipt for what changed."
pubDate: 2026-12-05
author: "Shrike contributors"
---

Shrike deletes dead code in checked batches. First choose whether to remove code this branch made unreachable or review removable code across the current tree. Preview the plan, confirm that the base ref and project checks are ready, then run cleanup in a worktree. Shrike keeps batches whose checks pass and records each result in a receipt.

## Choose the cleanup scope

Use `--base` to clean code that a branch made unreachable. Existing dead code from before the branch stays out of this plan:

```sh
npx getshrike clean --base origin/main --dry-run
```

Use `--all` when you want a plan for removable code in the current tree, including older backlog:

```sh
npx getshrike clean --all --dry-run
```

The `--all` scope cannot be combined with `--base`. Review the files, symbols, blocked items, and batches in the preview before applying any deletion. <a href="/features/orphan-delta">Branch orphan deltas</a> help explain the first scope, while <a href="/features/verified-cleanup">verified cleanup</a> covers the shared batch workflow.

## Check the repository before cleanup

The default worktree workflow needs a clean working tree, a resolvable base ref for branch cleanup, and at least one configured or discovered project check. Shrike runs the checks before changing files to record the baseline. If the checks already fail, Shrike can distinguish that from a regression caused by a deletion.

Review the plan yourself as well. Shrike protects public API, generated files, unresolved code, and unknown reachability edges. A candidate should only be removed when the project's real entry points and registrations are represented in the analysis.

## Apply and verify the batches

When the preview looks right, run the matching cleanup command:

```sh
npx getshrike clean --base origin/main
```

For current-state cleanup, use:

```sh
npx getshrike clean --all
```

Shrike creates a worktree, runs the baseline checks, applies a batch, and runs those checks again. If a batch causes a new failure, Shrike bisects it and reverts failing edits. Passing batches are committed on a cleanup branch. The base branch is left alone.

Each receipt records the base and head commits, removed files and symbols, batch and check results, rejected items, and recovery information when needed. Inspect a receipt with:

```sh
npx getshrike receipt rcpt_<id>
```

See <a href="/features/receipts">what Shrike records in receipts</a>. A skipped check or a check that failed at baseline does not count as a verified pass. Shrike rejects that batch by default.

## Know what verification means

Verified means the configured checks passed after removal relative to their baseline. It does not prove that no production path uses the code or that an external package consumer cannot import it. Check the candidate against the project's entry points and public API, and review the receipt with the code changes.

For a pull request workflow that catches new orphaned code before cleanup, see <a href="/blog/gate-new-dead-code">Gate newly dead code in TypeScript pull requests</a>.
