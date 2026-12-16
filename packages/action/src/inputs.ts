import { appendFileSync, existsSync, readFileSync } from "node:fs";

/**
 * Read an Action input from the runner environment.
 *
 * The runner exposes inputs as `INPUT_<NAME>` with only spaces replaced by
 * underscores — hyphens are preserved (`INPUT_FAIL-ON`), matching
 * `@actions/core` `getInput`. Reading the underscore spelling first (the old
 * behavior) silently fell back to defaults for every hyphenated input.
 * Read the runner's spelling first; keep the underscore form as a fallback
 * for tests and manual invocations.
 */
export function input(name: string, fallback = ""): string {
  const upper = name.toUpperCase();
  return process.env[`INPUT_${upper}`] ?? process.env[`INPUT_${upper.replace(/-/g, "_")}`] ?? fallback;
}

export function writeOutput(name: string, value: string): void {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

export function writeSummary(text: string): void {
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (path) appendFileSync(path, `${text}\n`);
}

/**
 * The base ref precedence shared by both Action modes. An explicit workflow
 * input wins, then the pull request's base ref, then the local default.
 * `origin/main` is only a fallback when neither is set.
 */
export function baseRef(configured: string, env: NodeJS.ProcessEnv = process.env): string {
  if (configured) return configured;
  // GITHUB_BASE_REF is a bare branch name; a PR checkout has no local branch
  // by that name, so address the remote-tracking ref the fetch creates.
  if (env.GITHUB_BASE_REF) return `origin/${env.GITHUB_BASE_REF}`;
  return "origin/main";
}

interface PullRequestEvent {
  pull_request?: {
    number?: number;
    head?: { ref?: string; sha?: string; repo?: { full_name?: string } };
  };
  repository?: { full_name?: string };
}

/** Parse the webhook event payload when the runner provides one. */
export function eventPayload(): PullRequestEvent | null {
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PullRequestEvent;
  } catch {
    return null;
  }
}

/** The pull request number for `pull_request` events, when known. */
export function pullRequestNumber(event: PullRequestEvent | null = eventPayload()): number | null {
  const number = event?.pull_request?.number;
  return typeof number === "number" ? number : null;
}

/** `owner/repo` for API calls: event repository first, runner env second. */
export function repositoryName(event: PullRequestEvent | null = eventPayload()): string | null {
  const fromEvent = event?.repository?.full_name;
  if (typeof fromEvent === "string" && fromEvent.includes("/")) return fromEvent;
  const fromEnv = process.env.GITHUB_REPOSITORY ?? "";
  return fromEnv.includes("/") ? fromEnv : null;
}

/** Ref for code-scanning uploads: PR head branch, else the workflow ref. */
export function headRef(): string {
  const head = process.env.GITHUB_HEAD_REF ?? "";
  if (head) return head.startsWith("refs/") ? head : `refs/heads/${head}`;
  return process.env.GITHUB_REF ?? "refs/heads/main";
}

/**
 * Refuse write-capable flows on a fork PR. The event file is authoritative; a
 * missing or unreadable event on a PR fails closed.
 */
export function isForkPullRequest(): boolean {
  const eventName = process.env.GITHUB_EVENT_NAME ?? "";
  if (!eventName.startsWith("pull_request")) return false;
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path || !existsSync(path)) return true;
  try {
    const event = JSON.parse(readFileSync(path, "utf8")) as {
      pull_request?: { head?: { repo?: { full_name?: string } } };
      repository?: { full_name?: string };
    };
    const head = event.pull_request?.head?.repo?.full_name;
    const base = event.repository?.full_name;
    return typeof head === "string" && typeof base === "string" && head !== base;
  } catch {
    return true;
  }
}
