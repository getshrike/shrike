import type { APIRoute } from "astro";
import { SITE_ORIGIN } from "../consts";

export const GET: APIRoute = ({ site }) => {
  const base = site ?? new URL(SITE_ORIGIN);

  const body = `# Shrike

> Shrike is an open-source CLI that finds dead code left by pull requests and AI agents, deletes it in verified batches, and leaves a receipt. It runs locally on your TypeScript repository and never commits until your checks pass.

## Product

- [Shrike landing page](${new URL("/", base).href}): what Shrike is, a preview of its five moves, and how the reachability graph and verified cleanup work.
- [Orphan delta](${new URL("/features/orphan-delta", base).href}): find code a branch made unreachable, anywhere in the repository.
- [Scan](${new URL("/features/scan", base).href}): current-state candidates, unused members, diagnostics, and protected reasons.
- [Verified cleanup](${new URL("/features/verified-cleanup", base).href}): independent batches checked against a baseline in a worktree.
- [Receipts](${new URL("/features/receipts", base).href}): content-addressed proof for every verified batch.
- [CI gates](${new URL("/features/ci-gates", base).href}): gate pull requests on newly dead code, advisory or blocking.
- [Agent toolkit](${new URL("/features/agent-toolkit", base).href}): portable skill, bounded hook, and read-only MCP.
- [How it works](${new URL("/#dead-code", base).href}): what the graph sees, what Shrike protects, and how a batch gets verified.
- [Blog](${new URL("/blog", base).href}): research and notes on dead code, maintenance, and AI coding agents.
- [AI coding agents and dead code: check the path they replace](${new URL("/blog/ai-agents-dead-code", base).href}): JavaScript and TypeScript research on unused-code findings and how to check whether a branch orphaned code.
- [How to delete dead code with Shrike](${new URL("/blog/delete-dead-code-with-shrike", base).href}): choose branch or current-state cleanup, verify deletion batches, and inspect receipts.
- [Gate newly dead code in TypeScript pull requests](${new URL("/blog/gate-new-dead-code", base).href}): compare the merge base and branch so CI can focus on newly orphaned code.
- [npm package](https://www.npmjs.com/package/getshrike): install with \`npm install -D getshrike\`.
- [Documentation](https://docs.getshrike.dev): command reference and guides.
- [GitHub repository](https://github.com/getshrike/shrike): source, issues, and release notes.
- [Changelog](https://github.com/getshrike/shrike/blob/main/CHANGELOG.md): release history.
- [Benchmarks](https://github.com/getshrike/shrike#performance): analysis performance and fixture results.

## Notes

- Shrike is Apache-2.0 licensed and free to use.
- The report is read-only; \`clean\` applies verified batches in a worktree.
- Every cleanup batch is checked before and after, and a rejected batch is reverted.
`;

  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
};
