#!/usr/bin/env node
/** Render a benchmark result JSON as a reviewable markdown report. */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

function newestResult() {
  const directory = resolve(import.meta.dirname, "results");
  const files = readdirSync(directory).filter((name) => name.endsWith(".json")).sort().reverse();
  return files.length ? resolve(directory, files[0]) : null;
}
const source = process.argv[2] ?? newestResult();
if (!source) {
  console.error("usage: node benchmarks/report.mjs [result.json] [out.md]");
  process.exit(2);
}
const result = JSON.parse(readFileSync(resolve(source), "utf8"));
const lines = [];
const add = (text = "") => lines.push(text);
const pct = (value, digits = 1) => value === null || value === undefined ? "—" : `${(value * 100).toFixed(digits)}%`;
const secs = (value) => value === null || value === undefined ? "—" : value.toFixed(3);
const ratio = (value) => value === null || value === undefined ? "—" : `${value.toFixed(2)}×`;
const ci = (value) => value ? `[${value[0].toFixed(2)}, ${value[1].toFixed(2)}]` : "—";

add("# Shrike benchmark — empirical result");
add();
add(`- Observed: ${result.observedAt}`);
add(`- Method: [METHODOLOGY.md](../METHODOLOGY.md) (schema ${result.schemaVersion})`);
add(`- Host: ${result.environment.host} — ${result.environment.cpus}; ${result.environment.logicalCpus} logical CPUs`);
add(`- OS / Node: ${result.environment.release} / ${result.environment.node}`);
add(`- Load average at start: ${result.environment.loadAverage.join(", ")}`);
add(`- Commit: \`${result.environment.commit}\``);
add(`- Seed: ${result.seed}; requested files: ${result.requestedFiles}`);
add(`- Rounds: ${result.rounds} measured + ${result.warmups} warmups per lane`);
add(`- Versions: ${Object.entries(result.versions).map(([name, version]) => `${name} ${version}`).join("; ")}`);
if (result.missingTools?.length) add(`- Unavailable tools (excluded): ${result.missingTools.join(", ")}`);
if (result.commands) {
  add();
  add("Exact cold-lane commands:");
  add();
  for (const [tool, command] of Object.entries(result.commands)) add(`- \`${tool}\`: \`${command}\``);
}
add(`- Corpus digest: \`${result.corpus.digest}\`; source files: ${result.corpus.sourceFiles}; labels: ${result.corpus.labeledItems}`);
add();
add("Numbers below are observations on this machine, not universal records. A `—` means the tool produced no valid, parseable run for that measurement.");
add();

if (result.accuracy) {
  add("## Accuracy — labeled corpus");
  add();
  add("Independent ground truth from `benchmarks/lib/generate.mjs`. Symbols + files + deps where supported; member diagnostics excluded. Unlabeled findings are reported but excluded from precision (see methodology).");
  add();
  add("| Tool | Scope | Valid | TP | FP | FN | Precision | Strict P | Recall | F1 | Case pass | Members |");
  add("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const [tool, entry] of Object.entries(result.accuracy.corpus)) {
    const scope = tool === "ts-prune" || tool === "ts-unused-exports" ? "symbols" : tool === "depcheck" ? "deps" : "symbols+files+deps";
    const score = entry.score;
    add(`| ${tool} | ${scope} | ${entry.valid ? "yes" : "no"} | ${score?.tp ?? "—"} | ${score?.fp ?? "—"} | ${score?.fn ?? "—"} | ${pct(score?.precision)} | ${pct(score?.precisionStrict)} | ${pct(score?.recall)} | ${pct(score?.f1)} | ${score ? `${score.casePass}/${score.caseCount}` : "—"} | ${score?.reported?.members ?? 0} |`);
  }
  add();
  add("### By unit");
  add();
  add("| Tool | Unit | TP | FP | FN | Precision | Recall | F1 |");
  add("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const [tool, entry] of Object.entries(result.accuracy.corpus)) {
    if (!entry.score) continue;
    for (const [unit, value] of Object.entries(entry.score.byUnit)) {
      add(`| ${tool} | ${unit} | ${value.tp} | ${value.fp} | ${value.fn} | ${pct(value.precision)} | ${pct(value.recall)} | ${pct(value.f1)} |`);
    }
  }
  add();

  const categories = new Set();
  for (const entry of Object.values(result.accuracy.corpus)) {
    for (const category of Object.keys(entry.score?.byCategory ?? {})) categories.add(category);
  }
  if (categories.size) {
    add("### By pattern category (F1)");
    add();
    const tools = Object.keys(result.accuracy.corpus);
    add(`| Category | ${tools.join(" | ")} |`);
    add(`| --- | ${tools.map(() => "---:").join(" | ")} |`);
    for (const category of [...categories].sort()) {
      const cells = tools.map((tool) => {
        const value = result.accuracy.corpus[tool].score?.byCategory[category];
        if (!value || (!value.tp && !value.fn && !value.fp)) return "—";
        const precision = value.tp + value.fp ? value.tp / (value.tp + value.fp) : null;
        const recall = value.tp + value.fn ? value.tp / (value.tp + value.fn) : null;
        const f1 = precision && recall && precision + recall ? 2 * precision * recall / (precision + recall) : null;
        return pct(f1);
      });
      add(`| ${category} | ${cells.join(" | ")} |`);
    }
    add();
  }

  add("### Zero-control (no planted dead code)");
  add();
  add("| Tool | Valid | FP symbols | FP files | FP deps | Clean? |");
  add("| --- | --- | ---: | ---: | ---: | --- |");
  for (const [tool, entry] of Object.entries(result.accuracy.zeroControl)) {
    const score = entry.score;
    add(`| ${tool} | ${entry.valid ? "yes" : "no"} | ${score?.fp ?? "—"} | ${score?.reported?.files ?? 0} | ${score?.reported?.deps ?? 0} | ${score && score.fp === 0 && !score.reported.files.length && !score.reported.deps.length ? "yes" : "no"} |`);
  }
  add();
  add("Note: the zero control is scored at symbol level for narrow tools. A tool that reports a file or dependency on an all-live project is a false positive regardless of scope.");
  add();
}

if (result.performance) {
  add("## Speed — paired cold and warm runs");
  add();
  add("Median wall seconds; p95 from measured rounds. Peak RSS is the largest per-process high-water mark in the tool's process tree. Ratios are competitor ÷ Shrike (above 1 means Shrike is faster).");
  add();
  for (const [fixture, data] of Object.entries(result.performance)) {
    if (!data.cold) continue;
    const tools = Object.keys(data.cold.tools);
    add(`### ${fixture}${data.sourceFiles ? ` (${data.sourceFiles} source files)` : ""}`);
    add();
    for (const lane of ["cold", "warm"]) {
      add(`**${lane}**`);
      add();
      add("| Tool | Median s | p95 s | 95% CI (median) | Peak RSS MB | Valid | Invalid | Findings |");
      add("| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |");
      for (const tool of tools) {
        const value = data[lane].tools[tool];
        const findings = value.findings?.length ? value.findings.slice().sort((a, b) => a - b)[Math.floor(value.findings.length / 2)] : "—";
        add(`| ${tool} | ${secs(value.stats.median)} | ${secs(value.stats.p95)} | ${ci(value.stats.medianCI)} | ${value.peakRssMb === null ? "—" : value.peakRssMb.toFixed(1)} | ${value.valid} | ${value.invalid} | ${findings} |`);
      }
      add();
      const pairs = result.pairwise?.[fixture]?.[lane] ?? {};
      if (Object.keys(pairs).length) {
        add("| Comparison | Ratio | 95% CI (paired) | Verdict |");
        add("| --- | ---: | --- | --- |");
        for (const [tool, value] of Object.entries(pairs)) {
          const complete = value.complete;
          const noisy = !complete || !value.ci || value.ci[0] <= 1;
          add(`| ${tool} / shrike | ${ratio(value.ratio)} | ${ci(value.ci)} | ${complete ? (noisy ? "within noise" : "faster") : "incomplete"} |`);
        }
        add();
      }
    }
    const invalid = [];
    for (const lane of ["cold", "warm"]) {
      for (const [tool, value] of Object.entries(data[lane].tools)) {
        for (const reason of value.reasons ?? []) invalid.push(`${lane}/${tool}: ${reason}`);
      }
    }
    if (invalid.length) {
      add(`Invalid runs (excluded from timings): ${invalid.slice(0, 10).join("; ")}`);
      add();
    }
  }
}

add("## Threats to validity");
add();
add("Planted dead code is simpler than organically dead code; framework coverage is a sample; static reachability is not runtime liveness; tools do not all do the same work; the machine is shared and not CPU-pinned. See [METHODOLOGY.md](../METHODOLOGY.md#5-threats-to-validity) for the full list and the research basis.");
add();

const output = process.argv[3] ?? source.replace(/\.json$/, ".md");
writeFileSync(output, lines.join("\n"));
console.log(`wrote ${output}`);
