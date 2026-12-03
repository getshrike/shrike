/**
 * Tool adapters: exact commands, exit conventions, cache lanes, and parsers.
 *
 * Every parser returns the same normalized shape so scoring never knows which
 * tool produced a finding:
 *   { files: Set<path>, symbols: Set<path#name>, deps: Set<name>, members: number }
 * Sets make duplicate reports count once (culler's rule).
 */
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

export const DEFAULT_WORK = process.env.SHRIKE_BENCH_WORK
  ?? "/tmp/opencode/bench-v2";
export const ROOT = resolve(join(import.meta.dirname, "..", ".."));

function fromPath(name) {
  const probe = spawnSync("which", [name], { encoding: "utf8" });
  return probe.status === 0 ? probe.stdout.trim().split("\n")[0] : null;
}

export function resolveTools(work = DEFAULT_WORK) {
  const bin = join(work, "tools", "node_modules", ".bin");
  const pick = (name) => [join(bin, name), ...(fromPath(name) ? [fromPath(name)] : [])].find((p) => p && existsSync(p)) ?? null;
  const engine = process.env.SHRIKE_ENGINE
    ?? join(ROOT, "target", "release", "shrike-engine");
  const cli = process.env.SHRIKE_CLI
    ?? join(ROOT, "packages", "cli", "bin", "shrike.mjs");
  return {
    work,
    node: process.execPath,
    engine,
    cli,
    fallow: pick("fallow"),
    knip: pick("knip"),
    "ts-prune": pick("ts-prune"),
    "ts-unused-exports": pick("ts-unused-exports"),
    depcheck: pick("depcheck"),
  };
}

function cleanPath(root, value) {
  if (!value) return "";
  let text = String(value).replace(/\\/g, "/");
  const prefix = `${resolve(root).replace(/\\/g, "/").replace(/\/$/, "")}/`;
  if (text.startsWith(prefix)) text = text.slice(prefix.length);
  if (text.startsWith("/")) {
    try { text = resolve(root).replace(/\\/g, "/") + text; } catch { /* keep as-is */ }
  }
  while (text.startsWith("./")) text = text.slice(2);
  return text;
}

function symbolKey(path, name) { return `${path}#${name}`; }

function firstJson(text) {
  if (!text) return null;
  const start = text.indexOf("{");
  if (start < 0) return null;
  try { return JSON.parse(text.slice(start)); } catch { return null; }
}

export const CACHE_DIRS = [".shrike/cache", ".fallow", ".knip", "node_modules/.cache/knip"];

export const TOOLS = {
  shrike: {
    label: "Shrike CLI",
    scope: ["symbol", "file", "dep"],
    exits: [0, 1],
    fullScan: true,
    command(tools, warm) {
      return { argv: [tools.node, tools.cli, "scan", "--json"], env: { SHRIKE_ENGINE: tools.engine } };
    },
    parse(text, root) {
      const data = firstJson(text);
      if (!data || !data.snapshot) return null;
      const files = new Set((data.snapshot.unusedFiles ?? []).map((p) => cleanPath(root, p)).filter(Boolean));
      const symbols = new Set();
      for (const value of [...(data.candidates ?? []), ...(data.snapshot.candidates ?? [])]) {
        const key = typeof value === "string" ? value : value?.symbol;
        if (key?.includes("#")) symbols.add(symbolKey(cleanPath(root, key.split("#")[0]), key.split("#").slice(1).join("#")));
      }
      const deps = new Set();
      for (const pkg of data.dependencies?.packages ?? []) {
        for (const item of pkg.unused ?? []) if (item?.name) deps.add(item.name);
      }
      return { files, symbols, deps, members: 0 };
    },
  },
  fallow: {
    label: "Fallow",
    scope: ["symbol", "file", "dep"],
    exits: [0, 1],
    fullScan: true,
    command(tools, warm) {
      const args = ["dead-code", "--quiet", "--format", "json"];
      if (!warm) args.push("--no-cache");
      return { argv: [tools.fallow, ...args], env: {} };
    },
    parse(text, root) {
      const data = firstJson(text);
      if (!data || typeof data !== "object") return null;
      const files = new Set();
      for (const item of data.unused_files ?? []) {
        const path = cleanPath(root, item?.path ?? item?.file);
        if (path) files.add(path);
      }
      const symbols = new Set();
      for (const key of ["unused_exports", "unused_types", "unused_server_actions"]) {
        for (const item of data[key] ?? []) {
          const path = cleanPath(root, item?.path ?? item?.file);
          const name = item?.export_name ?? item?.type_name ?? item?.action_name ?? item?.name;
          if (path && name) symbols.add(symbolKey(path, name));
        }
      }
      const deps = new Set((data.unused_dependencies ?? []).map((d) => d?.name ?? d).filter(Boolean));
      const members = ["unused_enum_members", "unused_class_members", "unused_namespace_members"]
        .reduce((sum, key) => sum + (data[key]?.length ?? 0), 0);
      return { files, symbols, deps, members };
    },
  },
  knip: {
    label: "Knip",
    scope: ["symbol", "file", "dep"],
    exits: [0, 1],
    fullScan: true,
    command(tools, warm) {
      const args = ["--reporter", "json", "--no-progress"];
      if (warm) args.push("--cache");
      return { argv: [tools.knip, ...args], env: {} };
    },
    parse(text, root) {
      const data = firstJson(text);
      if (!data || !Array.isArray(data.issues)) return null;
      const files = new Set();
      const symbols = new Set();
      const deps = new Set();
      for (const issue of data.issues) {
        const issueFile = cleanPath(root, issue?.file);
        for (const item of issue?.files ?? []) {
          const path = cleanPath(root, typeof item === "string" ? item : item?.name ?? issueFile);
          if (path) files.add(path);
        }
        for (const key of ["exports", "types"]) {
          for (const item of issue?.[key] ?? []) {
            if (item?.name && issueFile) symbols.add(symbolKey(issueFile, item.name));
          }
        }
        for (const key of ["dependencies", "devDependencies"]) {
          for (const item of issue?.[key] ?? []) if (item?.name) deps.add(item.name);
        }
      }
      const members = ["enumMembers", "classMembers", "namespaceMembers"]
        .reduce((sum, key) => sum + (data.issues ?? []).reduce((n, issue) => n + (issue?.[key]?.length ?? 0), 0), 0);
      return { files, symbols, deps, members };
    },
  },
  "ts-prune": {
    label: "ts-prune",
    scope: ["symbol"],
    exits: [0, 1],
    fullScan: false,
    command(tools) { return { argv: [tools["ts-prune"], "--project", "tsconfig.json"], env: {} }; },
    parse(text, root) {
      if (text === null) return null;
      const symbols = new Set();
      for (const raw of text.split("\n")) {
        const match = raw.trim().match(/^(.*?):(\d+)\s+-\s+(.*)$/);
        if (!match) continue;
        const name = match[3].replace(/\s+\(used in .*\)$/, "").trim();
        if (name) symbols.add(symbolKey(cleanPath(root, match[1]), name));
      }
      return { files: new Set(), symbols, deps: new Set(), members: 0 };
    },
  },
  "ts-unused-exports": {
    label: "ts-unused-exports",
    scope: ["symbol"],
    exits: [0, 1],
    fullScan: false,
    command(tools) { return { argv: [tools["ts-unused-exports"], "tsconfig.json", "--maxIssues=0"], env: {} }; },
    parse(text, root) {
      if (text === null) return null;
      const symbols = new Set();
      for (const raw of text.split("\n")) {
        const line = raw.trim();
        if (!line || line.includes("modules with unused exports")) continue;
        const match = line.match(/^(.*?):\s+(.*)$/);
        if (!match) continue;
        for (const name of match[2].split(",")) {
          const clean = name.replace(/\s+\(used in .*\)$/, "").trim();
          if (clean) symbols.add(symbolKey(cleanPath(root, match[1]), clean));
        }
      }
      return { files: new Set(), symbols, deps: new Set(), members: 0 };
    },
  },
  depcheck: {
    label: "depcheck",
    scope: ["dep"],
    exits: [0, 255],
    fullScan: false,
    command(tools) { return { argv: [tools.depcheck, "--json"], env: {} }; },
    parse(text, root) {
      const data = firstJson(text);
      if (!data || !Array.isArray(data.dependencies)) return null;
      // `missing` means not installed, not unused: do not count it as a finding.
      const deps = new Set([...data.dependencies, ...(data.devDependencies ?? [])]);
      return { files: new Set(), symbols: new Set(), deps, members: 0 };
    },
  },
};

/** Find which configured tools are actually installed. */
export function availableTools(tools, requested) {
  const missing = [];
  const present = requested.filter((name) => {
    if (name === "shrike") {
      if (!existsSync(tools.cli) || !existsSync(tools.engine)) { missing.push(name); return false; }
      return true;
    }
    if (!tools[name]) { missing.push(name); return false; }
    return true;
  });
  return { present, missing };
}

/** Version strings recorded in the artifact, read from package manifests. */
export function toolVersions(tools, names) {
  const versions = {};
  for (const name of names) {
    if (name === "shrike") {
      versions[name] = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
      continue;
    }
    const manifest = join(tools.work, "tools", "node_modules", name, "package.json");
    try {
      versions[name] = JSON.parse(readFileSync(manifest, "utf8")).version;
    } catch {
      versions[name] = tools[name] ? "unknown" : "unavailable";
    }
  }
  return versions;
}
