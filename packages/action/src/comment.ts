import { pullRequestNumber, repositoryName } from "./inputs.ts";

/**
 * Sticky PR comment support for gate mode. Best-effort by design: a failed
 * comment must never fail the check itself, so every error path warns and
 * returns false. Requires the workflow to pass a token (`token` input) with
 * `pull-requests: write`.
 */
export const COMMENT_MARKER = "<!-- shrike-delta -->";

interface GithubComment {
  id: number;
  body?: string;
}

async function api(
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: unknown = await response.json().catch(() => null);
  return { status: response.status, json };
}

/** Create or update the sticky Shrike comment on the current pull request. */
export async function commentOnPullRequest(token: string, summary: string): Promise<boolean> {
  const repository = repositoryName();
  const number = pullRequestNumber();
  if (!token || !repository || number === null) return false;
  const body = `${COMMENT_MARKER}\n${summary.trim()}\n`;
  try {
    const list = await api(token, "GET", `/repos/${repository}/issues/${number}/comments?per_page=100`);
    if (list.status < 200 || list.status >= 300) {
      process.stderr.write(
        `shrike: could not list PR comments (HTTP ${list.status}); skipping PR comment\n`,
      );
      return false;
    }
    const comments = Array.isArray(list.json) ? (list.json as GithubComment[]) : [];
    const existing = comments.find((comment) => (comment.body ?? "").includes(COMMENT_MARKER));
    const result = existing
      ? await api(token, "PATCH", `/repos/${repository}/issues/comments/${existing.id}`, { body })
      : await api(token, "POST", `/repos/${repository}/issues/${number}/comments`, { body });
    if (result.status < 200 || result.status >= 300) {
      process.stderr.write(`shrike: could not post PR comment (HTTP ${result.status})\n`);
      return false;
    }
    return true;
  } catch (error) {
    process.stderr.write(
      `shrike: PR comment failed (${error instanceof Error ? error.message : String(error)})\n`,
    );
    return false;
  }
}
