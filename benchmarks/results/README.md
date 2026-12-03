# Recorded observations

Files here are observations, not fixtures: each JSON records the machine,
commit, tool versions, exact commands, corpus digest, labels, validity of every
run, and raw statistics. The `.md` file beside a result is the rendered report.

Reproduce with the same seed, corpus size, and tool pins:

```bash
node benchmarks/run.mjs --seed 42 --files 1000 --rounds 5 --warmups 2 \
  --out benchmarks/results/2026-12-02.json
node benchmarks/report.mjs benchmarks/results/2026-12-02.json
node benchmarks/verify.mjs benchmarks/results/2026-12-02.json
```

Raw tool output is intentionally not committed (it is large and
machine-specific). The labels are committed inside the result JSON so a reader
can rescore any tool from its reported findings without rerunning the harness.
Timings are environment-specific; compare the paired ratios with their
bootstrap intervals and the noise-floor verdict, not raw seconds.
