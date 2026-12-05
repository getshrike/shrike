---
title: "AI coding agents and dead code: check the path they replace"
description: "When an AI agent replaces a TypeScript route, an old module can lose its last importer. Research finds unused-code issues, but not dead-module rates."
pubDate: 2026-12-05
author: "Shrike contributors"
---

An agent replaces a TypeScript route with a new screen. The tests pass. The route no longer imports `LegacySettings`, but that file and its helpers are still in `src/`. The pull request diff shows what changed. It does not show what code the change made unreachable elsewhere.

That is an easy gap to miss in a refactor. New code gets reviewed where it appears. Old code can sit in untouched files after its last importer disappears, ready for someone to mistake it for an active implementation later.

## What the JavaScript and TypeScript data says

A 2026 study analyzed 302,579 commits identified as AI-authored across 6,299 public GitHub repositories. The repositories had at least 100 stars, and the researchers used ESLint to compare JavaScript and TypeScript code before and after each commit. In their JavaScript and TypeScript findings, unused variables or parameters appeared 28,272 times, or 13.6% of the issue findings for those languages. <a href="https://arxiv.org/html/2603.28592v3" target="_blank" rel="noopener noreferrer">Liu et al., “Debt Behind the AI Boom: A Large-Scale Empirical Study of AI-Generated Code in the Wild”</a>.

That result is about lint findings on changed lines. It does not count orphaned modules, exported components with no importer, or the share of AI code that is dead. It does show that small unused-code issues appear in AI-attributed JavaScript and TypeScript changes. A separate reachability comparison is needed to find whether a refactor left an old implementation behind.

## A typecheck and a reachability check answer different questions

TypeScript's `noUnusedLocals` option reports unused local declarations when enabled. It is off by default. It does not compare the set of modules reachable from application entry points before and after a pull request. <a href="https://www.typescriptlang.org/tsconfig/noUnusedLocals.html" target="_blank" rel="noopener noreferrer">TypeScript compiler option reference</a>.

A route can still typecheck after it stops importing `LegacySettings`. The old file may have valid exports and no type errors, even though the application no longer has a path to it. Tests can pass too if they cover the new route and never assert that the old implementation should remain.

## Check what the branch made unreachable

Shrike's `delta` command compares reachability at the Git merge base with reachability at the branch head. It reports code that was reachable before the change and has no remaining path afterward, including files the pull request did not touch. Run it with the target branch available locally:

```sh
npx getshrike delta --base origin/main
```

The report is read-only. Review the removed path and confirm the project's entry points, dynamic registrations, and framework conventions are represented in its configuration. Shrike protects unresolved and unknown edges rather than treating missing analysis as proof that code is safe to remove. <a href="/features/orphan-delta">How Shrike computes an orphan delta</a>.

If the old implementation has no valid use, <a href="/blog/delete-dead-code-with-shrike">delete dead code with Shrike</a> in checked batches. To catch the same class of regression on future changes, see <a href="/blog/gate-new-dead-code">how to gate newly dead code in TypeScript pull requests</a>.
