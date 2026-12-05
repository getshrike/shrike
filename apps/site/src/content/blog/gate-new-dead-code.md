---
title: "Gate newly dead code in TypeScript pull requests"
description: "Compare the merge base with a pull request branch so CI reports fresh orphaned code without blocking on the repository's older dead-code backlog."
pubDate: 2026-12-05
author: "Shrike contributors"
---

A TypeScript repository can carry unused code for years. A full scan helps show that backlog, but making every pull request fix it at once turns cleanup into a migration project. A pull request check can ask a narrower question: did this branch make code unreachable?

For example, a branch may replace `src/format/legacy.ts` with a new formatter. If the old module had a path from the app at the base revision and loses its last path on the branch, that is new work to review. Other unused code that was already present at the base stays out of this branch delta.

## Compare the base with the branch

Shrike's `delta` command compares reachability at the Git merge base with reachability at the branch head:

```sh
npx getshrike delta --base origin/main
```

The report is read-only. It lists symbols and files that were live at the base and are newly dead on the branch, including files the pull request did not edit. A current-state scan answers a different question by reporting candidates in the tree as it exists now. Use the branch delta for a pull request gate and a scan when you want to assess the existing backlog. <a href="/features/orphan-delta">Read how Shrike computes an orphan delta</a>.

## Start with an advisory workflow

The generated GitHub workflow reports findings without failing the pull request by default. Preview it first:

```sh
npx getshrike ci install --dry-run
```

Then write it to `.github/workflows/shrike.yml`:

```sh
npx getshrike ci install
```

The delta job has read-only repository permissions. It writes a JSON artifact and a step summary. Once the team has reviewed the results and configured project-specific entry points, `--gate` makes newly dead findings block the pull request:

```sh
npx getshrike ci install --gate
```

That gate applies to new findings from each branch. It does not require the pull request to clean up unrelated code that was already dead. <a href="/features/ci-gates">See Shrike's CI gate options</a>.

## Check the base ref and history

The comparison needs a base ref that is present in the checkout. In GitHub Actions, fetch full history and use the pull request's target branch as the base. A shallow checkout or a missing ref can prevent Shrike from resolving the merge base, so the check should report that error instead of silently treating the branch as clean.

New roots can also change what the analyzer considers reachable. Make sure the project's framework routes, test entries, package exports, and dynamic registrations are represented. Shrike protects unknown edges and public API rather than assuming that an unrecognized path is dead.

## Keep the two reports useful

Use `scan` to decide how to handle older candidates. Use `delta` to review the code a pull request changed from live to unreachable. Keeping those reports separate lets a team chip away at existing debt while still catching new orphaned TypeScript and JavaScript code as it appears.
