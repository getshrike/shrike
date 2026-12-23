# Benchmarks

A rebuilt, empirical benchmark for Shrike and the JavaScript/TypeScript tools
that overlap with it. Two measurements, one artifact:

1. **Accuracy** on independently generated labels — precision, recall, F1, and
   per-case pass rate for symbols, files, and dependencies.
2. **Speed** with paired cold/warm rounds — median, p95, process-tree peak RSS,
   bootstrap intervals, and a noise-floor verdict on paired ratios.

The previous suite scored competitors on Shrike's own false-positive corpus, so
Shrike's 100% was guaranteed by construction. This suite generates its own
ground truth with a tool-independent generator and publishes the labels and
source digest with every result. Read [METHODOLOGY.md](METHODOLOGY.md) before
quoting a number; it records the scoring rule, research basis, and threats to
validity.

## Quickstart

```bash
cargo build --release -p shrike-engine
pnpm run build:cli

# Optional: pinned real repositories and competitor tools
benchmarks/setup.sh

# Accuracy + speed on a 1,000-file labeled corpus and a zero-control corpus
node benchmarks/run.mjs --out benchmarks/results/2026-12-02.json --seed 42 --files 1000

# Raw engine: cold/warm analyze, delta, determinism, and ground truth
node benchmarks/engine.mjs --files 10000 --runs 5

# Two engine builds on a real repository: cold, warm, one-file edit, commit
node benchmarks/paired.mjs --repo <directory> --engine base=<engine> --engine head=<engine>

# Clean with weak checks only, then build and test the result
node benchmarks/oracle.mjs --repo <disposable checkout> --check typecheck="<command>" --truth build="<command>"

# Resident daemon: repeated warm delta over one socket (100x target)
node benchmarks/daemon.mjs --files 10000 --runs 30

# Opt-in flags analyzer: labeled destructuring accuracy, before/after two engines
node benchmarks/flags-accuracy.mjs --before <engine> --after <engine>

# Render the report and run the gate
node benchmarks/report.mjs benchmarks/results/2026-12-02.json
node benchmarks/verify.mjs benchmarks/results/2026-12-02.json
```

Useful flags on `run.mjs`:

| Flag | Default | Meaning |
| --- | --- | --- |
| `--mode accuracy\|perf\|all` | `all` | Which measurements to run |
| `--files N` | `1000` | Seed corpus size (labels scale with it) |
| `--seed N` | `42` | Deterministic generator seed |
| `--rounds N` / `--warmups N` | `5` / `2` | Measured rounds and warmups per lane |
| `--tools a,b,c` | all six | Subset of `shrike,fallow,knip,ts-prune,ts-unused-exports,depcheck` |
| `--work DIR` | `/tmp/opencode/bench-v2` | Where tools and `repos/` live |
| `--real a,b` / `--no-real` | four repos | Real fixtures for the speed lanes |
| `--keep` | off | Keep generated fixtures for inspection |

The npm aliases are `pnpm bench`, `pnpm bench:report`, and `pnpm bench:verify`.

## What is compared

| Tool | Scope in the headline | Note |
| --- | --- | --- |
| Shrike CLI | symbols + files + deps | `scan --json` |
| Fallow | symbols + files + deps | `dead-code --format json` |
| Knip | symbols + files + deps | `--reporter json` |
| ts-prune | symbols only | text output, narrow-scope context |
| ts-unused-exports | symbols only | text output, narrow-scope context |
| depcheck | deps only | narrow-scope context |

Narrow tools are never presented as head-to-head full-scan winners. Every run
is validated by exit code and parseable output; an invalid run is excluded from
timing and shown as `—` rather than scored as a fast zero-finding run.

## Files

| Path | Role |
| --- | --- |
| `METHODOLOGY.md` | Protocol, scoring rules, research basis, threats to validity |
| `setup.sh` | Pin competitor versions and real repositories |
| `lib/generate.mjs` | Deterministic corpus + independent `truth.json` |
| `lib/tools.mjs` | Tool commands, exit conventions, cache lanes, output parsers |
| `lib/score.mjs` | Scope-aware TP/FP/FN scoring and closure allowance |
| `lib/stats.mjs` | Median, p95, seeded bootstrap CIs |
| `run.mjs` | Paired accuracy and speed runner; writes one JSON artifact |
| `engine.mjs` | Raw engine analyze/delta latency, determinism, and ground truth |
| `report.mjs` | JSON → markdown |
| `verify.mjs` | Determinism, label, scoring, and artifact-shape gate |
| `results/` | Committed observations with machine, versions, and digest |
