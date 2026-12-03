<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/site/public/brand/shrike-logo-paper.svg">
    <source media="(prefers-color-scheme: light)" srcset="apps/site/public/brand/shrike-logo.svg">
    <img src="apps/site/public/brand/shrike-logo.svg" alt="Shrike" width="440">
  </picture>
</h1>

<p align="center">
  <strong>Code intelligence for TypeScript and JavaScript. Shrike finds dead code, deletes it, and verifies your app still builds.</strong><br>
  The cleanup layer for code written by AI agents.
</p>

<p align="center">
  <a href="https://github.com/getshrike/shrike/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/getshrike/shrike/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="https://www.npmjs.com/package/getshrike"><img alt="npm version" src="https://img.shields.io/npm/v/getshrike.svg"></a>
  <a href="https://www.npmjs.com/package/getshrike"><img alt="Node.js 22 or newer" src="https://img.shields.io/node/v/getshrike.svg"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
</p>

<p align="center">
  <a href="https://getshrike.dev">Website</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#commands">Commands</a> ·
  <a href="#framework-coverage">Coverage</a> ·
  <a href="#documentation">Docs</a>
</p>

## Why Shrike

AI agents add code faster than they remove it. A deleted caller leaves its
helper behind, and a removed route leaves its components behind. Tests and lint
stay green because the leftover code is unreachable rather than wrong, so the
next agent builds on top of it.

Shrike measures dead weight: removable source lines divided by analyzed
non-generated source lines. It removes what the engine proves is orphaned, then
runs your checks before and after.

- **Whole-graph orphan delta.** Compares the merge-base graph with the PR head
  graph, so it finds code that became dead anywhere in the repository, including
  files the PR never touched.
- **Verified deletion batches.** Applies each batch in a branch worktree, runs
  the project's own checks against a baseline, bisects failures, and reverts
  only the culprit.
- **Portable receipt.** Records graph hashes, witnesses, patches, baseline and
  after checks, build evidence, and the outcome as content-addressed JSON.

Dependencies are reported separately and are advisory. Shrike never removes a
dependency automatically.

## Quick start

Requires Node.js 22+. The npm package is `getshrike`; it installs the `shrike`
and `getshrike` commands and resolves a native engine for your platform.

Start read-only with the report:

```bash
npx getshrike report
```

It prints a deterministic plain text report. To open the read-only interactive
view, run `npx getshrike` with no arguments on an interactive TTY (both stdin
and stdout, at least 40×10 columns, no CI or agent markers); in CI, a pipe, or
an agent session it falls back to plain output. To make the commands local:

```bash
npm install -D getshrike
npx getshrike init
```

`init` writes `shrike.config.ts` and adds `.shrike/` to `.gitignore`. Then:

```bash
npx getshrike report                    # dead weight for the current tree
npx getshrike report --base origin/main # dead weight this branch orphaned
npx getshrike scan                      # current-state dead-code evidence
npx getshrike delta --base origin/main  # what this branch orphaned
npx getshrike plan --base origin/main   # deletion batches and blast radius
```

A report looks like this at 80 columns:

```text
Shrike report · current state · 9f2c1ab

  Dead weight  4.8%
  1,284 removable lines / 26,900 analyzed source lines
  ██████████████░░░░░░░░░░░░░░░░░░░░░░░░

  38 files · 61 symbols (58 exports) · 4 dependencies (advisory)
  12 protected · 7 diagnostics (2 actionable)

  src/features/billing                  412 lines   9 symbols   3 files
  src/features/onboarding               238 lines   6 symbols   4 files
  src/components/legacy                 197 lines   4 symbols   2 files

  Protected reasons
    public-api    7
    entry-role    3
    unknown-edge  2
  Diagnostics  7 (2 actionable)
    parse: 4 · asset-import: 3

  Next: npx getshrike clean --all
        npx getshrike report --verbose
```

`report`, `scan`, `delta`, and `plan` exit `1` when they find something, so they
can gate CI as-is; `delta --fail-on never` opts out and exits `0` even with
findings. A branch report labels the newly dead delta separately from dead code
that already existed before the branch.

When the plan looks right:

```bash
npx getshrike clean --base origin/main   # branch-scoped verified cleanup
npx getshrike clean --all --dry-run      # preview current-state cleanup
```

`clean` without `--all` is the same verified workflow as `prune`. `clean --all`
is explicit current-state cleanup through the same worktree, baseline,
bisection, revert, and receipt machinery. Both apply each batch in a worktree
under `.shrike/worktrees/`, run your checks against a baseline, commit only
batches that pass, and write a receipt per batch under `.shrike/receipts/`.
They never commit to the base branch. Add `--pr` to open a draft PR with `gh`.

## How it works

Shrike builds two deterministic snapshots, one at the merge base and one at the
PR head, then diffs their live sets:

```text
merge-base ─┐
            ├─ orphan delta → cascade → batches → verify → receipt
PR head ────┘
```

- **Orphan delta.** `live(base) − live(head)` gives code that was reachable
  before the PR and is not reachable now. Each item names the changed edge that
  removed its last witness (`removed-import`, `removed-call`, `removed-route`,
  ...).
- **Cascade and partition.** Tarjan SCC condensation closes over exclusive
  helpers; a conflict graph splits the result into independent batches with
  blast-radius caps.
- **Verification.** Each batch is applied in a worktree. Baseline checks run
  before the edit, the same checks run after, and the results are compared. A
  failure is bisected, the culprit reverted, and the remaining edits retried.
- **Receipt.** A batch that survives gets a content-addressed receipt that can
  be re-checked with `shrike verify`.

## What "verified" means

Verified means the project's configured checks passed after the removal,
relative to a baseline. It does not mean the code is semantically unused in
production, that the tests are adequate, or that external consumers cannot
import it.

Shrike fails closed. By default, an item is blocked rather than deleted if it is
an entry, public API, generated, unparsed, or reachable through an unknown edge;
blocked items are reported with a reason. The analyzer treats repository content
as data, never instructions, and never spawns a process or opens a socket. A
build graph can add liveness evidence but can never authorize a deletion.

## Commands

| Command | What it does |
| --- | --- |
| `shrike report` | Dead-weight report for the current tree; `--base <ref>` reports the branch delta |
| `shrike init` | Create `shrike.config.ts` and ignore `.shrike/` |
| `shrike scan` | Current-state evidence and deletion candidates |
| `shrike deps` | Unused and unlisted dependency evidence |
| `shrike delta --base <ref>` | Whole-graph PR orphan delta; `--fail-on never` exits `0` |
| `shrike plan --base <ref>` | Deletion batches, impact, and blast radius |
| `shrike clean --base <ref>` | Apply, verify, and commit branch-orphaned batches; alias of `prune` |
| `shrike clean --all` | Explicit current-state cleanup through the same verified pipeline |
| `shrike clean --deps` | Remove unused dependencies and regenerate the lockfile in a worktree |
| `shrike clean --members` | Remove private members with exact declaration spans |
| `shrike clean --css` | Remove unused CSS Module rules with exact whole-rule spans |
| `shrike clean --keyframes` | Remove unused `@keyframes` blocks with exact whole-block spans |
| `shrike clean --font-face` | Remove unused `@font-face` rules with exact whole-rule spans |
| `shrike clean --css-token` | Remove unused custom-property declarations with exact line spans |
| `shrike clean --flags` | Remove literal-constant guards whose live branch is empty |
| `shrike clean --branches` | Remove boolean-literal dead branches with exact removal spans |
| `shrike migrate` | Read other tools' configs and print a `shrike.config.ts` diff |
| `shrike plugin-check` | Validate a host-side plugin manifest without running it |
| `shrike lsp` | Language Server Protocol over stdio |
| `shrike prune --base <ref>` | Apply, verify, and commit batches in a branch worktree; `--pr` opens a draft PR |
| `shrike why <path#Name>` | Human proof for one symbol; `--json` is the engine proof |
| `shrike install` | Write the agent skill directory and optional hook |
| `shrike ci install` | Write the advisory-by-default GitHub Actions workflow; `--gate` makes it blocking |
| `shrike verify --plan <id>` | Re-run verification for a saved plan |
| `shrike proof <path#Name>` | Witness path or proof trace for a symbol |
| `shrike receipt [id]` | Show a receipt |
| `shrike recover <snapshot>` | Restore files after a failed revert |
| `shrike evidence --build <path>` | Join a build-evidence export |
| `shrike hook install` | Install the post-agent hook (`--claude`, `--cursor`, or `--opencode`) |
| `shrike mcp serve` | Read-only MCP server over stdio |
| `shrike cache clean\|verify` | Cache maintenance |
| `shrike version` | Version and protocol information |

All read-only commands accept `--json`. Exit codes: `0` clean, `1` findings,
`2` usage/config, `3` verification failed (changes reverted), `4` could not run
(fail closed), `5` revert failed (manual recovery required).

## Framework coverage

Shrike protects framework-invoked code so it is not mistaken for dead code.
Framework entries are gated on the owning package declaring the dependency, so a
file that merely looks like a route in an unrelated package stays analyzable.

| Family | Covered conventions |
| --- | --- |
| Next.js App Router | `page`, `layout`, `route`, `loading`, `error`, `template`, metadata and icon files, middleware/proxy, instrumentation, route segment config, server actions, RSC boundaries |
| Next.js Pages Router | `pages/**` routes, `_app`/`_document`, `getStaticProps`/`getServerSideProps`/`getInitialProps`, route-tree conflicts |
| React / bundlers | `createRoot` and legacy roots, Vite `index.html` scripts, webpack entries, `import.meta.glob`, `require.context` |
| Routers | React Router, Remix, TanStack Router, Expo Router, Nuxt, SvelteKit |
| Tooling | Storybook, Ladle, React Cosmos, Cypress, Docusaurus, Gatsby, Metro platform variants |
| Packages | `package.json` `exports`/`main`/`bin`, workspace packages, public API surfaces |
| Config and tests | Statically named config and test entry modules; framework-generated types stay live |

## Integrations

- **Agent skill.** `npx getshrike install` writes the canonical
  `.agents/skills/shrike/SKILL.md` and its four references, so an agent loads a
  short body and reads exact flags, workflows, safety rules, or setup detail
  only when needed. Optional adapters cover Claude Code, Cursor, OpenCode,
  Codex, Gemini CLI, and GitHub Copilot. Add `--scripts` for package scripts;
  the installer is idempotent and previewable with `--dry-run`, requires
  `--force` to replace local edits, and blocks the whole directory on a
  conflict instead of mixing versions. The same skill installs with
  `npx skills add getshrike/shrike`.
- **Post-agent hook.** `npx getshrike hook install --claude` (also `--cursor` and
  `--opencode`, or via `shrike install --target`) installs a hook that runs
  after the agent stops. It computes the delta, runs fast checks against a
  baseline, and writes a bounded `CleanupBrief`. It never applies a deletion,
  has a 60-second budget, and degrades to delta-only on timeout.
- **GitHub Action.** `npx getshrike ci install` writes an advisory workflow
  (`.github/workflows/shrike.yml`) with `contents: read` and
  `fail-on: never`; `--gate` makes newly dead code blocking and adds the
  documented `pull-requests: write` permission. The action wraps the CLI:
  `mode: delta` is read-only, and `mode: prune` produces a verified cleanup PR
  and refuses fork PRs.
- **MCP server.** `npx getshrike mcp serve` exposes four read-only tools over
  stdio: `shrike_delta`, `shrike_plan`, `shrike_proof`, and `shrike_receipt`.
  Only `shrike_plan` writes plan artifacts under `.shrike/`; no tool edits
  project source, runs checks, or reads `.env`.

## Performance

The engine is written in Rust and emits deterministic JSON: identical input
produces byte-identical output, regardless of thread count.

| Scenario | Budget |
| --- | ---: |
| 1,000 files, cold | ≤ 1.5 s |
| 1,000 files, warm | ≤ 400 ms |
| 10,000 files, cold | ≤ 6 s |
| 10,000 files, warm | ≤ 2 s |
| 10,000 files, peak RSS | ≤ 600 MB |

Accuracy against independently generated ground truth and paired cold/warm
comparisons with Fallow, Knip, ts-prune, ts-unused-exports, and depcheck are in
[`benchmarks/`](benchmarks/README.md). Absolute times are machine-specific;
every reported number includes the machine, tool versions, and commit.

## Scope

Shrike is not a linter, a bundle optimizer, a type checker, a plugin catalogue,
or a cleanliness score. It does not auto-commit to `main`; every mutation happens
on a branch. It analyzes TypeScript and JavaScript with first-class Next.js and
React support, and will not grow into a multi-language analyzer.

## Documentation

| If you are… | Read |
| --- | --- |
| setting up the repo or looking for a command | [`docs/development.md`](docs/development.md) |
| learning what Shrike reports | [`docs/features.md`](docs/features.md) |
| learning the algorithms and invariants | [`docs/how-it-works.md`](docs/how-it-works.md) |
| deciding where a change belongs | [`docs/architecture.md`](docs/architecture.md) |
| adding or running tests | [`docs/testing.md`](docs/testing.md) |
| opening or reviewing a PR | [`docs/contributing.md`](docs/contributing.md) |
| preparing a release | [`docs/release.md`](docs/release.md) |

The full manual starts at [`docs/README.md`](docs/README.md).

## Project layout

```text
crates/        Rust engine: syntax, resolve, graph, delta, plan, evidence, protocol
packages/      TypeScript host: cli, verifier, receipts, agent, action, testkit
apps/          site (Astro) and docs (Mintlify consumer documentation)
schemas/       JSON Schema contract between the two runtimes
fixtures/      Delta, verification, build-evidence, receipt, and corpus fixtures
benchmarks/    Deterministic generator and competitor harness
docs/          Development manual
```

## Contributing

Contributions are welcome. Read [`docs/contributing.md`](docs/contributing.md)
before opening a PR, and [`AGENTS.md`](AGENTS.md) if you are working with a
coding agent. In short: one concern per branch, Conventional Commit titles, and
the commands and results recorded in the PR.

To build from source, run `pnpm install`, then
`cargo build --release -p shrike-engine` and `pnpm run build:ts`. Setup, the
full gate list, and troubleshooting are in
[`docs/development.md`](docs/development.md).

## License

MIT. See [`LICENSE`](LICENSE).
