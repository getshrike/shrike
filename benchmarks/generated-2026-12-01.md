# Generated-monorepo benchmarks — 2026-12-01

**Tooling:** engine at `25838fd`; the `delta --base` harness fields and this
report are in the same change  
**Engine:** `shrike-engine` 1.3.0, release profile  
**Fixture:** `benchmarks/generate.mjs`, seed 42, 8 workspace packages  
**Machine:** AMD Ryzen 7 5700U (4 cores / 8 threads), 5.8 GiB RAM, WSL2
Arch Linux, kernel 6.18.58.1, ext4  
**Toolchain:** Rust 1.100.0, Node 24.21.0, pnpm 12.18.0, git 2.56.0

---

## Method

1. Build the engine:

   ```bash
   cargo build --release -p shrike-engine
   ```

2. Run each size with five measured runs after three warmups:

   ```bash
   SHRIKE_ENGINE=$PWD/target/release/shrike-engine \
     node benchmarks/harness.mjs --files 1000 --runs 5 --warmups 3
   SHRIKE_ENGINE=$PWD/target/release/shrike-engine \
     node benchmarks/harness.mjs --files 10000 --runs 5 --warmups 3
   ```

3. The harness generates a fresh monorepo in a temporary directory, then
   measures:

   - **Cold analyze:** first `analyze` request against an empty cache.
   - **Warm analyze:** median of five no-op re-analyses after three warmups.
   - **Warm 1-file edit:** analyze the working tree after removing the two
     lines that import and render `Dashboard` in
     `apps/web/app/page.tsx`; median of five.
   - **Engine delta:** `delta` over the pre-edit and edited snapshots; median
     of five.
   - **`delta --base` pipeline:** the three steps the CLI runs for
     `delta --base`: analyze the base commit from the Git object database
     (`gitCommit`), analyze the edited working tree, then diff. Median of five
     pipelines.
   - **Peak RSS:** `VmHWM` sampled from `/proc/<pid>/status`.

4. The cold snapshot is scored against the generator's `truth.json`: planted
   dead symbols and files, live traps, live-symbol discovery, and the planted
   delta symbol. Any mismatch fails the harness with a non-zero exit.

5. Determinism: generate the 1,000-file fixture twice and compare trees, then
   analyze with `RAYON_NUM_THREADS=1` and `=4` in fresh caches and compare the
   serialized snapshots byte-for-byte.

Timing excludes repository generation and the Node harness itself. Numbers are
from one machine and are not CI gates.

## Results

| Metric | 1,000 files | 10,000 files | Budget |
| --- | ---: | ---: | --- |
| Files / symbols / candidates | 1,000 / 6,912 / 1,956 | 10,000 / 69,912 / 19,956 | — |
| Cold analyze | **1,023 ms** | **6,410 ms** | 1.5 s / 6 s |
| Warm analyze (median) | **170 ms** | **1,516 ms** | — |
| Warm analyze p95 | 181 ms | 1,790 ms | — |
| Warm 1-file edit (median) | **156 ms** | **1,883 ms** | 400 ms / 2 s |
| Engine delta (median) | **914 ms** | **29,989 ms** | 1 s (1k) |
| `delta --base` pipeline (median) | **1,426 ms** | **40,263 ms** | — |
| `delta --base` pipeline p95 | 1,534 ms | 44,177 ms | — |
| Peak RSS | **60 MB** | **518 MB** | — / 600 MB |
| Truth recall / precision | 100% / 100% | 100% / 100% | exact |

Raw medians and all runs:

```text
1k   cold 1023  warm 170  warmRuns [181,167,166,170,181]  edit 156
     delta 914 deltaRuns [966,914,858,825,968]
     base 501  baseDelta 781  pipeline 1426 runs [1534,1498,1300,1330,1426]
10k  cold 6410  warm 1516 warmRuns [1745,1790,1516,1473,1447]  edit 1883
     delta 29989 deltaRuns [29989,32826,28563,31081,25700]
     base 10590 baseDelta 27414 pipeline 40263 runs [40263,44177,34818,41919,39069]
```

### Budget verdicts

- **1k cold:** 1.023 s ≤ 1.5 s — pass.
- **1k warm 1-file edit:** 156 ms ≤ 400 ms — pass (no-op warm: 170 ms).
- **1k delta:** 914 ms ≤ 1 s — pass for the delta step. The full
  `delta --base` pipeline is 1.43 s because it also analyzes the base commit
  and the edited tree; it has no separate budget.
- **10k cold:** 6.410 s > 6 s — **over by 410 ms (6.8%)**.
- **10k warm 1-file edit:** 1.883 s ≤ 2 s — pass (no-op warm: 1.516 s).
- **10k peak RSS:** 518 MB ≤ 600 MB — pass.
- **10k `delta --base`:** no budget. The delta step (30.0 s) dominates the
  40.3 s pipeline and grows 32.8× from 1k to 10k, faster than the 10× file
  growth. The base-commit analysis alone is 10.6 s, above the 6.4 s cold
  working-tree analysis, and the edited-tree analysis adds 1.9 s. Both the
  delta step and the object-database analysis are recorded as follow-ups rather
  than hidden or turned into a relaxed gate.

The 10k cold result is measured against the budget written for the previous
two-line fixture. This fixture has 69,912 symbols, classes, generics, barrel
resolution, and tree-shaped reachability; the budget was not changed to make
the number pass. Whether to keep 6 s or re-baseline it is a separate decision.

## Truth and determinism

- 1k: 1,956 planted dead symbols, 195 unreachable files, 784 live symbols,
  7 traps. Candidates match the planted dead set exactly: 0 missing,
  0 unexpected, 0 traps reported, 0 live symbols undiscovered. The planted
  `Dashboard` delta is reported.
- 10k: 19,956 planted dead symbols and 1,995 unreachable files. Same exact
  match; the planted delta is reported.
- The generator produced byte-identical trees for two seed-42 runs.
- The 1k snapshot is byte-identical between `RAYON_NUM_THREADS=1` and `=4`
  (6,676,143 serialized bytes). The 10k snapshot is also byte-identical
  (75,144,223 bytes; SHA-256 `8b827447309ada17becc85dc9e6f48c96693ebfb8794ae05750af7d44730276f`),
  and `node scripts/check-determinism.mjs` covers the opt-in analyses.
- `node scripts/check-benchmark-truth.mjs` runs the same truth contract at 200
  files on every `scripts/check.mjs` run.

## Limits

The fixture is synthetic: it exercises the reachability and resolution paths
the generator plants, not every framework or host behavior. Truth scoring
covers exported symbol candidates and whole unused files, not advisory
findings. The `delta --base` number is the engine pipeline, not CLI process
startup.
