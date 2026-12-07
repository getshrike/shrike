import { existsSync, watch, type FSWatcher } from "node:fs";
import { join, sep } from "node:path";

/**
 * Path segments that never trigger a re-analysis. Mirrors the discovery list
 * in `crates/shrike-core/src/output.rs`, plus the Rust `target` directory so a
 * `cargo build` does not wake the watcher.
 */
const IGNORED = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "out",
  "coverage",
  ".turbo",
  ".vercel",
  ".shrike",
  "target",
]);

export interface WatchOptions {
  debounceMs?: number;
  /** Called after the debounce window with the changed repository-relative paths. */
  onChange: (paths: string[]) => void;
  /** Called when the platform cannot watch recursively. */
  onError?: (error: Error) => void;
}

export interface WatchHandle {
  close(): void;
}

/**
 * `coverage` names both generated reports and, rarely, a workspace package.
 * A report has no manifest; a package does. Other ignored names stay ignored
 * even with a manifest because published build output carries one.
 */
export function ignoredWatchPath(root: string, path: string): boolean {
  let directory = "";
  for (const segment of path.split(sep)) {
    directory = directory === "" ? segment : join(directory, segment);
    if (!IGNORED.has(segment)) continue;
    if (segment === "coverage" && existsSync(join(root, directory, "package.json"))) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Watch a repository and debounce bursts of edits.
 *
 * The returned paths are sorted and repository-relative, so a change batch is
 * deterministic regardless of the order the operating system reports events.
 */
export function watchRepository(root: string, options: WatchOptions): WatchHandle {
  const pending = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  let closed = false;
  let watcher: FSWatcher;
  try {
    watcher = watch(root, { recursive: true }, (_event, filename) => {
      if (closed) return;
      if (filename === null) {
        pending.add(".");
      } else {
        const path = String(filename);
        if (ignoredWatchPath(root, path)) return;
        pending.add(path.split(sep).join("/"));
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (closed || pending.size === 0) return;
        const paths = [...pending].sort();
        pending.clear();
        options.onChange(paths);
      }, options.debounceMs ?? 250);
    });
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    if (options.onError) {
      options.onError(failure);
      return { close: () => {} };
    }
    throw failure;
  }
  watcher.on("error", (error) => {
    if (!closed) options.onError?.(error);
  });
  return {
    close() {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      watcher.close();
    },
  };
}
