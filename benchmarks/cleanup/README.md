# Cleanup benchmark

A research suite for cleanup tools, not a shipped command and not part of the
default analysis path. It runs the same deletion tasks against Shrike, Knip,
Fallow, jscpd, and an optional coding-agent command, then scores what each tool
found and what it actually removed.

The task vocabulary is shared by every tool: a file, symbol, dependency, flag,
route, CSS definition, asset, or clone family. A task declares the units a tool
should remove (`expected`) and the units it must leave alone (`protect`).

## Metrics

- **Deletion coverage** — per task, expected units reported by a tool, or
  removed by an applied run, divided by that task's expected units. A symbol
  contributes its removed line fraction; a deleted file is complete. The suite
  value is the mean across tasks, so each task carries equal weight.
- **False-positive rate** — per task, protected units a tool flagged or removed,
  divided by that task's protected units. A file-level finding for a protected
  file counts, and so does a finding for a protected symbol. The suite value is
  the mean across tasks.
- **Regression rate** — applied runs whose post-deletion checks fail, divided by
  applied runs whose baseline checks passed. A task whose baseline already
  fails cannot measure regression; its diff is still scored. The suite value is
  the mean across eligible applied tasks.
- **Runtime** — median and mean wall time for the report phase. Applied runs
  record their own time separately.
- **Clone coverage** — duplicate tasks reuse deletion coverage, counting a
  clone family as covered when a tool reports the pair or an applied run
  removes either instance.

Findings are normalized from each tool's own report shape. Dependencies are
compared by package name, flags by file and name (line numbers are ignored), and
clone families by file pair and line-span overlap.

## Task format

Tasks live in `tasks/<id>/task.json` and are listed in `tasks/manifest.json`.

```json
{
  "schemaVersion": "1.0",
  "id": "fixture-app",
  "title": "Small TypeScript service with a dead file, export, and dependency",
  "kind": "dead-code",
  "repo": { "local": true, "path": "repo" },
  "scope": ["src/**", "package.json"],
  "apply": ["all", "deps"],
  "prepare": [["node", "node_modules/next/dist/bin/next", "typegen"]],
  "expected": [
    { "unit": "file:src/legacy.ts" },
    { "unit": "symbol:src/math.ts#subtract", "span": [5, 7] },
    { "unit": "dependency:left-pad" }
  ],
  "protect": [
    { "unit": "file:src/index.ts" },
    { "unit": "symbol:src/math.ts#add", "span": [1, 3] }
  ],
  "checks": [
    { "name": "typecheck", "command": ["npm", "run", "typecheck"] }
  ]
}
```

- `repo.local` reads a fixture under the task directory. Otherwise `repo.path`
  resolves under `--work`, or `repo.source` clones it there.
- `scope` limits scoring to the paths the task owns. Findings outside it are
  ignored, so unrelated repository noise does not become a false positive.
- `expected` and `protect` use `kind:value`. A symbol span is the declaration
  range used to score a partial applied deletion.
- `prepare` runs once after the fixture is copied and before the base commit.
  Use it for generated route types or other checkout setup.
- `mutations` can `write`, `delete`, or `replace` files before the base commit.
- `checks` run before and after an applied cleanup. `{{root}}` and `{{repo}}`
  expand to the Shrike checkout and the task repository.
- `apply` lists Shrike cleanup actions for `--apply`: `all`, `deps`,
  `move-deps`, `flags`, `members`, `css`, or `dupes`. Duplicate tasks that use
  `dupes` also need `mergePatch`, because Shrike verifies a human-written merge
  and never invents one.

## Running

```bash
# Build the native engine first.
cargo build --release -p shrike-engine

# Fixtures only; no external checkouts or tools needed.
node benchmarks/cleanup/run.mjs --tasks fixture-app,fixture-duplicates --tools shrike

# List tasks and whether their checkout is present.
node benchmarks/cleanup/run.mjs --list

# Real repositories and every available tool.
node benchmarks/cleanup/run.mjs --tasks all --tools shrike,knip,fallow,jscpd

# Apply Shrike's verified cleanup, run task checks, and score the diff.
node benchmarks/cleanup/run.mjs --tasks fixture-app --tools shrike --apply

# Let a coding agent edit each task checkout.
SHRIKE_AGENT_CMD='your-agent "$SHRIKE_TASK_PROMPT_FILE"' \
  node benchmarks/cleanup/run.mjs --tasks fixture-app --tools agent --apply
```

`--work` defaults to `$SHRIKE_BENCH_WORK` or `/tmp/opencode/bench-v2`, the same
directory `benchmarks/competitors/setup.sh` uses. Real tasks resolve
`repos/portfolio`, `repos/next-portfolio`, and `repos/preact` there. A missing
checkout is skipped with a reason instead of failing the run.

Tool discovery looks in `<work>/tools/node_modules/.bin` and on `PATH`. Missing
tools are skipped, never installed at benchmark time. Shrike runs from
`packages/cli/src/main.ts` so the working tree is measured, not a stale bundle.

The agent adapter runs the command with `SHRIKE_TASK_PROMPT_FILE`,
`SHRIKE_TASK_REPO`, `SHRIKE_TASK_ID`, and `SHRIKE_TASK_SCOPE` set. It scores the
agent's diff and checks, not the agent's prose.

## Applied runs

Report-only tools are scored on their findings. `--apply` additionally scores
deletion:

- Shrike runs its shipped pipeline: `clean --all --in-place`, then any other
  actions in the task. Worktree-verified actions (`--deps`, `--flags`,
  `--move-deps`, `--with dupes`) are fast-forwarded from the verified branch so
  the benchmark applies exactly what Shrike committed, including regenerated
  lockfiles.
- A coding agent edits a copy and the benchmark scores the resulting diff.

The checks are task checks. If the baseline fails, the run is reported with
`baselinePassed: false` and no regression verdict, but its deletion coverage is
still useful.

## Current tasks

| Task | Repository | What it deletes |
| --- | --- | --- |
| `fixture-app` | local fixture | Dead file, dead export, unused dependency |
| `fixture-duplicates` | local fixture | One copy of a two-file clone family |
| `portfolio-inline-badge` | `repos/portfolio` | Unused `FlagBadge` export |
| `next-portfolio-ui` | `repos/next-portfolio` | Three unused shadcn UI files |
| `preact-demo-store` | `repos/preact` | Unused `StoreType` export |

The fixture tasks are gated by `node scripts/check-cleanup-benchmark.mjs`, which
also runs the scoring unit tests. Real-repository and applied runs are manual
because they need checkouts, package-manager access, and generated framework
types.

## Limitations

- Knip, Fallow, and jscpd are report-only here; the benchmark does not invent
  deletions for them.
- False positives outside a task's `scope` are ignored by design. This measures
  the task, not whole-repository precision.
- Task checks are environment-specific. A failing baseline is recorded rather
  than hidden, and regression is only reported when the baseline passed.
- The suite is small on purpose. Add a task when a rule has a real repository
  witness and a reproducible check, not to inflate a score.

## Projection performance

`perf.mjs` remains the synthetic cleanup-projection timing check:

```bash
node benchmarks/cleanup/perf.mjs --files 2000 --runs 5
```

It generates the same fixture as `benchmarks/generate.mjs`, clears the Shrike
cache, and times `shrike scan --cleanup --json` cold and warm. It does not run
checks, write receipts, or mutate the fixture. The default-path budget remains
`benchmarks/harness.mjs`.
