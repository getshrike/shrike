import type { APIRoute } from "astro";
import { SITE_ORIGIN } from "../consts";

export const GET: APIRoute = ({ site }) => {
  const base = site ?? new URL(SITE_ORIGIN);

  const body = `# Shrike

> Shrike is an open-source CLI that finds dead code left by pull requests and AI agents, deletes it in verified batches, and leaves a receipt. It runs locally on your TypeScript repository and never commits until your checks pass.

## Product

- [Shrike landing page](${new URL("/", base).href}): what Shrike measures, finds, cleans, proves, and protects.
- [Orphan delta](${new URL("/features/orphan-delta", base).href}): find code a branch made unreachable, anywhere in the repository.
- [Scan](${new URL("/features/scan", base).href}): current-state candidates, unused members, diagnostics, and protected reasons.
- [Verified cleanup](${new URL("/features/verified-cleanup", base).href}): independent batches checked against a baseline in a worktree.
- [Receipts](${new URL("/features/receipts", base).href}): content-addressed proof for every verified batch.
- [CI gates](${new URL("/features/ci-gates", base).href}): gate pull requests on newly dead code, advisory or blocking.
- [Agent toolkit](${new URL("/features/agent-toolkit", base).href}): portable skill, bounded hook, and read-only MCP.
- [How to delete dead code safely](${new URL("/#dead-code", base).href}): why dead code accumulates, what Shrike protects, and how verified cleanup works.
- [npm package](https://www.npmjs.com/package/getshrike): install with \`npm install -D getshrike\`.
- [Documentation](https://docs.getshrike.dev): command reference and guides.
- [GitHub repository](https://github.com/getshrike/shrike): source, issues, and release notes.
- [Changelog](https://github.com/getshrike/shrike/blob/main/CHANGELOG.md): release history.
- [Benchmarks](https://github.com/getshrike/shrike#performance): analysis performance and fixture results.

## Notes

- Shrike is MIT licensed and free to use.
- The report is read-only; \`clean\` applies verified batches in a worktree.
- Every cleanup batch is checked before and after, and a rejected batch is reverted.
`;

  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
};
