/**
 * Scoring: compare normalized findings against independent labels.
 *
 * Matching is deterministic and tool-agnostic: symbol keys are `path#name`,
 * file keys are repo-relative paths, dep keys are manifest names. A reported
 * whole file also covers every symbol in that file. Duplicate reports collapse
 * into sets before scoring (culler's rule).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SOURCE_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const SKIP_DIRS = new Set(["node_modules", ".git", ".shrike", ".fallow", ".knip", ".next", ".nuxt", ".svelte-kit", "dist", "build", "out"]);

function walk(root, prefix = "") {
  const files = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) files.push(...walk(root, path));
    } else if (SOURCE_EXTENSIONS.test(entry.name)) files.push(path);
  }
  return files;
}

/** Map repo-relative file -> files that import it (plain import scan). */
export function importerMap(root) {
  const result = new Map();
  const files = walk(root);
  const pattern = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["'](\.[^"']+)["']/g;
  for (const file of files) {
    let text;
    try { text = readFileSync(join(root, file), "utf8"); } catch { continue; }
    for (const match of text.matchAll(pattern)) {
      let relative = match[1].replace(/\.(tsx|ts|jsx|js|mjs|cjs|mts|cts)$/, "");
      if (relative.endsWith("/index")) relative = relative.slice(0, -"/index".length);
      const absolute = new URL(`./${relative}`, `file://${join(root, file)}`).pathname;
      const target = absolute.slice(join(root, "").length).replace(/^\//, "");
      for (const extension of ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]) {
        const candidate = `${target}${extension}`;
        if (files.includes(candidate)) {
          if (!result.has(candidate)) result.set(candidate, new Set());
          result.get(candidate).add(file);
          break;
        }
      }
    }
  }
  return result;
}

function ratio(hit, total) { return total === 0 ? null : hit / total; }

/** Keep only labeled units a tool can actually report (scope fairness). */
export function filterTruth(truth, scopes) {
  const items = truth.items.filter((item) => scopes.includes(item.unit));
  const ids = new Set(items.map((item) => item.case));
  return {
    ...truth,
    cases: truth.cases.filter((caseItem) => ids.has(caseItem.id)),
    items,
  };
}

function metrics(tp, fp, fn) {
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  const f1 = precision === null || recall === null || precision + recall === 0
    ? null
    : 2 * precision * recall / (precision + recall);
  return { tp, fp, fn, precision, recall, f1 };
}

/**
 * `reported` = { files:Set, symbols:Set, deps:Set, members:number }.
 * Returns overall metrics plus per-case, per-category and per-unit rollups.
 */
export function scoreCorpus(root, truth, reported) {
  const importers = importerMap(root);
  const deadFiles = new Set(truth.items.filter((i) => i.unit === "file" && i.label === "dead").map((i) => i.key));
  const labeledSymbols = new Set(truth.items.filter((i) => i.unit === "symbol").map((i) => i.key));
  const labeledFiles = new Set(truth.items.filter((i) => i.unit === "file").map((i) => i.key));
  const labeledDeps = new Set(truth.items.filter((i) => i.unit === "dep").map((i) => i.key));
  const categoryByCase = new Map(truth.cases.map((c) => [c.id, c.category]));

  const closureAllowed = (file) => {
    const sources = importers.get(file) ?? new Set();
    if (sources.size === 0) return false;
    for (const source of sources) {
      if (!reported.files.has(source) && !deadFiles.has(source)) return false;
    }
    return true;
  };

  const total = metrics(0, 0, 0);
  let closureSkippedCount = 0;
  const byCase = new Map();
  const byCategory = new Map();
  const byUnit = new Map();

  function bucket(map, key) {
    if (!map.has(key)) map.set(key, metrics(0, 0, 0));
    return map.get(key);
  }

  for (const item of truth.items) {
    const path = item.unit === "symbol" ? item.key.split("#")[0] : item.key;
    const viaFile = item.unit === "symbol"
      ? reported.files.has(path)
      : item.unit === "file" && reported.files.has(item.key);
    const direct = item.unit === "symbol"
      ? reported.symbols.has(item.key)
      : item.unit === "dep" ? reported.deps.has(item.key) : false;
    const found = direct || viaFile;
    const allowed = found && !direct && viaFile && item.label === "live" && closureAllowed(path);
    let bucketKey = "tp";
    if (item.label === "dead") bucketKey = found ? "tp" : "fn";
    else bucketKey = allowed ? "skipped" : found ? "fp" : "skipped";

    if (bucketKey === "skipped") {
      if (allowed) closureSkippedCount += 1;
      continue;
    }
    total[bucketKey] += 1;
    bucket(byUnit, item.unit)[bucketKey] += 1;
    const caseId = item.case ?? "unknown";
    bucket(byCase, caseId)[bucketKey] += 1;
    bucket(byCategory, categoryByCase.get(caseId) ?? "unknown")[bucketKey] += 1;
  }

  const cases = [...byCase.entries()].map(([id, value]) => ({
    id,
    category: categoryByCase.get(id) ?? "unknown",
    ...value,
    precision: ratio(value.tp, value.tp + value.fp),
    recall: ratio(value.tp, value.tp + value.fn),
    pass: value.fn === 0 && value.fp === 0,
  })).sort((a, b) => a.id.localeCompare(b.id));

  const reportedSymbols = [...reported.symbols];
  const reportedFiles = [...reported.files];
  const reportedDeps = [...reported.deps];
  return {
    ...total,
    precision: ratio(total.tp, total.tp + total.fp),
    precisionStrict: ratio(total.tp, total.tp + total.fp + closureSkippedCount),
    recall: ratio(total.tp, total.tp + total.fn),
    f1: metrics(total.tp, total.fp, total.fn).f1,
    closureAllowances: closureSkippedCount,
    cases,
    casePass: cases.filter((c) => c.pass).length,
    caseCount: cases.length,
    byCategory: Object.fromEntries([...byCategory.entries()].sort((a, b) => a[0].localeCompare(b[0]))
      .map(([key, value]) => [key, { ...value, precision: ratio(value.tp, value.tp + value.fp), recall: ratio(value.tp, value.tp + value.fn) }])),
    byUnit: Object.fromEntries([...byUnit.entries()].sort((a, b) => a[0].localeCompare(b[0]))
      .map(([key, value]) => [key, {
        ...value,
        precision: ratio(value.tp, value.tp + value.fp),
        recall: ratio(value.tp, value.tp + value.fn),
        f1: metrics(value.tp, value.fp, value.fn).f1,
      }])),
    extra: {
      symbols: reportedSymbols.filter((key) => !labeledSymbols.has(key)).length,
      files: reportedFiles.filter((key) => !labeledFiles.has(key)).length,
      deps: reportedDeps.filter((key) => !labeledDeps.has(key)).length,
    },
    reported: {
      symbols: reportedSymbols.length,
      files: reportedFiles.length,
      deps: reportedDeps.length,
      members: reported.members ?? 0,
    },
    labels: truth.items.length,
  };
}
