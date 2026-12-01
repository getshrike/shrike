# Benchmarks

`generate.mjs` writes a deterministic TypeScript monorepo (default 10,000
files): workspace packages with conditional `exports`, package `#internal`
imports, `tsconfig` `extends`/`references`, barrel chains, classes, generics,
shadowed locals, and UTF-8 trivia. It also writes `truth.json`, which records
the symbols and files it planted dead, the symbols that must stay live, and a
delta edit that must be detected.

`harness.mjs` generates the repository, measures cold, warm, warm 1-file edit,
engine `delta`, and the `delta --base` pipeline (base commit from the Git
object database, edited working tree, diff), and scores the cold snapshot
against `truth.json`. It prints one JSON report and exits non-zero when
anything planted dead is missed, anything live is reported or not discovered,
a trap is reported, or the planted delta edit is not detected.

```bash
cargo build --release -p shrike-engine
node benchmarks/generate.mjs --out /tmp/shrike-bench --files 10000 --seed 42
node benchmarks/harness.mjs --files 10000 --runs 5 --warmups 3
node scripts/check-benchmark-truth.mjs
```

The 2026-12-01 run on the reference machine is in
[`generated-2026-12-01.md`](generated-2026-12-01.md).

Budgets (see [`../docs/testing.md`](../docs/testing.md)): 1k cold ≤ 1.5 s, 1k
warm ≤ 400 ms, 10k cold ≤ 6 s, 10k warm ≤ 2 s, 10k peak RSS ≤ 600 MB, and a
1k-file warm delta ≤ 1 s. Snapshots must be byte-identical across runs and
thread counts. Results are environment-specific; report the machine and commit
with any measured number.
