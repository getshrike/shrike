# Benchmark methodology

This document is the contract for every number in `benchmarks/results/`. It
explains what is measured, why the inputs and scoring look the way they do, and
which conclusions the data does **not** support. Read it before quoting a figure.

## 1. What tool is being measured

Shrike is a dead-code detector **and** a verified cleanup tool: it finds code
that is unreachable from an entry, then deletes it in worktree batches and runs
the project's checks against a baseline. Competitors occupy different points in
that space:

| Tool | Reports | Scope used in this benchmark |
| --- | --- | --- |
| Shrike (`scan --json`) | unused exports, unused files, unused deps | symbols + files + deps |
| Fallow (`dead-code`) | unused exports/types/files/deps and many framework diagnostics | symbols + files + deps (member diagnostics excluded) |
| Knip (`--reporter json`) | unused exports/types/files/deps, duplicates, config issues | symbols + files + deps (duplicates/members excluded) |
| ts-prune | unused exports (text) | symbols only |
| ts-unused-exports | unused exports (text) | symbols only |
| depcheck | unused/missing dependencies (JSON) | deps only |

A speed or accuracy number is only comparable when the scope column matches.
The headline accuracy table scores **symbols and files**, the two units every
full-scan tool reports. Dependency accuracy and narrow-scope tools get separate
tables. A narrow tool that does less work is never presented as a head-to-head
win; its number is context for "what does this class of tool cost".

## 2. Ground truth is independent

The previous suite scored competitors on Shrike's own `fixtures/must-not-report`
corpus. Those fixtures are also Shrike's CI false-positive gate, so Shrike's
100% was true **by construction** and said nothing about independent accuracy.
That is the single most important thing this rebuild fixes.

Here, ground truth is produced by `benchmarks/lib/generate.mjs` alone. The
generator writes source files from a fixed spec and emits `truth.json` with
labels derived from that spec:

- `dead` — the generator planted the symbol/file and no emitted source reaches
  it. Recall is measured on these.
- `live` — the symbol is reached from a declared entry (framework convention,
  `package.json` entry, `index.html` script, dynamic import, side-effect import,
  `imports` map, or `tsconfig` path). Precision is measured on these.

No label is read from any analyzer's output. The generator has no dependency on
Shrike, does not import engine code, and never calls a tool. It is seeded and
deterministic: the same seed produces byte-identical sources and labels, which
`benchmarks/verify.mjs` checks. The machine-readable labels are checked into the
result artifact so a third party can rescore a tool without rerunning the
harness.

Framework labels come from the frameworks' documented entry conventions, not
from a tool's behaviour. A tool that does not implement a convention is scored
as a false positive on that case; that is the point of the case.

The corpus also has a **zero-control** mode (`--clean`): a project with only
live labels and no planted dead items. A tool that finds anything there is a
false-positive control, independent of any dead-label recall. This follows the
culler benchmark and fallow's `zero-control` repos.

### What the corpus covers

Each case is an isolated package or app so a finding can be attributed to one
pattern. Categories: plain exports, multi-declarator exports, type-only exports,
whole unused files, barrel aliases, re-export chains, dynamic imports,
side-effect imports, JSX components, classes/namespaces, `package.json` entries
and conditional exports, `#imports` maps, `tsconfig` paths, Next.js App Router
entries, Vite `index.html` entries, default re-exports, and shadowed locals.
A seeded filler set scales the same labelled patterns to 1k/5k files using
shallow barrel groups of 20 modules. A deep linear import chain was rejected
because it produces O(n²) witness paths and inflated one tool's time by 10×
without resembling a real monorepo. All relative specifiers are extensionless:
`.ts` specifiers require `allowImportingTsExtensions` and made the TypeScript
language-service tools (ts-prune) report resolved live modules as unused.
Labels keep the real file paths; the specifier form and shallow shape are part
of corpus validity, not tool-specific accommodation.

## 3. Scoring rules

Scoring is at the labeled-item level. For each labeled symbol:

- **TP** — the tool reports `file#symbol`, or reports the whole file as unused.
- **FP** — the tool reports a `live` symbol, or reports a `live` file as unused.
- **FN** — a `dead` symbol that is neither reported as a symbol nor covered by
  an unused-file finding.

`precision = TP/(TP+FP)`, `recall = TP/(TP+FN)`, `F1 = 2PR/(P+R)` (0 when both
are 0). Findings on unlabeled items are counted and reported but **not** used in
precision: calling them false positives would assume the corpus labels every
item, which it does not. Two precision variants are reported:

- **strict** — every reported live file is a false positive.
- **closure** — a reported live file is allowed when every importer of that file
  is itself reported unused (a transitively dead cluster). The allowance is
  computed from the generated sources by a plain import scan, not by a tool.

Member-level warnings (enum/class/namespace members) are out of scope for the
headline: they are not deletions of an enclosing export. They are counted in a
separate column. `default` exports are normalized by their declared label key.

A case passes only if every dead item in it is found and no live item in it is
reported. Case-level pass rate is reported alongside item-level F1 so one large
case cannot dominate the aggregate.

## 4. Timing protocol

Speed is measured on the same fixtures the accuracy run uses, plus pinned real
repositories when the work directory is prepared. The protocol follows the
public fallow/knip benchmark practice and adds pairing:

1. **Paired rounds.** In every round all tools run on the same fixture, and the
   tool order is rotated by the round index. Load drift therefore affects all
   tools instead of one side of the comparison.
2. **Cold and warm are separate.** Cold deletes each tool's cache before every
   measured run. Warm populates the cache once, then measures reuse. A warm
   number is never presented as cold.
3. **Warmups then samples.** Two warmups and five measured rounds by default.
   Reported: median, p95, min, max, standard deviation, and a 10,000-resample
   bootstrap 95% interval for the median.
4. **Whole process tree.** Wall time covers the CLI and any spawned engine
   child. Peak RSS is the **largest per-process high-water mark** among the CLI
   and its descendants (the same convention hyperfine uses), sampled from
   `/proc/<pid>/status` every 10 ms — not a sum of concurrent RSS. Sampling
   begins after `exec` so a fork of the harness cannot contribute the harness's
   own RSS.
5. **Every run is validated.** Exit code must be in the tool's finding
   convention, output must parse, and the finding count and byte size are
   recorded. An invalid run is shown as `—` and excluded from speed ratios; it
   is never silently turned into a fast zero-finding run.
6. **No CPU pinning.** The machine's load average is recorded at start. Paired
   rounds reduce drift but do not eliminate it. Timings are environment-specific
   and the artifact records host, CPU, core count, Node version, tool versions,
   and commit.
7. **Noise floor.** Knip's own performance guide measures a 3% floor on medium
   and large repos and 10% on small ones. A paired ratio whose bootstrap
   interval includes 1, or whose absolute difference is below that floor, is
   labelled `within noise` and is not claimed as a win.

## 5. Threats to validity

- **Planted dead code is simpler than organically dead code.** The generator
  plants unambiguous cases to keep labels objective. A real codebase can have
  ambiguous intent; this benchmark does not score that.
- **Framework matrices are a sample, not exhaustive.** Cases follow documented
  conventions, but only the listed families are covered. A tool may be better
  on an uncovered framework.
- **Static reachability ≠ runtime liveness.** A symbol reached only through
  reflection, a runtime registry, or an external consumer can be reported by a
  tool and counted as a false positive here. Shrike's receipt explicitly makes
  the same disclaimer; this benchmark inherits it.
- **Different defaults.** Each tool runs with its documented default config
  plus the flags needed for machine-readable output. A project-specific config
  can change results. The exact command per tool is in the artifact.
- **Narrow tools do less work.** depcheck, ts-prune, and ts-unused-exports are
  reported as context, not as full-scan competitors.
- **Source checkouts, not production builds.** OSS fixtures are pinned source
  checkouts with dependencies installed where the registry allowed it. This
  measures static analysis, not build output.
- **Shared machine.** Timings are not CPU-pinned. Use the paired ratios and the
  bootstrap intervals, not a single absolute number, to judge a difference.
- **Cache invalidation is not fully exercised.** The cold lane deletes caches
  and the warm lane documents reuse, but a case where config or a path alias
  changes while sources keep their mtime (Knip's known stale-cache class) is
  future work, not a simulated pass.

## 6. Reproducing

```bash
# prerequisites
cargo build --release -p shrike-engine
pnpm run build:cli
benchmarks/setup.sh                 # optional: pinned real repos + competitor tools

# accuracy + speed on the generated corpus
node benchmarks/run.mjs --out benchmarks/results/2026-12-02.json --seed 42

# render the markdown report from a result file
node benchmarks/report.mjs benchmarks/results/2026-12-02.json

# determinism and scoring self-check
node benchmarks/verify.mjs
```

The committed result is an observation on the machine named in its metadata.
It is not a universal speed record. Re-run it on your machine before quoting a
ratio.

## 7. Research basis

The protocol was chosen after reviewing how the competing tools and the wider
static-analysis community benchmark. These sources are the reason for the
non-obvious choices above:

- **fallow** (`fallow-rs/fallow`, current 3.52.0; `BENCHMARKS.md`,
  `benchmarks/bench.mjs`, `docs/benchmarking.md`): 5 runs / 2 warmups, seeded
  synthetic scale ladder plus pinned real repos, cold `--no-cache` vs warm
  cache as separate lanes, validity gating that drops unparseable runs, and a
  hard-won warm-cache warmup rule after observing ~30x variance without one.
  Its 2026-11-20 change prints "incomplete" instead of a speedup when any
  sample failed. <https://github.com/fallow-rs/fallow/blob/main/benchmarks/bench.mjs>
- **Knip** (`webpro-nl/knip`, current 6.50.0; `.agents/PERFORMANCE.md`,
  `packages/globster/README.md`, `guides/performance`): a discarded cold run,
  five-run warm means, interleaved implementations in one session, idle-machine
  requirement, a stated noise floor, byte-identical output as a correctness
  gate, and the warning that ignore patterns hide output without excluding work.
  Its cache is mtime/size based and has known stale-result issues, so this suite
  deletes caches explicitly and records cache state per lane.
  <https://github.com/webpro-nl/knip/blob/main/.agents/PERFORMANCE.md>
- **hyperfine**: measures wall time including children and takes the largest
  per-process peak RSS among the command and its children, not the sum of a
  process tree. <https://github.com/sharkdp/hyperfine/blob/master/README.md>
- **culler** (Python dead-code benchmark, 2026-06): artificial-but-realistic
  projects, 2 clean zero-controls, deterministic matching by category/path/
  symbol/span, duplicate reports count once as TP then FP, and startup included
  in runtime. <https://pypi.org/project/culler/>
- **fallow type-aware corpus** (2026-12): exact declaration + concrete-use
  adjudication, independently reviewed declaration-only negatives, provenance
  hashes, explicit "no corpus-wide recall claimed", and gates on zero incorrect
  removals and zero controls clean.
  <https://github.com/fallow-rs/fallow/blob/main/benchmarks/type-aware-corpus-evidence.json>
- **"Analyzing the analyzers"** (Lund, 2025): an unmatched warning is not
  automatically a false positive; matching strategy must be manually validated
  and no single strategy fits all tools. This is why unlabeled findings are
  reported but excluded from precision, and why the matching rule is written
  down here instead of tuned per tool.
  <https://lup.lub.lu.se/student-papers/record/9203085/file/9203087.pdf>
- **Nunes et al., IEEE TR 2018**: the best static-analysis tool depends on
  scenario and vulnerability class; representative scenarios matter more than
  a single aggregate score. This is why categories and per-case pass rate are
  published next to the headline.
  <https://researchportal.ulisboa.pt/en/publications/benchmarking-static-analysis-tools-for-web-security/>
- **Supermodel dead-code benchmark** (2026-03): planted dead code in a synthetic
  app plus real ground truth from PRs that explicitly removed dead code, with
  the acknowledged bias that PR ground truth misses code nobody removed.
  <https://jonathanpopham.com/blog/dead-code-benchmark/>

Two research findings are deliberately **not** adopted here: CPU-pinned
instruction-count simulation (needs dedicated bare-metal hardware unavailable
in CI) and merged-PR deletion ground truth (needs a large reviewed PR sample).
They are listed as future work in the result artifact rather than simulated
with weaker data.
