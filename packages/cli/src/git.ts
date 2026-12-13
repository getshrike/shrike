import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export function git(root: string, args: string[], allowFailure = false): string {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    if (allowFailure) return "";
    const message = error instanceof Error && "stderr" in error ? String((error as { stderr?: unknown }).stderr) : String(error);
    throw new Error(`git ${args.join(" ")} failed: ${message.trim()}`);
  }
}

export function isDirty(root: string): boolean {
  // Shrike's own artifacts are never part of the project's review surface.
  // Porcelain v1 is `XY PATH`; `git()` trims the leading space from the first
  // line, so parse from the status columns and trim the path separately.
  return git(root, ["status", "--porcelain"], true)
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .some((line) => !line.slice(2).trimStart().startsWith(".shrike/"));
}

const CONFIG_PATHS = new Set([
  "shrike.config.ts",
  "shrike.config.js",
  "shrike.config.mjs",
  "shrike.config.cjs",
  "shrike.config.json",
  // `init` also appends `.shrike/` to .gitignore; that edit is tool-caused
  // dirtiness of the same kind.
  ".gitignore",
]);

/**
 * True when the only dirty paths are Shrike's own setup artifacts: the config
 * itself (e.g. a fresh `init` whose scaffold was edited but not yet
 * committed) and the installed agent skill under `.agents/skills/shrike/`
 * (an untracked `.agents/` directory collapses to one porcelain entry).
 * Verification reads checks from the loaded in-memory config, so this
 * dirtiness cannot leak unverified source edits into a cleanup.
 */
export function configOnlyDirty(root: string): boolean {
  const lines = git(root, ["status", "--porcelain"], true)
    .split("\n")
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return false;
  return lines.every((line) => {
    const path = line.slice(2).trimStart();
    const clean = path.split(" -> ").pop() ?? path;
    return CONFIG_PATHS.has(clean)
      || clean === ".agents/"
      || clean.startsWith(".agents/skills/shrike/");
  });
}

export function headCommit(root: string): string {
  return git(root, ["rev-parse", "HEAD"]);
}

export function mergeBase(root: string, base: string): string {
  const merge = git(root, ["merge-base", base, "HEAD"], true);
  if (merge) return merge;
  const fallback = git(root, ["rev-parse", base], true);
  if (fallback) return fallback;
  throw new Error(`could not resolve base ref ${base}`);
}

export function listRemotes(root: string): string[] {
  return git(root, ["remote"], true)
    .split("\n")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
}

/**
 * Arguments for a git command that takes a caller-supplied ref. `ls-remote`,
 * `fetch`, and `pull` read a leading `-` as an option, and `--upload-pack=<cmd>`
 * turns that option into arbitrary command execution. A literal `--` ends
 * option parsing so the ref can only be interpreted as a refspec.
 */
export function remoteRefArgs(subcommand: string, flags: string[], ref: string): string[] {
  return [subcommand, ...flags, "origin", "--", ref];
}

/**
 * `gh pr create --base` expects a branch name, but a plan records the ref it
 * analyzed, which is usually the remote-tracking `origin/main`. Strip a
 * leading remote name only when it is a configured remote, so a branch such
 * as `release/1.0` is left alone.
 */
export function pullRequestBase(baseRef: string, remotes: string[]): string {
  const slash = baseRef.indexOf("/");
  if (slash <= 0) return baseRef;
  const remote = baseRef.slice(0, slash);
  return remotes.includes(remote) ? baseRef.slice(slash + 1) : baseRef;
}

export function resolveDefaultBase(root: string, explicit?: string): string {
  if (explicit) return explicit;
  for (const candidate of ["origin/main", "main", "origin/master", "master"]) {
    if (git(root, ["rev-parse", "--verify", candidate], true)) return candidate;
  }
  throw new Error("could not find a base branch; pass --base <ref>");
}

export interface Worktree {
  directory: string;
  cleanup: () => void;
}

function worktreeDirectory(root: string, label: string): string {
  const directory = join(root, ".shrike", "worktrees");
  mkdirSync(directory, { recursive: true });
  // Stale registrations are metadata-only; prune before adding a new one.
  git(root, ["worktree", "prune"], true);
  return mkdtempSync(join(directory, `${label}-`));
}

/**
 * Cleanup worktrees are named after the content-addressed plan, so their path
 * is deterministic and safe to print in JSON. A leftover directory is a real
 * local change; refuse to delete it silently.
 */
function branchWorktreeDirectory(root: string, label: string): string {
  const directory = join(root, ".shrike", "worktrees");
  mkdirSync(directory, { recursive: true });
  git(root, ["worktree", "prune"], true);
  const target = join(directory, label);
  if (existsSync(target)) {
    throw new Error(`worktree directory already exists: ${target}; remove it and retry`);
  }
  return target;
}

/** Create a detached worktree for a commit. */
export function createWorktree(root: string, commit: string, label: string): Worktree {
  const directory = worktreeDirectory(root, label);
  try {
    git(root, ["worktree", "add", "--detach", directory, commit]);
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    directory,
    cleanup: () => {
      try {
        git(root, ["worktree", "remove", "--force", directory]);
      } catch {
        // best effort
      }
      try { rmSync(directory, { recursive: true, force: true }); } catch { /* best effort */ }
    },
  };
}

/**
 * Workspace package directories from `pnpm-workspace.yaml`.
 *
 * Only the first `*` segment is expanded because that is the shape every
 * supported workspace uses. A config that needs deeper globbing still gets the
 * root `node_modules` link; the readiness check then reports the gap instead
 * of silently running checks against an incomplete environment.
 */
function workspaceRoots(root: string): string[] {
  const roots = new Set<string>(["."]);
  const configPath = join(root, "pnpm-workspace.yaml");
  if (!existsSync(configPath)) return [...roots].sort();
  let inPackages = false;
  for (const line of readFileSync(configPath, "utf8").split("\n")) {
    if (/^packages\s*:/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    if (/^\S/.test(line)) break;
    const match = /^\s*-\s*["']?([^"'#\s]+)["']?/.exec(line);
    if (!match?.[1]) continue;
    const pattern = match[1].replace(/\/$/, "");
    if (pattern.includes("**")) continue;
    if (pattern.endsWith("/*")) {
      const parent = pattern.slice(0, -2);
      const absolute = join(root, parent);
      if (!existsSync(absolute)) continue;
      for (const entry of readdirSync(absolute, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        roots.add(join(parent, entry.name));
      }
      continue;
    }
    if (!pattern.includes("*")) roots.add(pattern);
  }
  return [...roots].sort();
}

/**
 * Ensure the local exclude file ignores a linked `node_modules` symlink.
 * `git rev-parse --git-path` may return a path relative to the repository.
 */
function ensureDependencyExclude(root: string): void {
  const reported = git(root, ["rev-parse", "--git-path", "info/exclude"], true);
  if (!reported) return;
  const path = isAbsolute(reported) ? reported : resolve(root, reported);
  mkdirSync(dirname(path), { recursive: true });
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  const lines = new Set(current.split("\n").map((line) => line.trim()));
  if (lines.has("node_modules") || lines.has("/node_modules")) return;
  const separator = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
  appendFileSync(path, `${separator}node_modules\n`);
}

export interface WorktreeEnvironment {
  directory: string;
  /** Workspace-relative `node_modules` paths linked into the worktree. */
  linked: string[];
  ready: boolean;
  reason?: string;
}

/**
 * Make the main checkout's installed dependencies usable inside a worktree.
 *
 * A fresh worktree contains no `node_modules` even when the main checkout has
 * them, so a typechecker or test runner invoked there fails for environment
 * reasons. Link the existing installs instead of reinstalling: the worktree is
 * only used to run read-only checks and is removed after the batch.
 *
 * `node_modules` is ignored by the repository's gitignore in every supported
 * project layout, so the links never enter a commit and survive `git clean`.
 */
export function linkWorktreeDependencies(root: string, directory: string): WorktreeEnvironment {
  const linked: string[] = [];
  // A `node_modules/` ignore pattern matches directories but not the symlink
  // Git sees inside the worktree. A path-less `node_modules` pattern in the
  // local (never committed) exclude file covers both without changing the
  // project's tracked .gitignore.
  ensureDependencyExclude(root);
  const installs = workspaceRoots(root)
    .map((workspace) => (workspace === "." ? "node_modules" : join(workspace, "node_modules")))
    .filter((path) => existsSync(join(root, path)));
  for (const relativePath of installs) {
    const target = join(directory, relativePath);
    if (existsSync(target)) {
      linked.push(relativePath.split("\\").join("/"));
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    try {
      symlinkSync(join(root, relativePath), target, process.platform === "win32" ? "junction" : "dir");
      linked.push(relativePath.split("\\").join("/"));
    } catch (error) {
      return {
        directory,
        linked,
        ready: false,
        reason: `could not link ${relativePath}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  const unlinked = installs.filter((path) => !existsSync(join(directory, path)));
  if (unlinked.length > 0) {
    return {
      directory,
      linked,
      ready: false,
      reason: `worktree is missing installed dependencies: ${unlinked.join(", ")}`,
    };
  }
  return { directory, linked, ready: true };
}

/** Create a new branch in a temporary worktree (default prune mode). */
export function createBranchWorktree(root: string, branch: string, commit: string): Worktree {
  const directory = branchWorktreeDirectory(root, branch.replace(/[^a-zA-Z0-9]+/g, "-"));
  const exists = git(root, ["rev-parse", "--verify", branch], true);
  try {
    if (exists) git(root, ["worktree", "add", directory, branch]);
    else git(root, ["worktree", "add", "-b", branch, directory, commit]);
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    directory,
    cleanup: () => {
      try { git(root, ["worktree", "remove", "--force", directory]); } catch { /* best effort */ }
      try { rmSync(directory, { recursive: true, force: true }); } catch { /* best effort */ }
    },
  };
}

export function currentBranch(root: string): string {
  return git(root, ["rev-parse", "--abbrev-ref", "HEAD"], true);
}

export function ensureBranch(root: string, branch: string): void {
  if (currentBranch(root) === branch) return;
  const existing = git(root, ["rev-parse", "--verify", branch], true);
  if (existing) git(root, ["checkout", branch]);
  else git(root, ["checkout", "-b", branch]);
}

export function commitAll(root: string, message: string): void {
  // `.shrike/` holds caches, receipts, patches, and recovery snapshots. They
  // are tool artifacts, never part of the source change the receipt describes.
  //
  // `git add` rejects an exclude pathspec when the excluded directory is also
  // ignored, which is the recommended project setup. Stage everything, then
  // unstage `.shrike` instead; `reset` keeps tracked files under it unchanged.
  git(root, ["add", "-A", "--", "."]);
  if (git(root, ["rev-parse", "--verify", "HEAD"], true)) {
    git(root, ["reset", "--quiet", "--", ".shrike"]);
  } else {
    git(root, ["rm", "-r", "--cached", "--quiet", "--ignore-unmatch", ".shrike"]);
  }
  git(root, ["commit", "-m", message]);
}

export function restoreAll(root: string): void {
  git(root, ["checkout", "--", "."]);
  // Keep `.shrike/` so a rejected batch's patch and recovery snapshot survive
  // the revert and the receipt can still point at them.
  git(root, ["clean", "-fd", "--", ".", ":(exclude).shrike"]);
}
